/**
 * 阿里云百炼万相 Wan 3.0 视频生成 Adapter。
 *
 * 官方协议：
 * - POST /api/v1/services/aigc/video-generation/video-synthesis
 * - GET  /api/v1/tasks/{task_id}
 * - 支持 wan3.0-video-prime / wan3.0-video / happywan-prime 等 Wan 3.0 系列模型
 * - 请求体为 { model, input: { prompt, media }, parameters }
 * - 异步响应为 { output: { task_id, task_status }, request_id }
 */
import type {
  AIConfig,
  ProviderRequest,
  VideoGenerationRecord,
  VideoGenResponse,
  VideoPollResponse,
  VideoProviderAdapter,
} from './types'
import { joinProviderUrl } from './url'

const SUPPORTED_MODELS = new Set(['wan3.0-video-prime', 'wan3.0-video', 'happywan-prime', 'happywan'])

export function isHappyWanModel(model: string): boolean {
  return /^happywan(?:-[\w.]+)?$/i.test(String(model || '').trim())
}

function isSupportedWan3Model(model: string): boolean {
  return SUPPORTED_MODELS.has(model) || /^(?:wan3\.0-video|happywan)(?:-[\w.]+)?$/i.test(model)
}
const DEFAULT_MODEL = 'wan3.0-video'
const PROMPT_MAX_CHARS = 20_000
const MAX_SEED = 2_147_483_647
const WAN3_REF_LIMITS = { images: 10, videos: 5, audios: 5, total: 20 } as const
const HAPPYWAN_REF_LIMITS = { images: 50, videos: 10, audios: 10, total: 70 } as const
const WAN3_VALID_RATIOS = new Set(['adaptive', '16:9', '4:3', '1:1', '3:4', '9:16'])
const HAPPYWAN_VALID_RATIOS = new Set(['adaptive', '21:9', '16:9', '4:3', '1:1', '3:4', '9:16'])
const VALID_RESOLUTIONS = new Set(['480P', '720P', '1080P'])
const VALID_HAPPYWAN_TASK_TYPES = new Set(['auto', 'reference', 'edit', 'extend'])

type WanMediaType =
  | 'first_frame'
  | 'last_frame'
  | 'reference_image'
  | 'reference_video'
  | 'reference_audio'
  | 'file'
  | 'link'

interface WanMedia {
  type: WanMediaType
  url: string
}

function parseUrlArray(raw?: string | null): string[] {
  if (!raw) return []
  try {
    const value = JSON.parse(raw)
    if (!Array.isArray(value)) return []
    return value
      .filter((url): url is string => typeof url === 'string')
      .map(url => url.trim())
      .filter(Boolean)
  } catch {
    return []
  }
}

function cleanUrl(value?: string | null): string {
  return String(value || '').trim()
}

function validateMediaUrl(type: WanMediaType, url: string) {
  const isWebUrl = /^https?:\/\//i.test(url)
  const isOssUrl = /^oss:\/\//i.test(url)
  const isImageData = /^data:image\/(?:jpeg|jpg|png|bmp|webp);base64,/i.test(url)
  if (type === 'first_frame' || type === 'last_frame' || type === 'reference_image') {
    if (isWebUrl || isOssUrl || isImageData) return
    throw new Error(`Wan 3.0 ${type} 需要 HTTP(S)/OSS 图片 URL 或官方支持的图片 Base64`)
  }
  if (type === 'link') {
    if (isWebUrl) return
    throw new Error('Wan 3.0 link 仅支持无需登录的 HTTP(S) 公开网页')
  }
  if (isWebUrl || isOssUrl) return
  throw new Error(`Wan 3.0 ${type} 仅支持 HTTP(S) 或 OSS URL`)
}

function booleanValue(value: number | boolean | null | undefined, fallback: boolean): boolean {
  if (value === null || value === undefined) return fallback
  return value !== false && value !== 0
}

function errorMessage(result: any, fallback: string): string {
  const output = result?.output && typeof result.output === 'object' ? result.output : {}
  const code = output.code || result?.code
  const message = output.message || result?.message || fallback
  const requestId = result?.request_id
  return `${code ? `[${code}] ` : ''}${message}${requestId ? ` (request_id: ${requestId})` : ''}`
}

export class AliyunWanVideoAdapter implements VideoProviderAdapter {
  provider = 'aliyun'

  buildGenerateRequest(config: AIConfig, record: VideoGenerationRecord): ProviderRequest {
    const model = cleanUrl(record.model || config.model || DEFAULT_MODEL)
    if (!isSupportedWan3Model(model)) {
      throw new Error(`Wan 3.0 仅支持 wan3.0-video / wan3.0-video-prime / happywan* 系列模型，当前: ${model}`)
    }
    const happyWan = isHappyWanModel(model)
    const rawMode = cleanUrl(record.referenceMode).toLowerCase()
    const happyWanTaskType = happyWan && VALID_HAPPYWAN_TASK_TYPES.has(rawMode) ? rawMode : null

    // 官方对超过 20000 字符的部分自动截断；同时将项目内部 @图片N/@ImageN / 参考视频N/@VideoN / 音色参考音频N 标记转为官方的 图N / 视频N / 音频N 引用。
    const prompt = cleanUrl(record.prompt)
      .replace(/@(?:图片|Image|图)(\d+)/gi, '图$1')
      .replace(/(?:参考视频|@(?:Video|视频))(\d+)/gi, '视频$1')
      .replace(/音色参考音频(\d+)/g, '音频$1')
      .slice(0, PROMPT_MAX_CHARS)

    const refImages = parseUrlArray(record.referenceImageUrls)
    const refVideos = parseUrlArray(record.referenceVideoUrls)
    const refAudios = parseUrlArray(record.referenceAudioUrls)
    const firstFrame = cleanUrl(record.firstFrameUrl)
    const lastFrame = cleanUrl(record.lastFrameUrl)
    const singleImage = cleanUrl(record.imageUrl)
    if (!firstFrame && singleImage && !refImages.includes(singleImage)) {
      refImages.push(singleImage)
    }
    const file = cleanUrl(record.referenceFileUrl)
    const link = cleanUrl(record.referenceLinkUrl)

    this.validateMedia({ refImages, refVideos, refAudios, firstFrame, lastFrame, file, link }, happyWan, happyWanTaskType)

    const media: WanMedia[] = []
    if (firstFrame) media.push({ type: 'first_frame', url: firstFrame })
    if (lastFrame) media.push({ type: 'last_frame', url: lastFrame })
    for (const url of refImages) media.push({ type: 'reference_image', url })
    for (const url of refVideos) media.push({ type: 'reference_video', url })
    for (const url of refAudios) media.push({ type: 'reference_audio', url })
    if (file) media.push({ type: 'file', url: file })
    if (link) media.push({ type: 'link', url: link })
    for (const item of media) validateMediaUrl(item.type, item.url)

    if (!prompt && media.length === 0) {
      throw new Error('Wan 3.0 的 input.prompt 和 input.media 至少需要提供一项')
    }

    const input: { prompt?: string; media?: WanMedia[] } = {}
    if (prompt) input.prompt = prompt
    if (media.length) input.media = media

    const isEditMode = happyWanTaskType === 'edit'
    const isExtendMode = happyWanTaskType === 'extend'
    const ratio = (isEditMode || isExtendMode)
      ? 'adaptive'
      : this.normalizeRatio(record.aspectRatio, happyWan)
    const duration = isEditMode
      ? -1
      : this.normalizeDuration(record.duration, happyWan)

    const parameters: Record<string, string | number | boolean> = {
      resolution: this.normalizeResolution(record.resolution),
      ratio,
      duration,
      audio: booleanValue(record.generateAudio, true),
      watermark: booleanValue(record.watermark, false),
    }

    if (happyWan) {
      if (isEditMode || isExtendMode) {
        parameters.reference_task_type = happyWanTaskType!
      } else if (happyWanTaskType === 'reference' && (refImages.length || refVideos.length || refAudios.length)) {
        parameters.reference_task_type = 'reference'
      }
    } else {
      parameters.prompt_extend = booleanValue(record.promptExtend, true)
    }

    if (record.seed !== null && record.seed !== undefined) {
      const seed = Number(record.seed)
      if (!Number.isInteger(seed) || (seed !== -1 && (seed < 0 || seed > MAX_SEED))) {
        throw new Error(`Wan 3.0 seed 必须为 -1 或 0~${MAX_SEED} 的整数`)
      }
      parameters.seed = seed
    }

    return {
      url: joinProviderUrl(config.baseUrl, '/api/v1', '/services/aigc/video-generation/video-synthesis'),
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${config.apiKey}`,
        'X-DashScope-Async': 'enable',
      },
      body: { model, input, parameters },
    }
  }

  parseGenerateResponse(result: any): VideoGenResponse {
    const taskId = result?.output?.task_id
    if (taskId) return { isAsync: true, taskId: String(taskId) }
    throw new Error(errorMessage(result, 'Wan 3.0 响应中缺少 output.task_id'))
  }

  buildPollRequest(config: AIConfig, taskId: string): ProviderRequest {
    return {
      url: joinProviderUrl(config.baseUrl, '/api/v1', `/tasks/${encodeURIComponent(taskId)}`),
      method: 'GET',
      headers: { 'Authorization': `Bearer ${config.apiKey}` },
      body: undefined,
    }
  }

  parsePollResponse(result: any): VideoPollResponse {
    const output = result?.output && typeof result.output === 'object' ? result.output : {}
    switch (output.task_status) {
      case 'PENDING':
        return { status: 'pending' }
      case 'RUNNING':
        return { status: 'processing' }
      case 'SUCCEEDED':
        if (!output.video_url) {
          return { status: 'failed', error: errorMessage(result, 'Wan 3.0 任务成功但响应中缺少 output.video_url') }
        }
        {
          const duration = Number(result?.usage?.output_video_duration ?? result?.usage?.duration)
          return {
            status: 'completed',
            videoUrl: output.video_url,
            ...(Number.isFinite(duration) ? { duration } : {}),
          }
        }
      case 'FAILED':
        return { status: 'failed', error: errorMessage(result, 'Wan 3.0 视频生成失败') }
      case 'CANCELED':
        return { status: 'failed', error: errorMessage(result, 'Wan 3.0 任务已取消') }
      case 'UNKNOWN':
        return { status: 'failed', error: errorMessage(result, 'Wan 3.0 任务不存在或已超过 24 小时查询有效期') }
      default:
        if (result?.code || result?.message || output.code || output.message) {
          return { status: 'failed', error: errorMessage(result, 'Wan 3.0 任务查询失败') }
        }
        return { status: 'processing' }
    }
  }

  extractVideoUrl(result: any): string | null {
    return result?.output?.video_url || null
  }

  private validateMedia(
    input: {
      refImages: string[]
      refVideos: string[]
      refAudios: string[]
      firstFrame: string
      lastFrame: string
      file: string
      link: string
    },
    happyWan: boolean,
    happyWanTaskType: string | null,
  ) {
    const { refImages, refVideos, refAudios, firstFrame, lastFrame, file, link } = input
    const limits = happyWan ? HAPPYWAN_REF_LIMITS : WAN3_REF_LIMITS
    const label = happyWan ? 'HappyWan' : 'Wan 3.0'
    if (refImages.length > limits.images || refVideos.length > limits.videos || refAudios.length > limits.audios) {
      throw new Error(`${label} 参考素材超限：图片≤${limits.images}、视频≤${limits.videos}、音频≤${limits.audios}`)
    }
    if (lastFrame && !firstFrame) throw new Error(`${label} 尾帧必须与首帧同时传入`)
    if (file && link) throw new Error(`${label} file 与 link 不能同时传入`)

    const hasFrameMode = Boolean(firstFrame || lastFrame)
    const hasReferenceMode = Boolean(refImages.length || refVideos.length || refAudios.length || file || link)
    if (hasFrameMode && hasReferenceMode) {
      throw new Error(`${label} 的 first_frame/last_frame 不能与 reference_image/reference_video/reference_audio/file/link 混用`)
    }
    if (happyWanTaskType === 'edit' && refVideos.length === 0) {
      throw new Error('HappyWan 视频编辑模式（edit）必须至少传入 1 段 reference_video')
    }
    if (happyWanTaskType === 'extend' && refVideos.length === 0) {
      throw new Error('HappyWan 视频延长模式（extend）必须至少传入 1 段 reference_video')
    }

    const total = refImages.length + refVideos.length + refAudios.length + (firstFrame ? 1 : 0)
      + (lastFrame ? 1 : 0) + (file ? 1 : 0) + (link ? 1 : 0)
    if (total > limits.total) throw new Error(`${label} input.media 最多 ${limits.total} 项`)
  }

  private normalizeDuration(duration?: number | null, happyWan = false): number {
    if (duration === null || duration === undefined) return 5
    const value = Number(duration)
    const maxSec = happyWan ? 45 : 30
    if (!Number.isInteger(value) || (value !== -1 && (value < 2 || value > maxSec))) {
      throw new Error(`${happyWan ? 'HappyWan' : 'Wan 3.0'} duration 必须为 -1 或 2~${maxSec} 的整数`)
    }
    return value
  }

  private normalizeResolution(resolution?: string | null): string {
    const value = cleanUrl(resolution).toUpperCase() || '1080P'
    if (!VALID_RESOLUTIONS.has(value)) {
      throw new Error('Wan 3.0 resolution 仅支持 480P、720P 或 1080P')
    }
    return value
  }

  private normalizeRatio(ratio?: string | null, happyWan = false): string {
    const value = cleanUrl(ratio) || 'adaptive'
    const valid = happyWan ? HAPPYWAN_VALID_RATIOS : WAN3_VALID_RATIOS
    if (!valid.has(value)) {
      throw new Error(`${happyWan ? 'HappyWan' : 'Wan 3.0'} ratio 仅支持 ${Array.from(valid).join('、')}`)
    }
    return value
  }
}
