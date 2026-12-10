/**
 * 三层分镜素材审片探针（Clip QA Probe）与智能时间线生成器
 *
 * 1. Layer 2（客观信号探针，本地零成本）：FFmpeg 人声带通 silencedetect + freezedetect + scdet 内部切镜检测
 * 2. Layer 1（语音时间戳对齐）：优先尝试云端 Whisper/多模态 ASR，未配置或纯文本模型时自动降级为 FFmpeg 人声包络对齐 + 剧本原词强制纠错
 * 3. Layer 3（视觉胶片网格审片）：若配置了视觉大模型则抽 3x3 胶片图审崩脸/穿模；纯文本配置时优雅跳过
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { v4 as uuid } from 'uuid'
import { and, desc, eq, isNull } from 'drizzle-orm'
import { db, schema } from '../db/index.js'
import { DATA_ROOT, STORAGE_ROOT } from '../utils/paths.js'
import { ffmpeg, checkFfmpegSuite } from '../utils/ffmpeg.js'
import { probeClipStream } from './ffmpeg-merge.js'
import { extractDialogueFromDescription, splitDialogueIntoShortClauses } from './subtitle.js'
import { inferMoodFromSceneText, listBgmTracks, selectBestBgmTrack } from './bgm-library.js'
import { buildAutoSfxClipsForTimeline, listSfxTracks } from './sfx-library.js'
import { getActiveConfig, getTextProviderBaseUrl } from './ai.js'
import { resolveVisionModelCandidates } from './storyboard-pipeline.js'
import {
  DEFAULT_DUCKING_CONFIG,
  clamp,
  recomputeTimelineMasterClock,
  type ClipQaReportItem,
  type ClipQaVerdict,
  type EpisodeTimelineSpec,
  type SubtitlePresetId,
  type TimelineBgmClip,
  type TimelineSubtitleItem,
  type TimelineVideoClip,
} from './timeline-types.js'

function toAbsPath(relativePath: string): string {
  if (path.isAbsolute(relativePath)) return relativePath
  if (relativePath.startsWith('static/')) return path.join(DATA_ROOT, relativePath)
  return path.join(STORAGE_ROOT, relativePath)
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000
}

export interface SignalProbeResult {
  vocalBursts: { start: number; end: number }[]
  freezeWindows: { start: number; end: number }[]
  internalSceneCuts: number[]
}

/**
 * 单遍 FFmpeg 客观信号扫描：
 * - 音频：180Hz-3600Hz 人声带通 + silencedetect 抓出真实人声发声区间
 * - 视频：freezedetect 抓起势/收尾静止帧 + scdet 抓内部硬切镜与结尾碎闪
 */
export async function runFfmpegSignalProbe(absPath: string, durationSec: number, hasAudio: boolean): Promise<SignalProbeResult> {
  const suite = await checkFfmpegSuite()
  if (!suite.ffmpeg || !fs.existsSync(absPath)) {
    return { vocalBursts: [], freezeWindows: [], internalSceneCuts: [] }
  }

  const stderrLines: string[] = []
  await new Promise<void>((resolve) => {
    const cmd = ffmpeg(absPath)
    const opts: string[] = ['-vf', 'freezedetect=n=0.003:d=0.28,scdet=t=13']
    if (hasAudio) {
      opts.push('-af', 'highpass=f=180,lowpass=f=3600,silencedetect=noise=-31dB:d=0.22')
    } else {
      opts.push('-an')
    }
    opts.push('-f', 'null')

    cmd
      .outputOptions(opts)
      .output(process.platform === 'win32' ? 'NUL' : '/dev/null')
      .on('stderr', (line: string) => stderrLines.push(line))
      .on('end', () => resolve())
      .on('error', () => resolve())
      .run()
  })

  const silences: { start: number; end: number }[] = []
  let curSilenceStart: number | null = null
  const freezes: { start: number; end: number }[] = []
  let curFreezeStart: number | null = null
  const cuts: number[] = []

  for (const line of stderrLines) {
    const ss = line.match(/silence_start:\s*([0-9.]+)/)
    if (ss) curSilenceStart = Number(ss[1])
    const se = line.match(/silence_end:\s*([0-9.]+)/)
    if (se) {
      const end = Number(se[1])
      const start = curSilenceStart !== null ? curSilenceStart : 0
      if (end > start) silences.push({ start: round3(start), end: round3(end) })
      curSilenceStart = null
    }

    const fsMatch = line.match(/freeze_start:\s*([0-9.]+)/)
    if (fsMatch) curFreezeStart = Number(fsMatch[1])
    const feMatch = line.match(/freeze_end:\s*([0-9.]+)/)
    if (feMatch) {
      const end = Number(feMatch[1])
      const start = curFreezeStart !== null ? curFreezeStart : 0
      if (end > start) freezes.push({ start: round3(start), end: round3(end) })
      curFreezeStart = null
    }

    const scMatch = line.match(/lavfi\.scd\.time:\s*([0-9.]+)/)
    if (scMatch) {
      const t = Number(scMatch[1])
      if (Number.isFinite(t) && t > 0.15 && t < durationSec - 0.05) {
        cuts.push(round3(t))
      }
    }
  }

  if (curSilenceStart !== null && curSilenceStart < durationSec) {
    silences.push({ start: round3(curSilenceStart), end: round3(durationSec) })
  }
  if (curFreezeStart !== null && curFreezeStart < durationSec) {
    freezes.push({ start: round3(curFreezeStart), end: round3(durationSec) })
  }

  // 将静音区间求补集，得到真实发声/有效声音区间（vocalBursts）
  const vocalBursts: { start: number; end: number }[] = []
  if (hasAudio) {
    let cursor = 0
    for (const s of silences) {
      if (s.start - cursor >= 0.14) {
        vocalBursts.push({ start: round3(cursor), end: round3(s.start) })
      }
      cursor = Math.max(cursor, s.end)
    }
    if (durationSec - cursor >= 0.14) {
      vocalBursts.push({ start: round3(cursor), end: round3(durationSec) })
    }
  }

  return {
    vocalBursts,
    freezeWindows: freezes,
    internalSceneCuts: cuts,
  }
}

/** 尝试调用 OpenAI 兼容 /audio/transcriptions 或多模态 omni 听音模型获取精准人声段级时间戳（失败静默降级） */
async function tryCloudAsrSegments(
  absPath: string,
  durationSec = 10,
  expectedDialogue: { speaker?: string; text: string }[] = [],
): Promise<{ start: number; end: number; text: string }[] | null> {
  try {
    const cfg = await getActiveConfig('text')
    if (!cfg || !cfg.apiKey) return null
    const provider = cfg.provider.toLowerCase()
    if (provider !== 'openai') return null

    // 提取轻量单声道 mp3
    const tempDir = path.join(STORAGE_ROOT, 'temp')
    await fsp.mkdir(tempDir, { recursive: true })
    const tmpAudio = path.join(tempDir, `asr_${uuid()}.mp3`)
    try {
      await new Promise<void>((resolve, reject) => {
        ffmpeg(absPath)
          .noVideo()
          .audioChannels(1)
          .audioFrequency(16000)
          .audioBitrate('32k')
          .output(tmpAudio)
          .on('end', () => resolve())
          .on('error', reject)
          .run()
      })
      const buf = await fsp.readFile(tmpAudio)
      const base = getTextProviderBaseUrl(cfg).replace(/\/+$/, '')

      // 1) 优先尝试标准 /audio/transcriptions (whisper-1)
      try {
        const fd = new FormData()
        fd.append('file', new Blob([buf], { type: 'audio/mpeg' }), 'clip.mp3')
        fd.append('model', 'whisper-1')
        fd.append('response_format', 'verbose_json')

        const resp = await fetch(`${base}/audio/transcriptions`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${cfg.apiKey}` },
          body: fd,
          signal: AbortSignal.timeout(6_000),
        })
        if (resp.ok) {
          const json: any = await resp.json()
          const segs = Array.isArray(json?.segments) ? json.segments : []
          if (segs.length) {
            return segs
              .map((s: any) => ({
                start: Number(s.start) || 0,
                end: Number(s.end) || 0,
                text: String(s.text || '').trim(),
              }))
              .filter((s: any) => s.end > s.start && s.text)
          }
        }
      } catch { /* fallback to omni audio */ }

      // 2) 回退到已配置的全模态听音模型（如 qwen3.8-omni-flash / qwen3.5-omni-plus）直接听音频拿精确说话起止秒数
      const textRows = (await db.select().from(schema.aiServiceConfigs)
        .where(eq(schema.aiServiceConfigs.serviceType, 'text')))
        .filter(r => r.isActive && (r.provider || '').toLowerCase() === 'openai')
        .sort((a, b) => (b.priority || 0) - (a.priority || 0))
      let omniCfg: { baseUrl: string; apiKey: string; model: string } | null = null
      for (const row of textRows) {
        let models: string[] = []
        try {
          const parsed = row.model ? JSON.parse(row.model) : []
          models = Array.isArray(parsed) ? parsed.map(String) : []
        } catch {}
        const omni = models.find(m => /omni-flash/i.test(m) && !/realtime/i.test(m))
          || models.find(m => /omni/i.test(m) && !/realtime/i.test(m))
        if (omni) {
          omniCfg = { baseUrl: row.baseUrl, apiKey: row.apiKey, model: omni }
          break
        }
      }
      if (!omniCfg) return null

      const dataUrl = `data:audio/mp3;base64,${buf.toString('base64')}`
      const refLines = expectedDialogue.map(d => `${d.speaker ? `${d.speaker}: ` : ''}${d.text}`).join(' / ')
      const omniBase = getTextProviderBaseUrl({
        provider: 'openai',
        baseUrl: omniCfg.baseUrl,
        apiKey: omniCfg.apiKey,
        model: omniCfg.model,
      }).replace(/\/+$/, '')

      const omniResp = await fetch(`${omniBase}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${omniCfg.apiKey}`,
        },
        body: JSON.stringify({
          model: omniCfg.model,
          temperature: 0.1,
          max_tokens: 1500,
          messages: [{
            role: 'user',
            content: [
              {
                type: 'text',
                text: `请仔细听这段总长 ${durationSec.toFixed(2)} 秒的短剧音频。只标记真实有人开口说台词的时间段（忽略敲门声、推门声、脚步声、提示音、鼓掌、静音和环境底噪）。参考剧本台词：${refLines || '无'}。请仅输出一个合法 JSON 数组，格式：[{"start":0.5,"end":2.3,"text":"实际听到的台词"}]，不要输出其他任何说明文字。`,
              },
              {
                type: 'input_audio',
                input_audio: { data: dataUrl, format: 'mp3' },
              },
            ],
          }],
        }),
        signal: AbortSignal.timeout(30_000),
      })
      if (!omniResp.ok) return null
      const omniJson: any = await omniResp.json()
      const rawContent = String(omniJson?.choices?.[0]?.message?.content || '').trim()
      const arrMatch = rawContent.match(/\[[\s\S]*\]/)
      if (!arrMatch) return null
      const parsed = JSON.parse(arrMatch[0])
      if (!Array.isArray(parsed) || !parsed.length) return null
      return parsed
        .map((s: any) => ({
          start: clamp(Number(s.start) || 0, 0, durationSec),
          end: clamp(Number(s.end) || 0, 0, durationSec),
          text: String(s.text || '').trim(),
        }))
        .filter((s: any) => s.end > s.start + 0.12 && s.text)
    } finally {
      await fsp.rm(tmpAudio, { force: true }).catch(() => {})
    }
  } catch {
    return null
  }
}

/** 尝试对 3x3 胶片网格图进行视觉 VLM 审片（自动从已启用配置中选取多模态视觉模型，不受纯文本主模型限制） */
async function tryVisualContactSheetQa(
  absPath: string,
  durationSec: number,
  description: string,
): Promise<{ visualScore: number; usable: boolean; recommendedOutSec?: number; note: string } | null> {
  try {
    const candidates = await resolveVisionModelCandidates()
    if (!candidates.length) return null

    const tempDir = path.join(STORAGE_ROOT, 'temp')
    await fsp.mkdir(tempDir, { recursive: true })
    const sheetPath = path.join(tempDir, `sheet_${uuid()}.jpg`)
    try {
      const fpsVal = Math.max(0.2, 9 / Math.max(1, durationSec)).toFixed(4)
      await new Promise<void>((resolve, reject) => {
        ffmpeg(absPath)
          .outputOptions(['-vf', `fps=${fpsVal},scale=240:-1,tile=3x3`, '-frames:v', '1', '-q:v', '6'])
          .output(sheetPath)
          .on('end', () => resolve())
          .on('error', reject)
          .run()
      })
      if (!fs.existsSync(sheetPath)) return null
      const imgB64 = (await fsp.readFile(sheetPath)).toString('base64')
      const promptStr = `这是一段 ${durationSec.toFixed(1)} 秒短剧分镜按时间均匀抽取的 3x3 胶片网格图（左上到右下）。预期描述：${description.slice(0, 300)}。请仅输出一行 JSON：{"visualScore":1到10,"usable":true或false,"recommendedOutSec":可选数字或null,"note":"20字以内中文评语"}`

      for (const cand of candidates.slice(0, 2)) {
        const cfg = cand.config
        const model = cand.model
        if (!cfg.apiKey) continue
        const provider = String(cfg.provider || '').toLowerCase()
        const base = getTextProviderBaseUrl(cfg).replace(/\/+$/, '')

        try {
          let raw = ''
          if (provider === 'gemini') {
            const url = `${base}/models/${model}:generateContent`
            const resp = await fetch(url, {
              method: 'POST',
              headers: { 'x-goog-api-key': cfg.apiKey, 'Content-Type': 'application/json' },
              body: JSON.stringify({
                contents: [{
                  parts: [
                    { text: promptStr },
                    { inlineData: { mimeType: 'image/jpeg', data: imgB64 } },
                  ],
                }],
              }),
              signal: AbortSignal.timeout(25_000),
            })
            if (!resp.ok) continue
            const json: any = await resp.json()
            raw = json?.candidates?.[0]?.content?.parts?.[0]?.text || ''
          } else if (provider === 'anthropic') {
            const resp = await fetch(`${base}/messages`, {
              method: 'POST',
              headers: {
                'x-api-key': cfg.apiKey,
                'anthropic-version': '2023-06-01',
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({
                model,
                max_tokens: 400,
                messages: [{
                  role: 'user',
                  content: [
                    { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: imgB64 } },
                    { type: 'text', text: promptStr },
                  ],
                }],
              }),
              signal: AbortSignal.timeout(25_000),
            })
            if (!resp.ok) continue
            const json: any = await resp.json()
            raw = (json?.content || []).map((c: any) => c?.text || '').join('')
          } else {
            const buildPayload = (withThinkingFlag: boolean) => ({
              model,
              max_tokens: 400,
              ...(withThinkingFlag && /qwen/i.test(model) ? { enable_thinking: false } : {}),
              messages: [{
                role: 'user',
                content: [
                  { type: 'text', text: promptStr },
                  { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${imgB64}` } },
                ],
              }],
            })
            let resp = await fetch(`${base}/chat/completions`, {
              method: 'POST',
              headers: { Authorization: `Bearer ${cfg.apiKey}`, 'Content-Type': 'application/json' },
              body: JSON.stringify(buildPayload(true)),
              signal: AbortSignal.timeout(25_000),
            })
            if (resp.status === 400) {
              const errTxt = await resp.clone().text().catch(() => '')
              if (/enable_thinking|thinking/i.test(errTxt)) {
                resp = await fetch(`${base}/chat/completions`, {
                  method: 'POST',
                  headers: { Authorization: `Bearer ${cfg.apiKey}`, 'Content-Type': 'application/json' },
                  body: JSON.stringify(buildPayload(false)),
                  signal: AbortSignal.timeout(25_000),
                })
              }
            }
            if (!resp.ok) continue
            const json: any = await resp.json()
            raw = json?.choices?.[0]?.message?.content || ''
          }
          const m = raw.match(/\{[\s\S]*\}/)
          if (!m) continue
          const parsed = JSON.parse(m[0])
          return {
            visualScore: clamp(Number(parsed.visualScore) || 7, 1, 10),
            usable: parsed.usable !== false,
            recommendedOutSec: Number.isFinite(Number(parsed.recommendedOutSec)) ? Number(parsed.recommendedOutSec) : undefined,
            note: String(parsed.note || '').trim(),
          }
        } catch {
          continue
        }
      }
      return null
    } finally {
      await fsp.rm(sheetPath, { force: true }).catch(() => {})
    }
  } catch {
    return null
  }
}

/**
 * 将剧本原台词拆为短句后，精准映射到真实发声时间窗（vocalBursts 或云端 ASR 段），
 * 既避免同音错别字，又确保每条字幕严格对齐人物开口与闭嘴时刻。
 */
function alignScriptClausesToWindows(
  expectedDialogue: { speaker?: string; text: string }[],
  windows: { start: number; end: number }[],
  fallbackStart: number,
  fallbackEnd: number,
): { speaker?: string; text: string; clipSourceStartSec: number; clipSourceEndSec: number }[] {
  const clauses: { speaker?: string; text: string }[] = []
  for (const d of expectedDialogue) {
    const parts = splitDialogueIntoShortClauses(d.text, 14)
    for (const part of parts) {
      clauses.push({ speaker: d.speaker, text: part })
    }
  }
  if (!clauses.length) return []

  const activeWindows = windows.length
    ? windows
    : [{ start: fallbackStart, end: Math.max(fallbackStart + 0.6, fallbackEnd) }]

  const totalVoiceDur = activeWindows.reduce((sum, w) => sum + Math.max(0.1, w.end - w.start), 0)
  const totalChars = clauses.reduce((sum, c) => sum + Math.max(2, c.text.length), 0)

  // 将所有发声窗拼成一个连续虚拟时间轴，按字数权重分配，再映射回真实物理发声窗时间戳
  const mapVirtualToReal = (vSec: number): number => {
    let acc = 0
    for (const w of activeWindows) {
      const len = Math.max(0.1, w.end - w.start)
      if (vSec <= acc + len + 1e-6) {
        return round3(w.start + clamp(vSec - acc, 0, len))
      }
      acc += len
    }
    return round3(activeWindows[activeWindows.length - 1].end)
  }

  const aligned: { speaker?: string; text: string; clipSourceStartSec: number; clipSourceEndSec: number }[] = []
  let vCursor = 0
  clauses.forEach((c, idx) => {
    const weight = Math.max(2, c.text.length) / totalChars
    const span = idx === clauses.length - 1 ? totalVoiceDur - vCursor : totalVoiceDur * weight
    const startSec = mapVirtualToReal(vCursor)
    const endSec = Math.max(startSec + 0.35, mapVirtualToReal(vCursor + span))
    aligned.push({
      speaker: c.speaker,
      text: c.text,
      clipSourceStartSec: round3(startSec),
      clipSourceEndSec: round3(endSec),
    })
    vCursor += span
  })

  return aligned
}

/** 探测单个分镜视频的三层 QA 指标与推荐剪辑点 */
export async function probeStoryboardClipQa(
  sb: typeof schema.storyboards.$inferSelect,
  options: { enableCloudProbe?: boolean; isEndingHookShot?: boolean } = {},
): Promise<ClipQaReportItem> {
  const videoUrl = sb.videoUrl || sb.composedVideoUrl || ''
  const absPath = videoUrl ? toAbsPath(videoUrl) : ''
  const exists = Boolean(absPath && fs.existsSync(absPath))

  const probe = exists
    ? await probeClipStream(absPath, sb.duration || 5)
    : { filePath: absPath, width: 720, height: 1280, pixFmt: 'yuv420p', hasAudio: false, durationSec: sb.duration || 5 }

  const durationSec = round3(probe.durationSec)
  const expectedDialogue = extractDialogueFromDescription(sb.description)
  const expectedChars = expectedDialogue.reduce((s, d) => s + d.text.length, 0)

  // 查询历史生成 Take
  const takesRaw = await db.select().from(schema.sysTask)
    .where(and(eq(schema.sysTask.storyboardId, sb.id), eq(schema.sysTask.type, 'video'), eq(schema.sysTask.status, 'completed')))
    .orderBy(desc(schema.sysTask.id))
  const availableTakes = takesRaw
    .filter(t => t.localPath && fs.existsSync(toAbsPath(t.localPath)))
    .map(t => ({
      taskId: t.id,
      videoUrl: t.localPath!,
      createdAt: t.createdAt,
      isCurrent: t.localPath === videoUrl,
    }))

  if (!exists) {
    return {
      storyboardId: sb.id,
      storyboardNumber: sb.storyboardNumber,
      location: sb.location || '',
      videoUrl,
      sourceDurationSec: durationSec,
      hasAudio: false,
      expectedDialogue,
      vocalBursts: [],
      freezeWindows: [],
      internalSceneCuts: [],
      orphanTailCutSec: null,
      asrSource: 'none',
      recommendedInSec: 0,
      recommendedOutSec: durationSec,
      recommendedSpeed: 1,
      qaVerdict: 'bad_take',
      qaNote: '视频文件不存在，需重新生成',
      availableTakes,
      subtitlesDraft: [],
    }
  }

  // Layer 2: FFmpeg 信号探针
  const signals = await runFfmpegSignalProbe(absPath, durationSec, probe.hasAudio)

  // Layer 1: 云端 ASR（若可用）或声学包络回退
  let asrSource: 'cloud_asr' | 'acoustic_envelope' | 'none' = probe.hasAudio ? 'acoustic_envelope' : 'none'
  let speechWindows = signals.vocalBursts
  if (options.enableCloudProbe !== false && expectedDialogue.length > 0 && probe.hasAudio) {
    const cloudSegs = await tryCloudAsrSegments(absPath, durationSec, expectedDialogue)
    if (cloudSegs && cloudSegs.length > 0) {
      asrSource = 'cloud_asr'
      speechWindows = cloudSegs.map(s => ({ start: s.start, end: s.end }))
    }
  }

  // Layer 3: 多模态视觉审片（若配置支持）
  let vlmResult: { visualScore: number; usable: boolean; recommendedOutSec?: number; note: string } | null = null
  if (options.enableCloudProbe !== false) {
    vlmResult = await tryVisualContactSheetQa(absPath, durationSec, sb.description || '')
  }

  const headFreeze = signals.freezeWindows.find(f => f.start <= 0.12)
  const tailFreeze = [...signals.freezeWindows].reverse().find(f => f.end >= durationSec - 0.15)
  const orphanTailCutSec = [...signals.internalSceneCuts].reverse().find(t => t >= durationSec - 0.85 && t > 1.5) ?? null
  const totalFreezeSec = signals.freezeWindows.reduce((s, f) => s + (f.end - f.start), 0)
  const totalVocalSec = speechWindows.reduce((s, w) => s + (w.end - w.start), 0)

  let inSec = 0
  let outSec = durationSec
  let speed = 1.0
  let qaVerdict: ClipQaVerdict = 'usable'
  const notes: string[] = []

  // 判断是否为整条废片
  if (expectedChars >= 4 && totalVocalSec < 0.3) {
    qaVerdict = 'bad_take'
    notes.push('剧本含台词但未检测到有效人声，疑似静音废片')
  } else if (totalFreezeSec > durationSec * 0.75) {
    qaVerdict = 'bad_take'
    notes.push(`超过 75% 画面静止（${totalFreezeSec.toFixed(1)}s/${durationSec.toFixed(1)}s），疑似静帧废片`)
  } else if (vlmResult && (!vlmResult.usable || vlmResult.visualScore <= 3)) {
    qaVerdict = 'bad_take'
    notes.push(`视觉审片低分(${vlmResult.visualScore}/10)：${vlmResult.note}`)
  }

  // 计算智能 In/Out 与变速
  if (expectedDialogue.length > 0) {
    // 有台词镜头：以人声窗口为锚点，绝不切掉对白，稳住 1.0x 原速
    const firstVoice = speechWindows[0]?.start ?? 0.25
    const lastVoice = speechWindows[speechWindows.length - 1]?.end ?? (durationSec - 0.4)

    if (headFreeze && headFreeze.end < firstVoice - 0.15) {
      inSec = Math.min(headFreeze.end, Math.max(0, firstVoice - 0.25))
      notes.push(`掐片头静帧 ${inSec.toFixed(2)}s`)
    } else if (firstVoice > 1.35) {
      inSec = Math.max(0, firstVoice - 0.45)
      notes.push(`收紧开口前空镜 ${inSec.toFixed(2)}s`)
    } else {
      inSec = Math.min(0.2, Math.max(0, firstVoice - 0.2))
    }

    const isEndingHook = Boolean(options.isEndingHookShot)
    if (isEndingHook) {
      // 压轴结尾钩子镜：严禁套用“台词后 0.55s 掐尾”，完整保留台词落音后的揭示动作与悬念余韵
      let targetOut = durationSec
      if (orphanTailCutSec !== null && orphanTailCutSec >= durationSec - 0.6 && orphanTailCutSec > lastVoice + 0.8) {
        targetOut = Math.min(targetOut, orphanTailCutSec - 0.08)
        notes.push(`剔除片尾碎闪切镜(${orphanTailCutSec.toFixed(2)}s)`)
      }
      if (tailFreeze && (tailFreeze.end - tailFreeze.start) > 2.8 && tailFreeze.start > lastVoice + 0.5) {
        targetOut = Math.min(targetOut, tailFreeze.start + 1.8)
        notes.push('保护片尾钩子定格余韵（保留 1.8s）')
      }
      outSec = clamp(targetOut, inSec + 1.5, durationSec)
      if (outSec > lastVoice + 0.8) {
        notes.push('保护片尾钩子完整余韵')
      }
    } else {
      // 台词结束后留 0.55s 情绪余韵，切掉多余发呆/乱动尾巴
      let targetOut = Math.min(durationSec, lastVoice + 0.55)
      if (orphanTailCutSec !== null && orphanTailCutSec > lastVoice + 0.15) {
        targetOut = Math.min(targetOut, orphanTailCutSec - 0.08)
        notes.push(`剔除片尾碎闪切镜(${orphanTailCutSec.toFixed(2)}s)`)
      }
      if (tailFreeze && tailFreeze.start > lastVoice + 0.2) {
        targetOut = Math.min(targetOut, tailFreeze.start + 0.1)
        notes.push(`掐片尾静帧`)
      }
      if (vlmResult?.recommendedOutSec && vlmResult.recommendedOutSec > lastVoice + 0.15) {
        targetOut = Math.min(targetOut, vlmResult.recommendedOutSec)
      }
      outSec = clamp(targetOut, inSec + 1.5, durationSec)
      if (durationSec - outSec >= 0.45) {
        notes.push(`掐片尾余白 ${(durationSec - outSec).toFixed(2)}s`)
      }
    }
    speed = 1.0
  } else {
    const isEndingHook = Boolean(options.isEndingHookShot)
    if (isEndingHook) {
      // 压轴无对白结尾钩子镜：严禁强压时长或提速，完整保留悬念揭示与定格留白
      inSec = headFreeze ? Math.min(0.6, headFreeze.end) : 0
      let targetOut = durationSec
      if (orphanTailCutSec !== null && orphanTailCutSec >= durationSec - 0.6) {
        targetOut = Math.min(targetOut, orphanTailCutSec - 0.08)
        notes.push(`剔除片尾碎闪(${orphanTailCutSec.toFixed(2)}s)`)
      }
      if (tailFreeze && (tailFreeze.end - tailFreeze.start) > 2.8 && tailFreeze.start > inSec + 2.0) {
        targetOut = Math.min(targetOut, tailFreeze.start + 1.8)
        notes.push('保护片尾钩子定格余韵（保留 1.8s）')
      }
      outSec = clamp(targetOut, inSec + 2.0, durationSec)
      speed = 1.0
      notes.push('压轴结尾钩子镜保持 1.0x 原速完整留白')
    } else {
      // 无台词镜头（空镜/环境/转场/情绪特写）：收紧首尾冗余并适度提速，拉紧短剧节奏
      inSec = headFreeze ? Math.min(1.2, headFreeze.end) : Math.min(0.35, durationSec * 0.04)
      let targetOut = durationSec - 0.35
      if (orphanTailCutSec !== null) {
        targetOut = Math.min(targetOut, orphanTailCutSec - 0.08)
        notes.push(`剔除片尾碎闪(${orphanTailCutSec.toFixed(2)}s)`)
      }
      if (tailFreeze && tailFreeze.start > inSec + 2.0) {
        targetOut = Math.min(targetOut, tailFreeze.start + 0.1)
        notes.push('掐片尾静帧')
      }
      // 10s 以上纯氛围/无对白镜头收紧至核心 7.5s-9.2s 有效表演段
      const maxNonDialogueSpan = durationSec >= 11 ? 8.6 : durationSec >= 8 ? 7.2 : durationSec
      if (targetOut - inSec > maxNonDialogueSpan) {
        targetOut = inSec + maxNonDialogueSpan
        notes.push(`收紧无对白空镜至 ${(targetOut - inSec).toFixed(1)}s`)
      }
      outSec = clamp(targetOut, inSec + 2.0, durationSec)
      // 场景交代或慢节奏空镜给予 1.15x 轻提速（最后压轴悬念镜保留 1.0x 压迫感）
      if (signals.internalSceneCuts.length <= 2 && durationSec >= 10) {
        speed = 1.15
        notes.push('空镜 1.15x 提速')
      }
    }
  }

  inSec = round3(inSec)
  outSec = round3(outSec)
  const trimmedTotal = round3(inSec + (durationSec - outSec))
  if (qaVerdict === 'usable' && (trimmedTotal >= 0.6 || speed !== 1.0)) {
    qaVerdict = 'trimmed_rescued'
  }
  if (!notes.length) {
    notes.push('画面与声音整体干净，保留主体区间')
  }
  if (vlmResult?.note) {
    notes.push(`视觉：${vlmResult.note}`)
  }

  const subtitlesDraft = alignScriptClausesToWindows(
    expectedDialogue,
    speechWindows,
    Math.max(inSec, 0.25),
    Math.min(outSec, durationSec - 0.25),
  )

  return {
    storyboardId: sb.id,
    storyboardNumber: sb.storyboardNumber,
    location: sb.location || '',
    videoUrl,
    sourceDurationSec: durationSec,
    hasAudio: probe.hasAudio,
    expectedDialogue,
    vocalBursts: speechWindows,
    freezeWindows: signals.freezeWindows,
    internalSceneCuts: signals.internalSceneCuts,
    orphanTailCutSec,
    asrSource,
    vlmVisualScore: vlmResult?.visualScore ?? null,
    vlmNote: vlmResult?.note ?? null,
    recommendedInSec: inSec,
    recommendedOutSec: outSec,
    recommendedSpeed: speed,
    qaVerdict,
    qaNote: notes.join('；'),
    availableTakes,
    subtitlesDraft,
  }
}

/** 根据整集镜头与场次氛围，自动构建完整的智能精剪时间线（视频 Cut/变速 + 精准字幕 + 分段情绪 BGM） */
export async function buildSmartEpisodeTimeline(
  episodeId: number,
  options: { enableCloudProbe?: boolean; subtitlePreset?: SubtitlePresetId } = {},
): Promise<{ timeline: EpisodeTimelineSpec; qaReport: ClipQaReportItem[] }> {
  const [ep] = await db.select().from(schema.episodes).where(eq(schema.episodes.id, episodeId))
  if (!ep) throw new Error('剧集不存在')
  const [drama] = await db.select().from(schema.dramas).where(eq(schema.dramas.id, ep.dramaId))

  const sbs = (await db.select().from(schema.storyboards)
    .where(and(eq(schema.storyboards.episodeId, episodeId), isNull(schema.storyboards.deletedAt)))
    .orderBy(schema.storyboards.storyboardNumber))
    .filter(sb => Boolean(sb.videoUrl || sb.composedVideoUrl))

  if (!sbs.length) throw new Error('当前集还没有已生成的分镜视频')

  // 按顺序探测所有分镜（并发 3 个避免 CPU 峰值过高）；最后一镜标记为压轴结尾钩子镜受保护
  const lastSbId = sbs[sbs.length - 1]?.id
  const qaReport: ClipQaReportItem[] = []
  for (let i = 0; i < sbs.length; i += 3) {
    const batch = sbs.slice(i, i + 3)
    const results = await Promise.all(batch.map(sb => probeStoryboardClipQa(sb, {
      ...options,
      isEndingHookShot: sb.id === lastSbId,
    })))
    qaReport.push(...results)
  }

  // 构建视频轨（场次地点变化时自动加 0.25s 淡黑呼吸转场）
  const videoClips: TimelineVideoClip[] = qaReport.map((qa, idx) => {
    const prev = idx > 0 ? qaReport[idx - 1] : null
    const sb = sbs[idx]
    const sceneChanged = Boolean(prev && prev.location && qa.location && prev.location !== qa.location)
    const isLastSuspense = idx === qaReport.length - 1
    // 最后一个压轴镜头保持 1.0x 情绪张力
    const speed = isLastSuspense && qa.expectedDialogue.length === 0 ? 1.0 : qa.recommendedSpeed

    return {
      id: `clip-sb-${qa.storyboardId}`,
      storyboardId: qa.storyboardId,
      storyboardNumber: qa.storyboardNumber,
      title: sb.title || `分镜 ${String(qa.storyboardNumber).padStart(2, '0')}`,
      location: qa.location || sb.location || '',
      videoUrl: qa.videoUrl,
      sourceDurationSec: qa.sourceDurationSec,
      inSec: qa.recommendedInSec,
      outSec: qa.recommendedOutSec,
      speed,
      volume: 1.0,
      transitionIn: sceneChanged ? 'fade_black' : 'cut',
      transitionSec: sceneChanged ? 0.25 : 0,
      timelineStartSec: 0,
      timelineEndSec: 0,
      qaVerdict: qa.qaVerdict,
      qaNote: qa.qaNote,
    }
  })

  // 构建字幕轨（附带 clipSourceStartSec/EndSec，由 recomputeTimelineMasterClock 映射到主时钟）
  const subtitles: TimelineSubtitleItem[] = []
  let subSeq = 1
  for (const qa of qaReport) {
    for (const s of qa.subtitlesDraft) {
      subtitles.push({
        id: `sub-${subSeq++}`,
        storyboardId: qa.storyboardId,
        speaker: s.speaker,
        text: s.text,
        clipSourceStartSec: s.clipSourceStartSec,
        clipSourceEndSec: s.clipSourceEndSec,
        startSec: 0,
        endSec: 0,
      })
    }
  }

  // 根据剧目风格选择默认字幕预设
  const defaultPreset: SubtitlePresetId = options.subtitlePreset
    || (drama?.style === 'comic' || drama?.style === 'noir' ? 'comic_cinema' : 'drama_karaoke')

  // 先计算主时钟，拿到每个镜头在主时间轴上的精确位置，再按场次情绪分段铺 BGM
  const prelim = recomputeTimelineMasterClock({
    version: 1,
    episodeId,
    fps: 30,
    burnSubtitles: true,
    subtitlePreset: defaultPreset,
    ducking: { ...DEFAULT_DUCKING_CONFIG },
    rawDurationSec: 0,
    totalDurationSec: 0,
    videoClips,
    subtitles,
    bgmClips: [],
  })

  // 情绪分段配乐：按相邻镜头情绪合并成 1~3 段自然音乐弧线，结合 bgm_prompt/氛围/乐器标签精准选曲
  const allBgm = await listBgmTracks()

  const shotMoods = prelim.videoClips.map((clip, idx) => {
    const sb = sbs[idx]
    const bgmHint = sb.bgmPrompt || ''
    const sceneText = [sb.title, sb.location, sb.atmosphere, sb.description, sb.result].filter(Boolean).join(' ')
    return {
      mood: inferMoodFromSceneText(`${bgmHint} ${bgmHint} ${sceneText}`),
      bgmHint,
      sceneText,
      start: clip.timelineStartSec,
      end: clip.timelineEndSec,
    }
  })

  // 合并相邻同情绪片段，并把 < 8s 的孤立短情绪段并入相邻段，避免 BGM 切得太碎
  const moodBlocks: { mood: string; bgmHints: string[]; sceneTexts: string[]; start: number; end: number }[] = []
  for (const sm of shotMoods) {
    const last = moodBlocks[moodBlocks.length - 1]
    if (last && last.mood === sm.mood) {
      last.end = sm.end
      if (sm.bgmHint) last.bgmHints.push(sm.bgmHint)
      if (sm.sceneText) last.sceneTexts.push(sm.sceneText)
    } else {
      moodBlocks.push({
        mood: sm.mood,
        bgmHints: sm.bgmHint ? [sm.bgmHint] : [],
        sceneTexts: sm.sceneText ? [sm.sceneText] : [],
        start: sm.start,
        end: sm.end,
      })
    }
  }
  for (let i = moodBlocks.length - 1; i >= 0; i--) {
    if (moodBlocks.length > 1 && moodBlocks[i].end - moodBlocks[i].start < 8) {
      if (i > 0) {
        moodBlocks[i - 1].end = moodBlocks[i].end
        moodBlocks[i - 1].bgmHints.push(...moodBlocks[i].bgmHints)
        moodBlocks[i - 1].sceneTexts.push(...moodBlocks[i].sceneTexts)
        moodBlocks.splice(i, 1)
      } else {
        moodBlocks[1].start = moodBlocks[0].start
        moodBlocks[1].bgmHints.unshift(...moodBlocks[0].bgmHints)
        moodBlocks[1].sceneTexts.unshift(...moodBlocks[0].sceneTexts)
        moodBlocks.splice(0, 1)
      }
    }
  }

  const usedTrackIds = new Set<number>()
  const bgmClips: TimelineBgmClip[] = moodBlocks
    .map((blk, idx) => {
      const track = selectBestBgmTrack(allBgm, {
        mood: blk.mood,
        bgmPrompt: blk.bgmHints.join(' '),
        sceneText: blk.sceneTexts.join(' '),
        targetDurationSec: blk.end - blk.start,
        usedTrackIds,
      })
      if (!track) return null
      usedTrackIds.add(track.id)
      // 相邻两段 BGM 之间留 0.8s 柔和交叉重叠
      const start = idx === 0 ? 0 : Math.max(0, round3(blk.start - 0.4))
      const end = idx === moodBlocks.length - 1 ? prelim.totalDurationSec : Math.min(prelim.totalDurationSec, round3(blk.end + 0.4))
      return {
        id: `bgm-${idx + 1}`,
        bgmId: track.id,
        title: track.title,
        mood: track.mood,
        audioUrl: track.audioUrl,
        timelineStartSec: start,
        timelineEndSec: end,
        sourceOffsetSec: 0,
        volume: 0.30,
        fadeInSec: idx === 0 ? 1.2 : 1.5,
        fadeOutSec: idx === moodBlocks.length - 1 ? 2.2 : 1.5,
      }
    })
    .filter(Boolean) as TimelineBgmClip[]

  const allSfx = await listSfxTracks()
  const sfxClips = buildAutoSfxClipsForTimeline(sbs, prelim.videoClips, allSfx)

  const finalTimeline = recomputeTimelineMasterClock({
    ...prelim,
    bgmClips,
    sfxClips,
  })

  return { timeline: finalTimeline, qaReport }
}
