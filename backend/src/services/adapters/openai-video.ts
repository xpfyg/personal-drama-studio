/**
 * OpenAI 兼容视频生成 Adapter（/v1/videos 三步异步协议）
 *
 * 适用于 New API / TokenSatu 等 OpenAI Video API 兼容中转站：
 * 1. 提交任务：POST /v1/videos -> { id: "task_xxx", object: "video", status: "queued" }
 * 2. 轮询状态：GET  /v1/videos/{task_id} -> status: queued -> in_progress -> completed | failed
 * 3. 下载成片：GET  /v1/videos/{task_id}/content（同源需附带 Authorization: Bearer）
 *
 * 针对 Seedance 2.0 / 2.5（经 New API 火山方舟插件转发）：
 * - 顶层 `prompt` 承载提示词文本（New API 插件仅读取顶层 prompt 构造文本项）
 * - `metadata.content` 原生透传多模态参考素材（≤9 reference_image / ≤3 reference_video / ≤3 reference_audio / first_frame / last_frame）
 *
 * 针对万相 Wan 3.0（wan3.0-video / wan3.0-video-prime，经 New API alibaba 插件转发）：
 * - 不传顶层 `body.images`（否则 alibaba 插件会默认映射为首尾帧 first_frame / last_frame）
 * - 通过 `metadata.input.media` + `metadata.parameters` 原生透传四模态全能参考（reference_image / reference_video / reference_audio / file / link）
 * - 自动将提示词中的 `@图片N` 转为 `图N`、`音色参考音频N` 转为 `音频N`
 */
import type {
  VideoProviderAdapter,
  ProviderRequest,
  AIConfig,
  VideoGenerationRecord,
  VideoGenResponse,
  VideoPollResponse,
} from './types'
import { joinProviderUrl } from './url'

const DEFAULT_MODEL = 'happywan'
const REF_LIMITS = { images: 9, videos: 3, audios: 3 } as const
const WAN_REF_LIMITS = { images: 10, videos: 5, audios: 5, total: 20 } as const
const HAPPYWAN_REF_LIMITS = { images: 50, videos: 10, audios: 10, total: 70 } as const
const WAN_VALID_RATIOS = new Set(['adaptive', '16:9', '4:3', '1:1', '3:4', '9:16'])
const HAPPYWAN_VALID_RATIOS = new Set(['adaptive', '21:9', '16:9', '4:3', '1:1', '3:4', '9:16'])
const WAN_PROMPT_MAX_CHARS = 20_000
const WAN_MAX_SEED = 2_147_483_647

function isSeedanceModel(model: string): boolean {
  return /^(?:doubao-)?seedance-2/i.test(model)
}

function isHappyWanModel(model: string): boolean {
  return /^happywan(?:-[\w.]+)?$/i.test(model)
}

function isWan3Model(model: string): boolean {
  return /^(?:wan3\.0-video|happywan)/i.test(model)
}

function isSeedance25Model(model: string): boolean {
  return /^(?:doubao-)?seedance-2-[56]/i.test(model)
}

function supports1080pModel(model: string): boolean {
  return isSeedance25Model(model) || /^(?:doubao-)?seedance-2-0-\d{6}$/i.test(model)
}

function parseUrlArray(raw?: string | null): string[] {
  if (!raw) return []
  try {
    const arr = JSON.parse(raw)
    return Array.isArray(arr) ? arr.filter((u) => typeof u === 'string' && u.trim()) : []
  } catch {
    return []
  }
}

export class OpenAIVideoAdapter implements VideoProviderAdapter {
  provider = 'openai'

  buildGenerateRequest(config: AIConfig, record: VideoGenerationRecord): ProviderRequest {
    const model = (record.model || config.model || DEFAULT_MODEL).trim()
    if (isWan3Model(model)) {
      return this.buildWan3Request(config, model, record)
    }

    const seedance = isSeedanceModel(model)
    const is25 = isSeedance25Model(model)
    const can1080p = supports1080pModel(model)

    const prompt = (record.prompt || '').trim()
    const firstFrame = (record.firstFrameUrl || '').trim()
    const lastFrame = (record.lastFrameUrl || '').trim()
    const singleImage = (record.imageUrl || '').trim()
    const refImages = parseUrlArray(record.referenceImageUrls)
    const refVideos = parseUrlArray(record.referenceVideoUrls)
    const refAudios = parseUrlArray(record.referenceAudioUrls)

    if (refImages.length > REF_LIMITS.images || refVideos.length > REF_LIMITS.videos || refAudios.length > REF_LIMITS.audios) {
      throw new Error(`参考素材超限：图片≤${REF_LIMITS.images}、视频≤${REF_LIMITS.videos}、音频≤${REF_LIMITS.audios}`)
    }
    const visualCount = refImages.length + refVideos.length + Number(Boolean(firstFrame)) + Number(Boolean(singleImage))
    if (refAudios.length > 0 && visualCount === 0) {
      throw new Error('参考音频需要至少 1 个参考图片或视频')
    }
    if (!prompt && visualCount === 0 && !lastFrame && refAudios.length === 0) {
      throw new Error('多模态参考模式需要至少一个参考素材或 prompt')
    }

    const content: any[] = []
    if (prompt) content.push({ type: 'text', text: prompt })
    if (firstFrame) {
      content.push({ type: 'image_url', image_url: { url: firstFrame }, role: 'first_frame' })
      if (lastFrame) {
        content.push({ type: 'image_url', image_url: { url: lastFrame }, role: 'last_frame' })
      }
    } else if (singleImage && !refImages.length) {
      content.push({ type: 'image_url', image_url: { url: singleImage }, role: 'reference_image' })
    }
    for (const url of refImages) {
      content.push({ type: 'image_url', image_url: { url }, role: 'reference_image' })
    }
    for (const url of refVideos) {
      content.push({ type: 'video_url', video_url: { url }, role: 'reference_video' })
    }
    for (const url of refAudios) {
      content.push({ type: 'audio_url', audio_url: { url }, role: 'reference_audio' })
    }

    const duration = this.normalizeDuration(record.duration, is25)
    const resolution = this.normalizeResolution(record.resolution, seedance, can1080p)
    const aspectRatio = record.aspectRatio || '16:9'
    const generateAudio = record.generateAudio !== 0 && record.generateAudio !== false

    const body: Record<string, any> = {
      model,
      ...(prompt ? { prompt } : {}),
      duration,
      resolution,
      aspect_ratio: aspectRatio,
    }

    const hasMedia = visualCount > 0 || Boolean(lastFrame) || refAudios.length > 0
    if (seedance || hasMedia) {
      body.metadata = {
        content,
        generate_audio: generateAudio,
        ratio: record.aspectRatio || 'adaptive',
        duration,
        resolution,
        watermark: false,
      }
    }

    if (!seedance) {
      const images = refImages.length
        ? refImages
        : (firstFrame ? [firstFrame, ...(lastFrame ? [lastFrame] : [])] : singleImage ? [singleImage] : [])
      if (images.length) {
        body.images = images
      }
    }

    return {
      url: joinProviderUrl(config.baseUrl, '/v1', '/videos'),
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${config.apiKey}`,
      },
      body,
    }
  }

  parseGenerateResponse(result: any): VideoGenResponse {
    const videoUrl = this.extractVideoUrl(result)
    const id = result?.id || result?.task_id
    const status = String(result?.status || '').toLowerCase()

    if (id && (!videoUrl || (status && status !== 'completed' && status !== 'succeeded'))) {
      return { isAsync: true, taskId: String(id) }
    }
    if (videoUrl) {
      return {
        isAsync: false,
        videoUrl,
        duration: typeof result?.duration === 'number' ? result.duration : undefined,
      }
    }
    if (id) {
      return { isAsync: true, taskId: String(id) }
    }
    throw new Error('No task_id or video_url in response')
  }

  buildPollRequest(config: AIConfig, taskId: string): ProviderRequest {
    return {
      url: joinProviderUrl(config.baseUrl, '/v1', `/videos/${encodeURIComponent(taskId)}`),
      method: 'GET',
      headers: {
        'Authorization': `Bearer ${config.apiKey}`,
      },
      body: undefined,
    }
  }

  parsePollResponse(result: any, config?: AIConfig, taskId?: string): VideoPollResponse {
    const status = String(result?.status || '').toLowerCase()
    if (status === 'completed' || status === 'succeeded') {
      const effectiveId = result?.id || result?.task_id || taskId
      const videoUrl = this.extractVideoUrl(result)
        || (config && effectiveId
          ? joinProviderUrl(config.baseUrl, '/v1', `/videos/${encodeURIComponent(String(effectiveId))}/content`)
          : undefined)
      const duration = typeof result?.duration === 'number'
        ? result.duration
        : (typeof result?.seconds === 'number' ? result.seconds : undefined)
      return {
        status: 'completed',
        videoUrl,
        duration,
      }
    }
    if (status === 'failed' || status === 'cancelled' || status === 'canceled' || result?.error) {
      const err = result?.error
      const msg = typeof err === 'string'
        ? err
        : (err?.message || (err ? JSON.stringify(err) : '') || result?.message || 'Video generation failed')
      const code = err && typeof err === 'object' && err.code ? `[${err.code}] ` : ''
      return { status: 'failed', error: `${code}${msg}` }
    }
    return { status: status === 'queued' || status === 'pending' ? 'pending' : 'processing' }
  }

  extractVideoUrl(result: any): string | null {
    return result?.video_url
      || result?.url
      || result?.content?.video_url
      || result?.data?.video_url
      || result?.data?.url
      || result?.output?.video_url
      || null
  }

  private buildWan3Request(config: AIConfig, model: string, record: VideoGenerationRecord): ProviderRequest {
    const happyWan = isHappyWanModel(model)
    const limits = happyWan ? HAPPYWAN_REF_LIMITS : WAN_REF_LIMITS
    const label = happyWan ? 'HappyWan' : 'Wan 3.0'
    const rawMode = String(record.referenceMode || '').trim().toLowerCase()
    const isEditMode = happyWan && rawMode === 'edit'
    const isExtendMode = happyWan && rawMode === 'extend'

    const wanPrompt = (record.prompt || '')
      .trim()
      .replace(/@(?:图片|Image|图)(\d+)/gi, '图$1')
      .replace(/(?:参考视频|@(?:Video|视频))(\d+)/gi, '视频$1')
      .replace(/音色参考音频(\d+)/g, '音频$1')
      .slice(0, WAN_PROMPT_MAX_CHARS)

    const refImages = parseUrlArray(record.referenceImageUrls)
    const singleImage = (record.imageUrl || '').trim()
    if (singleImage && !refImages.includes(singleImage)) {
      refImages.push(singleImage)
    }
    const refVideos = parseUrlArray(record.referenceVideoUrls)
    const refAudios = parseUrlArray(record.referenceAudioUrls)
    const file = (record.referenceFileUrl || '').trim()
    const link = (record.referenceLinkUrl || '').trim()
    const firstFrame = (record.firstFrameUrl || '').trim()
    const lastFrame = (record.lastFrameUrl || '').trim()

    const hasReferenceMedia = Boolean(refImages.length || refVideos.length || refAudios.length || file || link)
    const useFrameMode = !isEditMode && !isExtendMode && rawMode !== 'reference' && Boolean(firstFrame) && !hasReferenceMedia

    if (refImages.length > limits.images || refVideos.length > limits.videos || refAudios.length > limits.audios) {
      throw new Error(`${label} 参考素材超限：图片≤${limits.images}、视频≤${limits.videos}、音频≤${limits.audios}`)
    }
    if (file && link) {
      throw new Error(`${label} file 与 link 不能同时传入`)
    }
    if ((isEditMode || isExtendMode) && refVideos.length === 0) {
      throw new Error(`HappyWan ${rawMode} 模式必须至少传入 1 段 reference_video`)
    }

    const media: Array<{ type: string; url: string }> = []
    if (useFrameMode) {
      media.push({ type: 'first_frame', url: firstFrame })
      if (lastFrame) media.push({ type: 'last_frame', url: lastFrame })
    } else {
      for (const url of refImages) media.push({ type: 'reference_image', url })
      for (const url of refVideos) media.push({ type: 'reference_video', url })
      for (const url of refAudios) media.push({ type: 'reference_audio', url })
      if (file) media.push({ type: 'file', url: file })
      if (link) media.push({ type: 'link', url: link })
    }

    if (media.length > limits.total) {
      throw new Error(`${label} input.media 最多 ${limits.total} 项`)
    }
    if (!wanPrompt && media.length === 0) {
      throw new Error(`${label} 全能参考模式需要至少一个参考素材或 prompt`)
    }

    const rawRes = String(record.resolution || '').trim().toLowerCase()
    const resolution = rawRes === '480p' ? '480P' : (rawRes === '1080p' || rawRes === '2k') ? '1080P' : '720P'
    const rawRatio = String(record.aspectRatio || '').trim()
    const validRatios = happyWan ? HAPPYWAN_VALID_RATIOS : WAN_VALID_RATIOS
    const ratio = (isEditMode || isExtendMode)
      ? 'adaptive'
      : (validRatios.has(rawRatio) ? rawRatio : 'adaptive')
    const rawDur = record.duration === null || record.duration === undefined ? 5 : Number(record.duration)
    const maxDur = happyWan ? 45 : 30
    const duration = isEditMode
      ? -1
      : (rawDur === -1 ? -1 : Math.min(maxDur, Math.max(2, Math.round(Number.isFinite(rawDur) ? rawDur : 5))))
    const audio = record.generateAudio !== 0 && record.generateAudio !== false
    const promptExtend = record.promptExtend === null || record.promptExtend === undefined
      ? true
      : (record.promptExtend !== 0 && record.promptExtend !== false)
    const watermark = record.watermark === true || record.watermark === 1

    const parameters: Record<string, string | number | boolean> = {
      resolution,
      ratio,
      duration,
      audio,
      watermark,
    }
    if (happyWan) {
      if (isEditMode || isExtendMode) {
        parameters.reference_task_type = rawMode
      } else if (rawMode === 'reference' && (refImages.length || refVideos.length || refAudios.length)) {
        parameters.reference_task_type = 'reference'
      }
    } else {
      parameters.prompt_extend = promptExtend
    }
    if (record.seed !== null && record.seed !== undefined) {
      const seed = Number(record.seed)
      if (Number.isInteger(seed) && (seed === -1 || (seed >= 0 && seed <= WAN_MAX_SEED))) {
        parameters.seed = seed
      }
    }

    const input: Record<string, any> = {}
    if (wanPrompt) input.prompt = wanPrompt
    if (media.length) input.media = media

    // 注意：绝不附加顶层 body.images，避免 New API alibaba 插件把参考图强行映射为首尾帧 (first_frame / last_frame)
    const body: Record<string, any> = {
      model,
      ...(wanPrompt ? { prompt: wanPrompt } : {}),
      duration,
      resolution,
      aspect_ratio: ratio,
      metadata: {
        input,
        parameters,
      },
    }

    return {
      url: joinProviderUrl(config.baseUrl, '/v1', '/videos'),
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${config.apiKey}`,
      },
      body,
    }
  }

  private normalizeDuration(duration?: number | null, isSeedance25 = false): number {
    const parsed = Math.round(Number(duration || 5))
    if (!Number.isFinite(parsed)) return 5
    const maxSec = isSeedance25 ? 30 : 15
    return Math.min(maxSec, Math.max(4, parsed))
  }

  private normalizeResolution(resolution?: string | null, isSeedance = true, supports1080p = false): string {
    const raw = String(resolution || '').trim().toLowerCase()
    if (supports1080p) {
      if (raw === '480p') return '480p'
      if (raw === '1080p' || raw === '2k') return '1080p'
      return '720p'
    }
    if (isSeedance) {
      return raw === '480p' ? '480p' : '720p'
    }
    return raw || '720p'
  }
}
