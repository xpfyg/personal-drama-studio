/**
 * 独立「视频翻译与字幕」SeedAudio 1.5 全自动翻配服务
 *
 * 严格遵循火山方舟 SeedAudio 1.5 原生 video_dubbing 协议：
 * - 仅传原片视频（role: dubbing_video）+ dubbing_config.target_language（及可选人声增强/术语表）
 * - 不传文本 prompt，不传 custom_subtitle
 * - 自动下载模型返回的译制完整音轨（保留原片 BGM/音效 + 克隆说话人音色）与自动生成的双轨 .srt 字幕
 * - 常规短剧（≤ 340s）单次直出保音色一致；> 340s 自动切窗翻配并无缝拼接音轨与平移字幕时间轴
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { desc, eq, inArray } from 'drizzle-orm'
import { db, schema } from '../../db/index.js'
import { DATA_ROOT, STORAGE_ROOT } from '../../utils/paths.js'
import { now } from '../../utils/response.js'
import { isMediaRelayReady } from '../media-relay.js'
import { formatAss, formatSrt, parseSrt, type SubtitleCue } from '../subtitle.js'
import type { SubtitlePresetId } from '../timeline-types.js'
import {
  runVolcengineArkAudioTask,
  type VolcengineArkAudioSubtitle,
} from '../volcengine-ark-audio.js'

const DEFAULT_SEED_AUDIO_MODEL = 'doubao-seed-audio-1-5-261128'
import { parseConfigModels } from './estimate.js'
import { setProjectJobIfActive, startProjectJobToken } from './job-control.js'
import {
  DEFAULT_DUB_MARGIN_V_PCT,
  DEFAULT_DUB_SUBTITLE_SCALE,
  MAX_EPISODE_GLOSSARY_ITEMS,
  parseEpisodeGlossary,
  parseReplaceSettings,
  resolveDubLanguageOption,
  type ReplaceDialogueEnhancement,
  type ReplaceDubCue,
  type ReplaceGlossaryItem,
  type ReplaceSubtitleMode,
} from './types.js'

const DUBBING_REQUEST_TIMEOUT_MS = 600_000

function toAbsPath(rel: string): string {
  if (path.isAbsolute(rel)) return rel
  return path.join(DATA_ROOT, rel.replace(/^\/+/, ''))
}

function toRelPath(abs: string): string {
  return path.relative(DATA_ROOT, abs).replace(/\\/g, '/')
}

function hasExplicitSeedAudioModel(rawModel?: string | null): boolean {
  return parseConfigModels(rawModel).some(m => /seed-audio/i.test(m))
}

function isSeedAudioDubbingCapable(row: { provider?: string | null; baseUrl?: string | null; model?: string | null }): boolean {
  const provider = String(row.provider || '').trim().toLowerCase()
  const baseUrl = String(row.baseUrl || '').trim().toLowerCase()
  if (provider === 'volcengine') return true
  if (baseUrl.includes('volces.com') || baseUrl.includes('volcengine')) return true
  if (hasExplicitSeedAudioModel(row.model)) return true
  return false
}

function pickSeedAudioModel(rawModel?: string | null): string {
  const models = parseConfigModels(rawModel)
  const hit15 = models.find(m => /seed-audio-1-5|doubao-seed-audio-1-5/i.test(m))
  if (hit15) return hit15
  const hitAny = models.find(m => /seed-audio|doubao.*audio/i.test(m))
  if (hitAny) return hitAny
  return models[0] || DEFAULT_SEED_AUDIO_MODEL
}

export interface AvailableSeedAudioConfig {
  id: number
  name: string
  provider: string
  model: string
  is_active: boolean
  supports_video_dubbing: boolean
  channel_type: 'direct' | 'relay'
  channel_label: '官方直连' | '中转站'
}

function resolveChannelType(row: { provider?: string | null; baseUrl?: string | null }): 'direct' | 'relay' {
  const provider = String(row.provider || '').trim().toLowerCase()
  const baseUrl = String(row.baseUrl || '').trim().toLowerCase()
  if (provider === 'volcengine' || baseUrl.includes('volces.com') || baseUrl.includes('volcengine')) {
    return 'direct'
  }
  return 'relay'
}

export async function listAvailableSeedAudioConfigs(): Promise<AvailableSeedAudioConfig[]> {
  const rows = await db.select().from(schema.aiServiceConfigs)
    .where(inArray(schema.aiServiceConfigs.serviceType, ['audio', 'tts', 'music']))
    .orderBy(desc(schema.aiServiceConfigs.priority), desc(schema.aiServiceConfigs.id))

  return rows
    .filter(r => Boolean(String(r.apiKey || '').trim()))
    .map(r => {
      const model = pickSeedAudioModel(r.model)
      const channelType = resolveChannelType(r)
      return {
        id: r.id,
        name: String(r.name || model).trim(),
        provider: String(r.provider || '').trim(),
        model,
        is_active: Boolean(r.isActive),
        supports_video_dubbing: isSeedAudioDubbingCapable(r),
        channel_type: channelType,
        channel_label: channelType === 'direct' ? '官方直连' : '中转站',
      }
    })
}

export async function resolveSeedAudioDubbingConfig(preferredId?: number | null): Promise<{
  id: number
  name: string
  provider: string
  baseUrl: string
  apiKey: string
  model: string
}> {
  const rows = await db.select().from(schema.aiServiceConfigs)
    .where(inArray(schema.aiServiceConfigs.serviceType, ['audio', 'tts', 'music']))
    .orderBy(desc(schema.aiServiceConfigs.priority), desc(schema.aiServiceConfigs.id))

  const usable = rows.filter(r => Boolean(String(r.apiKey || '').trim()) && isSeedAudioDubbingCapable(r))

  const pick = (preferredId ? usable.find(r => r.id === preferredId) : null)
    || usable.find(r => r.isActive)
    || usable[0]

  if (!pick) {
    throw new Error(
      '未检测到已启用的 SeedAudio 1.5 音频模型配置，请前往「设置 → 音频模型」启用拓途办公或火山方舟的 doubao-seed-audio-1-5-261128 配置',
    )
  }

  return {
    id: pick.id,
    name: String(pick.name || pickSeedAudioModel(pick.model)).trim(),
    provider: String(pick.provider || 'volcengine').trim(),
    baseUrl: String(pick.baseUrl || '').trim(),
    apiKey: String(pick.apiKey || '').trim(),
    model: pickSeedAudioModel(pick.model),
  }
}

export function isDubbingMediaInputReachable(): boolean {
  return Boolean(String(process.env.PUBLIC_BASE_URL || '').trim()) || isMediaRelayReady()
}

export function normalizeSubtitleMode(raw?: string | null): ReplaceSubtitleMode {
  if (raw === 'bilingual' || raw === 'off') return raw
  return 'target_only'
}

export function normalizeSubtitlePreset(raw?: string | null): SubtitlePresetId {
  if (raw === 'drama_karaoke' || raw === 'clean_minimal') return raw
  return 'comic_cinema'
}

export function normalizeDialogueEnhancement(raw?: string | null): ReplaceDialogueEnhancement {
  if (raw === 'off' || raw === 'low' || raw === 'high') return raw
  return 'medium'
}

/**
 * 解析方舟返回的 SRT 或 JSONL 字幕文本
 */
export function parseSubtitleTextPayload(raw: string, formatHint?: string): SubtitleCue[] {
  const trimmed = String(raw || '').replace(/^\uFEFF/, '').trim()
  if (!trimmed) return []

  const hint = String(formatHint || '').toLowerCase()
  const looksJsonl = hint === 'jsonl' || (trimmed.startsWith('{') && !trimmed.includes('-->'))

  if (looksJsonl) {
    const lines = trimmed.split(/\r?\n/).map(l => l.trim()).filter(Boolean)
    const cues: SubtitleCue[] = []
    let idx = 1
    for (const line of lines) {
      try {
        const obj = JSON.parse(line)
        const text = String(obj.text ?? obj.content ?? obj.utterance ?? '').trim()
        if (!text) continue
        const rawStart = obj.start_ms ?? obj.startMs ?? obj.start_time ?? obj.startTime ?? obj.start ?? 0
        const rawEnd = obj.end_ms ?? obj.endMs ?? obj.end_time ?? obj.endTime ?? obj.end ?? 0
        const isMsField = obj.start_ms !== undefined || obj.startMs !== undefined || Number(rawEnd) > 3600
        const startSec = Number((isMsField ? Number(rawStart) / 1000 : Number(rawStart)).toFixed(3))
        const endSec = Math.max(startSec + 0.05, Number((isMsField ? Number(rawEnd) / 1000 : Number(rawEnd)).toFixed(3)))
        cues.push({ index: idx++, startSec, endSec, text })
      } catch {
        // skip non-JSON line
      }
    }
    if (cues.length) return cues
  }

  return parseSrt(trimmed)
}

/**
 * 将原文字幕（subtitles_source）按时间重叠度对齐到译文字幕（subtitles）时间轴
 */
export function alignSourceAndTargetSubtitles(
  sourceCues: SubtitleCue[],
  targetCues: SubtitleCue[],
): ReplaceDubCue[] {
  const sortedSrc = [...sourceCues].sort((a, b) => a.startSec - b.startSec)
  const sortedTgt = [...targetCues].sort((a, b) => a.startSec - b.startSec)

  if (!sortedTgt.length && sortedSrc.length) {
    return sortedSrc.map((s, i) => ({
      index: i + 1,
      startSec: s.startSec,
      endSec: s.endSec,
      sourceText: s.text,
      targetText: '',
    }))
  }

  return sortedTgt.map((t, i) => {
    const tMid = (t.startSec + t.endSec) / 2
    const strongOverlaps: SubtitleCue[] = []
    let bestOverlapCue: SubtitleCue | null = null
    let bestOverlapSec = 0

    for (const s of sortedSrc) {
      const ov = Math.max(0, Math.min(t.endSec, s.endSec) - Math.max(t.startSec, s.startSec))
      if (ov > bestOverlapSec) {
        bestOverlapSec = ov
        bestOverlapCue = s
      }
      const sDur = Math.max(0.05, s.endSec - s.startSec)
      if (ov > 0 && ov / sDur >= 0.55) {
        strongOverlaps.push(s)
      }
    }

    let sourceText = ''
    if (strongOverlaps.length > 0) {
      sourceText = strongOverlaps.map(s => s.text.trim()).filter(Boolean).join(' ')
    } else if (bestOverlapCue && bestOverlapSec > 0.05) {
      sourceText = bestOverlapCue.text.trim()
    } else if (sortedSrc.length > 0) {
      // 无重叠时回退寻找中点距离 < 1.2s 的最近原句
      let nearest: SubtitleCue | null = null
      let nearestDist = 1.2
      for (const s of sortedSrc) {
        const dist = Math.abs((s.startSec + s.endSec) / 2 - tMid)
        if (dist < nearestDist) {
          nearestDist = dist
          nearest = s
        }
      }
      if (nearest) sourceText = nearest.text.trim()
    }

    return {
      index: i + 1,
      startSec: Number(t.startSec.toFixed(3)),
      endSec: Number(Math.max(t.startSec + 0.05, t.endSec).toFixed(3)),
      sourceText,
      targetText: t.text.trim(),
    }
  })
}

async function fetchSubtitleListCues(list?: VolcengineArkAudioSubtitle[]): Promise<SubtitleCue[]> {
  if (!Array.isArray(list) || !list.length) return []
  const preferred = list.find(s => String(s.format || '').toLowerCase() === 'srt')
    || list.find(s => String(s.url || '').toLowerCase().includes('.srt'))
    || list[0]
  if (!preferred?.url) return []
  try {
    const resp = await fetch(preferred.url, { signal: AbortSignal.timeout(30_000) })
    if (!resp.ok) return []
    const text = await resp.text()
    return parseSubtitleTextPayload(text, preferred.format)
  } catch {
    return []
  }
}

export function buildSrtForTrack(
  cues: ReplaceDubCue[],
  track: 'target' | 'source' | 'bilingual',
): string {
  const mapped: SubtitleCue[] = []
  let idx = 1
  for (const c of cues) {
    const tgt = String(c.targetText || '').trim()
    const src = String(c.sourceText || '').trim()
    let text = ''
    if (track === 'source') {
      text = src
    } else if (track === 'bilingual') {
      text = tgt && src ? `${tgt}\n${src}` : (tgt || src)
    } else {
      text = tgt || src
    }
    if (!text) continue
    mapped.push({
      index: idx++,
      startSec: c.startSec,
      endSec: c.endSec,
      text,
    })
  }
  return formatSrt(mapped)
}

export function buildAssForDub(opts: {
  cues: ReplaceDubCue[]
  subtitleMode: ReplaceSubtitleMode
  subtitlePreset: SubtitlePresetId
  subtitleScale: number
  marginVPct?: number | null
  width?: number | null
  height?: number | null
  title?: string
}): string {
  if (opts.subtitleMode === 'off') return ''
  const mapped: SubtitleCue[] = []
  let idx = 1
  for (const c of opts.cues) {
    const tgt = String(c.targetText || '').trim()
    const src = String(c.sourceText || '').trim()
    const primary = tgt || src
    if (!primary) continue
    mapped.push({
      index: idx++,
      startSec: c.startSec,
      endSec: c.endSec,
      text: primary,
      secondaryText: opts.subtitleMode === 'bilingual' && tgt && src ? src : undefined,
    })
  }
  if (!mapped.length) return ''
  return formatAss(mapped, {
    width: opts.width || 1280,
    height: opts.height || 720,
    title: opts.title || 'Tuotu Video Translation Subtitles',
    preset: opts.subtitlePreset,
    fontScale: opts.subtitleScale,
    marginVPct: opts.marginVPct,
  })
}

export async function writeDubSubtitleArtifacts(opts: {
  projectId: number
  episodeId: number
  dubId: number
  targetLanguage: string
  title?: string
  width?: number | null
  height?: number | null
  cues: ReplaceDubCue[]
  subtitleMode: ReplaceSubtitleMode
  subtitlePreset: SubtitlePresetId
  subtitleScale: number
  marginVPct?: number | null
}): Promise<{
  sourceSrtPath: string | null
  targetSrtPath: string | null
  assPath: string | null
}> {
  const dubDir = path.join(STORAGE_ROOT, 'replace', String(opts.projectId), `ep_${opts.episodeId}`, 'dubs')
  await fsp.mkdir(dubDir, { recursive: true })
  const safeLang = opts.targetLanguage.replace(/[^a-z0-9_-]/gi, '') || 'dub'

  const targetSrt = buildSrtForTrack(opts.cues, 'target')
  const sourceSrt = buildSrtForTrack(opts.cues, 'source')
  const assContent = buildAssForDub({
    cues: opts.cues,
    subtitleMode: opts.subtitleMode,
    subtitlePreset: opts.subtitlePreset,
    subtitleScale: opts.subtitleScale,
    marginVPct: opts.marginVPct,
    width: opts.width,
    height: opts.height,
    title: opts.title,
  })

  let targetSrtPath: string | null = null
  if (targetSrt) {
    const abs = path.join(dubDir, `sub_${safeLang}_${opts.dubId}.srt`)
    await fsp.writeFile(abs, targetSrt, 'utf8')
    targetSrtPath = toRelPath(abs)
  }

  let sourceSrtPath: string | null = null
  if (sourceSrt) {
    const abs = path.join(dubDir, `src_${safeLang}_${opts.dubId}.srt`)
    await fsp.writeFile(abs, sourceSrt, 'utf8')
    sourceSrtPath = toRelPath(abs)
  }

  let assPath: string | null = null
  if (assContent) {
    const abs = path.join(dubDir, `sub_${safeLang}_${opts.dubId}.ass`)
    await fsp.writeFile(abs, assContent, 'utf8')
    assPath = toRelPath(abs)
  }

  return { sourceSrtPath, targetSrtPath, assPath }
}

function mergeGlossaries(
  projectGlossary: ReplaceGlossaryItem[],
  dubGlossary: ReplaceGlossaryItem[],
): Array<{ source: string; target?: string }> {
  const map = new Map<string, string>()
  for (const item of [...projectGlossary, ...dubGlossary]) {
    const src = String(item?.source || '').trim()
    if (!src) continue
    map.set(src, String(item?.target || '').trim())
  }
  return Array.from(map.entries()).slice(0, MAX_EPISODE_GLOSSARY_ITEMS).map(([source, target]) => (
    target ? { source, target } : { source }
  ))
}

/**
 * 执行单集指定语种的 SeedAudio 1.5 全自动视频翻译配音（不传任何字幕，自动产出音轨与双轨字幕）
 */
export async function runEpisodeVideoDubbing(opts: {
  projectId: number
  episodeId: number
  dubId: number
  audioConfigId?: number | null
  sourceVideoOverrideUrl?: string
}): Promise<typeof schema.replaceDubs.$inferSelect> {
  const [project] = await db.select().from(schema.replaceProjects).where(eq(schema.replaceProjects.id, opts.projectId))
  if (!project) throw new Error('项目不存在')
  const [ep] = await db.select().from(schema.replaceEpisodes).where(eq(schema.replaceEpisodes.id, opts.episodeId))
  if (!ep || ep.projectId !== opts.projectId) throw new Error('剧集不存在')
  const [dub] = await db.select().from(schema.replaceDubs).where(eq(schema.replaceDubs.id, opts.dubId))
  if (!dub || dub.projectId !== opts.projectId) throw new Error('译制轨不存在')

  if (!opts.sourceVideoOverrideUrl) {
    if (!ep.sourcePath || !fs.existsSync(toAbsPath(ep.sourcePath))) {
      throw new Error('请先上传本集原片视频后再发起 AI 自动翻译配音')
    }
    if (ep.hasAudio === false) {
      throw new Error('当前原片不包含音轨，无法执行语音翻译配音')
    }
  }

  const settings = parseReplaceSettings(project.settingsJson)
  const preferredAudioId = opts.audioConfigId ?? settings.audioConfigId
  const audioCfg = await resolveSeedAudioDubbingConfig(preferredAudioId)
  const channelLabel = resolveChannelType(audioCfg) === 'direct' ? '官方直连' : '中转站'

  const ctl = startProjectJobToken(opts.projectId)
  const langOpt = resolveDubLanguageOption(dub.targetLanguage)

  await db.update(schema.replaceDubs)
    .set({ status: 'running', errorMsg: null, updatedAt: now() })
    .where(eq(schema.replaceDubs.id, opts.dubId))

  await setProjectJobIfActive(opts.projectId, ctl.token, {
    type: 'dub',
    status: 'running',
    progress: 15,
    episodeId: ep.id,
    message: `正在通过 [${channelLabel}] ${audioCfg.name} 完整原片直传翻配（${langOpt.label}）…`,
    updatedAt: now(),
  })

  try {
    let dubGlossary: ReplaceGlossaryItem[] = []
    if (dub.glossariesJson) {
      try {
        const parsed = JSON.parse(dub.glossariesJson)
        if (Array.isArray(parsed)) dubGlossary = parsed
      } catch {
        // ignore invalid json
      }
    }
    // 按剧集解析本集生效术语表（单集上限 20 词；未单独保存过则默认复用上一集 / 历史项目术语表）
    const projectEpisodes = await db.select().from(schema.replaceEpisodes)
      .where(eq(schema.replaceEpisodes.projectId, opts.projectId))
      .orderBy(schema.replaceEpisodes.episodeNo, schema.replaceEpisodes.id)
    let epGlossary: ReplaceGlossaryItem[] = (settings.translationGlossary || []).slice(0, MAX_EPISODE_GLOSSARY_ITEMS)
    for (const pe of projectEpisodes) {
      const own = parseEpisodeGlossary(pe.glossaryJson)
      if (own !== null) epGlossary = own
      if (pe.id === ep.id) break
    }
    const glossaries = dubGlossary.length
      ? mergeGlossaries(epGlossary, dubGlossary)
      : mergeGlossaries([], epGlossary)
    const dialogueEnhancement = normalizeDialogueEnhancement(dub.dialogueEnhancement)

    const dubDir = path.join(STORAGE_ROOT, 'replace', String(opts.projectId), `ep_${ep.id}`, 'dubs')
    await fsp.mkdir(dubDir, { recursive: true })
    const safeLang = dub.targetLanguage.replace(/[^a-z0-9_-]/gi, '') || 'dub'
    const stamp = Date.now()
    const totalDurSec = Number(ep.durationSec || 0)

    // 原始视频完整单次直传（不切片、不转码、不传字幕；同步通过 include.video_url 输出 SeedAudio 原生配音成品视频，且严禁传入 speech_rate）
    const res = await runVolcengineArkAudioTask(audioCfg, {
      dubbingVideoUrl: opts.sourceVideoOverrideUrl || ep.sourcePath!,
      dubbingConfig: {
        target_language: dub.targetLanguage,
        dialogue_enhancement: dialogueEnhancement,
        ...(glossaries.length ? { glossaries } : {}),
      },
      outputFormat: 'mp3',
      audioConfig: { sample_rate: 44100 },
      include: ['video_url', 'subtitles.srt', 'subtitles_source.srt'],
      watermark: false,
      timeoutMs: DUBBING_REQUEST_TIMEOUT_MS,
    })

    if (ctl.isCancelled()) {
      throw new Error('任务已被取消')
    }

    await setProjectJobIfActive(opts.projectId, ctl.token, {
      type: 'dub',
      status: 'running',
      progress: 82,
      episodeId: ep.id,
      message: res.videoUrl
        ? `正在下载 SeedAudio 成品视频、译制音轨与双语字幕（${langOpt.label}）…`
        : `正在保存译制音轨与自动生成的双语字幕（${langOpt.label}）…`,
      updatedAt: now(),
    })

    const outAudioAbs = path.join(dubDir, `dub_${safeLang}_${opts.dubId}_${stamp}.${res.ext || 'mp3'}`)
    await fsp.writeFile(outAudioAbs, res.buffer)
    const finalAudioRel = toRelPath(outAudioAbs)
    const upstreamTaskId = res.upstreamTaskId || null
    const totalDurationMs = Number(res.usage?.final_duration_ms || res.usage?.duration_ms || Math.round(totalDurSec * 1000))

    // 若 SeedAudio 1.5 通过 include: ['video_url'] 同步返回了配音成品视频，下载落盘供界面直接对比播放与下载
    let finalSeedVideoRel: string | null = null
    if (res.videoUrl) {
      try {
        const srcExt = path.extname(ep.sourcePath || '').toLowerCase()
        const urlExtMatch = /\.(mp4|mov|m4v|webm)(?:\?|$)/i.exec(res.videoUrl)
        const videoExt = ['.mp4', '.mov', '.m4v', '.webm'].includes(srcExt)
          ? srcExt
          : (urlExtMatch ? `.${urlExtMatch[1].toLowerCase()}` : '.mp4')
        const dlVid = await fetch(res.videoUrl, { signal: AbortSignal.timeout(180_000) })
        if (dlVid.ok) {
          const vidBuf = Buffer.from(await dlVid.arrayBuffer())
          if (vidBuf.length > 4096) {
            const outSeedVideoAbs = path.join(dubDir, `dub_seed_${safeLang}_${opts.dubId}_${stamp}${videoExt}`)
            await fsp.writeFile(outSeedVideoAbs, vidBuf)
            finalSeedVideoRel = toRelPath(outSeedVideoAbs)
          }
        }
      } catch (vidErr: any) {
        console.warn(`[ReplaceDubbing] 下载 SeedAudio 直出成品视频失败（已保留音轨与字幕）:`, vidErr?.message || vidErr)
      }
    }

    const [mergedSourceCues, mergedTargetCues] = await Promise.all([
      fetchSubtitleListCues(res.sourceSubtitles),
      fetchSubtitleListCues(res.subtitles),
    ])

    const alignedCues = alignSourceAndTargetSubtitles(mergedSourceCues, mergedTargetCues)
    const subtitleMode = normalizeSubtitleMode(dub.subtitleMode)
    const subtitlePreset = normalizeSubtitlePreset(dub.subtitlePreset)
    const subtitleScale = Number.isFinite(Number(dub.subtitleScale)) ? Number(dub.subtitleScale) : DEFAULT_DUB_SUBTITLE_SCALE
    const effectiveMarginVPct: number =
      dub.marginVPct != null && Number.isFinite(Number(dub.marginVPct))
        ? Number(dub.marginVPct)
        : DEFAULT_DUB_MARGIN_V_PCT

    const subArtifacts = await writeDubSubtitleArtifacts({
      projectId: opts.projectId,
      episodeId: ep.id,
      dubId: opts.dubId,
      targetLanguage: dub.targetLanguage,
      title: `${project.title} - ${ep.title} (${langOpt.shortLabel})`,
      width: ep.width || project.width || 1280,
      height: ep.height || project.height || 720,
      cues: alignedCues,
      subtitleMode,
      subtitlePreset,
      subtitleScale,
      marginVPct: effectiveMarginVPct,
    })

    const ts = now()
    await db.update(schema.replaceDubs)
      .set({
        status: 'completed',
        cuesJson: JSON.stringify(alignedCues),
        marginVPct: effectiveMarginVPct,
        dubbedAudioPath: finalAudioRel,
        seedVideoPath: finalSeedVideoRel,
        dubbedVideoPath: null,
        sourceSrtPath: subArtifacts.sourceSrtPath,
        targetSrtPath: subArtifacts.targetSrtPath,
        assPath: subArtifacts.assPath,
        upstreamTaskId,
        durationMs: totalDurationMs || null,
        errorMsg: null,
        updatedAt: ts,
      })
      .where(eq(schema.replaceDubs.id, opts.dubId))

    await setProjectJobIfActive(opts.projectId, ctl.token, {
      type: 'dub',
      status: 'completed',
      progress: 100,
      episodeId: ep.id,
      message: `${ep.title} · ${langOpt.label} 自动翻译配音完成（识别 ${alignedCues.length} 条字幕）`,
      updatedAt: ts,
    })

    const [updated] = await db.select().from(schema.replaceDubs).where(eq(schema.replaceDubs.id, opts.dubId))
    return updated
  } catch (err: any) {
    const errMsg = err?.message || String(err)
    const ts = now()
    await db.update(schema.replaceDubs)
      .set({
        status: 'failed',
        errorMsg: errMsg,
        updatedAt: ts,
      })
      .where(eq(schema.replaceDubs.id, opts.dubId))

    await setProjectJobIfActive(opts.projectId, ctl.token, {
      type: 'dub',
      status: 'failed',
      progress: 0,
      episodeId: ep.id,
      message: `${langOpt.label} 自动翻译配音失败`,
      error: errMsg,
      updatedAt: ts,
    })
    throw err
  }
}
