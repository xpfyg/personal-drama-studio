/**
 * DramaDub 视频配音译制异步客户端（OpenAI /v1/videos 三步异步协议）
 *
 * 对接远端 4090D DramaDub 工作流及拓途办公（tokensatu.cn / new-api）模型广场 `dramadub` 模型：
 * 1. 提交任务：POST /v1/videos（优先走公网/R2 中转 URL JSON 提交；无公网中转时自动回退 ≤300MB 本地视频 multipart 直传）
 * 2. 轮询状态：GET  /v1/videos/{task_id}（实时回传 stage 与 GPU 进度百分比）
 * 3. 拉取产物：下载混音母带 MP3（保留原片 BGM/音效 + 多角色音色克隆），并优先解析 manifest.json 提取原语/译语双轨对齐字幕（回退 inline srt_content / srt_url / /content?variant=srt）
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { DATA_ROOT } from '../../utils/paths.js'
import { logTaskProgress } from '../../utils/task-logger.js'
import { joinProviderUrl } from '../adapters/url.js'
import { isMediaRelayReady } from '../media-relay.js'
import { parseSrt } from '../subtitle.js'
import { resolveArkMediaInputUrl } from '../volcengine-ark-audio.js'
import {
  COPYRIGHT_ERROR_CODE,
  isCopyrightRestrictionError,
  type ReplaceDubCue,
  type ReplaceGlossaryItem,
} from './types.js'

export const DRAMADUB_MODEL_ID = 'dramadub'
const DRAMADUB_MAX_UPLOAD_BYTES = 300 * 1024 * 1024
const DRAMADUB_POLL_INTERVAL_MS = Math.max(50, Number(process.env.DRAMADUB_POLL_INTERVAL_MS) || 3500)

export const DRAMADUB_LANGUAGE_MAP: Record<string, string> = {
  en: 'English',
}

export const DRAMADUB_SUPPORTED_LANG_CODES = Object.keys(DRAMADUB_LANGUAGE_MAP)

const DRAMADUB_STAGE_LABELS: Record<string, string> = {
  queued: '排队等待 4090D GPU 译制队列…',
  downloading_video: '正在拉取原片媒体…',
  loading_media: '正在解析原片音轨…',
  separating_audio: '正在执行人声与 BGM 伴奏分离…',
  transcribing_translating: '正在执行毫秒级打轴与多模态台词精译…',
  extracting_voice_refs: '正在提取多角色纯净参考声纹…',
  cloning_voices: '正在执行多角色音色克隆与回听质检…',
  mixing_exporting_audio: '正在混音合成译制音轨与字幕…',
  completed: '译制完成，正在取回音轨与双语字幕…',
}

export function isDramaDubModel(model?: string | null): boolean {
  return /^dramadub(?:[-_:/].+)?$/i.test(String(model || '').trim())
}

export function resolveDramaDubTargetLanguage(langCode: string): string {
  const code = String(langCode || '').trim().toLowerCase()
  const mapped = DRAMADUB_LANGUAGE_MAP[code]
  if (!mapped) {
    throw new Error(
      `DramaDub 模型当前仅支持英语（en / English）译制（当前选择: ${langCode}），如需译制其他语种请在「模型线路选择」切换为 SeedAudio 1.5`,
    )
  }
  return mapped
}

function toAbsDataPath(relOrAbs: string): string {
  if (path.isAbsolute(relOrAbs)) return relOrAbs
  return path.join(DATA_ROOT, relOrAbs.replace(/^\/+/, ''))
}

function guessMimeByExt(ext: string): string {
  switch (ext.toLowerCase()) {
    case '.mov': return 'video/quicktime'
    case '.webm': return 'video/webm'
    case '.mkv': return 'video/x-matroska'
    case '.mp3': return 'audio/mpeg'
    case '.wav': return 'audio/wav'
    case '.m4a': return 'audio/mp4'
    default: return 'video/mp4'
  }
}

function unwrapTaskObject(raw: any): any {
  if (
    raw?.data
    && typeof raw.data === 'object'
    && !Array.isArray(raw.data)
    && (raw.data.id || raw.data.task_id || raw.data.status || raw.data.metadata || raw.data.url)
  ) {
    return raw.data
  }
  return raw || {}
}

function extractUpstreamErrorMessage(raw: any, fallbackText: string): { code: string; message: string } {
  const unwrapped = unwrapTaskObject(raw)
  const errObj = unwrapped?.error || raw?.error
  const code = String(
    (errObj && typeof errObj === 'object' ? errObj.code : '')
    || unwrapped?.code
    || raw?.code
    || '',
  ).trim()
  const msg = String(
    (typeof errObj === 'string' ? errObj : errObj?.message)
    || unwrapped?.fail_reason
    || raw?.fail_reason
    || unwrapped?.message
    || raw?.message
    || fallbackText,
  ).trim()
  return { code, message: msg || fallbackText }
}

function throwTaggedDramaDubError(prefix: string, code: string, message: string): never {
  const full = `${prefix}${code ? ` [${code}]` : ''}: ${message}`
  const err = new Error(full) as Error & { errorCode?: string; requiresUserDecision?: boolean }
  if (isCopyrightRestrictionError(`${code} ${message}`)) {
    err.errorCode = COPYRIGHT_ERROR_CODE
    err.requiresUserDecision = true
  }
  throw err
}

function buildCuesFromManifestSegments(segments: unknown): ReplaceDubCue[] {
  if (!Array.isArray(segments) || !segments.length) return []
  const cues: ReplaceDubCue[] = []
  for (const item of segments) {
    if (!item || typeof item !== 'object') continue
    const seg = item as Record<string, any>
    const rawStart = Number(seg.placed_start ?? seg.target_start ?? seg.start_sec ?? seg.start ?? 0)
    const rawEnd = Number(seg.placed_end ?? seg.target_max_end ?? seg.end_sec ?? seg.end ?? rawStart + 0.5)
    const startSec = Number(Math.max(0, Number.isFinite(rawStart) ? rawStart : 0).toFixed(3))
    const endSec = Number(Math.max(startSec + 0.05, Number.isFinite(rawEnd) ? rawEnd : startSec + 0.5).toFixed(3))
    const sourceText = String(seg.zh ?? seg.source_text ?? seg.source ?? '').trim()
    const targetText = String(seg.en ?? seg.target_text ?? seg.target ?? seg.txt ?? '').trim()
    if (!sourceText && !targetText) continue
    cues.push({
      index: cues.length + 1,
      startSec,
      endSec,
      sourceText,
      targetText,
    })
  }
  return cues
}

function buildCuesFromSrtText(srtText: string): ReplaceDubCue[] {
  const parsed = parseSrt(String(srtText || '').replace(/^\uFEFF/, '').trim())
  return parsed.map((c, idx) => ({
    index: idx + 1,
    startSec: Number(c.startSec.toFixed(3)),
    endSec: Number(Math.max(c.startSec + 0.05, c.endSec).toFixed(3)),
    sourceText: '',
    targetText: c.text.trim(),
  }))
}

export interface RunDramaDubTaskOptions {
  config: {
    id: number
    name: string
    provider: string
    baseUrl: string
    apiKey: string
    model: string
  }
  projectId: number
  videoInput: string
  targetLanguageCode: string
  glossaries?: Array<{ source: string; target?: string }>
  timeoutMs?: number
  isCancelled?: () => boolean
  onProgress?: (progressPct: number, stageMessage: string) => Promise<void> | void
}

export interface RunDramaDubTaskResult {
  audioBuffer: Buffer
  ext: 'mp3' | 'wav'
  cues: ReplaceDubCue[]
  upstreamTaskId: string
  durationMs?: number
}

export async function runDramaDubVideoTask(opts: RunDramaDubTaskOptions): Promise<RunDramaDubTaskResult> {
  const model = (opts.config.model || DRAMADUB_MODEL_ID).trim() || DRAMADUB_MODEL_ID
  const baseUrl = String(opts.config.baseUrl || 'https://tokensatu.cn').trim()
  const apiKey = String(opts.config.apiKey || '').trim()
  const targetLangName = resolveDramaDubTargetLanguage(opts.targetLanguageCode)

  const submitUrl = joinProviderUrl(baseUrl, '/v1', '/videos')
  const authHeaders: Record<string, string> = {
    Authorization: `Bearer ${apiKey}`,
  }

  const glossaryPairs = (opts.glossaries || [])
    .map((g: ReplaceGlossaryItem | { source: string; target?: string }) => ({
      source: String(g?.source || '').trim(),
      target: String(g?.target || '').trim(),
    }))
    .filter(g => Boolean(g.source && g.target))

  const glossaryLines = glossaryPairs.map(g => `${g.source} = ${g.target}`).join('\n')
  const glossaryDict = Object.fromEntries(glossaryPairs.map(g => [g.source, g.target]))

  const metadataObj: Record<string, any> = {
    target_language: targetLangName,
    audio_format: 'mp3',
    series_id: `tuotu_proj_${opts.projectId}`,
    ...(glossaryPairs.length ? { glossary: glossaryDict } : {}),
  }

  const rawInput = String(opts.videoInput || '').trim()
  const isDirectHttp = /^https?:\/\//i.test(rawInput)
  const canUsePublicUrl = isDirectHttp || Boolean(String(process.env.PUBLIC_BASE_URL || '').trim()) || isMediaRelayReady()

  let submitResp: Response
  if (canUsePublicUrl) {
    const resolvedVideoUrl = await resolveArkMediaInputUrl(rawInput, 'video')
    const jsonBody = {
      model,
      target_language: targetLangName,
      video_url: resolvedVideoUrl,
      input_reference: resolvedVideoUrl,
      ...(glossaryLines ? { prompt: glossaryLines } : {}),
      metadata: {
        ...metadataObj,
        video_url: resolvedVideoUrl,
      },
    }
    logTaskProgress('DramaDub', 'submit-json', { model, targetLangName, hasGlossary: glossaryPairs.length })
    submitResp = await fetch(submitUrl, {
      method: 'POST',
      headers: {
        ...authHeaders,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(jsonBody),
      signal: AbortSignal.timeout(120_000),
    })
  } else {
    const absFile = toAbsDataPath(rawInput)
    if (!fs.existsSync(absFile)) {
      throw new Error(`原片视频文件不存在: ${rawInput}`)
    }
    const st = await fsp.stat(absFile)
    if (st.size > DRAMADUB_MAX_UPLOAD_BYTES) {
      throw new Error('当前未配置云存储公网中转，DramaDub 直传单文件上限为 300MB；请在「设置 → 存储位置」配置云存储中转或压缩视频后重试')
    }
    const fileBuf = await fsp.readFile(absFile)
    const ext = path.extname(absFile) || '.mp4'
    const form = new FormData()
    form.append('model', model)
    form.append('target_language', targetLangName)
    if (glossaryLines) form.append('prompt', glossaryLines)
    form.append('metadata', JSON.stringify(metadataObj))
    form.append('input_reference', new Blob([fileBuf], { type: guessMimeByExt(ext) }), path.basename(absFile))

    logTaskProgress('DramaDub', 'submit-multipart', { model, targetLangName, sizeBytes: st.size })
    submitResp = await fetch(submitUrl, {
      method: 'POST',
      headers: authHeaders,
      body: form,
      signal: AbortSignal.timeout(300_000),
    })
  }

  const submitText = await submitResp.text()
  let submitJson: any = null
  try { submitJson = JSON.parse(submitText) } catch {}

  if (!submitResp.ok) {
    const { code, message } = extractUpstreamErrorMessage(submitJson, submitText.slice(0, 300) || `HTTP ${submitResp.status}`)
    throwTaggedDramaDubError(`DramaDub 提交译制任务失败 (${submitResp.status})`, code, message)
  }

  const submittedTask = unwrapTaskObject(submitJson)
  if (submittedTask?.error) {
    const { code, message } = extractUpstreamErrorMessage(submitJson, '提交失败')
    throwTaggedDramaDubError('DramaDub 提交译制任务异常', code, message)
  }

  const taskId = String(submittedTask?.id || submittedTask?.task_id || submitJson?.id || submitJson?.task_id || '').trim()
  if (!taskId) {
    throw new Error(`DramaDub 接口未返回有效的任务 ID: ${submitText.slice(0, 260)}`)
  }

  const deadline = Date.now() + Math.max(60_000, opts.timeoutMs || 900_000)
  let completedTask: any = submittedTask
  let currentStatus = String(submittedTask?.status || 'queued').toLowerCase()

  while (currentStatus !== 'completed' && currentStatus !== 'succeeded' && currentStatus !== 'success') {
    if (opts.isCancelled?.()) {
      throw new Error('任务已被取消')
    }
    if (Date.now() >= deadline) {
      throw new Error(`DramaDub 视频译制等待超时（任务 ID: ${taskId}）`)
    }

    await new Promise(resolve => setTimeout(resolve, DRAMADUB_POLL_INTERVAL_MS))

    if (opts.isCancelled?.()) {
      throw new Error('任务已被取消')
    }

    const pollUrl = joinProviderUrl(baseUrl, '/v1', `/videos/${encodeURIComponent(taskId)}`)
    const pollResp = await fetch(pollUrl, {
      method: 'GET',
      headers: authHeaders,
      signal: AbortSignal.timeout(30_000),
    })
    const pollText = await pollResp.text()
    let pollJson: any = null
    try { pollJson = JSON.parse(pollText) } catch {}

    if (!pollResp.ok) {
      const { code, message } = extractUpstreamErrorMessage(pollJson, pollText.slice(0, 260) || `HTTP ${pollResp.status}`)
      throwTaggedDramaDubError(`DramaDub 轮询状态失败 (${pollResp.status})`, code, message)
    }

    completedTask = unwrapTaskObject(pollJson)
    currentStatus = String(completedTask?.status || '').toLowerCase()

    if (currentStatus === 'failed' || currentStatus === 'failure' || currentStatus === 'cancelled' || currentStatus === 'canceled' || completedTask?.error) {
      const { code, message } = extractUpstreamErrorMessage(pollJson, 'DramaDub 译制执行失败')
      throwTaggedDramaDubError('DramaDub 视频译制失败', code, message)
    }

    const meta = completedTask?.metadata || {}
    const stageKey = String(meta?.stage || currentStatus || 'in_progress')
    const queuePos = Number(meta?.queue_position)
    const stageLabel = stageKey === 'queued' && Number.isFinite(queuePos) && queuePos > 0
      ? `排队等待 4090D GPU 译制队列（当前第 ${queuePos} 位）…`
      : (DRAMADUB_STAGE_LABELS[stageKey] || '正在执行 DramaDub 多角色克隆译制…')
    const rawPct = Number(completedTask?.progress)
    const uiPct = Number.isFinite(rawPct) && rawPct > 0
      ? Math.min(90, Math.max(15, Math.round(rawPct * 0.85 + 10)))
      : 20
    await opts.onProgress?.(uiPct, stageLabel)
  }

  const finalMeta = completedTask?.metadata || {}
  const outputs = finalMeta?.outputs && typeof finalMeta.outputs === 'object' ? finalMeta.outputs : {}
  const fallbackContentUrl = joinProviderUrl(baseUrl, '/v1', `/videos/${encodeURIComponent(taskId)}/content`)
  const primaryAudioUrl = String(
    outputs.audio_mp3_url
    || completedTask?.url
    || completedTask?.video_url
    || fallbackContentUrl,
  ).trim()

  const needAuthForUrl = (u: string) => u.startsWith(baseUrl.replace(/\/+$/, '')) && !u.includes('token=')
  let audioResp = await fetch(primaryAudioUrl, {
    headers: needAuthForUrl(primaryAudioUrl) ? authHeaders : undefined,
    signal: AbortSignal.timeout(180_000),
  })
  if (!audioResp.ok && primaryAudioUrl !== fallbackContentUrl) {
    audioResp = await fetch(fallbackContentUrl, {
      headers: authHeaders,
      signal: AbortSignal.timeout(180_000),
    })
  }
  if (!audioResp.ok) {
    throw new Error(`下载 DramaDub 译制音轨失败 (${audioResp.status})`)
  }
  const audioBuffer = Buffer.from(await audioResp.arrayBuffer())
  if (audioBuffer.length <= 1024) {
    throw new Error('DramaDub 返回的译制音轨为空或过小')
  }

  // 1. 优先读取 manifest.json 提取双语对齐字幕（含原语 zh + 译语 en + 精确落位时间轴）
  let cues: ReplaceDubCue[] = []
  const manifestUrl = String(outputs.manifest_url || '').trim()
  if (manifestUrl) {
    try {
      const manResp = await fetch(manifestUrl, {
        headers: needAuthForUrl(manifestUrl) ? authHeaders : undefined,
        signal: AbortSignal.timeout(30_000),
      })
      if (manResp.ok) {
        const manJson = await manResp.json() as any
        cues = buildCuesFromManifestSegments(manJson?.segments)
      }
    } catch {
      // ignore and fall back to SRT
    }
  }
  if (!cues.length) {
    // 尝试通过标准 /content?variant=manifest 拉取（适用于 new-api 纯代理转发场景）
    try {
      const manProxyUrl = `${fallbackContentUrl}?variant=manifest`
      const manResp = await fetch(manProxyUrl, {
        headers: authHeaders,
        signal: AbortSignal.timeout(20_000),
      })
      if (manResp.ok) {
        const manJson = await manResp.json() as any
        cues = buildCuesFromManifestSegments(manJson?.segments)
      }
    } catch {
      // ignore and fall back to SRT
    }
  }

  // 2. 回退解析内联 srt_content / srt_url / /content?variant=srt
  if (!cues.length && typeof finalMeta?.srt_content === 'string' && finalMeta.srt_content.trim()) {
    cues = buildCuesFromSrtText(finalMeta.srt_content)
  }
  if (!cues.length) {
    const srtUrl = String(outputs.srt_url || `${fallbackContentUrl}?variant=srt`).trim()
    try {
      const srtResp = await fetch(srtUrl, {
        headers: needAuthForUrl(srtUrl) ? authHeaders : undefined,
        signal: AbortSignal.timeout(30_000),
      })
      if (srtResp.ok) {
        cues = buildCuesFromSrtText(await srtResp.text())
      }
    } catch {
      // ignore empty subtitles
    }
  }

  const durSec = Number(finalMeta?.duration_sec ?? completedTask?.seconds ?? 0)
  const durationMs = Number.isFinite(durSec) && durSec > 0 ? Math.round(durSec * 1000) : undefined
  const ext: 'mp3' | 'wav' = /\.wav(?:\?|$)/i.test(primaryAudioUrl) ? 'wav' : 'mp3'

  return {
    audioBuffer,
    ext,
    cues,
    upstreamTaskId: taskId,
    durationMs,
  }
}
