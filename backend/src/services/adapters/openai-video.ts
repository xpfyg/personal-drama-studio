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
 *
 * 针对自建 MiniMax-H3（minimaxh3，经 TokenSatu / New API task plugin 转发至 4090D TELA Route 1 网关）：
 * - 支持 t2v / fl2v / ref2v（最多 9 张参考图 + 1 段参考视频 + 3 段参考音色，支持公网 URL 与 base64 data URI）
 * - 支持 576p 原生 / 720p 人像友好清晰化、1~15 秒、原生立体声（audio_mode="native"）或静音（"silent"）
 * - 自动将提示词中的 `@图片N` → `<Picture N>`、`参考视频N` → `<Video N>`、`音色参考音频N` → `<Audio N>`
 * - 顶层与 `metadata` 双写标准字段以确保中转站 task plugin 完整透传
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
const MINIMAXH3_VALID_RATIOS = new Set(['9:16', '16:9', '1:1', '3:4', '4:3'])
const MINIMAXH3_REF_LIMITS = { images: 9, videos: 1, audios: 3 } as const
const MINIMAXH3_PROMPT_MAX_CHARS = 7_000
const WAN_PROMPT_MAX_CHARS = 20_000
const WAN_MAX_SEED = 2_147_483_647

function isSelfHostedMiniMaxH3Model(model: string): boolean {
  return /^minimaxh3(?:-[\w.]+)?$/i.test(model)
}

function unwrapTaskEnvelope(result: any): any {
  if (
    result?.data
    && typeof result.data === 'object'
    && !Array.isArray(result.data)
    && (result.data.id || result.data.task_id || result.data.status || result.data.video_url || result.data.url)
  ) {
    return result.data
  }
  return result || {}
}

function parsePositiveNumber(...candidates: unknown[]): number | undefined {
  for (const cand of candidates) {
    if (cand === null || cand === undefined || cand === '') continue
    const n = Number(cand)
    if (Number.isFinite(n) && n > 0) return n
  }
  return undefined
}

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
    if (isSelfHostedMiniMaxH3Model(model)) {
      return this.buildSelfHostedMiniMaxH3Request(config, model, record)
    }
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

    const isSeedanceEdit = seedance && ((record.referenceMode === 'edit' && refVideos.length > 0) || Number(record.duration) === -1)
    const duration = isSeedanceEdit ? -1 : this.normalizeDuration(record.duration, is25)
    const resolution = this.normalizeResolution(record.resolution, seedance, can1080p)
    const aspectRatio = isSeedanceEdit ? 'adaptive' : (record.aspectRatio || '16:9')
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
        ratio: isSeedanceEdit ? 'adaptive' : (record.aspectRatio || 'adaptive'),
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
    const payload = unwrapTaskEnvelope(result)
    const videoUrl = this.extractVideoUrl(payload) ?? this.extractVideoUrl(result)
    const id = payload?.id || payload?.task_id || result?.id || result?.task_id
    const status = String(payload?.status || result?.status || '').toLowerCase()

    if (id && (!videoUrl || (status && status !== 'completed' && status !== 'succeeded'))) {
      return { isAsync: true, taskId: String(id) }
    }
    if (videoUrl) {
      return {
        isAsync: false,
        videoUrl,
        duration: parsePositiveNumber(payload?.duration, payload?.seconds, payload?.usage?.seconds, payload?.metadata?.duration_sec),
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
    const payload = unwrapTaskEnvelope(result)
    const status = String(payload?.status || result?.status || '').toLowerCase()
    if (status === 'completed' || status === 'succeeded') {
      const effectiveId = payload?.id || payload?.task_id || result?.id || result?.task_id || taskId
      const videoUrl = this.extractVideoUrl(payload)
        || this.extractVideoUrl(result)
        || (config && effectiveId
          ? joinProviderUrl(config.baseUrl, '/v1', `/videos/${encodeURIComponent(String(effectiveId))}/content`)
          : undefined)
      const duration = parsePositiveNumber(
        payload?.duration,
        payload?.seconds,
        payload?.usage?.seconds,
        payload?.metadata?.duration_sec,
      )
      return {
        status: 'completed',
        videoUrl,
        duration,
      }
    }
    const err = payload?.error ?? result?.error
    if (status === 'failed' || status === 'cancelled' || status === 'canceled' || err) {
      const msg = typeof err === 'string'
        ? err
        : (err?.message || (err ? JSON.stringify(err) : '') || payload?.message || result?.message || 'Video generation failed')
      const code = err && typeof err === 'object' && err.code ? `[${err.code}] ` : ''
      return { status: 'failed', error: `${code}${msg}` }
    }
    return { status: status === 'queued' || status === 'pending' ? 'pending' : 'processing' }
  }

  extractVideoUrl(result: any): string | null {
    return result?.video_url
      || result?.url
      || result?.metadata?.outputs?.video_mp4_url
      || result?.metadata?.video_url
      || result?.metadata?.url
      || result?.content?.video_url
      || result?.data?.video_url
      || result?.data?.url
      || result?.output?.video_url
      || null
  }

  private buildSelfHostedMiniMaxH3Request(config: AIConfig, model: string, record: VideoGenerationRecord): ProviderRequest {
    const prompt = (record.prompt || '')
      .trim()
      .replace(/@(?:图片|Image|图)(\d+)/gi, '<Picture $1>')
      .replace(/(?:参考视频|@(?:Video|视频))(\d+)/gi, '<Video $1>')
      .replace(/(?:音色参考音频|@(?:Audio|音频))(\d+)/gi, '<Audio $1>')
      .slice(0, MINIMAXH3_PROMPT_MAX_CHARS)

    const refImages = parseUrlArray(record.referenceImageUrls)
    const singleImage = (record.imageUrl || '').trim()
    if (singleImage && !refImages.includes(singleImage)) {
      refImages.push(singleImage)
    }
    const refVideos = parseUrlArray(record.referenceVideoUrls)
    const refAudios = parseUrlArray(record.referenceAudioUrls)
    const firstFrame = (record.firstFrameUrl || '').trim()
    const lastFrame = (record.lastFrameUrl || '').trim()

    if (refImages.length > MINIMAXH3_REF_LIMITS.images) {
      throw new Error(`自建 MiniMax-H3 参考图超限：最多 ${MINIMAXH3_REF_LIMITS.images} 张，当前 ${refImages.length} 张`)
    }
    if (refVideos.length > MINIMAXH3_REF_LIMITS.videos) {
      throw new Error(`自建 MiniMax-H3 最多支持 ${MINIMAXH3_REF_LIMITS.videos} 段参考视频，当前 ${refVideos.length} 段`)
    }
    if (refAudios.length > MINIMAXH3_REF_LIMITS.audios) {
      throw new Error(`自建 MiniMax-H3 原生音频模式最多支持 ${MINIMAXH3_REF_LIMITS.audios} 段参考音色，当前 ${refAudios.length} 段`)
    }

    const hasRefs = refImages.length > 0 || refVideos.length > 0 || refAudios.length > 0
    if (!prompt && !hasRefs && !firstFrame && !lastFrame) {
      throw new Error('自建 MiniMax-H3 需要至少提供提示词或参考素材')
    }

    // 4090D TELA Route 1 的 INT8 权重（minimax_h3_ref2va_pruned_int8_convrot）挂载在 ref2v 管线上，
    // 且同时兼容纯文生（零参考图）、首尾帧锁定（lock_first_frame / lock_last_frame）与 1~9 图 + 视频 + 3 音色全能参考；
    // 而 fl2v/t2v 管线指向的 fp8_scaled 权重在 TELA spark INT8 模式下会报 F8_E4M3 expected I8，因此统一路由至 ref2v。
    const mode: 'ref2v' = 'ref2v'

    const rawDur = record.duration === null || record.duration === undefined ? 5 : Number(record.duration)
    const seconds = Math.min(15, Math.max(1, Math.round(Number.isFinite(rawDur) && rawDur > 0 ? rawDur : 5)))
    const rawRes = String(record.resolution || '').trim().toLowerCase()
    const resolution: '576p' | '720p' = (rawRes === '480p' || rawRes === '576p') ? '576p' : '720p'
    const upscale720p = resolution === '720p'
    const rawRatio = String(record.aspectRatio || '').trim()
    const aspectRatio = MINIMAXH3_VALID_RATIOS.has(rawRatio) ? rawRatio : '9:16'
    const generateAudio = record.generateAudio !== 0 && record.generateAudio !== false
    const audioMode: 'native' | 'silent' = generateAudio ? 'native' : 'silent'

    const mediaFields: Record<string, any> = {}
    if (refImages.length) mediaFields.reference_images = refImages
    if (refVideos.length) mediaFields.reference_video_url = refVideos[0]
    if (refAudios.length) mediaFields.ref_audio_urls = refAudios
    if (firstFrame) mediaFields.first_frame_url = firstFrame
    if (lastFrame) mediaFields.last_frame_url = lastFrame

    const seedFields: Record<string, number> = {}
    if (record.seed !== null && record.seed !== undefined) {
      const seed = Number(record.seed)
      if (Number.isInteger(seed) && seed >= 0 && seed <= WAN_MAX_SEED) {
        seedFields.seed = seed
      }
    }

    const sharedFields: Record<string, any> = {
      mode,
      seconds,
      duration: seconds,
      resolution,
      upscale_720p: upscale720p,
      aspect_ratio: aspectRatio,
      audio_mode: audioMode,
      generate_audio: generateAudio,
      ...mediaFields,
      ...seedFields,
    }

    const body: Record<string, any> = {
      model,
      ...(prompt ? { prompt } : {}),
      ...sharedFields,
      metadata: {
        ...(prompt ? { prompt } : {}),
        ...sharedFields,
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
    if (Number(duration) === -1) return -1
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
