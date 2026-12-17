import { Hono } from 'hono'
import { and, asc, eq, inArray, isNull } from 'drizzle-orm'
import { db, getInsertId, schema } from '../db/index.js'
import { success, created, now, badRequest } from '../utils/response.js'
import { toSnakeCase } from '../utils/transform.js'
import { logTaskError, logTaskPayload, logTaskStart, logTaskSuccess } from '../utils/task-logger.js'
import {
  deriveStoryboardStagingPlan,
  generateBlockingStoryboardSheet,
  generateStoryboardSheet,
  parseStagingJson,
  rewriteVideoPromptFromStoryboard,
  syncNextShotPromptWithPrevTail,
  synthesizeDirectorStoryboardPrompt,
  type StagingPlanSpec,
} from '../services/storyboard-pipeline.js'
import {
  clearStoryboardClayRender,
  importStoryboardClayRender,
  syncClaySceneToVideoPrompt,
} from '../services/clay-render.js'
import { dubStoryboardClayAudio, generateStoryboardPrelayAudio } from '../services/clay-audio.js'

const app = new Hono()

function normalizeCharacterStylingsInput(raw: unknown): Map<number, number | null> {
  const map = new Map<number, number | null>()
  if (!raw) return map
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue
      const cid = Number((item as any).character_id ?? (item as any).characterId)
      const sidRaw = (item as any).styling_id ?? (item as any).stylingId
      const sid = sidRaw == null || sidRaw === '' ? null : Number(sidRaw)
      if (Number.isInteger(cid) && cid > 0) {
        map.set(cid, sid != null && Number.isInteger(sid) && sid > 0 ? sid : null)
      }
    }
    return map
  }
  if (typeof raw === 'object') {
    for (const [k, v] of Object.entries(raw as Record<string, any>)) {
      const cid = Number(k)
      const sid = v == null || v === '' ? null : Number(v)
      if (Number.isInteger(cid) && cid > 0) {
        map.set(cid, sid != null && Number.isInteger(sid) && sid > 0 ? sid : null)
      }
    }
  }
  return map
}

async function sanitizeStylingMap(characterIds: number[], candidateMap: Map<number, number | null>): Promise<Map<number, number | null>> {
  const clean = new Map<number, number | null>()
  if (!characterIds.length || !candidateMap.size) return clean
  const validRows = await db.select({ id: schema.characterStylings.id, characterId: schema.characterStylings.characterId })
    .from(schema.characterStylings)
    .where(and(inArray(schema.characterStylings.characterId, characterIds), isNull(schema.characterStylings.deletedAt)))
  const validByChar = new Map<number, Set<number>>()
  for (const r of validRows) {
    const s = validByChar.get(r.characterId) || new Set<number>()
    s.add(r.id)
    validByChar.set(r.characterId, s)
  }
  for (const cid of characterIds) {
    const sid = candidateMap.get(cid) ?? null
    clean.set(cid, sid && validByChar.get(cid)?.has(sid) ? sid : null)
  }
  return clean
}

async function syncStoryboardCharacters(
  storyboardId: number,
  characterIds: number[],
  explicitStylings?: unknown,
) {
  const existingLinks = await db.select().from(schema.storyboardCharacters)
    .where(eq(schema.storyboardCharacters.storyboardId, storyboardId))
  const mergedStylings = new Map<number, number | null>()
  for (const link of existingLinks) {
    if (link.stylingId != null) mergedStylings.set(link.characterId, link.stylingId)
  }
  if (explicitStylings !== undefined) {
    // 若传入的是完整对象映射，未出现在对象里的角色视为回退默认造型（null）
    if (explicitStylings && typeof explicitStylings === 'object' && !Array.isArray(explicitStylings)) {
      mergedStylings.clear()
    }
    for (const [cid, sid] of normalizeCharacterStylingsInput(explicitStylings)) {
      mergedStylings.set(cid, sid)
    }
  }

  await db.delete(schema.storyboardCharacters)
    .where(eq(schema.storyboardCharacters.storyboardId, storyboardId))

  const uniqueIds = [...new Set((characterIds || []).filter(Boolean))]
  if (!uniqueIds.length) return

  const validStylings = await sanitizeStylingMap(uniqueIds, mergedStylings)
  for (const characterId of uniqueIds) {
    await db.insert(schema.storyboardCharacters).values({
      storyboardId,
      characterId,
      stylingId: validStylings.get(characterId) ?? null,
    })
  }
}

async function getStoryboardCharacterIds(storyboardId: number) {
  const links = await db.select().from(schema.storyboardCharacters)
    .where(eq(schema.storyboardCharacters.storyboardId, storyboardId))
  return links.map(link => link.characterId)
}

async function getStoryboardCharacterStylings(storyboardId: number): Promise<Record<string, number>> {
  const links = await db.select().from(schema.storyboardCharacters)
    .where(eq(schema.storyboardCharacters.storyboardId, storyboardId))
  const out: Record<string, number> = {}
  for (const link of links) {
    if (link.stylingId != null) out[String(link.characterId)] = link.stylingId
  }
  return out
}

async function syncStoryboardProps(storyboardId: number, propIds: number[]) {
  await db.delete(schema.storyboardProps)
    .where(eq(schema.storyboardProps.storyboardId, storyboardId))

  const uniqueIds = [...new Set((propIds || []).filter(Boolean))]
  if (!uniqueIds.length) return

  for (const propId of uniqueIds) {
    await db.insert(schema.storyboardProps).values({
      storyboardId,
      propId,
    })
  }
}

async function getStoryboardPropIds(storyboardId: number) {
  const links = await db.select().from(schema.storyboardProps)
    .where(eq(schema.storyboardProps.storyboardId, storyboardId))
  return links.map(link => link.propId)
}

async function validateStoryboardBindings(episodeId: number, sceneId: number | null | undefined, characterIds: number[] | undefined, propIds?: number[] | undefined) {
  const [ep] = await db.select().from(schema.episodes).where(eq(schema.episodes.id, episodeId))
  const dramaId = ep?.dramaId ?? null
  const ts = now()

  const sceneLinks = await db.select().from(schema.episodeScenes)
    .where(eq(schema.episodeScenes.episodeId, episodeId))
  const episodeSceneIds = new Set(sceneLinks.map(link => link.sceneId))
  const characterLinks = await db.select().from(schema.episodeCharacters)
    .where(eq(schema.episodeCharacters.episodeId, episodeId))
  const episodeCharacterIds = new Set(characterLinks.map(link => link.characterId))
  const propLinks = await db.select().from(schema.episodeProps)
    .where(eq(schema.episodeProps.episodeId, episodeId))
  const episodePropIds = new Set(propLinks.map(link => link.propId))

  if (sceneId != null && !episodeSceneIds.has(sceneId)) {
    const [scene] = dramaId != null
      ? await db.select().from(schema.scenes).where(and(eq(schema.scenes.id, sceneId), eq(schema.scenes.dramaId, dramaId), isNull(schema.scenes.deletedAt)))
      : []
    if (!scene) throw new Error('scene_id 必须来自当前剧目有效场景')
    await db.insert(schema.episodeScenes).values({ episodeId, sceneId, createdAt: ts })
    episodeSceneIds.add(sceneId)
  }

  for (const cid of characterIds || []) {
    if (episodeCharacterIds.has(cid)) continue
    const [ch] = dramaId != null
      ? await db.select().from(schema.characters).where(and(eq(schema.characters.id, cid), eq(schema.characters.dramaId, dramaId), isNull(schema.characters.deletedAt)))
      : []
    if (!ch) throw new Error('character_ids 必须来自当前剧目有效角色')
    await db.insert(schema.episodeCharacters).values({ episodeId, characterId: cid, createdAt: ts })
    episodeCharacterIds.add(cid)
  }

  for (const pid of propIds || []) {
    if (episodePropIds.has(pid)) continue
    const [prop] = dramaId != null
      ? await db.select().from(schema.props).where(and(eq(schema.props.id, pid), eq(schema.props.dramaId, dramaId), isNull(schema.props.deletedAt)))
      : []
    if (!prop) throw new Error('prop_ids 必须来自当前剧目有效道具')
    await db.insert(schema.episodeProps).values({ episodeId, propId: pid, createdAt: ts })
    episodePropIds.add(pid)
  }
}

/** 将指定集下的未删分镜按期望顺序或现有 (storyboardNumber, id) 顺序连续重排为 1..N */
async function compactEpisodeStoryboardNumbers(
  episodeId: number,
  orderedIds?: number[],
): Promise<Array<{ id: number; storyboard_number: number; title: string | null }>> {
  const rows = await db.select()
    .from(schema.storyboards)
    .where(and(eq(schema.storyboards.episodeId, episodeId), isNull(schema.storyboards.deletedAt)))
    .orderBy(asc(schema.storyboards.storyboardNumber), asc(schema.storyboards.id))

  if (!rows.length) return []

  let finalOrder = rows
  if (Array.isArray(orderedIds) && orderedIds.length > 0) {
    const byId = new Map(rows.map(r => [r.id, r]))
    const picked: typeof rows = []
    const seen = new Set<number>()
    for (const rawId of orderedIds) {
      const id = Number(rawId)
      if (!Number.isFinite(id) || seen.has(id)) continue
      const row = byId.get(id)
      if (!row) continue
      seen.add(id)
      picked.push(row)
    }
    for (const row of rows) {
      if (!seen.has(row.id)) picked.push(row)
    }
    finalOrder = picked
  }

  const ts = now()
  const out: Array<{ id: number; storyboard_number: number; title: string | null }> = []
  for (let i = 0; i < finalOrder.length; i++) {
    const targetNumber = i + 1
    const row = finalOrder[i]
    if (row.storyboardNumber !== targetNumber) {
      await db.update(schema.storyboards)
        .set({ storyboardNumber: targetNumber, updatedAt: ts })
        .where(eq(schema.storyboards.id, row.id))
    }
    out.push({ id: row.id, storyboard_number: targetNumber, title: row.title ?? null })
  }
  return out
}

// POST /storyboards/reorder — 整集一键连续重排分镜编号为 1..N
app.post('/reorder', async (c) => {
  const body = await c.req.json().catch(() => ({}))
  const episodeId = Number(body?.episode_id ?? body?.episodeId)
  if (!Number.isFinite(episodeId) || episodeId <= 0) {
    return badRequest(c, 'episode_id 必须为正整数')
  }
  const rawOrder = body?.ordered_storyboard_ids ?? body?.orderedStoryboardIds
  const orderedIds = Array.isArray(rawOrder)
    ? rawOrder.map((x: any) => Number(x)).filter((n: number) => Number.isFinite(n) && n > 0)
    : undefined

  logTaskStart('StoryboardAPI', 'reorder', { episodeId, orderedCount: orderedIds?.length || 0 })
  const reordered = await compactEpisodeStoryboardNumbers(episodeId, orderedIds)
  logTaskSuccess('StoryboardAPI', 'reorder', { episodeId, count: reordered.length })
  return success(c, {
    episode_id: episodeId,
    count: reordered.length,
    storyboards: reordered,
  })
})

// POST /storyboards
app.post('/', async (c) => {
  const body = await c.req.json()
  const ts = now()
  const rawShotNum = body.storyboard_number ?? body.shot_number
  let shotNumber = Number.isInteger(Number(rawShotNum)) && Number(rawShotNum) > 0
    ? Number(rawShotNum)
    : 0
  if (!shotNumber) {
    const existingRows = await db.select({ storyboardNumber: schema.storyboards.storyboardNumber })
      .from(schema.storyboards)
      .where(and(eq(schema.storyboards.episodeId, body.episode_id), isNull(schema.storyboards.deletedAt)))
    const maxNum = existingRows.reduce((m, r) => Math.max(m, Number(r.storyboardNumber) || 0), 0)
    shotNumber = maxNum + 1
  }

  let location = body.location ?? null
  if (!location && body.scene_id) {
    const [sceneRow] = await db.select({ location: schema.scenes.location })
      .from(schema.scenes)
      .where(eq(schema.scenes.id, Number(body.scene_id)))
    if (sceneRow?.location) location = sceneRow.location
  }

  logTaskStart('StoryboardAPI', 'create', {
    episodeId: body.episode_id,
    shotNumber,
    sceneId: body.scene_id,
    characterIds: body.character_ids,
  })
  logTaskPayload('StoryboardAPI', 'create body', body)
  await validateStoryboardBindings(body.episode_id, body.scene_id, body.character_ids, body.prop_ids)
  const res = await db.insert(schema.storyboards).values({
    episodeId: body.episode_id,
    storyboardNumber: shotNumber,
    title: body.title,
    description: body.description,
    shotType: body.shot_type ?? null,
    angle: body.angle ?? null,
    movement: body.movement ?? null,
    location,
    time: body.time ?? null,
    atmosphere: body.atmosphere ?? null,
    result: body.result ?? null,
    videoPrompt: body.video_prompt ?? null,
    imagePrompt: body.image_prompt ?? null,
    blockingPrompt: body.blocking_prompt ?? null,
    stagingJson: body.staging_json ?? null,
    bgmPrompt: body.bgm_prompt ?? null,
    soundEffect: body.sound_effect ?? null,
    sceneId: body.scene_id,
    duration: body.duration || 10,
    createdAt: ts,
    updatedAt: ts,
  })
  await syncStoryboardCharacters(getInsertId(res), body.character_ids || [], body.character_stylings)
  await syncStoryboardProps(getInsertId(res), body.prop_ids || [])
  const [result] = await db.select().from(schema.storyboards)
    .where(eq(schema.storyboards.id, getInsertId(res)))
  logTaskSuccess('StoryboardAPI', 'create', {
    storyboardId: result.id,
    episodeId: result.episodeId,
    shotNumber: result.storyboardNumber,
  })
  return created(c, {
    ...toSnakeCase(result),
    character_ids: await getStoryboardCharacterIds(result.id),
    character_stylings: await getStoryboardCharacterStylings(result.id),
    prop_ids: await getStoryboardPropIds(result.id),
  })
})

// PUT /storyboards/:id
app.put('/:id', async (c) => {
  const id = Number(c.req.param('id'))
  const body = await c.req.json()
  const [storyboard] = await db.select().from(schema.storyboards).where(eq(schema.storyboards.id, id))
  if (!storyboard) return badRequest(c, '镜头不存在')
  logTaskStart('StoryboardAPI', 'update', {
    storyboardId: id,
    episodeId: storyboard.episodeId,
    fields: Object.keys(body),
  })
  logTaskPayload('StoryboardAPI', 'update body', body)

  const fieldMap: Record<string, string> = {
    storyboard_number: 'storyboardNumber',
    title: 'title', description: 'description', shot_type: 'shotType',
    angle: 'angle', movement: 'movement', duration: 'duration',
    video_prompt: 'videoPrompt',
    image_prompt: 'imagePrompt',
    blocking_prompt: 'blockingPrompt',
    blocking_image: 'blockingImage',
    staging_json: 'stagingJson',
    clay_video_url: 'clayVideoUrl',
    clay_scene_json: 'claySceneJson',
    last_frame_image: 'lastFrameImage',
    scene_id: 'sceneId', location: 'location',
    time: 'time', atmosphere: 'atmosphere', result: 'result',
    bgm_prompt: 'bgmPrompt', sound_effect: 'soundEffect',
    video_url: 'videoUrl',
  }

  const updates: Record<string, any> = { updatedAt: now() }
  for (const [snakeKey, camelKey] of Object.entries(fieldMap)) {
    if (snakeKey in body) updates[camelKey] = body[snakeKey]
  }
  const rawShotNumUpdate = 'storyboard_number' in body ? body.storyboard_number : body.shot_number
  if (rawShotNumUpdate !== undefined && rawShotNumUpdate !== null) {
    const parsedNum = Math.round(Number(rawShotNumUpdate))
    if (Number.isFinite(parsedNum) && parsedNum > 0) {
      updates.storyboardNumber = parsedNum
    } else {
      delete updates.storyboardNumber
    }
  }

  await validateStoryboardBindings(
    storyboard.episodeId,
    'scene_id' in body ? body.scene_id : storyboard.sceneId,
    'character_ids' in body ? body.character_ids : await getStoryboardCharacterIds(id),
    'prop_ids' in body ? body.prop_ids : await getStoryboardPropIds(id),
  )

  await db.update(schema.storyboards).set(updates).where(eq(schema.storyboards.id, id))
  if ('character_ids' in body || 'character_stylings' in body) {
    const nextCharIds = 'character_ids' in body ? (body.character_ids || []) : await getStoryboardCharacterIds(id)
    await syncStoryboardCharacters(id, nextCharIds, body.character_stylings)
  }
  if ('prop_ids' in body) await syncStoryboardProps(id, body.prop_ids || [])
  logTaskSuccess('StoryboardAPI', 'update', {
    storyboardId: id,
    updatedFields: Object.keys(updates),
    characterIds: body.character_ids,
    propIds: body.prop_ids,
  })
  return success(c)
})

// POST /storyboards/:id/generate-storyboard-prompt — 将分镜升级为图1 标准电影多格台本绘画提示词
app.post('/:id/generate-storyboard-prompt', async (c) => {
  const id = Number(c.req.param('id'))
  const body = await c.req.json().catch(() => ({}))
  try {
    const result = await synthesizeDirectorStoryboardPrompt(id, {
      model: body.model || undefined,
      configId: body.config_id ? Number(body.config_id) : undefined,
    })
    return success(c, result)
  } catch (err: any) {
    return badRequest(c, err?.message || '生成分镜故事板提示词失败')
  }
})

// POST /storyboards/:id/derive-staging-plan — 推演并保存图2《场景与走位设计》站位骨架与机位方案
app.post('/:id/derive-staging-plan', async (c) => {
  const id = Number(c.req.param('id'))
  const body = await c.req.json().catch(() => ({}))
  try {
    const result = await deriveStoryboardStagingPlan(id, {
      model: body.model || undefined,
      configId: body.config_id ? Number(body.config_id) : undefined,
      useAi: body.use_ai !== false,
    })
    return success(c, result)
  } catch (err: any) {
    return badRequest(c, err?.message || '推演站位骨架失败')
  }
})

// POST /storyboards/:id/generate-blocking-image — 生成图2《场景与走位设计》俯视建筑走位与机位图
app.post('/:id/generate-blocking-image', async (c) => {
  const id = Number(c.req.param('id'))
  const body = await c.req.json().catch(() => ({}))
  try {
    const result = await generateBlockingStoryboardSheet(id, {
      model: body.model || undefined,
      configId: body.config_id ? Number(body.config_id) : undefined,
      stagingPlan: body.staging_plan || undefined,
      blockingPrompt: body.blocking_prompt || undefined,
      includePrevTail: body.include_prev_tail !== false,
      autoGenerateStoryboard: body.auto_generate_storyboard === true,
      autoRewritePrompt: body.auto_rewrite_prompt === true,
      visionModel: body.vision_model || undefined,
      visionConfigId: body.vision_config_id ? Number(body.vision_config_id) : undefined,
    })
    return created(c, result)
  } catch (err: any) {
    return badRequest(c, err?.message || '生成站位骨架故事板失败')
  }
})

// POST /storyboards/:id/sync-prev-tail — 提取紧邻上一镜的视频真实结尾帧并衔接注入当前镜 video_prompt 上下文
app.post('/:id/sync-prev-tail', async (c) => {
  const id = Number(c.req.param('id'))
  const body = await c.req.json().catch(() => ({}))
  try {
    const result = await syncNextShotPromptWithPrevTail(id, {
      visionModel: body.vision_model || undefined,
      visionConfigId: body.vision_config_id ? Number(body.vision_config_id) : undefined,
      useVision: body.use_vision !== false,
    })
    return success(c, result)
  } catch (err: any) {
    return badRequest(c, err?.message || '同步上一镜结尾帧衔接失败')
  }
})

// POST /storyboards/:id/generate-storyboard-image — 按需生成单镜多格叙事分镜故事板（默认参考上一镜尾帧 + 多参；默认不覆盖已有 video_prompt）
app.post('/:id/generate-storyboard-image', async (c) => {
  const id = Number(c.req.param('id'))
  const body = await c.req.json().catch(() => ({}))
  try {
    const result = await generateStoryboardSheet(id, {
      model: body.model || undefined,
      configId: body.config_id ? Number(body.config_id) : undefined,
      includePrevTail: body.include_prev_tail !== false,
      autoRewritePrompt: body.auto_rewrite_prompt === true,
      visionModel: body.vision_model || undefined,
      visionConfigId: body.vision_config_id ? Number(body.vision_config_id) : undefined,
    })
    return created(c, result)
  } catch (err: any) {
    return badRequest(c, err?.message || '生成分镜故事板失败')
  }
})

// POST /storyboards/:id/rewrite-video-prompt — 基于多格故事板图 + 参考图由多模态视觉模型重写高密度 video_prompt
app.post('/:id/rewrite-video-prompt', async (c) => {
  const id = Number(c.req.param('id'))
  const body = await c.req.json().catch(() => ({}))
  try {
    const result = await rewriteVideoPromptFromStoryboard(id, {
      model: body.vision_model || body.model || undefined,
      configId: body.vision_config_id ? Number(body.vision_config_id) : (body.config_id ? Number(body.config_id) : undefined),
      videoModel: body.video_model || undefined,
      videoConfigId: body.video_config_id ? Number(body.video_config_id) : undefined,
    })
    return success(c, result)
  } catch (err: any) {
    return badRequest(c, err?.message || '看故事板重写视频提示词失败')
  }
})

// POST /storyboards/:id/sync-sequence-staging — 保存本镜站位并将场内动态环境与角色空间坐标同步到同场次连续分镜
app.post('/:id/sync-sequence-staging', async (c) => {
  const id = Number(c.req.param('id'))
  const body = await c.req.json().catch(() => ({}))
  const [sb] = await db.select().from(schema.storyboards).where(and(eq(schema.storyboards.id, id), isNull(schema.storyboards.deletedAt)))
  if (!sb) return badRequest(c, '镜头不存在')

  const rawPlan = body.staging_plan
    ? (typeof body.staging_plan === 'string' ? body.staging_plan : JSON.stringify(body.staging_plan))
    : (sb.stagingJson || '')
  const plan = parseStagingJson(rawPlan)
  if (!plan) return badRequest(c, '请先填写有效的站位与场次环境方案')

  const ts = now()
  const serialized = JSON.stringify(plan)
  await db.update(schema.storyboards)
    .set({ stagingJson: serialized, updatedAt: ts })
    .where(eq(schema.storyboards.id, id))

  const allEpSbs = await db.select().from(schema.storyboards)
    .where(and(eq(schema.storyboards.episodeId, sb.episodeId), isNull(schema.storyboards.deletedAt)))
    .orderBy(asc(schema.storyboards.storyboardNumber), asc(schema.storyboards.id))

  const norm = (v?: string | null) => String(v || '').replace(/[\s·\-—_，,。.:：()（）[\]【】]/g, '').toLowerCase().trim()
  const targetSeqId = norm(plan.sequence_id)
  const targetSubZone = norm(plan.sub_zone || sb.location)

  const matchedSbs: typeof allEpSbs = []
  if (targetSeqId) {
    for (const item of allEpSbs) {
      if (item.id === sb.id) { matchedSbs.push(item); continue }
      const p = parseStagingJson(item.stagingJson)
      if (p && norm(p.sequence_id) === targetSeqId) {
        matchedSbs.push(item)
      }
    }
  } else {
    // 若无显式 sequence_id，则向前后扩展连续同 scene_id + 同 sub_zone/location 的分镜段
    const curIdx = allEpSbs.findIndex(item => item.id === sb.id)
    const isSameBlock = (item: typeof allEpSbs[number]) => {
      if (sb.sceneId != null && item.sceneId != null && item.sceneId !== sb.sceneId) return false
      const p = parseStagingJson(item.stagingJson)
      const itemSub = norm(p?.sub_zone || item.location)
      return !targetSubZone || !itemSub || itemSub === targetSubZone
    }
    if (curIdx >= 0) {
      let left = curIdx
      while (left > 0 && isSameBlock(allEpSbs[left - 1])) left--
      let right = curIdx
      while (right < allEpSbs.length - 1 && isSameBlock(allEpSbs[right + 1])) right++
      for (let i = left; i <= right; i++) matchedSbs.push(allEpSbs[i])
    }
  }

  const syncCameraAxis = body.sync_camera_axis === true
  const syncedIds: number[] = [sb.id]

  for (const sibling of matchedSbs) {
    if (sibling.id === sb.id) continue
    const existing = parseStagingJson(sibling.stagingJson)
    const sibCharIds = new Set(
      (await db.select({ characterId: schema.storyboardCharacters.characterId })
        .from(schema.storyboardCharacters)
        .where(eq(schema.storyboardCharacters.storyboardId, sibling.id)))
        .map(r => r.characterId),
    )

    const mergedElements = (existing?.elements?.length ? existing.elements : []).map(el => ({ ...el }))
    for (const srcEl of plan.elements || []) {
      if (srcEl.kind === 'character' && srcEl.ref_id != null && sibCharIds.size > 0 && !sibCharIds.has(srcEl.ref_id)) {
        continue
      }
      const matchIdx = mergedElements.findIndex(e =>
        (srcEl.ref_id != null && e.ref_id === srcEl.ref_id && e.kind === srcEl.kind)
        || (e.name === srcEl.name && e.kind === srcEl.kind),
      )
      if (matchIdx >= 0) {
        mergedElements[matchIdx] = {
          ...mergedElements[matchIdx],
          x: srcEl.x,
          y: srcEl.y,
          depth: srcEl.depth,
          horizontal: srcEl.horizontal,
          posture: srcEl.posture ?? mergedElements[matchIdx].posture,
          position_lock: srcEl.position_lock ?? mergedElements[matchIdx].position_lock,
          facing: srcEl.facing ?? mergedElements[matchIdx].facing,
          prop_note: srcEl.prop_note ?? mergedElements[matchIdx].prop_note,
        }
      } else if (srcEl.kind === 'group' || (srcEl.kind === 'character' && srcEl.ref_id != null && sibCharIds.has(srcEl.ref_id))) {
        mergedElements.push({ ...srcEl })
      }
    }

    const nextPlan: StagingPlanSpec = {
      is_complex: existing?.is_complex ?? plan.is_complex,
      sequence_id: plan.sequence_id || existing?.sequence_id,
      sub_zone: plan.sub_zone || existing?.sub_zone,
      crowd_state: plan.crowd_state ?? existing?.crowd_state,
      camera_axis: syncCameraAxis ? plan.camera_axis : (existing?.camera_axis || plan.camera_axis),
      background_behind_subject: syncCameraAxis ? plan.background_behind_subject : (existing?.background_behind_subject || plan.background_behind_subject),
      scene_layout: plan.scene_layout || existing?.scene_layout || '',
      elements: mergedElements.length ? mergedElements : plan.elements,
      cameras: syncCameraAxis ? plan.cameras : (existing?.cameras?.length ? existing.cameras : plan.cameras),
      notes: existing?.notes ?? plan.notes,
    }

    await db.update(schema.storyboards)
      .set({ stagingJson: JSON.stringify(nextPlan), updatedAt: ts })
      .where(eq(schema.storyboards.id, sibling.id))
    syncedIds.push(sibling.id)
  }

  logTaskSuccess('StoryboardAPI', 'sync-sequence-staging', {
    storyboardId: id,
    episodeId: sb.episodeId,
    sequenceId: plan.sequence_id || '',
    syncedCount: syncedIds.length,
  })
  return success(c, {
    storyboard_id: id,
    synced_storyboard_ids: syncedIds,
    synced_count: syncedIds.length,
  })
})

// POST /storyboards/:id/clay-render/upload — 上传/导入外部制作好的 3D 白模预演（MP4 + 可选 .blend 与色标图例）
app.post('/:id/clay-render/upload', async (c) => {
  const id = Number(c.req.param('id'))
  if (!Number.isFinite(id) || id <= 0) return badRequest(c, '无效的分镜 ID')
  const contentType = String(c.req.header('content-type') || '').toLowerCase()
  try {
    if (contentType.includes('multipart/form-data')) {
      const form = await c.req.parseBody()
      const fileVal = form.file
      if (!(fileVal instanceof File)) {
        return badRequest(c, '请通过 file 字段上传白模视频（.mp4 / .mov / .webm）')
      }
      const videoBuffer = Buffer.from(await fileVal.arrayBuffer())
      const blendVal = form.blend_file
      const blendBuffer = blendVal instanceof File ? Buffer.from(await blendVal.arrayBuffer()) : undefined
      let colorLegend: any = null
      if (typeof form.color_legend === 'string' && form.color_legend.trim()) {
        try { colorLegend = JSON.parse(form.color_legend) } catch { /* ignore */ }
      }
      const summary = typeof form.summary === 'string' ? form.summary.trim() : null
      const autoSyncPrompt = form.auto_sync_prompt === 'true' || form.auto_sync_prompt === '1'
      const updateDuration = form.update_duration !== 'false' && form.update_duration !== '0'
      logTaskStart('StoryboardAPI', 'clay-upload', { storyboardId: id, mode: 'multipart', size: videoBuffer.length })
      const result = await importStoryboardClayRender(id, {
        videoBuffer,
        videoFileName: fileVal.name,
        blendBuffer,
        summary,
        colorLegend,
        autoSyncPrompt,
        updateDuration,
      })
      logTaskSuccess('StoryboardAPI', 'clay-upload', { storyboardId: id, clayVideoUrl: result.clay_video_url, blendUrl: result.blend_url })
      return success(c, result)
    }

    const body = await c.req.json().catch(() => ({}))
    const filePath = String(body?.file_path ?? body?.filePath ?? '').trim()
    if (!filePath) return badRequest(c, '请提供 file_path（本地白模视频路径）或以 multipart/form-data 上传 file')
    logTaskStart('StoryboardAPI', 'clay-upload', { storyboardId: id, mode: 'local-path', filePath })
    const result = await importStoryboardClayRender(id, {
      videoFilePath: filePath,
      blendFilePath: body?.blend_path ?? body?.blendPath ?? null,
      contactSheetFilePath: body?.contact_sheet_path ?? body?.contactSheetPath ?? null,
      summary: typeof body?.summary === 'string' ? body.summary.trim() : null,
      colorLegend: Array.isArray(body?.color_legend ?? body?.colorLegend) ? (body.color_legend ?? body.colorLegend) : null,
      beats: Array.isArray(body?.beats) ? body.beats : null,
      sceneJson: body?.scene_json ?? body?.sceneJson ?? null,
      autoSyncPrompt: Boolean(body?.auto_sync_prompt ?? body?.autoSyncPrompt),
      updateDuration: body?.update_duration !== false && body?.updateDuration !== false,
    })
    logTaskSuccess('StoryboardAPI', 'clay-upload', { storyboardId: id, clayVideoUrl: result.clay_video_url, blendUrl: result.blend_url })
    return success(c, result)
  } catch (err: any) {
    return badRequest(c, err?.message || '上传白模预演失败')
  }
})

// POST /storyboards/:id/clay-render/sync-prompt — 将微调后的白模预演走位、分拍与运镜反写回原分镜 video_prompt
app.post('/:id/clay-render/sync-prompt', async (c) => {
  const id = Number(c.req.param('id'))
  if (!Number.isFinite(id) || id <= 0) return badRequest(c, '无效的分镜 ID')
  const body = await c.req.json().catch(() => ({}))
  try {
    logTaskStart('StoryboardAPI', 'clay-sync-prompt', { storyboardId: id, rerender: Boolean(body?.rerender) })
    const result = await syncClaySceneToVideoPrompt(id, {
      instruction: typeof body?.instruction === 'string' ? body.instruction.trim() : null,
      sceneJson: body?.scene_json ?? body?.sceneJson ?? null,
      beats: Array.isArray(body?.beats) ? body.beats : null,
      rerender: Boolean(body?.rerender),
    })
    logTaskSuccess('StoryboardAPI', 'clay-sync-prompt', {
      storyboardId: id,
      promptLen: result.video_prompt.length,
    })
    return success(c, result)
  } catch (err: any) {
    return badRequest(c, err?.message || '白模预演反写视频提示词失败')
  }
})

// POST /storyboards/:id/prelay-audio — 外部 Agent「SeedAudio 原声先行」接口（先生成母带 WAV + 字幕时间戳，再驱动本地 Blender 白模）
app.post('/:id/prelay-audio', async (c) => {
  const id = Number(c.req.param('id'))
  if (!Number.isFinite(id) || id <= 0) return badRequest(c, '无效的分镜 ID')
  const body = await c.req.json().catch(() => ({}))
  const rawMode = String(body?.mode || '').trim()
  const mode = rawMode === 'seedaudio' || rawMode === 'seed_audio'
    ? 'seed_audio'
    : rawMode === 'tts_foley'
      ? 'tts_foley'
      : 'auto'
  const customPrompt = typeof body?.prompt === 'string' && body.prompt.trim() ? body.prompt.trim() : undefined
  const rawRefChars = body?.reference_characters ?? body?.referenceCharacters
  const referenceCharacterNames = Array.isArray(rawRefChars)
    ? rawRefChars.map((x: any) => String(x || '').trim()).filter(Boolean)
    : undefined
  const rawSpeechRate = body?.speech_rate ?? body?.speechRate
  const speechRate = rawSpeechRate !== undefined && rawSpeechRate !== null && rawSpeechRate !== '' && Number.isFinite(Number(rawSpeechRate))
    ? Number(rawSpeechRate)
    : undefined
  const includeBgm = Boolean(body?.include_bgm ?? body?.includeBgm)
  const rawBgmStyle = body?.bgm_style ?? body?.bgmStyle
  const bgmStyle = typeof rawBgmStyle === 'string' && rawBgmStyle.trim() ? rawBgmStyle.trim() : undefined
  const syncDuration = body?.sync_duration === false || body?.syncDuration === false ? false : true
  const rawTailPad = body?.tail_pad_sec ?? body?.tailPadSec
  const tailPadSec = rawTailPad !== undefined && rawTailPad !== null && rawTailPad !== '' && Number.isFinite(Number(rawTailPad))
    ? Number(rawTailPad)
    : undefined
  try {
    const result = await generateStoryboardPrelayAudio(id, {
      mode,
      customPrompt,
      referenceCharacterNames,
      speechRate,
      includeBgm,
      bgmStyle,
      syncDuration,
      tailPadSec,
    })
    return success(c, result)
  } catch (err: any) {
    logTaskError('StoryboardAPI', 'prelay-audio', err)
    return badRequest(c, err?.message || 'SeedAudio 原声预录失败')
  }
})

// POST /storyboards/:id/clay-render/dub — 为单镜白模混入「角色对白 + 物理动作音效」（可选由 SeedAudio 同步生成原生 BGM）
app.post('/:id/clay-render/dub', async (c) => {
  const id = Number(c.req.param('id'))
  if (!Number.isFinite(id) || id <= 0) return badRequest(c, '无效的分镜 ID')
  const body = await c.req.json().catch(() => ({}))
  const rawMode = String(body?.mode || '').trim()
  const mode = rawMode === 'seedaudio' || rawMode === 'seed_audio'
    ? 'seed_audio'
    : rawMode === 'tts_foley'
      ? 'tts_foley'
      : 'auto'
  const rawRefVideo = String(body?.ref_video ?? body?.refVideo ?? '').trim()
  const refVideo = rawRefVideo === 'none' || rawRefVideo === 'always' ? rawRefVideo : 'auto'
  const customPrompt = typeof body?.prompt === 'string' && body.prompt.trim() ? body.prompt.trim() : undefined
  const rawRefChars = body?.reference_characters ?? body?.referenceCharacters
  const referenceCharacterNames = Array.isArray(rawRefChars)
    ? rawRefChars.map((x: any) => String(x || '').trim()).filter(Boolean)
    : undefined
  const rawSpeechRate = body?.speech_rate ?? body?.speechRate
  const speechRate = rawSpeechRate !== undefined && rawSpeechRate !== null && rawSpeechRate !== '' && Number.isFinite(Number(rawSpeechRate))
    ? Number(rawSpeechRate)
    : undefined
  const includeBgm = Boolean(body?.include_bgm ?? body?.includeBgm)
  const rawBgmStyle = body?.bgm_style ?? body?.bgmStyle
  const bgmStyle = typeof rawBgmStyle === 'string' && rawBgmStyle.trim() ? rawBgmStyle.trim() : undefined
  try {
    logTaskStart('StoryboardAPI', 'clay-dub', {
      storyboardId: id,
      mode,
      refVideo,
      speechRate,
      includeBgm,
      ...(includeBgm ? { bgmStyle: bgmStyle || 'auto' } : {}),
      hasCustomPrompt: Boolean(customPrompt),
      refCharCount: referenceCharacterNames?.length ?? 0,
    })
    const result = await dubStoryboardClayAudio(id, { mode, refVideo, customPrompt, referenceCharacterNames, speechRate, includeBgm, bgmStyle })
    logTaskSuccess('StoryboardAPI', 'clay-dub', {
      storyboardId: id,
      engine: result.engine,
      usedVideoRef: result.used_video_ref,
      dialogueCount: result.dialogue_count,
      sfxCount: result.sfx_count,
      hasBgm: result.has_bgm,
    })
    return success(c, result)
  } catch (err: any) {
    logTaskError('StoryboardAPI', 'clay-dub', err)
    return badRequest(c, err?.message || '白模配音配声失败')
  }
})

// DELETE /storyboards/:id/clay-render — 清除当前分镜绑定的白模预演参考素材
app.delete('/:id/clay-render', async (c) => {
  const id = Number(c.req.param('id'))
  if (!Number.isFinite(id) || id <= 0) return badRequest(c, '无效的分镜 ID')
  try {
    const result = await clearStoryboardClayRender(id)
    return success(c, result)
  } catch (err: any) {
    return badRequest(c, err?.message || '清除白模预演失败')
  }
})

// DELETE /storyboards/:id
app.delete('/:id', async (c) => {
  const id = Number(c.req.param('id'))
  const keepNumbers = c.req.query('keep_numbers') === 'true'
  const [existing] = await db.select({ episodeId: schema.storyboards.episodeId })
    .from(schema.storyboards)
    .where(eq(schema.storyboards.id, id))
  logTaskStart('StoryboardAPI', 'delete', { storyboardId: id, episodeId: existing?.episodeId })
  await db.delete(schema.storyboardCharacters).where(eq(schema.storyboardCharacters.storyboardId, id))
  await db.delete(schema.storyboardProps).where(eq(schema.storyboardProps.storyboardId, id))
  await db.delete(schema.storyboards).where(eq(schema.storyboards.id, id))
  if (existing?.episodeId && !keepNumbers) {
    await compactEpisodeStoryboardNumbers(existing.episodeId)
  }
  logTaskSuccess('StoryboardAPI', 'delete', { storyboardId: id, episodeId: existing?.episodeId })
  return success(c)
})

export default app
