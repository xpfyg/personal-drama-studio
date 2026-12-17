import { Hono } from 'hono'
import { and, asc, eq, isNull } from 'drizzle-orm'
import { db, getInsertId, schema } from '../db/index.js'
import { success, notFound, badRequest, now } from '../utils/response.js'
import { toSnakeCaseArray, toSnakeCase } from '../utils/transform.js'
import { getActiveConfigId } from '../services/ai.js'
import { EXTRACT_TARGETS, getExtractionStatus, startExtraction, type ExtractTarget } from '../services/extraction.js'
import { getVideoPromptBatchStatus, startVideoPromptBatch } from '../services/video-prompts.js'
import {
  collectStoryboardAssetContext,
  computeStoryboardSequenceMetadata,
  detectComplexBlockingShot,
  generateBlockingStoryboardSheet,
  generateStoryboardSheet,
  getRewritingStoryboardIdsForEpisode,
} from '../services/storyboard-pipeline.js'
import {
  cancelEpisodeVideoChain,
  getEpisodeVideoChainStatus,
  startEpisodeVideoChain,
} from '../services/video-chain.js'
import { captureScriptSnapshot, captureStoryboardsSnapshot, listEpisodeSnapshots, restoreEpisodeSnapshot, type SnapshotType } from '../services/snapshots.js'
import { getStylingsByCharacterIds, serializeCharactersWithStylings } from '../services/character-stylings.js'
import {
  buildDramaClayColorRegistry,
  mergeEpisodeClayAnimatic,
} from '../services/clay-render.js'
import { dubEpisodeClayAudio, generateEpisodePrelayAudio } from '../services/clay-audio.js'

const app = new Hono()

// POST /episodes — Create a new episode
app.post('/', async (c) => {
  const body = await c.req.json()
  if (!body.drama_id) return badRequest(c, 'drama_id 必填')

  // 图片/视频配置：显式传入优先，缺省时自动锁定当前启用的最高优先级官方配置
  const imageConfigId = body.image_config_id ?? await getActiveConfigId('image')
  const videoConfigId = body.video_config_id ?? await getActiveConfigId('video')
  if (!imageConfigId) return badRequest(c, '未找到启用的图片生成配置，请先在设置中心添加')
  if (!videoConfigId) return badRequest(c, '未找到启用的视频生成配置，请先在设置中心添加')
  const ts = now()

  // Get next episode number（忽略已软删的集，删除中间集后新集号可复用空位之后的最大值）
  const existing = await db.select().from(schema.episodes)
    .where(and(eq(schema.episodes.dramaId, body.drama_id), isNull(schema.episodes.deletedAt)))
    .orderBy(schema.episodes.episodeNumber)
  const nextNum = existing.length ? Math.max(...existing.map(e => e.episodeNumber)) + 1 : 1

  const res = await db.insert(schema.episodes).values({
    dramaId: body.drama_id,
    episodeNumber: nextNum,
    title: body.title || `第${nextNum}集`,
    imageConfigId,
    videoConfigId,
    // 视频分辨率在创建集时固定（480p/720p/1080p），后续可通过 PUT 修改；各视频适配器再映射为厂商档位
    resolution: ['480p', '720p', '1080p'].includes(body.resolution) ? body.resolution : '720p',
    createdAt: ts,
    updatedAt: ts,
  })

  const [ep] = await db.select().from(schema.episodes)
    .where(eq(schema.episodes.id, getInsertId(res)))
  return success(c, {
    id: ep.id,
    episode_number: ep.episodeNumber,
    title: ep.title,
    image_config_id: ep.imageConfigId,
    video_config_id: ep.videoConfigId,
    resolution: ep.resolution,
  })
})

// PUT /episodes/:id - Update episode fields
app.put('/:id', async (c) => {
  const id = Number(c.req.param('id'))
  const body = await c.req.json()

  const allowed = ['content', 'script_content', 'title', 'description', 'status', 'resolution']
  const updates: Record<string, any> = {}
  for (const key of allowed) {
    if (key in body) updates[key] = body[key]
  }
  if (Object.keys(updates).length === 0) return badRequest(c, '没有可更新的字段')
  if ('resolution' in updates && !['480p', '720p', '1080p'].includes(updates.resolution)) {
    return badRequest(c, 'resolution 只支持 480p / 720p / 1080p')
  }

  // Map snake_case to camelCase for drizzle
  const drizzleUpdates: Record<string, any> = { updatedAt: now() }
  if ('content' in updates) drizzleUpdates.content = updates.content
  if ('script_content' in updates) drizzleUpdates.scriptContent = updates.script_content
  if ('title' in updates) drizzleUpdates.title = updates.title
  if ('description' in updates) drizzleUpdates.description = updates.description
  if ('status' in updates) drizzleUpdates.status = updates.status
  if ('resolution' in updates) drizzleUpdates.resolution = updates.resolution

  await db.update(schema.episodes).set(drizzleUpdates).where(eq(schema.episodes.id, id))
  return success(c)
})

// DELETE /episodes/:id - Soft delete episode（其分镜/生成记录保留但不可达）
app.delete('/:id', async (c) => {
  const id = Number(c.req.param('id'))
  const [ep] = await db.select().from(schema.episodes).where(eq(schema.episodes.id, id))
  if (!ep) return notFound(c, '剧集不存在')
  await db.update(schema.episodes).set({ deletedAt: now(), updatedAt: now() })
    .where(eq(schema.episodes.id, id))
  return success(c)
})

// GET /episodes/:id/characters — characters linked to this episode (with styling cards)
app.get('/:id/characters', async (c) => {
  const episodeId = Number(c.req.param('id'))
  const links = await db.select().from(schema.episodeCharacters)
    .where(eq(schema.episodeCharacters.episodeId, episodeId))
  const charIds = links.map(l => l.characterId)
  if (!charIds.length) return success(c, [])
  const allChars = await db.select().from(schema.characters)
  const result = allChars.filter(ch => charIds.includes(ch.id) && !ch.deletedAt)
  return success(c, await serializeCharactersWithStylings(result))
})

// GET /episodes/:id/scenes — scenes linked to this episode
app.get('/:id/scenes', async (c) => {
  const episodeId = Number(c.req.param('id'))
  const links = await db.select().from(schema.episodeScenes)
    .where(eq(schema.episodeScenes.episodeId, episodeId))
  const sceneIds = links.map(l => l.sceneId)
  if (!sceneIds.length) return success(c, [])
  const allScenes = await db.select().from(schema.scenes)
  const result = allScenes.filter(sc => sceneIds.includes(sc.id) && !sc.deletedAt)
  return success(c, toSnakeCaseArray(result))
})

// GET /episodes/:id/props — props linked to this episode
app.get('/:id/props', async (c) => {
  const episodeId = Number(c.req.param('id'))
  const links = await db.select().from(schema.episodeProps)
    .where(eq(schema.episodeProps.episodeId, episodeId))
  const propIds = links.map(l => l.propId)
  if (!propIds.length) return success(c, [])
  const allProps = await db.select().from(schema.props)
  const result = allProps.filter(p => propIds.includes(p.id) && !p.deletedAt)
  return success(c, toSnakeCaseArray(result))
})

// POST /episodes/:id/extract — 异步提取资产（target: characters | scenes | props），立即返回，前端轮询状态
app.post('/:id/extract', async (c) => {
  const id = Number(c.req.param('id'))
  const body = await c.req.json()
  const target = body.target as ExtractTarget
  if (!EXTRACT_TARGETS.includes(target)) return badRequest(c, 'target 必须是 characters / scenes / props')
  const [ep] = await db.select().from(schema.episodes).where(eq(schema.episodes.id, id))
  if (!ep) return notFound(c, '剧集不存在')
  const started = startExtraction(ep.id, ep.dramaId, target, { model: body.model || undefined, configId: body.config_id ?? undefined })
  return success(c, { target, status: 'running', already_running: !started })
})

// GET /episodes/:id/extract-status — 查询三类资产提取任务状态
app.get('/:id/extract-status', async (c) => {
  const id = Number(c.req.param('id'))
  return success(c, getExtractionStatus(id))
})

// POST /episodes/:id/generate-video-prompts — 异步批量为缺少视频提示词的分镜生成（立即返回，前端轮询状态）
app.post('/:id/generate-video-prompts', async (c) => {
  const id = Number(c.req.param('id'))
  const body = await c.req.json().catch(() => ({}))
  const [ep] = await db.select().from(schema.episodes).where(eq(schema.episodes.id, id))
  if (!ep) return notFound(c, '剧集不存在')
  const storyboardIds = Array.isArray(body.storyboard_ids)
    ? body.storyboard_ids.map(Number).filter((n: number) => Number.isInteger(n) && n > 0)
    : undefined
  const result = await startVideoPromptBatch(ep.id, ep.dramaId, { model: body.model || undefined, configId: body.config_id ?? undefined }, storyboardIds)
  if (result.total === -1) return success(c, { started: false, status: 'running', already_running: true })
  if (!result.started) return success(c, { started: false, status: 'idle', total: 0 })
  return success(c, { started: true, status: 'running', total: result.total })
})

// GET /episodes/:id/video-prompts-status — 查询批量视频提示词任务状态
app.get('/:id/video-prompts-status', async (c) => {
  const id = Number(c.req.param('id'))
  return success(c, getVideoPromptBatchStatus(id))
})

// POST /episodes/:id/generate-storyboard-images — 按需批量生成多格分镜故事板（默认携带上一镜尾帧+多参，不自动覆写 video_prompt）
app.post('/:id/generate-storyboard-images', async (c) => {
  const id = Number(c.req.param('id'))
  const body = await c.req.json().catch(() => ({}))
  const [ep] = await db.select().from(schema.episodes).where(eq(schema.episodes.id, id))
  if (!ep) return notFound(c, '剧集不存在')

  const sbs = await db.select().from(schema.storyboards)
    .where(eq(schema.storyboards.episodeId, id))
    .orderBy(asc(schema.storyboards.storyboardNumber), asc(schema.storyboards.id))

  const requestedIds: number[] | null = Array.isArray(body.storyboard_ids) && body.storyboard_ids.length
    ? body.storyboard_ids.map(Number).filter((n: number) => Number.isInteger(n) && n > 0)
    : null
  const force = body.force === true
  const autoRewritePrompt = body.auto_rewrite_prompt === true
  const includePrevTail = body.include_prev_tail !== false
  const includeBlockingForComplex = body.include_blocking_for_complex === true

  const targets = sbs.filter(sb => {
    if (sb.deletedAt) return false
    if (requestedIds) return requestedIds.includes(sb.id)
    return force || !String(sb.composedImage || '').trim()
  })

  const taskIds: number[] = []
  const blockingTaskIds: number[] = []
  const submittedStoryboardIds: number[] = []
  const errors: Array<{ storyboard_id: number; error: string }> = []
  for (const sb of targets) {
    try {
      if (includeBlockingForComplex && !String(sb.blockingImage || '').trim()) {
        const ctx = await collectStoryboardAssetContext(sb.id)
        if (ctx.isComplexBlocking) {
          const bRes = await generateBlockingStoryboardSheet(sb.id, {
            model: body.model || undefined,
            configId: body.config_id ? Number(body.config_id) : undefined,
            autoGenerateStoryboard: true,
            autoRewritePrompt,
            includePrevTail,
            visionModel: body.vision_model || undefined,
            visionConfigId: body.vision_config_id ? Number(body.vision_config_id) : undefined,
          })
          blockingTaskIds.push(bRes.task_id)
          taskIds.push(bRes.task_id)
          submittedStoryboardIds.push(sb.id)
          continue
        }
      }
      const res = await generateStoryboardSheet(sb.id, {
        model: body.model || undefined,
        configId: body.config_id ? Number(body.config_id) : undefined,
        autoRewritePrompt,
        includePrevTail,
        visionModel: body.vision_model || undefined,
        visionConfigId: body.vision_config_id ? Number(body.vision_config_id) : undefined,
      })
      taskIds.push(res.task_id)
      submittedStoryboardIds.push(sb.id)
    } catch (err: any) {
      errors.push({ storyboard_id: sb.id, error: err?.message || '提交故事板生成失败' })
    }
  }

  return success(c, {
    episode_id: id,
    task_ids: taskIds,
    blocking_task_ids: blockingTaskIds,
    storyboard_ids: submittedStoryboardIds,
    count: taskIds.length,
    auto_rewrite_prompt: autoRewritePrompt,
    include_prev_tail: includePrevTail,
    include_blocking_for_complex: includeBlockingForComplex,
    errors,
  })
})

// POST /episodes/:id/generate-videos — 同集视频批量生成（默认 sequential 顺序链式 + 前镜尾帧自动衔接下一镜提示词）
app.post('/:id/generate-videos', async (c) => {
  const id = Number(c.req.param('id'))
  const body = await c.req.json().catch(() => ({}))
  const [ep] = await db.select().from(schema.episodes).where(eq(schema.episodes.id, id))
  if (!ep) return notFound(c, '剧集不存在')

  const mode = body.mode === 'concurrent' ? 'concurrent' : 'sequential'
  const storyboardIds = Array.isArray(body.storyboard_ids)
    ? body.storyboard_ids.map(Number).filter((n: number) => Number.isInteger(n) && n > 0)
    : undefined

  const result = await startEpisodeVideoChain(id, {
    mode,
    chainPrevTail: body.chain_prev_tail !== false,
    storyboardIds,
    model: body.model || undefined,
    configId: body.config_id ? Number(body.config_id) : undefined,
    visionModel: body.vision_model || undefined,
    visionConfigId: body.vision_config_id ? Number(body.vision_config_id) : undefined,
    forceNew: body.force_new === true,
  })

  return success(c, {
    started: result.started,
    already_running: Boolean(result.already_running),
    ...result.status,
  })
})

// GET /episodes/:id/video-chain-status — 查询同集顺序链式/批量视频生成状态
app.get('/:id/video-chain-status', async (c) => {
  const id = Number(c.req.param('id'))
  return success(c, getEpisodeVideoChainStatus(id))
})

// POST /episodes/:id/video-chain-cancel — 取消同集链式队列中尚未提交的后续镜头
app.post('/:id/video-chain-cancel', async (c) => {
  const id = Number(c.req.param('id'))
  return success(c, cancelEpisodeVideoChain(id))
})

// POST /episodes/:id/prelay-audio — 外部 Agent 整集「SeedAudio 原声先行」批量预录（返回每镜 WAV + 字幕时间戳，供本地 Blender 驱动白模）
app.post('/:id/prelay-audio', async (c) => {
  const id = Number(c.req.param('id'))
  const [ep] = await db.select().from(schema.episodes).where(eq(schema.episodes.id, id))
  if (!ep) return notFound(c, '剧集不存在')
  const body = await c.req.json().catch(() => ({}))
  const rawMode = String(body?.mode || '').trim()
  const mode = rawMode === 'seedaudio' || rawMode === 'seed_audio'
    ? 'seed_audio'
    : rawMode === 'tts_foley'
      ? 'tts_foley'
      : 'auto'
  const rawSpeechRate = body?.speech_rate ?? body?.speechRate
  const speechRate = rawSpeechRate !== undefined && rawSpeechRate !== null && rawSpeechRate !== '' && Number.isFinite(Number(rawSpeechRate))
    ? Number(rawSpeechRate)
    : undefined
  const includeBgm = Boolean(body?.include_bgm ?? body?.includeBgm)
  const rawBgmStyle = body?.bgm_style ?? body?.bgmStyle
  const bgmStyle = typeof rawBgmStyle === 'string' && rawBgmStyle.trim() ? rawBgmStyle.trim() : undefined
  const rawSbIds = body?.storyboard_ids ?? body?.storyboardIds
  const storyboardIds = Array.isArray(rawSbIds)
    ? rawSbIds.map(Number).filter((n: number) => Number.isInteger(n) && n > 0)
    : undefined
  const rawShotPrompts = body?.shot_prompts ?? body?.shotPrompts ?? body?.prompts
  let shotPrompts: Record<string, any> | undefined
  if (Array.isArray(rawShotPrompts)) {
    shotPrompts = {}
    for (const entry of rawShotPrompts) {
      if (!entry || typeof entry !== 'object') continue
      const key = entry.shot != null
        ? String(entry.shot)
        : entry.storyboard_number != null
          ? String(entry.storyboard_number)
          : entry.storyboard_id != null
            ? `id:${entry.storyboard_id}`
            : ''
      if (key) shotPrompts[key] = entry
    }
  } else if (rawShotPrompts && typeof rawShotPrompts === 'object') {
    shotPrompts = rawShotPrompts
  }
  const syncDuration = body?.sync_duration === false || body?.syncDuration === false ? false : true
  const rawTailPad = body?.tail_pad_sec ?? body?.tailPadSec
  const tailPadSec = rawTailPad !== undefined && rawTailPad !== null && rawTailPad !== '' && Number.isFinite(Number(rawTailPad))
    ? Number(rawTailPad)
    : undefined
  try {
    const res = await generateEpisodePrelayAudio(id, {
      storyboardIds,
      mode,
      speechRate,
      includeBgm,
      bgmStyle,
      shotPrompts,
      syncDuration,
      tailPadSec,
    })
    return success(c, res)
  } catch (err: any) {
    return badRequest(c, err?.message || '整集 SeedAudio 原声预录失败')
  }
})

// POST /episodes/:id/dub-clay — 为整集白模逐镜配「角色对白 + 物理动作音效」（可选由 SeedAudio 同步生成原生 BGM）
app.post('/:id/dub-clay', async (c) => {
  const id = Number(c.req.param('id'))
  const [ep] = await db.select().from(schema.episodes).where(eq(schema.episodes.id, id))
  if (!ep) return notFound(c, '剧集不存在')
  const body = await c.req.json().catch(() => ({}))
  const rawMode = String(body?.mode || '').trim()
  const mode = rawMode === 'seedaudio' || rawMode === 'seed_audio'
    ? 'seed_audio'
    : rawMode === 'tts_foley'
      ? 'tts_foley'
      : 'auto'
  const rawRefVideo = String(body?.ref_video ?? body?.refVideo ?? '').trim()
  const refVideo = rawRefVideo === 'none' || rawRefVideo === 'always' ? rawRefVideo : 'auto'
  const rawSpeechRate = body?.speech_rate ?? body?.speechRate
  const speechRate = rawSpeechRate !== undefined && rawSpeechRate !== null && rawSpeechRate !== '' && Number.isFinite(Number(rawSpeechRate))
    ? Number(rawSpeechRate)
    : undefined
  const includeBgm = Boolean(body?.include_bgm ?? body?.includeBgm)
  const rawBgmStyle = body?.bgm_style ?? body?.bgmStyle
  const bgmStyle = typeof rawBgmStyle === 'string' && rawBgmStyle.trim() ? rawBgmStyle.trim() : undefined
  const rawSbIds = body?.storyboard_ids ?? body?.storyboardIds
  const storyboardIds = Array.isArray(rawSbIds)
    ? rawSbIds.map(Number).filter((n: number) => Number.isInteger(n) && n > 0)
    : undefined
  try {
    const res = await dubEpisodeClayAudio(id, { storyboardIds, mode, refVideo, speechRate, includeBgm, bgmStyle })
    return success(c, res)
  } catch (err: any) {
    return badRequest(c, err?.message || '整集白模配声失败')
  }
})

// POST /episodes/:id/merge-clay-animatic — 将整集已生成的 3D 白模预演拼接为单条整集白模粗剪片 MP4（可选仅在预览轨叠加侧链闪避 BGM）
app.post('/:id/merge-clay-animatic', async (c) => {
  const id = Number(c.req.param('id'))
  const [ep] = await db.select().from(schema.episodes).where(eq(schema.episodes.id, id))
  if (!ep) return notFound(c, '剧集不存在')
  const body = await c.req.json().catch(() => ({}))
  try {
    const res = await mergeEpisodeClayAnimatic(id, {
      withBgm: Boolean(body?.with_bgm ?? body?.withBgm),
      bgmId: body?.bgm_id != null ? Number(body.bgm_id) : (body?.bgmId != null ? Number(body.bgmId) : null),
      bgmVolume: body?.bgm_volume != null ? Number(body.bgm_volume) : (body?.bgmVolume != null ? Number(body.bgmVolume) : undefined),
    })
    return success(c, res)
  } catch (err: any) {
    return badRequest(c, err?.message || '整集白模粗剪合并失败')
  }
})

// GET /episodes/:id/storyboard-rewrite-status — 查询当前正在自动执行 VLM 看图重写视频提示词的分镜 ID
app.get('/:id/storyboard-rewrite-status', async (c) => {
  const id = Number(c.req.param('id'))
  return success(c, {
    episode_id: id,
    rewriting_storyboard_ids: getRewritingStoryboardIdsForEpisode(id),
  })
})

// GET /episodes/:episode_id/storyboards
app.get('/:episode_id/storyboards', async (c) => {
  const episodeId = Number(c.req.param('episode_id'))
  const rows = await db.select().from(schema.storyboards)
    .where(eq(schema.storyboards.episodeId, episodeId))
    .orderBy(asc(schema.storyboards.storyboardNumber), asc(schema.storyboards.id))

  const links = await db.select().from(schema.storyboardCharacters)
  const charIdsByStoryboard = new Map<number, number[]>()
  const charStylingsByStoryboard = new Map<number, Record<string, number>>()
  for (const link of links) {
    const arr = charIdsByStoryboard.get(link.storyboardId) || []
    arr.push(link.characterId)
    charIdsByStoryboard.set(link.storyboardId, arr)
    if (link.stylingId != null) {
      const stMap = charStylingsByStoryboard.get(link.storyboardId) || {}
      stMap[String(link.characterId)] = link.stylingId
      charStylingsByStoryboard.set(link.storyboardId, stMap)
    }
  }

  const propLinks = await db.select().from(schema.storyboardProps)
  const propIdsByStoryboard = new Map<number, number[]>()
  for (const link of propLinks) {
    const arr = propIdsByStoryboard.get(link.storyboardId) || []
    arr.push(link.propId)
    propIdsByStoryboard.set(link.storyboardId, arr)
  }

  const [epRow] = await db.select({ dramaId: schema.episodes.dramaId }).from(schema.episodes).where(eq(schema.episodes.id, episodeId))
  const dramaCharsForColor = epRow
    ? (await db.select().from(schema.characters).where(and(eq(schema.characters.dramaId, epRow.dramaId), isNull(schema.characters.deletedAt))))
    : []
  const { charColorById } = buildDramaClayColorRegistry(dramaCharsForColor)

  const episodeCharLinks = await db.select().from(schema.episodeCharacters)
    .where(eq(schema.episodeCharacters.episodeId, episodeId))
  const episodeCharIds = episodeCharLinks.map(link => link.characterId)
  const allChars = (await db.select().from(schema.characters))
    .filter(ch => episodeCharIds.includes(ch.id) && !ch.deletedAt)
  const stylingsByChar = await getStylingsByCharacterIds(allChars.map(c => c.id))

  const episodePropLinks = await db.select().from(schema.episodeProps)
    .where(eq(schema.episodeProps.episodeId, episodeId))
  const episodePropIds = episodePropLinks.map(link => link.propId)
  const allProps = (await db.select().from(schema.props))
    .filter(p => episodePropIds.includes(p.id) && !p.deletedAt)

  const allScenes = (await db.select({ id: schema.scenes.id, location: schema.scenes.location }).from(schema.scenes)
    .where(isNull(schema.scenes.deletedAt)))
  const scenesById = new Map(allScenes.map(s => [s.id, s]))

  const activeRows = rows.filter(r => !r.deletedAt)
  const sequenceMetaBySb = computeStoryboardSequenceMetadata(activeRows, {
    scenesById,
    charIdsByStoryboard,
  })
  return success(c, activeRows.map((row, idx) => {
    const rawStylingMap = charStylingsByStoryboard.get(row.id) || {}
    const validStylingMap: Record<string, number> = {}
    const boundChars = allChars
      .filter(ch => (charIdsByStoryboard.get(row.id) || []).includes(ch.id))
      .map(ch => {
        const charStylings = stylingsByChar.get(ch.id) || []
        const requestedStylingId = rawStylingMap[String(ch.id)]
        const activeStyling = requestedStylingId ? charStylings.find(s => s.id === requestedStylingId) : undefined
        if (activeStyling) validStylingMap[String(ch.id)] = activeStyling.id
        return {
          ...toSnakeCase(ch),
          stylings: charStylings.map(s => toSnakeCase(s)),
          selected_styling_id: activeStyling ? activeStyling.id : null,
          selected_styling_name: activeStyling ? activeStyling.name : null,
          effective_image_url: activeStyling ? (activeStyling.imageUrl || '') : (ch.imageUrl || ''),
          clay_color: charColorById.get(ch.id) || null,
        }
      })
    const boundProps = allProps
      .filter(p => (propIdsByStoryboard.get(row.id) || []).includes(p.id))
      .map(p => toSnakeCase(p))
    const prevRow = idx > 0 ? activeRows[idx - 1] : null
    const isComplexBlocking = detectComplexBlockingShot({
      characterCount: boundChars.length,
      propCount: boundProps.length,
      description: row.description,
      atmosphere: row.atmosphere,
      blockingImage: row.blockingImage,
    })

    const seqMeta = sequenceMetaBySb.get(row.id)
    return {
      ...toSnakeCase(row),
      character_ids: charIdsByStoryboard.get(row.id) || [],
      character_stylings: validStylingMap,
      prop_ids: propIdsByStoryboard.get(row.id) || [],
      characters: boundChars,
      props: boundProps,
      prev_tail_frame_image: prevRow?.lastFrameImage || null,
      prev_storyboard_id: prevRow?.id ?? null,
      prev_tail_gate: seqMeta?.prev_tail_gate || { allowed: false, reason: 'first_shot' },
      sequence_info: seqMeta?.sequence_info || null,
      is_complex_blocking: isComplexBlocking,
      has_clay_video: Boolean(row.clayVideoUrl?.trim()),
    }
  }))
})

// GET /episodes/:id/pipeline-status — 流水线进度
// GET /episodes/:id/generation-tasks — 按集聚合 sys_task + video_merges
// sys_task 无 episode_id,通过 storyboard/scene/character/prop 关联键归属到当前集
app.get('/:id/generation-tasks', async (c) => {
  const episodeId = Number(c.req.param('id'))
  const [ep] = await db.select().from(schema.episodes).where(eq(schema.episodes.id, episodeId))
  if (!ep) return notFound(c, '剧集不存在')

  const sbs = await db.select().from(schema.storyboards).where(eq(schema.storyboards.episodeId, episodeId))
  const storyboardIds = new Set(sbs.map(s => s.id))

  const epScenes = await db.select().from(schema.episodeScenes).where(eq(schema.episodeScenes.episodeId, episodeId))
  const sceneIds = new Set(epScenes.map(r => r.sceneId))
  // 兼容 scenes.episodeId 直挂的旧数据
  const directScenes = await db.select().from(schema.scenes).where(eq(schema.scenes.episodeId, episodeId))
  directScenes.forEach(s => sceneIds.add(s.id))

  const epChars = await db.select().from(schema.episodeCharacters).where(eq(schema.episodeCharacters.episodeId, episodeId))
  const characterIds = new Set(epChars.map(r => r.characterId))

  const dramaProps = await db.select().from(schema.props).where(eq(schema.props.dramaId, ep.dramaId))
  const propIds = new Set(dramaProps.map(p => p.id))

  const allTasks = await db.select().from(schema.sysTask).where(eq(schema.sysTask.dramaId, ep.dramaId))
  const tasks = allTasks
    .filter(t =>
      (t.storyboardId && storyboardIds.has(t.storyboardId)) ||
      (t.sceneId && sceneIds.has(t.sceneId)) ||
      (t.characterId && characterIds.has(t.characterId)) ||
      (t.propId && propIds.has(t.propId))
    )
    .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''))

  const merges = (await db.select().from(schema.videoMerges)
    .where(and(eq(schema.videoMerges.episodeId, episodeId), isNull(schema.videoMerges.deletedAt))))
    .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''))
    .slice(0, 20)

  const serializedTasks = toSnakeCaseArray(tasks).map((row: any) => {
    let cost = null
    if (row.cost_info) {
      try { cost = JSON.parse(row.cost_info) } catch {}
    }
    return { ...row, cost }
  })

  let totalUsd = 0
  let totalCny = 0
  let imageUsd = 0
  let videoUsd = 0
  let billedCount = 0
  for (const row of serializedTasks) {
    if (row.status === 'failed' || !row.cost || typeof row.cost.cost_usd !== 'number') continue
    totalUsd += row.cost.cost_usd
    totalCny += row.cost.cost_cny || 0
    if (row.type === 'image') imageUsd += row.cost.cost_usd
    else if (row.type === 'video') videoUsd += row.cost.cost_usd
    billedCount++
  }

  return success(c, {
    tasks: serializedTasks,
    merges: toSnakeCaseArray(merges),
    firemux_cost_summary: billedCount > 0
      ? {
          total_usd: Math.round(totalUsd * 1_000_000) / 1_000_000,
          total_cny: Math.round(totalCny * 10_000) / 10_000,
          image_usd: Math.round(imageUsd * 1_000_000) / 1_000_000,
          video_usd: Math.round(videoUsd * 1_000_000) / 1_000_000,
          task_count: billedCount,
        }
      : null,
  })
})

app.get('/:id/pipeline-status', async (c) => {
  const episodeId = Number(c.req.param('id'))
  const [ep] = await db.select().from(schema.episodes).where(eq(schema.episodes.id, episodeId))
  if (!ep) return notFound(c, '剧集不存在')

  const chars = await db.select().from(schema.characters).where(eq(schema.characters.dramaId, ep.dramaId))
  const scenes = await db.select().from(schema.scenes).where(eq(schema.scenes.dramaId, ep.dramaId))
  const sbs = await db.select().from(schema.storyboards).where(eq(schema.storyboards.episodeId, episodeId))
  const merges = await db.select().from(schema.videoMerges).where(eq(schema.videoMerges.episodeId, episodeId))

  const activeSbs = sbs.filter(s => !s.deletedAt)
  const sbsWithImage = activeSbs.filter(s => s.composedImage)
  const sbsWithClay = activeSbs.filter(s => s.clayVideoUrl)
  const sbsWithVideo = activeSbs.filter(s => s.videoUrl)
  const latestMerge = merges[merges.length - 1]

  function stepStatus(done: boolean, partial?: boolean) {
    if (done) return 'done'
    if (partial) return 'partial'
    return 'pending'
  }

  return success(c, {
    episode_id: episodeId,
    steps: {
      script_rewrite: { status: ep.scriptContent ? 'done' : (ep.content ? 'ready' : 'pending') },
      extract_characters: { status: stepStatus(chars.length > 0), count: chars.length },
      extract_scenes: { status: stepStatus(scenes.length > 0), count: scenes.length },
      extract_storyboards: { status: stepStatus(activeSbs.length > 0), count: activeSbs.length },
      generate_clay_previs: { status: stepStatus(sbsWithClay.length === activeSbs.length && activeSbs.length > 0, sbsWithClay.length > 0), completed: sbsWithClay.length, total: activeSbs.length },
      generate_images: { status: stepStatus(sbsWithImage.length === activeSbs.length && activeSbs.length > 0, sbsWithImage.length > 0), completed: sbsWithImage.length, total: activeSbs.length },
      generate_videos: { status: stepStatus(sbsWithVideo.length === activeSbs.length && activeSbs.length > 0, sbsWithVideo.length > 0), completed: sbsWithVideo.length, total: activeSbs.length },
      merge_episode: { status: latestMerge?.status === 'completed' ? 'done' : (latestMerge ? latestMerge.status : 'pending'), merged_url: latestMerge?.mergedUrl },
    },
  })
})

// GET /episodes/:id/snapshots?type=script|storyboards — 列出剧本或分镜历史快照
app.get('/:id/snapshots', async (c) => {
  const episodeId = Number(c.req.param('id'))
  const rawType = c.req.query('type')
  const type: SnapshotType | undefined = rawType === 'script' || rawType === 'storyboards' ? rawType : undefined
  return success(c, await listEpisodeSnapshots(episodeId, type))
})

// POST /episodes/:id/snapshots — 手动创建当前状态的快照
app.post('/:id/snapshots', async (c) => {
  const episodeId = Number(c.req.param('id'))
  const body = await c.req.json().catch(() => ({}))
  const type: SnapshotType = body?.type === 'storyboards' ? 'storyboards' : 'script'
  const label = typeof body?.label === 'string' && body.label.trim() ? body.label.trim() : '手动保存快照'
  const id = type === 'storyboards'
    ? await captureStoryboardsSnapshot(episodeId, label)
    : await captureScriptSnapshot(episodeId, label)
  if (!id) return badRequest(c, type === 'storyboards' ? '当前暂无可备份的分镜' : '当前暂无可备份的剧本')
  return success(c, { id, snapshot_type: type })
})

// POST /episodes/:id/snapshots/:snapshotId/restore — 一键回滚至指定历史快照
app.post('/:id/snapshots/:snapshotId/restore', async (c) => {
  const episodeId = Number(c.req.param('id'))
  const snapshotId = Number(c.req.param('snapshotId'))
  try {
    const res = await restoreEpisodeSnapshot(episodeId, snapshotId)
    return success(c, { restored: true, snapshot_type: res.snapshotType })
  } catch (err: any) {
    return badRequest(c, err?.message || '回滚快照失败')
  }
})

export default app
