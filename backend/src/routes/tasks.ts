import { Hono } from 'hono'
import { and, desc, eq } from 'drizzle-orm'
import { db, schema } from '../db/index.js'
import { success, created, badRequest } from '../utils/response.js'
import { generateImage, generateVideo, recoverVideoTask } from '../services/generation.js'
import { safeTaskError } from '../services/video-download.js'
import { getActiveConfig, getConfigById } from '../services/ai.js'
import { getDramaStylePrompt } from '../services/style-preset.js'
import { resolveStoryboardVoicesWithAudioClayFallback } from '../services/character-voice-references.js'
import { applyAudioClayVideoGuard } from '../services/clay-audio.js'
import {
  buildAnchoredStoryboardSheetPrompt,
  collectStoryboardAssetContext,
  compileStagingLockDirective,
  injectStagingLockDirective,
  stripPrevTailContinuityLine,
  syncNextShotPromptWithPrevTail,
} from '../services/storyboard-pipeline.js'
import { logTaskError, logTaskPayload, logTaskStart, logTaskSuccess } from '../utils/task-logger.js'

const app = new Hono()

app.post('/:id/recover', async c => {
  try {
    await recoverVideoTask(Number(c.req.param('id')))
    return success(c, { id: Number(c.req.param('id')) })
  } catch (error) { return badRequest(c, safeTaskError(error)) }
})

app.get('/:id/diagnostics', async c => {
  const [task] = await db.select().from(schema.sysTask).where(eq(schema.sysTask.id, Number(c.req.param('id'))))
  if (!task) return badRequest(c, '任务不存在')
  return success(c, { id: task.id, upstreamTaskId: task.taskId, provider: task.provider, model: task.model,
    status: task.status, stage: task.stage, errorCode: task.errorCode, error: safeTaskError(task.errorMsg),
    hasResult: !!task.resultUrl, hasLocalFile: !!task.localPath, createdAt: task.createdAt, updatedAt: task.updatedAt,
    version: process.env.HUOBAO_VERSION || 'development' })
})

type TaskType = 'image' | 'video'

const WAN_MEDIA_TYPES = new Set([
  'first_frame',
  'last_frame',
  'reference_image',
  'reference_video',
  'reference_audio',
  'file',
  'link',
])

/**
 * 兼容项目原有扁平入参，也支持 Wan 3.0 官方 model/input/parameters 结构。
 */
function normalizeVideoRequest(body: any) {
  const input = body.input && typeof body.input === 'object' && !Array.isArray(body.input) ? body.input : {}
  const parameters = body.parameters && typeof body.parameters === 'object' && !Array.isArray(body.parameters)
    ? body.parameters
    : {}
  const media = Array.isArray(input.media) ? input.media : []

  const mediaUrls = (type: string) => media
    .filter((item: any) => item?.type === type)
    .map((item: any) => item?.url)

  return {
    ...body,
    prompt: body.prompt ?? input.prompt ?? '',
    reference_image_urls: body.reference_image_urls ?? mediaUrls('reference_image'),
    reference_video_urls: body.reference_video_urls ?? mediaUrls('reference_video'),
    reference_audio_urls: body.reference_audio_urls ?? mediaUrls('reference_audio'),
    first_frame_url: body.first_frame_url ?? mediaUrls('first_frame')[0],
    last_frame_url: body.last_frame_url ?? mediaUrls('last_frame')[0],
    file_url: body.file_url ?? mediaUrls('file')[0],
    link_url: body.link_url ?? mediaUrls('link')[0],
    generate_audio: body.generate_audio ?? parameters.audio,
    duration: body.duration ?? parameters.duration,
    aspect_ratio: body.aspect_ratio ?? parameters.ratio,
    resolution: body.resolution ?? parameters.resolution,
    seed: body.seed ?? parameters.seed,
    prompt_extend: body.prompt_extend ?? parameters.prompt_extend,
    watermark: body.watermark ?? parameters.watermark,
    official_media: media,
  }
}

function validateVideoRequest(body: any, provider?: string, model?: string): string | null {
  for (const key of ['reference_image_urls', 'reference_video_urls', 'reference_audio_urls']) {
    if (body[key] !== undefined && !Array.isArray(body[key])) return `${key} 必须为数组`
    if (Array.isArray(body[key]) && body[key].some((url: any) => typeof url !== 'string' || !url.trim())) {
      return `${key} 中的每个 URL 都必须为非空字符串`
    }
  }

  if (body.official_media.length) {
    for (const item of body.official_media) {
      if (!item || typeof item !== 'object' || !WAN_MEDIA_TYPES.has(item.type) || typeof item.url !== 'string' || !item.url.trim()) {
        return 'input.media 中的每项都必须包含官方支持的 type 和非空 url'
      }
    }
    for (const type of ['first_frame', 'last_frame', 'file', 'link']) {
      if (body.official_media.filter((item: any) => item.type === type).length > 1) {
        return `Wan 3.0 input.media 中 ${type} 最多 1 项`
      }
    }
  }

  const imgs = body.reference_image_urls.length
  const vids = body.reference_video_urls.length
  const auds = body.reference_audio_urls.length
  const first = Boolean(body.first_frame_url)
  const last = Boolean(body.last_frame_url)
  const file = Boolean(body.file_url)
  const link = Boolean(body.link_url)

  const modelStr = String(model || body?.model || '').trim()
  const isHappyWan = /^happywan(?:-[\w.]+)?$/i.test(modelStr)
  const isWan3 = isHappyWan || (provider || '').toLowerCase() === 'aliyun' || /^wan3\.0-video/i.test(modelStr)
  if (isHappyWan) {
    if (imgs > 50 || vids > 10 || auds > 10) return 'HappyWan 参考素材超限：图片≤50、视频≤10、音频≤10'
    if (last && !first) return 'HappyWan 尾帧必须与首帧同时传入'
    if (file && link) return 'HappyWan file 与 link 不能同时传入'
    if ((first || last) && (imgs + vids + auds > 0 || file || link)) {
      return 'HappyWan 的 first_frame/last_frame 不能与 reference_image/reference_video/reference_audio/file/link 混用'
    }
    const total = imgs + vids + auds + Number(first) + Number(last) + Number(file) + Number(link)
    if (total > 70) return 'HappyWan input.media 最多 70 项'
  } else if (isWan3) {
    if (imgs > 10 || vids > 5 || auds > 5) return 'Wan 3.0 参考素材超限：图片≤10、视频≤5、音频≤5'
    if (last && !first) return 'Wan 3.0 尾帧必须与首帧同时传入'
    if (file && link) return 'Wan 3.0 file 与 link 不能同时传入'
    if ((first || last) && (imgs + vids + auds > 0 || file || link)) {
      return 'Wan 3.0 的 first_frame/last_frame 不能与 reference_image/reference_video/reference_audio/file/link 混用'
    }
    const total = imgs + vids + auds + Number(first) + Number(last) + Number(file) + Number(link)
    if (total > 20) return 'Wan 3.0 input.media 最多 20 项'
  } else {
    if (imgs > 9 || vids > 3 || auds > 3) return '参考素材超限：图片≤9、视频≤3、音频≤3'
    if (auds > 0 && imgs + vids === 0) return '参考音频需要至少 1 个参考图片或视频'
  }

  if (!String(body.prompt || '').trim() && imgs + vids + auds === 0 && !first && !last && !file && !link) {
    return '视频生成需要至少一个参考素材或 prompt'
  }
  return null
}

function withParsedCost<T extends { costInfo?: string | null }>(row: T | null | undefined) {
  if (!row) return row
  let cost = null
  if (row.costInfo) {
    try { cost = JSON.parse(row.costInfo) } catch {}
  }
  return { ...row, cost }
}

// POST /tasks — 发起生成任务（body.type: image | video）
app.post('/', async (c) => {
  const body = await c.req.json()
  const type = body.type as TaskType
  if (type !== 'image' && type !== 'video') return badRequest(c, 'type 必须为 image 或 video')

  if (type === 'image') {
    if (!body.prompt) return badRequest(c, '提示词必填')
  }

  const videoBody = type === 'video' ? normalizeVideoRequest(body) : null

  try {
    if (type === 'video' && body.storyboard_id) {
      const [latest] = await db.select().from(schema.sysTask).where(and(
        eq(schema.sysTask.type, 'video'), eq(schema.sysTask.storyboardId, Number(body.storyboard_id))
      )).orderBy(desc(schema.sysTask.id)).limit(1)
      if (latest?.status === 'processing') return badRequest(c, '该分镜已有运行中的任务，请等待结果')
      if (latest?.status === 'failed' && body.force_new !== true) {
        return badRequest(c, '请先恢复原任务；重新生成需明确确认可能再次计费')
      }
    }
    // 请求显式指定 config_id（工作台模型下拉跨厂商切换）时优先；
    // 未指定才回退到集锁定配置，避免锁定配置与所选模型错配（如锁定 Seedance 却传 MiniMax 模型名）
    let configId: number | undefined = body.config_id
    let episodeResolution: string | undefined
    let storyboardDramaId: number | undefined
    if (body.storyboard_id) {
      const [sb] = await db.select().from(schema.storyboards).where(eq(schema.storyboards.id, Number(body.storyboard_id)))
      if (sb) {
        const [ep] = await db.select().from(schema.episodes).where(eq(schema.episodes.id, sb.episodeId))
        const locked = type === 'image' ? ep?.imageConfigId : ep?.videoConfigId
        if (locked != null && configId == null) configId = locked
        if (type === 'video' && ep?.resolution) episodeResolution = ep.resolution
        storyboardDramaId = ep?.dramaId ?? undefined
      }
    }

    if (type === 'video' && videoBody) {
      const hasBoundRefVideo = Array.isArray(videoBody.reference_video_urls) && videoBody.reference_video_urls.length > 0
      if (hasBoundRefVideo && videoBody.prompt) {
        videoBody.prompt = stripPrevTailContinuityLine(String(videoBody.prompt || ''))
      }
      // 当调用方显式开启 chain_prev_tail=true 且未绑定 3D 白模视频时，自动提取上一镜尾帧并将衔接上下文写入本镜 prompt & 参考图
      if (body.storyboard_id && body.chain_prev_tail === true && !hasBoundRefVideo) {
        try {
          const synced = await syncNextShotPromptWithPrevTail(Number(body.storyboard_id), {
            visionModel: body.vision_model || undefined,
            visionConfigId: body.vision_config_id ? Number(body.vision_config_id) : undefined,
          })
          if (synced.prev_tail_frame_url) {
            const refs = Array.isArray(videoBody.reference_image_urls) ? [...videoBody.reference_image_urls] : []
            if (!refs.includes(synced.prev_tail_frame_url) && refs.length < 9) {
              refs.push(synced.prev_tail_frame_url)
              videoBody.reference_image_urls = refs
            }
            const tailIdx = refs.indexOf(synced.prev_tail_frame_url) + 1
            if (tailIdx > 0 && synced.updated) {
              const promptBase = String(videoBody.prompt || '').trim()
              const firstLine = synced.video_prompt.split('\n')[0] || ''
              const resolvedFirstLine = firstLine.replace(/@(?!图片\d+)(?:上一镜尾帧|PrevTail)/g, `@图片${tailIdx}（上一镜尾帧）`)
              if (firstLine && !promptBase.includes('【前镜衔接】') && !/\[Prev-Shot Continuity\]/i.test(promptBase)) {
                videoBody.prompt = `${resolvedFirstLine}\n${promptBase}`.trim()
              } else {
                videoBody.prompt = promptBase.replace(/@(?!图片\d+)(?:上一镜尾帧|PrevTail)/g, `@图片${tailIdx}（上一镜尾帧）`)
              }
            }
          } else if (synced.gate_blocked) {
            videoBody.prompt = stripPrevTailContinuityLine(String(videoBody.prompt || ''))
          }
        } catch { /* non-blocking continuity sync */ }
      }
      // 若分镜已保存结构化场次/站位锁（staging_json）且未绑定 3D 白模视频，单镜直出视频时注入【场次环境与站位硬锁】；
      // 绑定了 3D 白模视频（reference_video_urls）时由白模视频本身承担动态 3D 走位与切镜，不注入静态 2D 站位锁避免冲突
      if (body.storyboard_id && String(videoBody.prompt || '').trim() && !hasBoundRefVideo) {
        try {
          const sbCtx = await collectStoryboardAssetContext(Number(body.storyboard_id))
          if (sbCtx.hasExplicitStaging) {
            const stagingDirective = compileStagingLockDirective(sbCtx.stagingPlan, {
              sceneName: sbCtx.scene?.location,
              isZh: sbCtx.language.startsWith('zh'),
              boundCharacterIds: sbCtx.refs.filter(r => r.kind === 'character').map(r => r.id),
            })
            if (stagingDirective) {
              let resolvedDirective = stagingDirective
              const sceneImg = String(sbCtx.scene?.imageUrl || '').trim()
              const sceneName = String(sbCtx.scene?.location || '').trim()
              if (sceneImg && sceneName && Array.isArray(videoBody.reference_image_urls)) {
                const idx = videoBody.reference_image_urls.indexOf(sceneImg)
                if (idx >= 0) {
                  const escaped = sceneName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
                  resolvedDirective = resolvedDirective.replace(new RegExp(`@(?!图片\\d+)${escaped}`, 'g'), `@图片${idx + 1}${sceneName}`)
                }
              }
              videoBody.prompt = injectStagingLockDirective(String(videoBody.prompt || ''), resolvedDirective)
            }
          }
        } catch { /* non-blocking staging lock */ }
      }
      const effectiveConfig = configId
        ? (await getConfigById(configId)) ?? await getActiveConfig('video')
        : await getActiveConfig('video')
      const effectiveModel = videoBody.model || effectiveConfig?.model
      const validationError = validateVideoRequest(videoBody, effectiveConfig?.provider, effectiveModel)
      if (validationError) return badRequest(c, validationError)
      const audioClayGuard = await applyAudioClayVideoGuard(
        String(videoBody.prompt || ''),
        Array.isArray(videoBody.reference_video_urls) ? videoBody.reference_video_urls : [],
      )
      videoBody.prompt = audioClayGuard.prompt
      const maxAudioCount = /happywan|wan3/i.test(String(effectiveModel || '')) ? 6 : 3
      const voices = await resolveStoryboardVoicesWithAudioClayFallback(
        String(videoBody.prompt || ''),
        Number(body.storyboard_id) || undefined,
        videoBody.reference_audio_urls,
        { hasAudioClay: audioClayGuard.hasAudioClay, maxAudioCount },
      )
      videoBody.prompt = voices.prompt
      videoBody.reference_audio_urls = voices.audioUrls
      if (audioClayGuard.hasAudioClay && videoBody.generate_audio === undefined) {
        videoBody.generate_audio = true
      }
      if (voices.hasVoiceReferences && videoBody.generate_audio === false) return badRequest(c, '引用角色音色时需要开启视频声音')
      const referenceError = validateVideoRequest(videoBody, effectiveConfig?.provider, effectiveModel)
      if (referenceError) return badRequest(c, referenceError)
    }

    logTaskStart('TaskAPI', 'generate', {
      type,
      storyboardId: body.storyboard_id,
      sceneId: body.scene_id,
      characterId: body.character_id,
      dramaId: body.drama_id,
    })
    logTaskPayload('TaskAPI', 'request body', body)

    // 视频生成时把项目视觉风格词注入提示词最前方（与图片侧的自动注入保持一致口径）
    let videoPrompt = videoBody?.prompt
    if (type === 'video' && String(videoPrompt || '').trim()) {
      const dramaId = body.drama_id ?? storyboardDramaId ?? null
      const stylePrompt = await getDramaStylePrompt(dramaId)
      if (stylePrompt) videoPrompt = `${stylePrompt}，\n${videoPrompt}`
    }

    // 分镜生图未显式传参考图/尺寸时，自动注入风格锁、多格故事板布局与绑定的场景/角色/道具参考图
    let imagePrompt = body.prompt
    let imageSize = body.size
    let imageRefs = body.reference_images
    if (type === 'image' && body.storyboard_id && (!Array.isArray(imageRefs) || !imageRefs.length)) {
      try {
        const sbCtx = await collectStoryboardAssetContext(Number(body.storyboard_id))
        const built = await buildAnchoredStoryboardSheetPrompt(sbCtx)
        imagePrompt = built.prompt
        if (!imageSize) imageSize = built.size
        if (built.referenceImages.length) imageRefs = built.referenceImages
      } catch { /* fallback to caller raw prompt */ }
    }

    const id = type === 'image'
      ? await generateImage({
        storyboardId: body.storyboard_id,
        dramaId: body.drama_id,
        sceneId: body.scene_id,
        characterId: body.character_id,
        prompt: imagePrompt,
        model: body.model,
        size: imageSize,
        referenceImages: imageRefs,
        frameType: body.frame_type,
        configId,
        autoRewritePrompt: body.auto_rewrite_prompt === true,
        visionModel: body.vision_model || undefined,
        visionConfigId: body.vision_config_id ? Number(body.vision_config_id) : undefined,
      })
      : await generateVideo({
        forceNew: body.force_new === true,
        storyboardId: body.storyboard_id,
        dramaId: body.drama_id,
        prompt: videoPrompt,
        model: videoBody!.model,
        referenceMode: 'reference',
        imageUrl: videoBody!.image_url,
        firstFrameUrl: videoBody!.first_frame_url,
        lastFrameUrl: videoBody!.last_frame_url,
        referenceImageUrls: videoBody!.reference_image_urls,
        referenceVideoUrls: videoBody!.reference_video_urls,
        referenceAudioUrls: videoBody!.reference_audio_urls,
        referenceFileUrl: videoBody!.file_url,
        referenceLinkUrl: videoBody!.link_url,
        generateAudio: videoBody!.generate_audio,
        duration: videoBody!.duration,
        aspectRatio: videoBody!.aspect_ratio,
        resolution: episodeResolution || videoBody!.resolution,
        seed: videoBody!.seed,
        promptExtend: videoBody!.prompt_extend,
        watermark: videoBody!.watermark,
        configId,
      })

    const [record] = await db.select().from(schema.sysTask)
      .where(eq(schema.sysTask.id, id))
    logTaskSuccess('TaskAPI', 'generate', { taskId: id, type, provider: record?.provider })
    return created(c, withParsedCost(record))
  } catch (err: any) {
    logTaskError('TaskAPI', 'generate', { type, error: err.message })
    return badRequest(c, err.message)
  }
})

// GET /tasks/:id — 轮询任务状态
app.get('/:id', async (c) => {
  const id = Number(c.req.param('id'))
  const [row] = await db.select().from(schema.sysTask)
    .where(eq(schema.sysTask.id, id))
  return success(c, withParsedCost(row) || null)
})

// GET /tasks — 按 type / storyboard_id / drama_id 过滤
app.get('/', async (c) => {
  const type = c.req.query('type')
  const storyboardId = c.req.query('storyboard_id')
  const dramaId = c.req.query('drama_id')

  let rows = await db.select().from(schema.sysTask)

  if (type) rows = rows.filter(r => r.type === type)
  if (storyboardId) rows = rows.filter(r => r.storyboardId === Number(storyboardId))
  if (dramaId) rows = rows.filter(r => r.dramaId === Number(dramaId))

  return success(c, rows.map(r => withParsedCost(r)))
})

// DELETE /tasks/:id
app.delete('/:id', async (c) => {
  const id = Number(c.req.param('id'))
  const [task] = await db.select().from(schema.sysTask).where(eq(schema.sysTask.id, id))
  if (task?.status === 'processing') return badRequest(c, '任务运行中，暂不能删除')
  await db.delete(schema.sysTask).where(eq(schema.sysTask.id, id))
  return success(c)
})

export default app
