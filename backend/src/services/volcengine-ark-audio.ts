/**
 * 火山方舟 Seed Audio 1.5（doubao-seed-audio-1-5-261128）统一同步音频生成客户端
 *
 * 官方接口：POST {baseUrl}/api/v3/contents/generations（同步返回产物，非 /tasks 异步任务）
 * 支持四类互斥任务：
 * - 文生音频（text_to_audio）：角色参考音色设计、情绪纯音乐配乐
 * - 多模态参考生音频（multimodal_to_audio）：参考视频（≤1）+ 参考音频（≤6）或参考图片（≤1，不可与音视频同传）
 * - 音频分轨（audio_separation）：1 段待分轨音频（role: separate_audio）+ 文本要求，返回最多 6 条音轨
 * - 视频翻配（video_dubbing）：1 段待翻配视频（role: dubbing_video）+ dubbing_config，不可传文本/图片/音频
 */
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import type { AIConfig } from './ai.js'
import { joinProviderUrl } from './adapters/url.js'
import { logTaskProgress } from '../utils/task-logger.js'
import { DATA_ROOT, STORAGE_ROOT } from '../utils/paths.js'
import { signPublicStaticUrl } from '../middleware/auth.js'
import { isMediaRelayReady, uploadLocalMediaToRelay } from './media-relay.js'
import { ffmpegPath } from '../utils/ffmpeg.js'

const execFileAsync = promisify(execFile)

export const VOLCENGINE_ARK_ACTIVATION_URL = 'https://console.volcengine.com/ark/region:ark+cn-beijing/openManagement'
export const DEFAULT_VOLCENGINE_AUDIO_MODEL = 'doubao-seed-audio-1-5-261128'
export const SEED_AUDIO_MAX_REF_VIDEOS = 1
export const SEED_AUDIO_MAX_REF_AUDIOS = 6
export const SEED_AUDIO_MAX_REF_IMAGES = 1
export const SEED_AUDIO_MAX_PROMPT_CHARS = 10_000

const MAX_INLINE_REF_AUDIO_BYTES = 15 * 1024 * 1024
const MAX_INLINE_SEPARATE_AUDIO_BYTES = 90 * 1024 * 1024
const MAX_INLINE_REF_IMAGE_BYTES = 10 * 1024 * 1024

const VALID_SAMPLE_RATES = new Set([8000, 16000, 24000, 32000, 44100, 48000])

export class VolcengineModelNotOpenError extends Error {
  code = 'ModelNotOpen'
  model: string
  activationUrl = VOLCENGINE_ARK_ACTIVATION_URL

  constructor(model: string, detail?: string) {
    super(
      `火山方舟模型 ${model} 尚未开通（ModelNotOpen），请前往火山方舟控制台「开通管理」一键开通后重试：${VOLCENGINE_ARK_ACTIVATION_URL}${detail ? `（${detail}）` : ''}`,
    )
    this.name = 'VolcengineModelNotOpenError'
    this.model = model
  }
}

export type ArkAudioOutputFormat = 'wav' | 'mp3' | 'pcm' | 'ogg_opus'

export type ArkAudioPreferStem = 'dialogue' | 'music' | 'sfx' | 'vocals' | 'speaker' | 'bgm' | 'composite'

export type ArkAudioIncludeItem =
  | 'video_url'
  | 'subtitles.srt'
  | 'subtitles.jsonl'
  | 'subtitles_source.srt'
  | 'subtitles_source.jsonl'

export interface ArkAudioConfig {
  sample_rate?: 8000 | 16000 | 24000 | 32000 | 44100 | 48000
  /** 语速 [-50, 100]，音频分轨与视频翻配不支持 */
  speech_rate?: number
  /** 音量 [-50, 100]，音频分轨与视频翻配不支持 */
  loudness_rate?: number
  /** 音调 [-12, 12]，音频分轨与视频翻配不支持 */
  pitch_rate?: number
}

export interface ArkAudioDubbingConfig {
  target_language: string
  custom_subtitle?: {
    format: 'srt'
    url: string
  }
  dialogue_enhancement?: 'off' | 'low' | 'medium' | 'high'
  glossaries?: Array<{
    source: string
    target?: string
  }>
}

export interface VolcengineArkAudioStem {
  type: string
  url: string
  description?: string
}

export interface VolcengineArkAudioSubtitle {
  format: string
  url: string
}

export interface VolcengineArkAudioParams {
  /** 文生音频、多模态参考生音频、音频分轨必填；视频翻配不可传 */
  prompt?: string
  preferStem?: ArkAudioPreferStem
  /** 最多 1 条参考视频（如白模预演 MP4，role: reference_video） */
  referenceVideoUrls?: string[]
  /** 最多 6 条参考音色音频（@音频1..6，role: reference_audio，支持 URL / data / speaker:// / file://） */
  referenceAudioUrls?: string[]
  /** 最多 1 张参考图片（role: reference_image，不可与音频或视频同时传入） */
  referenceImageUrls?: string[]
  /** 音频分轨源音频（role: separate_audio，与其他任务互斥） */
  separateAudioUrl?: string
  /** 视频翻配源视频（role: dubbing_video，与其他任务互斥且不可传 prompt） */
  dubbingVideoUrl?: string
  /** 视频翻配配置（仅 dubbingVideoUrl 模式下可传） */
  dubbingConfig?: ArkAudioDubbingConfig
  /** 输出音频参数配置 */
  audioConfig?: ArkAudioConfig
  /** 附加产物列表 */
  include?: ArkAudioIncludeItem[]
  /** 是否在末尾添加音频节奏水印，默认 false */
  watermark?: boolean
  /**
   * @deprecated SeedAudio 1.5 请求体不支持 duration 字段，时长请通过 prompt 时间戳或参考视频控制；保留此可选字段仅用于兼容既有调用方类型。
   */
  durationSec?: number
  outputFormat?: ArkAudioOutputFormat
  timeoutMs?: number
}

export interface VolcengineArkAudioResult {
  buffer: Buffer
  ext: 'mp3' | 'wav'
  rawOutputFormat?: ArkAudioOutputFormat
  upstreamTaskId?: string
  model: string
  stems?: VolcengineArkAudioStem[]
  videoUrl?: string
  subtitles?: VolcengineArkAudioSubtitle[]
  sourceSubtitles?: VolcengineArkAudioSubtitle[]
  usage?: {
    duration_ms?: number
    final_duration_ms?: number
  }
  /** 通过 OpenAI 兼容 /v1/audio/speech 中转端点生成（不支持多模态参考音色、分轨与官方字幕时间戳） */
  viaRelaySpeechEndpoint?: boolean
}

export type ArkAudioContentItem =
  | { type: 'text'; text: string }
  | { type: 'video_url'; video_url: { url: string }; role: 'reference_video' | 'dubbing_video' }
  | { type: 'audio_url'; audio_url: { url: string }; role: 'reference_audio' | 'separate_audio' }
  | { type: 'image_url'; image_url: { url: string }; role: 'reference_image' }

type ArkAudioTaskMode = 'text_to_audio' | 'multimodal_to_audio' | 'audio_separation' | 'video_dubbing'

function guessImageFormat(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase()
  switch (ext) {
    case '.jpg':
    case '.jpeg':
      return 'jpeg'
    case '.png':
      return 'png'
    case '.webp':
      return 'webp'
    case '.bmp':
      return 'bmp'
    case '.tif':
    case '.tiff':
      return 'tiff'
    case '.gif':
      return 'gif'
    case '.heic':
      return 'heic'
    case '.heif':
      return 'heif'
    default:
      return 'png'
  }
}

function resolveLocalFileFromStaticOrPath(rawUrl: string): { absPath: string; relStatic?: string } | null {
  const trimmed = String(rawUrl || '').trim()
  if (
    !trimmed
    || /^https?:\/\//i.test(trimmed)
    || /^data:/i.test(trimmed)
    || /^(speaker|file|tos):\/\//i.test(trimmed)
  ) {
    return null
  }
  if (/^\/?static\//i.test(trimmed)) {
    const rel = trimmed.replace(/^\/+/, '')
    const absPath = path.resolve(DATA_ROOT, rel)
    if (absPath.startsWith(path.resolve(STORAGE_ROOT)) && fs.existsSync(absPath)) {
      return { absPath, relStatic: rel }
    }
    return null
  }
  const absPath = path.resolve(trimmed)
  if (fs.existsSync(absPath) && fs.statSync(absPath).isFile()) {
    const dataAbs = path.resolve(DATA_ROOT)
    const relStatic = absPath.startsWith(dataAbs + path.sep)
      ? absPath.slice(dataAbs.length + 1).replace(/\\/g, '/')
      : undefined
    return { absPath, relStatic }
  }
  return null
}

async function transcodeLocalAudioToWavBuffer(absPath: string): Promise<Buffer> {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ark-audio-conv-'))
  const outWav = path.join(tmpDir, 'converted.wav')
  try {
    const bin = ffmpegPath || 'ffmpeg'
    await execFileAsync(bin, ['-y', '-i', absPath, '-ar', '44100', '-ac', '1', '-c:a', 'pcm_s16le', outWav], {
      timeout: 30_000,
    })
    return await fsp.readFile(outWav)
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
  }
}

/**
 * 将本地 `/static/...`、磁盘路径或协议 URI 解析为火山方舟 SeedAudio 1.5 可接受的输入地址：
 * - audio: HTTP(S) / data:audio/<wav|mp3> / speaker://<SPEAKER_ID>（分轨禁用）/ file://<FILE_ID>
 * - image: HTTP(S) / data:image/<fmt>
 * - video: 仅支持 HTTP(S) / tos://<bucket>/<key>（不支持 data:video Base64）
 * - subtitle: 仅支持 HTTP(S) / tos://<bucket>/<key>
 */
export async function resolveArkMediaInputUrl(
  rawUrl: string,
  kind: 'audio' | 'video' | 'image' | 'subtitle',
  options?: { audioRole?: 'reference_audio' | 'separate_audio' },
): Promise<string> {
  const trimmed = String(rawUrl || '').trim()
  if (!trimmed) throw new Error('空的参考媒体路径')

  if (/^https?:\/\//i.test(trimmed)) return trimmed

  if (kind === 'audio') {
    if (/^data:/i.test(trimmed)) return trimmed
    if (/^speaker:\/\//i.test(trimmed)) {
      if (options?.audioRole === 'separate_audio') {
        throw new Error('音频分轨任务不支持传入音色 ID (speaker://)')
      }
      return trimmed
    }
    if (/^file:\/\//i.test(trimmed)) return trimmed
  } else if (kind === 'video') {
    if (/^tos:\/\//i.test(trimmed)) return trimmed
    if (/^data:/i.test(trimmed)) {
      throw new Error('火山方舟 SeedAudio 1.5 的 video_url 不支持 Base64 data URL，请提供公网 HTTP(S) URL 或 TOS URI')
    }
  } else if (kind === 'image') {
    if (/^data:/i.test(trimmed)) return trimmed
  } else if (kind === 'subtitle') {
    if (/^tos:\/\//i.test(trimmed)) return trimmed
  }

  const label = kind === 'video' ? '视频' : kind === 'image' ? '图片' : kind === 'subtitle' ? '字幕' : '音频'
  const local = resolveLocalFileFromStaticOrPath(trimmed)
  if (!local) {
    throw new Error(`参考${label}文件不存在: ${trimmed}`)
  }

  const publicBase = (process.env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '')
  if (local.relStatic && /^https?:\/\//i.test(publicBase)) {
    return signPublicStaticUrl(`${publicBase}/${local.relStatic.replace(/^\/+/, '')}`)
  }
  if (local.relStatic && isMediaRelayReady()) {
    return uploadLocalMediaToRelay(local.relStatic)
  }

  if (kind === 'video') {
    throw new Error(
      `参考视频为本地路径 ${trimmed}，火山方舟 SeedAudio 1.5 的 video_url 仅支持公网 HTTP(S) URL 或 TOS URI（不支持 Base64 内联）。请前往「设置 → 存储位置」启用云存储临时中转（R2/OSS/COS/S3），或配置 PUBLIC_BASE_URL。`,
    )
  }
  if (kind === 'subtitle') {
    throw new Error(
      `外部字幕为本地路径 ${trimmed}，火山方舟 SeedAudio 1.5 的 custom_subtitle.url 仅支持公网 HTTP(S) URL 或 TOS URI。请前往「设置 → 存储位置」启用云存储临时中转（R2/OSS/COS/S3），或配置 PUBLIC_BASE_URL。`,
    )
  }

  const stat = await fsp.stat(local.absPath)
  if (kind === 'image') {
    if (stat.size > MAX_INLINE_REF_IMAGE_BYTES) {
      throw new Error(
        `本地参考图片超过 10MB (${(stat.size / 1024 / 1024).toFixed(1)}MB)，请配置 PUBLIC_BASE_URL 或云存储中转`,
      )
    }
    const bytes = await fsp.readFile(local.absPath)
    const fmt = guessImageFormat(local.absPath)
    return `data:image/${fmt};base64,${bytes.toString('base64')}`
  }

  const maxAudioBytes = options?.audioRole === 'separate_audio'
    ? MAX_INLINE_SEPARATE_AUDIO_BYTES
    : MAX_INLINE_REF_AUDIO_BYTES
  const maxMb = Math.round(maxAudioBytes / (1024 * 1024))
  if (stat.size > maxAudioBytes) {
    throw new Error(
      `本地参考音频超过 ${maxMb}MB (${(stat.size / 1024 / 1024).toFixed(1)}MB)，请配置 PUBLIC_BASE_URL 或云存储中转`,
    )
  }

  const ext = path.extname(local.absPath).toLowerCase()
  if (ext === '.wav') {
    const bytes = await fsp.readFile(local.absPath)
    return `data:audio/wav;base64,${bytes.toString('base64')}`
  }
  if (ext === '.mp3') {
    const bytes = await fsp.readFile(local.absPath)
    return `data:audio/mp3;base64,${bytes.toString('base64')}`
  }

  // 文档要求参考音频格式为 wav 或 mp3；其他格式（如 m4a/aac/ogg）自动转码为 wav 再内联
  const wavBytes = await transcodeLocalAudioToWavBuffer(local.absPath)
  if (wavBytes.length > maxAudioBytes) {
    throw new Error(
      `转码后的本地参考音频超过 ${maxMb}MB (${(wavBytes.length / 1024 / 1024).toFixed(1)}MB)，请配置 PUBLIC_BASE_URL 或云存储中转`,
    )
  }
  return `data:audio/wav;base64,${wavBytes.toString('base64')}`
}

/**
 * 组装火山方舟 SeedAudio 1.5 四类互斥任务的 content 数组：
 * - 视频翻配：1 条 dubbing_video（不含 text/image/audio）
 * - 音频分轨：1 条 text + 1 条 separate_audio
 * - 文生音频 / 多模态参考生音频：1 条 text + (≤1 reference_video + ≤6 reference_audio) 或 (≤1 reference_image)
 */
export function buildVolcengineArkAudioContent(params: {
  prompt?: string
  resolvedVideoUrls?: string[]
  resolvedAudioUrls?: string[]
  resolvedImageUrls?: string[]
  resolvedSeparateAudioUrl?: string
  resolvedDubbingVideoUrl?: string
}): ArkAudioContentItem[] {
  const promptText = String(params.prompt || '').trim()
  const videos = (params.resolvedVideoUrls || []).map(u => String(u || '').trim()).filter(Boolean).slice(0, SEED_AUDIO_MAX_REF_VIDEOS)
  const audios = (params.resolvedAudioUrls || []).map(u => String(u || '').trim()).filter(Boolean).slice(0, SEED_AUDIO_MAX_REF_AUDIOS)
  const images = (params.resolvedImageUrls || []).map(u => String(u || '').trim()).filter(Boolean).slice(0, SEED_AUDIO_MAX_REF_IMAGES)
  const separateAudio = String(params.resolvedSeparateAudioUrl || '').trim()
  const dubbingVideo = String(params.resolvedDubbingVideoUrl || '').trim()

  if (dubbingVideo) {
    if (separateAudio || videos.length > 0 || audios.length > 0 || images.length > 0 || promptText) {
      throw new Error('SeedAudio 1.5 视频翻配任务与其他任务互斥，不能传入文本、图片或音频')
    }
    return [{ type: 'video_url', video_url: { url: dubbingVideo }, role: 'dubbing_video' }]
  }

  if (separateAudio) {
    if (videos.length > 0 || audios.length > 0 || images.length > 0) {
      throw new Error('SeedAudio 1.5 音频分轨任务与其他任务互斥，不能同时传入参考图片、视频或音色音频')
    }
    if (!promptText) {
      throw new Error('SeedAudio 1.5 音频分轨任务必须提供文本分轨指令（prompt）')
    }
    return [
      { type: 'text', text: promptText.slice(0, SEED_AUDIO_MAX_PROMPT_CHARS) },
      { type: 'audio_url', audio_url: { url: separateAudio }, role: 'separate_audio' },
    ]
  }

  if (!promptText) {
    throw new Error('SeedAudio 1.5 文生音频与多模态参考生音频任务必须提供文本提示词（prompt）')
  }
  if (images.length > 0 && (videos.length > 0 || audios.length > 0)) {
    throw new Error('SeedAudio 1.5 多模态参考生音频不支持将参考图片与参考音频或参考视频同时传入')
  }

  const content: ArkAudioContentItem[] = [
    { type: 'text', text: promptText.slice(0, SEED_AUDIO_MAX_PROMPT_CHARS) },
  ]
  for (const url of videos) {
    content.push({ type: 'video_url', video_url: { url }, role: 'reference_video' })
  }
  for (const url of audios) {
    content.push({ type: 'audio_url', audio_url: { url }, role: 'reference_audio' })
  }
  for (const url of images) {
    content.push({ type: 'image_url', image_url: { url }, role: 'reference_image' })
  }
  return content
}

export function extractStemsFromArkPayload(payload: any): VolcengineArkAudioStem[] {
  if (!payload || typeof payload !== 'object') return []
  const content = payload.content && typeof payload.content === 'object' ? payload.content : payload.data
  const rawList = Array.isArray(content?.audios)
    ? content.audios
    : Array.isArray(payload.audios)
      ? payload.audios
      : Array.isArray(content?.stems)
        ? content.stems
        : Array.isArray(payload.stems)
          ? payload.stems
          : []
  return rawList
    .filter((s: any) => s && typeof s.url === 'string' && /^https?:\/\//i.test(s.url.trim()))
    .map((s: any) => ({
      type: String(s.type || s.track_type || 'audio').toLowerCase(),
      url: s.url.trim(),
      ...(typeof s.description === 'string' && s.description.trim() ? { description: s.description.trim() } : {}),
    }))
}

export function extractAudioUrlFromPayload(payload: any, preferStem?: ArkAudioPreferStem): string | null {
  if (!payload || typeof payload !== 'object') return null

  const content = payload.content && typeof payload.content === 'object' ? payload.content : payload.data
  const stems = extractStemsFromArkPayload(payload)
  if (stems.length > 0) {
    if (preferStem) {
      const pref = preferStem.toLowerCase()
      if (pref === 'dialogue' || pref === 'vocals' || pref === 'speaker') {
        const exact = stems.find(s => s.type === 'speaker' || s.type === 'dialogue' || s.type === 'vocals')
        if (exact?.url) return exact.url
        const descMatch = stems.find(s =>
          s.type === 'composite'
          && s.description
          && /人声|说话|口白|旁白|对白|speaker|vocal|dialogue/i.test(s.description),
        )
        if (descMatch?.url) return descMatch.url
        const nonMusicTyped = stems.find(s =>
          s.type !== 'audio'
          && s.type !== 'unknown'
          && !/^(bgm|music|instrumental)$/i.test(s.type),
        )
        if (nonMusicTyped?.url) return nonMusicTyped.url
      } else if (pref === 'music' || pref === 'bgm') {
        const exact = stems.find(s => s.type === 'bgm' || s.type === 'music')
        if (exact?.url) return exact.url
        const descMatch = stems.find(s => s.description && /音乐|配乐|bgm|music/i.test(s.description))
        if (descMatch?.url) return descMatch.url
      } else if (pref === 'sfx') {
        const exact = stems.find(s => s.type === 'sfx')
        if (exact?.url) return exact.url
        const descMatch = stems.find(s => s.description && /音效|环境|sfx|foley/i.test(s.description))
        if (descMatch?.url) return descMatch.url
      } else if (pref === 'composite') {
        const exact = stems.find(s => s.type === 'composite')
        if (exact?.url) return exact.url
      }
    }
    return stems[0].url
  }

  const candidates = [
    content?.audio_url,
    content?.url,
    payload.audio_url,
    payload.data?.audio_url,
  ]
  for (const c of candidates) {
    if (typeof c === 'string' && /^https?:\/\//i.test(c.trim())) {
      return c.trim()
    }
  }
  return null
}

function extractSubtitlesList(raw: any): VolcengineArkAudioSubtitle[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const items = raw
    .filter((s: any) => s && typeof s.url === 'string' && /^https?:\/\//i.test(s.url.trim()))
    .map((s: any) => ({
      format: String(s.format || 'srt').toLowerCase(),
      url: s.url.trim(),
    }))
  return items.length ? items : undefined
}

function extractBase64AudioFromPayload(payload: any): Buffer | null {
  const b64 = payload?.content?.audio_base64 || payload?.audio_base64 || payload?.data?.audio_base64
  if (typeof b64 === 'string' && b64.length > 100) {
    return Buffer.from(b64, 'base64')
  }
  const hex = payload?.data?.audio || payload?.content?.audio
  if (typeof hex === 'string' && /^[0-9a-fA-F]+$/.test(hex) && hex.length > 200) {
    return Buffer.from(hex, 'hex')
  }
  return null
}

function guessAudioExt(url: string, contentType: string, fallback: 'mp3' | 'wav'): 'mp3' | 'wav' {
  if (/\.wav(\?|$)/i.test(url) || /audio\/wav|audio\/x-wav/i.test(contentType)) return 'wav'
  if (/\.mp3(\?|$)/i.test(url) || /audio\/mpeg|audio\/mp3/i.test(contentType)) return 'mp3'
  return fallback
}

function clampInt(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(n)))
}

function extractVideoUrlFromPayload(payload: any): string | undefined {
  const candidates = [
    payload?.content?.video_url,
    payload?.video_url,
    payload?.data?.video_url,
  ]
  for (const c of candidates) {
    const raw = typeof c === 'string' ? c : (c && typeof c === 'object' ? c.url : '')
    if (typeof raw === 'string' && /^https?:\/\//i.test(raw.trim())) {
      return raw.trim()
    }
  }
  return undefined
}

function buildAudioConfigBody(
  audioConfig: ArkAudioConfig | undefined,
  outputFormat: ArkAudioOutputFormat,
  taskMode: ArkAudioTaskMode,
  includesVideoOutput = false,
): Record<string, number> | undefined {
  if (!audioConfig) return undefined
  const out: Record<string, number> = {}
  if (audioConfig.sample_rate !== undefined && Number.isFinite(audioConfig.sample_rate)) {
    const sr = Math.round(audioConfig.sample_rate)
    if (outputFormat === 'ogg_opus') {
      out.sample_rate = 48000
    } else if (VALID_SAMPLE_RATES.has(sr)) {
      out.sample_rate = sr
    }
  }
  // 官方文档：视频翻配与音频分轨不支持 loudness_rate / pitch_rate / speech_rate；
  // 输出成品视频（include 含 video_url）时亦严禁传入 speech_rate，否则仅音频变速会导致音画不同步。
  if (taskMode !== 'audio_separation' && taskMode !== 'video_dubbing') {
    if (!includesVideoOutput && audioConfig.speech_rate !== undefined && Number.isFinite(audioConfig.speech_rate)) {
      out.speech_rate = clampInt(audioConfig.speech_rate, -50, 100)
    }
    if (audioConfig.loudness_rate !== undefined && Number.isFinite(audioConfig.loudness_rate)) {
      out.loudness_rate = clampInt(audioConfig.loudness_rate, -50, 100)
    }
    if (audioConfig.pitch_rate !== undefined && Number.isFinite(audioConfig.pitch_rate)) {
      out.pitch_rate = clampInt(audioConfig.pitch_rate, -12, 12)
    }
  }
  return Object.keys(out).length ? out : undefined
}

function filterIncludeItems(
  include: ArkAudioIncludeItem[] | undefined,
  taskMode: ArkAudioTaskMode,
  hasReferenceVideo: boolean,
): ArkAudioIncludeItem[] | undefined {
  if (!Array.isArray(include) || include.length === 0) return undefined
  if (taskMode === 'audio_separation') return undefined
  const allowed = include.filter((item) => {
    if (item === 'video_url') {
      return taskMode === 'video_dubbing' || (taskMode === 'multimodal_to_audio' && hasReferenceVideo)
    }
    if (item === 'subtitles_source.srt' || item === 'subtitles_source.jsonl') {
      return taskMode === 'video_dubbing'
    }
    return item === 'subtitles.srt' || item === 'subtitles.jsonl'
  })
  return allowed.length ? Array.from(new Set(allowed)) : undefined
}

export async function runVolcengineArkAudioTask(
  config: AIConfig,
  params: VolcengineArkAudioParams,
): Promise<VolcengineArkAudioResult> {
  const model = (config.model || DEFAULT_VOLCENGINE_AUDIO_MODEL).trim()
  const outputFormat: ArkAudioOutputFormat = params.outputFormat || 'mp3'
  const fallbackExt: 'mp3' | 'wav' = outputFormat === 'wav' ? 'wav' : 'mp3'
  const isOpenAIRelay = (config.provider || '').toLowerCase() === 'openai'
  const cleanBaseUrl = String(config.baseUrl || (isOpenAIRelay ? 'https://tokensatu.cn' : 'https://ark.cn-beijing.volces.com')).trim()
  const submitUrl = isOpenAIRelay
    ? joinProviderUrl(cleanBaseUrl, '/v1', '/audio/speech')
    : joinProviderUrl(cleanBaseUrl, '/api/v3', '/contents/generations')
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${String(config.apiKey || '').trim()}`,
  }

  const rawDubbingVideo = String(params.dubbingVideoUrl || '').trim()
  const rawSeparateAudio = String(params.separateAudioUrl || '').trim()
  const rawVideos = (params.referenceVideoUrls || []).filter(Boolean).slice(0, SEED_AUDIO_MAX_REF_VIDEOS)
  const rawAudios = (params.referenceAudioUrls || []).filter(Boolean).slice(0, SEED_AUDIO_MAX_REF_AUDIOS)
  const rawImages = (params.referenceImageUrls || []).filter(Boolean).slice(0, SEED_AUDIO_MAX_REF_IMAGES)

  const taskMode: ArkAudioTaskMode = rawDubbingVideo
    ? 'video_dubbing'
    : rawSeparateAudio
      ? 'audio_separation'
      : (rawVideos.length || rawAudios.length || rawImages.length)
        ? 'multimodal_to_audio'
        : 'text_to_audio'

  if (params.dubbingConfig && taskMode !== 'video_dubbing') {
    throw new Error('dubbing_config 仅适用于视频翻配任务（dubbingVideoUrl），其他任务传入会报错')
  }
  if (taskMode === 'video_dubbing') {
    if (!params.dubbingConfig?.target_language) {
      throw new Error('视频翻配任务必须提供 dubbingConfig.target_language')
    }
    if (params.dubbingConfig.custom_subtitle && params.dubbingConfig.glossaries?.length) {
      throw new Error('dubbing_config.custom_subtitle 与 glossaries 互斥，不能同时传入')
    }
  }

  const resolvedDubbingVideoUrl = rawDubbingVideo
    ? await resolveArkMediaInputUrl(rawDubbingVideo, 'video')
    : undefined
  const resolvedSeparateAudioUrl = rawSeparateAudio
    ? await resolveArkMediaInputUrl(rawSeparateAudio, 'audio', { audioRole: 'separate_audio' })
    : undefined
  const resolvedVideoUrls = await Promise.all(rawVideos.map(u => resolveArkMediaInputUrl(u, 'video')))
  const resolvedAudioUrls = await Promise.all(
    rawAudios.map(u => resolveArkMediaInputUrl(u, 'audio', { audioRole: 'reference_audio' })),
  )
  const resolvedImageUrls = await Promise.all(rawImages.map(u => resolveArkMediaInputUrl(u, 'image')))

  const content = buildVolcengineArkAudioContent({
    prompt: params.prompt,
    resolvedVideoUrls,
    resolvedAudioUrls,
    resolvedImageUrls,
    resolvedSeparateAudioUrl,
    resolvedDubbingVideoUrl,
  })

  const body: Record<string, any> = {
    model,
    content,
    output_format: outputFormat,
  }

  const filteredInclude = filterIncludeItems(params.include, taskMode, resolvedVideoUrls.length > 0)
  const includesVideoOutput = Boolean(filteredInclude?.includes('video_url'))
  const audioConfigBody = buildAudioConfigBody(params.audioConfig, outputFormat, taskMode, includesVideoOutput)
  if (audioConfigBody) {
    body.audio_config = audioConfigBody
  }

  if (taskMode === 'video_dubbing' && params.dubbingConfig) {
    const dubbingBody: Record<string, any> = {
      target_language: params.dubbingConfig.target_language,
    }
    if (params.dubbingConfig.dialogue_enhancement) {
      dubbingBody.dialogue_enhancement = params.dubbingConfig.dialogue_enhancement
    }
    if (params.dubbingConfig.custom_subtitle) {
      const subUrl = await resolveArkMediaInputUrl(params.dubbingConfig.custom_subtitle.url, 'subtitle')
      dubbingBody.custom_subtitle = {
        format: params.dubbingConfig.custom_subtitle.format || 'srt',
        url: subUrl,
      }
    }
    if (params.dubbingConfig.glossaries?.length) {
      dubbingBody.glossaries = params.dubbingConfig.glossaries
    }
    body.dubbing_config = dubbingBody
  }

  if (filteredInclude) {
    body.include = filteredInclude
  }

  if (typeof params.watermark === 'boolean') {
    body.watermark = params.watermark
  }

  let requestBody: Record<string, any> = body
  if (isOpenAIRelay) {
    const relayFormat: 'mp3' | 'wav' | 'pcm' = outputFormat === 'wav' ? 'wav' : outputFormat === 'pcm' ? 'pcm' : 'mp3'
    const fallbackPlainInput = String(params.prompt || '')
      .replace(/[（(]\s*@音频\d+\s*[）)]/g, '')
      .replace(/@音频\d+/g, '')
      .trim()
      .slice(0, SEED_AUDIO_MAX_PROMPT_CHARS) || 'seed-audio'
    const speechRateVal = audioConfigBody?.speech_rate
    const relaySpeed = typeof speechRateVal === 'number' && Number.isFinite(speechRateVal)
      ? Math.max(0.5, Math.min(2.0, Math.round((1 + speechRateVal / 100) * 100) / 100))
      : undefined
    const { model: _omitModel, ...arkMetadata } = body
    // 通过 metadata 全量透传火山官方请求体（content / output_format / audio_config / include / dubbing_config）；
    // 顶层同时保留非空 input 以兼容尚未升级 metadata 透传的旧网关，并绕过 doubao-seed-audio.js:85 未传 input 时的 extraBody 报错。
    requestBody = {
      model,
      input: fallbackPlainInput,
      response_format: relayFormat,
      ...(relaySpeed !== undefined ? { speed: relaySpeed } : {}),
      metadata: arkMetadata,
    }
  }

  logTaskProgress('VolcengineAudio', isOpenAIRelay ? 'submit-openai-metadata-relay' : 'submit', {
    model,
    taskMode,
    preferStem: params.preferStem,
    outputFormat,
    refVideos: resolvedVideoUrls.length,
    refAudios: resolvedAudioUrls.length,
    refImages: resolvedImageUrls.length,
  })

  const resp = await fetch(submitUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify(requestBody),
    signal: AbortSignal.timeout(params.timeoutMs || 180_000),
  })
  const respContentType = resp.headers.get('content-type') || ''
  const rawBytes = Buffer.from(await resp.arrayBuffer())

  // 兼容尚未升级 JSON 透传、直接返回二进制 audio/* 的旧中转站
  if (resp.ok && isOpenAIRelay && /^audio\//i.test(respContentType) && rawBytes[0] !== 0x7b) {
    if (rawBytes.length <= 1024) {
      throw new Error('中转站返回的 SeedAudio 音频文件为空或过小')
    }
    return {
      buffer: rawBytes,
      ext: guessAudioExt('', respContentType, fallbackExt),
      rawOutputFormat: outputFormat,
      model,
      viaRelaySpeechEndpoint: true,
    }
  }

  const respText = rawBytes.toString('utf8')
  let respJson: any = null
  try { respJson = JSON.parse(respText) } catch {}

  if (!resp.ok) {
    const errCode = String(respJson?.error?.code || '').trim()
    let errMsg = String(respJson?.error?.message || respText.slice(0, 300)).trim()
    if (!respJson && /<html[\s>]/i.test(respText)) {
      const titleHit = /<title>([^<]+)<\/title>/i.exec(respText)?.[1]?.trim()
      errMsg = resp.status === 504
        ? `上游网关同步等待超时 (${titleHit || '504 Gateway Time-out'})`
        : (titleHit || `HTTP ${resp.status} 上游网关异常`)
    }
    if (resp.status === 404 && /ModelNotOpen/i.test(`${errCode} ${errMsg}`)) {
      throw new VolcengineModelNotOpenError(model, errMsg)
    }
    const err = new Error(`火山方舟音频生成失败 (${resp.status}${errCode ? ` ${errCode}` : ''}): ${errMsg}`) as Error & {
      errorCode?: string
      requiresUserDecision?: boolean
    }
    if (/copyright|intellectual[\s_-]*property|版权|著作权|侵权|音乐版权|音源版权/i.test(`${errCode} ${errMsg}`)) {
      err.errorCode = 'COPYRIGHT_RESTRICTED'
      err.requiresUserDecision = true
    }
    throw err
  }

  if (respJson?.error && (respJson.error.code || respJson.error.message)) {
    const errCode = String(respJson.error.code || '').trim()
    const errMsg = String(respJson.error.message || '未知错误').trim()
    if (/ModelNotOpen/i.test(`${errCode} ${errMsg}`)) {
      throw new VolcengineModelNotOpenError(model, errMsg)
    }
    const err = new Error(`火山方舟音频生成错误 (${errCode || 'Error'}): ${errMsg}`) as Error & {
      errorCode?: string
      requiresUserDecision?: boolean
    }
    if (/copyright|intellectual[\s_-]*property|版权|著作权|侵权|音乐版权|音源版权/i.test(`${errCode} ${errMsg}`)) {
      err.errorCode = 'COPYRIGHT_RESTRICTED'
      err.requiresUserDecision = true
    }
    throw err
  }

  const stems = extractStemsFromArkPayload(respJson)
  const videoUrl = extractVideoUrlFromPayload(respJson)
  const subtitles = extractSubtitlesList(respJson?.content?.subtitles)
  const sourceSubtitles = extractSubtitlesList(respJson?.content?.subtitles_source)
  const usage = respJson?.usage && typeof respJson.usage === 'object'
    ? {
        ...(typeof respJson.usage.duration_ms === 'number' ? { duration_ms: respJson.usage.duration_ms } : {}),
        ...(typeof respJson.usage.final_duration_ms === 'number' ? { final_duration_ms: respJson.usage.final_duration_ms } : {}),
      }
    : undefined
  const resolvedModel = String(respJson?.model || model).trim() || model
  const rawOutputFormat = (respJson?.output_format || outputFormat) as ArkAudioOutputFormat
  const requestId = typeof respJson?.id === 'string' && respJson.id.trim() ? respJson.id.trim() : undefined

  const directBuf = extractBase64AudioFromPayload(respJson)
  if (directBuf && directBuf.length > 1024) {
    return {
      buffer: directBuf,
      ext: fallbackExt,
      rawOutputFormat,
      upstreamTaskId: requestId,
      model: resolvedModel,
      ...(stems.length ? { stems } : {}),
      ...(videoUrl ? { videoUrl } : {}),
      ...(subtitles ? { subtitles } : {}),
      ...(sourceSubtitles ? { sourceSubtitles } : {}),
      ...(usage ? { usage } : {}),
    }
  }

  const audioUrl = extractAudioUrlFromPayload(respJson, params.preferStem)
  if (!audioUrl) {
    throw new Error(`火山方舟音频响应缺少有效音频地址: ${respText.slice(0, 240)}`)
  }

  const dl = await fetch(audioUrl, { signal: AbortSignal.timeout(60_000) })
  if (!dl.ok) throw new Error(`下载火山方舟音频产物失败 (${dl.status})`)
  const buf = Buffer.from(await dl.arrayBuffer())
  if (buf.length <= 1024) throw new Error('火山方舟返回的音频文件为空或过小')

  return {
    buffer: buf,
    ext: guessAudioExt(audioUrl, dl.headers.get('content-type') || '', fallbackExt),
    rawOutputFormat,
    upstreamTaskId: requestId,
    model: resolvedModel,
    ...(stems.length ? { stems } : {}),
    ...(videoUrl ? { videoUrl } : {}),
    ...(subtitles ? { subtitles } : {}),
    ...(sourceSubtitles ? { sourceSubtitles } : {}),
    ...(usage ? { usage } : {}),
  }
}
