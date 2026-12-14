/**
 * 分镜拆解 Agent 工具
 * 模块级单例 — episodeId + dramaId 通过 RequestContext 按请求注入
 */
import { createTool } from '@mastra/core/tools'
import type { ToolExecutionContext } from '@mastra/core/tools'
import { z } from 'zod'
import { db, getInsertId, schema } from '../../db/index.js'
import { and, eq, inArray, isNull } from 'drizzle-orm'
import { now } from '../../utils/response.js'
import { logTaskProgress, logTaskSuccess } from '../../utils/task-logger.js'
import { getDramaId, getEpisodeId, getVideoConfigIdFromRC, getVideoModelFromRC } from '../context.js'
import { resolveVoiceMentions } from '../../services/character-voice-references.js'
import { captureStoryboardsSnapshot } from '../../services/snapshots.js'
import { getStylingsByCharacterIds } from '../../services/character-stylings.js'
import { diversifyUniformDurations, resolveEpisodeVideoCapability } from '../../services/video-model-capabilities.js'
import { ensureSequenceConsistentStagingPlans, parseStagingJson, type StagingPlanSpec } from '../../services/storyboard-pipeline.js'
import { assertChineseDirectorialText } from '../../services/prompt-language-guard.js'
import { CLAY_CHARACTER_PALETTE, describeClayArchetypeZh, describeClayColorZh } from '../../services/clay-render.js'

async function validateVideoPromptVoices(prompt: string | undefined, dramaId: number, characterIds: number[] = []) {
  if (!prompt?.includes('#')) return
  const characters = await db.select({ id: schema.characters.id, name: schema.characters.name, voiceAudioUrl: schema.characters.voiceAudioUrl }).from(schema.characters)
    .where(and(eq(schema.characters.dramaId, dramaId), isNull(schema.characters.deletedAt)))
  // Validate the model's references, but persist the original editable #tokens.
  resolveVoiceMentions(prompt, characters.map(c => ({ ...c, bound: characterIds.includes(c.id) })))
}

async function syncStoryboardCharacters(
  storyboardId: number,
  characterIds: number[],
  characterStylings?: { character_id: number; styling_id: number }[],
) {
  const existingLinks = await db.select().from(schema.storyboardCharacters)
    .where(eq(schema.storyboardCharacters.storyboardId, storyboardId))
  const stylingMap = new Map<number, number | null>()
  if (characterStylings === undefined) {
    for (const link of existingLinks) {
      if (link.stylingId != null) stylingMap.set(link.characterId, link.stylingId)
    }
  } else {
    for (const item of characterStylings) {
      if (item && Number.isInteger(item.character_id) && Number.isInteger(item.styling_id) && item.styling_id > 0) {
        stylingMap.set(item.character_id, item.styling_id)
      }
    }
  }

  await db.delete(schema.storyboardCharacters)
    .where(eq(schema.storyboardCharacters.storyboardId, storyboardId))

  const uniqueIds = [...new Set(characterIds.filter(Boolean))]
  if (!uniqueIds.length) return

  const validStylingByChar = new Map<number, Set<number>>()
  if (stylingMap.size) {
    const rows = await db.select({ id: schema.characterStylings.id, characterId: schema.characterStylings.characterId })
      .from(schema.characterStylings)
      .where(and(inArray(schema.characterStylings.characterId, uniqueIds), isNull(schema.characterStylings.deletedAt)))
    for (const r of rows) {
      const s = validStylingByChar.get(r.characterId) || new Set<number>()
      s.add(r.id)
      validStylingByChar.set(r.characterId, s)
    }
  }

  for (const characterId of uniqueIds) {
    const candidateSid = stylingMap.get(characterId) ?? null
    const validSid = candidateSid && validStylingByChar.get(characterId)?.has(candidateSid) ? candidateSid : null
    await db.insert(schema.storyboardCharacters).values({
      storyboardId,
      characterId,
      stylingId: validSid,
    })
  }
}

async function syncStoryboardProps(storyboardId: number, propIds: number[]) {
  await db.delete(schema.storyboardProps)
    .where(eq(schema.storyboardProps.storyboardId, storyboardId))

  const uniqueIds = [...new Set(propIds.filter(Boolean))]
  if (!uniqueIds.length) return

  for (const propId of uniqueIds) {
    await db.insert(schema.storyboardProps).values({
      storyboardId,
      propId,
    })
  }
}

async function getEpisodeSceneIds(episodeId: number) {
  const links = await db.select().from(schema.episodeScenes)
    .where(eq(schema.episodeScenes.episodeId, episodeId))
  return new Set(links.map(link => link.sceneId))
}

async function getEpisodeCharacterIds(episodeId: number) {
  const links = await db.select().from(schema.episodeCharacters)
    .where(eq(schema.episodeCharacters.episodeId, episodeId))
  return new Set(links.map(link => link.characterId))
}

async function getEpisodePropIds(episodeId: number) {
  const links = await db.select().from(schema.episodeProps)
    .where(eq(schema.episodeProps.episodeId, episodeId))
  return new Set(links.map(link => link.propId))
}

async function validateStoryboardBindings(episodeId: number, dramaId: number, sceneId: number | null | undefined, characterIds: number[] | undefined, propIds?: number[] | undefined) {
  const episodeSceneIds = await getEpisodeSceneIds(episodeId)
  const episodeCharacterIds = await getEpisodeCharacterIds(episodeId)
  const episodePropIds = await getEpisodePropIds(episodeId)

  // 场景/角色/道具属于本剧但尚未关联到当前集时，自动补关联（拆分时即完成绑定）
  if (sceneId != null && !episodeSceneIds.has(sceneId)) {
    const [scene] = await db.select().from(schema.scenes).where(eq(schema.scenes.id, sceneId))
    if (!scene || scene.dramaId !== dramaId || scene.deletedAt) {
      throw new Error(`scene_id ${sceneId} 不属于当前项目`)
    }
    await db.insert(schema.episodeScenes).values({ episodeId, sceneId, createdAt: now() })
  }

  const uniqueCharacterIds = [...new Set((characterIds || []).filter(Boolean))]
  for (const characterId of uniqueCharacterIds) {
    if (episodeCharacterIds.has(characterId)) continue
    const [character] = await db.select().from(schema.characters).where(eq(schema.characters.id, characterId))
    if (!character || character.dramaId !== dramaId || character.deletedAt) {
      throw new Error(`character_id ${characterId} 不属于当前项目`)
    }
    await db.insert(schema.episodeCharacters).values({ episodeId, characterId, createdAt: now() })
  }

  const uniquePropIds = [...new Set((propIds || []).filter(Boolean))]
  for (const propId of uniquePropIds) {
    if (episodePropIds.has(propId)) continue
    const [prop] = await db.select().from(schema.props).where(eq(schema.props.id, propId))
    if (!prop || prop.dramaId !== dramaId || prop.deletedAt) {
      throw new Error(`prop_id ${propId} 不属于当前项目`)
    }
    await db.insert(schema.episodeProps).values({ episodeId, propId, createdAt: now() })
  }
}

type ToolContext = ToolExecutionContext | undefined

function requireIds(context: ToolContext): { episodeId: number; dramaId: number } | { error: string } {
  const episodeId = getEpisodeId(context?.requestContext)
  const dramaId = getDramaId(context?.requestContext)
  if (!episodeId || !dramaId) return { error: 'Missing episodeId/dramaId in request context' }
  return { episodeId, dramaId }
}

const readStoryboardContext = createTool({
  id: 'read_storyboard_context',
  description: 'Read the screenplay, characters, scenes, and props for storyboard breakdown.',
  inputSchema: z.object({}),
  execute: async (_input, context) => {
    const ids = requireIds(context)
    if ('error' in ids) return ids
    const { episodeId, dramaId } = ids
    const [ep] = await db.select().from(schema.episodes)
      .where(eq(schema.episodes.id, episodeId))
    if (!ep) return { error: 'Episode not found' }
    const [drama] = await db.select().from(schema.dramas)
      .where(eq(schema.dramas.id, dramaId))
    const script = ep.scriptContent || ep.content
    if (!script) return { error: 'Episode has no script' }

    const videoCap = await resolveEpisodeVideoCapability(episodeId, {
      videoModel: getVideoModelFromRC(context?.requestContext),
      videoConfigId: getVideoConfigIdFromRC(context?.requestContext),
    })

    const charLinks = await db.select().from(schema.episodeCharacters)
      .where(eq(schema.episodeCharacters.episodeId, episodeId))
    const sceneLinks = await db.select().from(schema.episodeScenes)
      .where(eq(schema.episodeScenes.episodeId, episodeId))
    const propLinks = await db.select().from(schema.episodeProps)
      .where(eq(schema.episodeProps.episodeId, episodeId))

    const linkedCharacterIds = new Set(charLinks.map(link => link.characterId))
    const linkedSceneIds = new Set(sceneLinks.map(link => link.sceneId))
    const linkedPropIds = new Set(propLinks.map(link => link.propId))

    const chars = await db.select().from(schema.characters)
      .where(eq(schema.characters.dramaId, dramaId))
    const scns = await db.select().from(schema.scenes)
      .where(eq(schema.scenes.dramaId, dramaId))
    const prps = await db.select().from(schema.props)
      .where(eq(schema.props.dramaId, dramaId))
    const existingStoryboards = await db.select().from(schema.storyboards)
      .where(eq(schema.storyboards.episodeId, episodeId))

    const activeDramaCharsSorted = chars
      .filter(c => !c.deletedAt)
      .sort((a, b) => ((a.sortOrder ?? 0) - (b.sortOrder ?? 0)) || (a.id - b.id))
    const clayColorByCharId = new Map<number, string>()
    activeDramaCharsSorted.forEach((c, idx) => {
      clayColorByCharId.set(c.id, CLAY_CHARACTER_PALETTE[idx % CLAY_CHARACTER_PALETTE.length])
    })

    const visibleCharRows = activeDramaCharsSorted
      .filter(c => !linkedCharacterIds.size || linkedCharacterIds.has(c.id))
    const stylingsMap = await getStylingsByCharacterIds(visibleCharRows.map(c => c.id))

    const characters = visibleCharRows
      .map(c => {
        const clayHex = clayColorByCharId.get(c.id) || CLAY_CHARACTER_PALETTE[0]
        return {
          id: c.id,
          name: c.name,
          role: c.role || '',
          description: c.description || '',
          appearance: c.appearance || '',
          styling: c.styling || '',
          stylings: (stylingsMap.get(c.id) || []).map(s => ({
            id: s.id,
            name: s.name,
            styling: s.styling || '',
            image_url: s.imageUrl || '',
          })),
          image_url: c.imageUrl || '',
          reference_images: c.referenceImages || '',
          has_voice: Boolean(c.voiceAudioUrl?.trim()),
          voice_reference: c.voiceAudioUrl?.trim() ? `#${c.name}` : null,
          clay_color_hex: clayHex,
          clay_color_zh: describeClayColorZh(clayHex),
        }
      })

    const scenes = scns
      .filter(s => !s.deletedAt)
      .filter(s => !linkedSceneIds.size || linkedSceneIds.has(s.id))
      .map(s => ({
        id: s.id,
        location: s.location,
        time: s.time,
        prompt: s.prompt || '',
        lighting: s.lighting || '',
        image_url: s.imageUrl || '',
        storyboard_count: s.storyboardCount || 0,
      }))

    const props = prps
      .filter(p => !p.deletedAt)
      .filter(p => !linkedPropIds.size || linkedPropIds.has(p.id))
      .map(p => ({
        id: p.id,
        name: p.name,
        type: p.type || '',
        description: p.description || '',
        image_url: p.imageUrl || '',
      }))

    const existingStoryboardPayload = await Promise.all(existingStoryboards
      .filter(sb => !sb.deletedAt)
      .map(async (sb) => {
        const links = await db.select().from(schema.storyboardCharacters)
          .where(eq(schema.storyboardCharacters.storyboardId, sb.id))
        const sbPropLinks = await db.select().from(schema.storyboardProps)
          .where(eq(schema.storyboardProps.storyboardId, sb.id))
        return {
          id: sb.id,
          shot_number: sb.storyboardNumber,
          title: sb.title || '',
          scene_id: sb.sceneId,
          character_ids: links.map(link => link.characterId),
          character_stylings: links
            .filter(link => link.stylingId != null)
            .map(link => ({ character_id: link.characterId, styling_id: link.stylingId! })),
          available_voice_references: characters
            .filter(c => c.has_voice && links.some(link => link.characterId === c.id))
            .map(c => ({ character_id: c.id, name: c.name, voice_reference: c.voice_reference })),
          prop_ids: sbPropLinks.map(link => link.propId),
          shot_type: sb.shotType || '',
          duration: sb.duration || 0,
          description: sb.description || '',
          atmosphere: sb.atmosphere || '',
          image_prompt: sb.imagePrompt || '',
          blocking_prompt: sb.blockingPrompt || '',
          blocking_image: sb.blockingImage || '',
          staging_json: sb.stagingJson || '',
          last_frame_image: sb.lastFrameImage || '',
          composed_image: sb.composedImage || '',
          has_storyboard_image: Boolean(sb.composedImage?.trim()),
          has_clay_video: Boolean(sb.clayVideoUrl?.trim()),
          clay_video_url: sb.clayVideoUrl || '',
          clay_actors: (() => {
            if (!sb.claySceneJson) return []
            try {
              const parsed = JSON.parse(sb.claySceneJson)
              if (!Array.isArray(parsed?.characters)) return []
              return parsed.characters.map((c: any) => ({
                name: String(c?.name || ''),
                color_zh: describeClayColorZh(c?.color),
                archetype_zh: describeClayArchetypeZh(c?.archetype),
              }))
            } catch {
              return []
            }
          })(),
          video_prompt: sb.videoPrompt || '',
        }
      }))

    const payload = {
      drama: drama ? {
        id: drama.id,
        title: drama.title,
        style: drama.style || '3d',
        aspect_ratio: drama.aspectRatio || '9:16',
        language: drama.language || 'en',
      } : null,
      video_model_capability: {
        provider: videoCap.provider,
        model: videoCap.model,
        label: videoCap.label,
        min_duration_sec: videoCap.minDurationSec,
        max_duration_sec: videoCap.maxDurationSec,
        recommended_max_sec: videoCap.recommendedMaxSec,
        max_reference_images: videoCap.maxReferenceImages,
        supports_long_take_merge: videoCap.supportsLongTakeMerge,
        long_take_sweet_spot_sec: videoCap.longTakeSweetSpotSec || null,
        clay_previs_sweet_spot_sec: videoCap.clayPrevisSweetSpotSec || null,
        clay_previs_max_sec: videoCap.clayPrevisMaxSec || Math.min(30, videoCap.maxDurationSec),
      },
      episode: {
        id: ep.id,
        title: ep.title,
        episode_number: ep.episodeNumber,
        description: ep.description || '',
      },
      script,
      characters,
      scenes,
      props,
      existing_storyboards: existingStoryboardPayload,
    }
    logTaskSuccess('StoryboardTool', 'read-context', {
      episodeId,
      dramaId,
      characters: characters.length,
      scenes: scenes.length,
      props: props.length,
      existingStoryboards: payload.existing_storyboards.length,
      scriptLength: script.length,
    })
    return payload
  },
})

const stagingObjectSchema = z.object({
  sequence_id: z.string().optional().describe('同场次连续镜头分组 ID（如 seq_1_auditorium_seats），同组内锁定人群与人物坐标'),
  sub_zone: z.string().optional().describe('场景内具体物理子区域（如「礼堂主席台讲台区」「礼堂倒数第三排座位区」「过道区」）'),
  crowd_state: z.string().optional().describe('场内动态人群/环境状态（覆盖空镜参考图的空场状态，如「全场坐满约500名身穿黑色学士袍的毕业生，严禁出现空置座椅」）'),
  camera_axis: z.enum(['forward', 'reverse', 'side_left', 'side_right', 'overhead']).optional().describe('当前分镜主轴机位朝向（forward 正向主轴 / reverse 180°反打 / side_left / side_right / overhead）'),
  background_behind_subject: z.string().optional().describe('该机位朝向下主体背后必须出现的固定参照物及严禁穿帮的反向地标（如「主体背后为后排黑袍学生席与后墙，严禁出现前方舞台巨幕」）'),
  scene_layout: z.string().optional(),
  elements: z.array(z.object({
    id: z.string().optional(),
    ref_id: z.number().optional(),
    name: z.string(),
    kind: z.enum(['character', 'prop', 'group']).optional(),
    posture: z.string().optional().describe('坐站姿态锁定：seated / standing / walking / crouching / lying'),
    position_lock: z.boolean().optional().describe('静止对话默认 true，禁止无剧本指令擅自起身走动或左右换位'),
    x: z.number().min(5).max(95),
    y: z.number().min(5).max(95),
    facing: z.string().optional(),
    prop_note: z.string().optional(),
    move_to_x: z.number().optional(),
    move_to_y: z.number().optional(),
    move_note: z.string().optional(),
  })).optional(),
}).optional().describe('强烈推荐填写：结构化场次动态环境与角色空间站位锁，落库后自动驱动【场次环境与站位硬锁】与跨区尾帧门控')

const storyboardFields = z.object({
  shot_number: z.number(),
  title: z.string().optional(),
  shot_type: z.string().optional(),
  angle: z.string().optional(),
  movement: z.string().optional(),
  location: z.string().optional(),
  time: z.string().optional(),
  description: z.string().optional(),
  result: z.string().optional(),
  atmosphere: z.string().optional(),
  image_prompt: z.string().optional(),
  blocking_prompt: z.string().optional().describe('可选：复杂多人/多机位调度场景的《场景与走位设计》站位骨架故事板提示词（俯视45°建筑线稿+人物走位虚线+机位1/2+右侧图例）'),
  staging: stagingObjectSchema,
  staging_json: z.string().optional().describe('可选：结构化站位与机位 JSON（与 staging 二选一）'),
  video_prompt: z.string().optional(),
  bgm_prompt: z.string().optional(),
  sound_effect: z.string().optional(),
  duration: z.number().optional(),
  scene_id: z.number().nullable().optional(),
  character_ids: z.array(z.number()).optional(),
  character_stylings: z.array(z.object({
    character_id: z.number(),
    styling_id: z.number(),
  })).optional().describe('可选：当本分镜中某已绑定角色穿戴非默认造型卡时，指定 [{ character_id, styling_id }]；使用默认主造型时不传'),
  prop_ids: z.array(z.number()).optional(),
})

const saveStoryboards = createTool({
  id: 'save_storyboards',
  description: 'Save storyboards for this episode. Call in batches of at most 8 storyboards: the first batch must set replace_existing: true (clears all old storyboards for the episode, then writes), every following batch omits replace_existing (appends). Rows are upserted by shot_number, so overlapping batches and retries never create duplicates.',
  inputSchema: z.object({
    replace_existing: z.boolean().optional(),
    storyboards: z.array(storyboardFields),
  }),
  execute: async ({ storyboards, replace_existing }, context) => {
    const ids = requireIds(context)
    if ('error' in ids) return ids
    const { episodeId, dramaId } = ids
    const ts = now()
    logTaskProgress('StoryboardTool', 'save-begin', {
      episodeId,
      dramaId,
      replaceExisting: replace_existing === true,
      count: storyboards.length,
      shotNumbers: storyboards.map(sb => sb.shot_number).join(','),
    })
    // Check all voice references & Chinese directorial language guardrail before replace_existing can remove the previous storyboards.
    const [dramaScenesForGuard, dramaCharsForGuard, dramaPropsForGuard] = await Promise.all([
      db.select({ location: schema.scenes.location }).from(schema.scenes).where(and(eq(schema.scenes.dramaId, dramaId), isNull(schema.scenes.deletedAt))),
      db.select({ name: schema.characters.name }).from(schema.characters).where(and(eq(schema.characters.dramaId, dramaId), isNull(schema.characters.deletedAt))),
      db.select({ name: schema.props.name }).from(schema.props).where(and(eq(schema.props.dramaId, dramaId), isNull(schema.props.deletedAt))),
    ])
    const knownAssetNames = [
      ...dramaScenesForGuard.map(s => s.location),
      ...dramaCharsForGuard.map(c => c.name),
      ...dramaPropsForGuard.map(p => p.name),
    ]
    for (const sb of storyboards) {
      await validateVideoPromptVoices(sb.video_prompt, dramaId, sb.character_ids)
      assertChineseDirectorialText(sb.description, `分镜 #${sb.shot_number} 的 description`, knownAssetNames)
      assertChineseDirectorialText(sb.atmosphere, `分镜 #${sb.shot_number} 的 atmosphere`, knownAssetNames)
      assertChineseDirectorialText(sb.video_prompt, `分镜 #${sb.shot_number} 的 video_prompt`, knownAssetNames)
      assertChineseDirectorialText(sb.image_prompt, `分镜 #${sb.shot_number} 的 image_prompt`, knownAssetNames)
    }
    if (replace_existing === true) {
      await captureStoryboardsSnapshot(episodeId, 'AI 重拆整集分镜前自动备份')
      const existingStoryboardRows = await db.select().from(schema.storyboards)
        .where(eq(schema.storyboards.episodeId, episodeId))
      for (const storyboardId of existingStoryboardRows.map(sb => sb.id)) {
        await db.delete(schema.storyboardCharacters)
          .where(eq(schema.storyboardCharacters.storyboardId, storyboardId))
        await db.delete(schema.storyboardProps)
          .where(eq(schema.storyboardProps.storyboardId, storyboardId))
      }
      await db.delete(schema.storyboards).where(eq(schema.storyboards.episodeId, episodeId))
    }

    // shot_number → id 索引（含本次调用内新增的行），保证按分镜号幂等 upsert
    const existingRows = await db.select().from(schema.storyboards)
      .where(eq(schema.storyboards.episodeId, episodeId))
    const shotToId = new Map<number, number>(
      existingRows.filter(sb => !sb.deletedAt).map(sb => [sb.storyboardNumber, sb.id]),
    )

    // 模型能力感知 + 台词语速/子镜头信息密度动态时长校准（防千篇一律 9s 或超模型范围）
    const videoCap = await resolveEpisodeVideoCapability(episodeId, {
      videoModel: getVideoModelFromRC(context?.requestContext),
      videoConfigId: getVideoConfigIdFromRC(context?.requestContext),
    })
    const isZh = true
    const calibratedStoryboards = diversifyUniformDurations(storyboards, videoCap)

    // 读取当前项目的场景/角色/道具字典与前序已落库分镜的站位锚点，保证分批保存时跨批 sequence_id 仍能锁死人群与坐标
    const [allScenes, allChars, allProps] = await Promise.all([
      db.select().from(schema.scenes).where(and(eq(schema.scenes.dramaId, dramaId), isNull(schema.scenes.deletedAt))),
      db.select().from(schema.characters).where(and(eq(schema.characters.dramaId, dramaId), isNull(schema.characters.deletedAt))),
      db.select().from(schema.props).where(and(eq(schema.props.dramaId, dramaId), isNull(schema.props.deletedAt))),
    ])
    const priorSequencePlans: StagingPlanSpec[] = existingRows
      .filter(r => !r.deletedAt && r.stagingJson)
      .sort((a, b) => a.storyboardNumber - b.storyboardNumber)
      .map(r => parseStagingJson(r.stagingJson))
      .filter((p): p is StagingPlanSpec => Boolean(p))

    const normalizedStagingJsons = ensureSequenceConsistentStagingPlans(calibratedStoryboards, {
      scenesById: new Map(allScenes.map(s => [s.id, { id: s.id, location: s.location, prompt: s.prompt }])),
      charsById: new Map(allChars.map(c => [c.id, { id: c.id, name: c.name }])),
      propsById: new Map(allProps.map(p => [p.id, { id: p.id, name: p.name }])),
      priorSequencePlans,
      isZh,
    })

    for (let idx = 0; idx < calibratedStoryboards.length; idx++) {
      const sb = calibratedStoryboards[idx]
      const resolvedStagingJson = normalizedStagingJsons[idx] ?? sb.staging_json ?? null
      await validateStoryboardBindings(episodeId, dramaId, sb.scene_id, sb.character_ids, sb.prop_ids)
      const cleanImagePrompt = (sb.image_prompt || '').trim() || null
      const existingId = shotToId.get(sb.shot_number)
      if (existingId !== undefined) {
        await db.update(schema.storyboards).set({
          title: sb.title, shotType: sb.shot_type,
          angle: sb.angle, movement: sb.movement,
          location: sb.location, time: sb.time,
          description: sb.description, result: sb.result,
          atmosphere: sb.atmosphere,
          ...(sb.image_prompt !== undefined ? { imagePrompt: cleanImagePrompt } : {}),
          ...(sb.blocking_prompt !== undefined ? { blockingPrompt: sb.blocking_prompt } : {}),
          stagingJson: resolvedStagingJson,
          videoPrompt: sb.video_prompt, bgmPrompt: sb.bgm_prompt,
          soundEffect: sb.sound_effect,
          sceneId: sb.scene_id, duration: sb.duration,
          updatedAt: ts,
        }).where(eq(schema.storyboards.id, existingId))
        await syncStoryboardCharacters(existingId, sb.character_ids || [], sb.character_stylings)
        await syncStoryboardProps(existingId, sb.prop_ids || [])
      } else {
        const res = await db.insert(schema.storyboards).values({
          episodeId,
          storyboardNumber: sb.shot_number,
          title: sb.title, shotType: sb.shot_type,
          angle: sb.angle, movement: sb.movement,
          location: sb.location, time: sb.time,
          description: sb.description, result: sb.result,
          atmosphere: sb.atmosphere,
          imagePrompt: cleanImagePrompt,
          blockingPrompt: sb.blocking_prompt ?? null,
          stagingJson: resolvedStagingJson,
          videoPrompt: sb.video_prompt, bgmPrompt: sb.bgm_prompt,
          soundEffect: sb.sound_effect,
          sceneId: sb.scene_id, duration: sb.duration,
          createdAt: ts, updatedAt: ts,
        })
        const newId = getInsertId(res)
        shotToId.set(sb.shot_number, newId)
        await syncStoryboardCharacters(newId, sb.character_ids || [], sb.character_stylings)
        await syncStoryboardProps(newId, sb.prop_ids || [])
      }
    }

    // 整集时长 = 当前全部存活分镜时长之和（分批保存时不能再按单批累加）
    const allRows = await db.select().from(schema.storyboards)
      .where(eq(schema.storyboards.episodeId, episodeId))
    const totalDuration = allRows
      .filter(sb => !sb.deletedAt)
      .reduce((sum, sb) => sum + (sb.duration || 0), 0)

    await db.update(schema.episodes)
      .set({ duration: Math.ceil(totalDuration / 60), updatedAt: ts })
      .where(eq(schema.episodes.id, episodeId))

    logTaskSuccess('StoryboardTool', 'save-complete', {
      episodeId,
      count: storyboards.length,
      totalDuration,
    })
    return { message: `Saved ${storyboards.length} storyboards`, count: storyboards.length, total_duration: totalDuration }
  },
})

const updateStoryboard = createTool({
  id: 'update_storyboard',
  description: 'Update a specific storyboard shot.',
  inputSchema: z.object({
    storyboard_id: z.number(),
    title: z.string().optional(),
    shot_type: z.string().optional(),
    angle: z.string().optional(),
    movement: z.string().optional(),
    location: z.string().optional(),
    time: z.string().optional(),
    result: z.string().optional(),
    atmosphere: z.string().optional(),
    image_prompt: z.string().optional(),
    blocking_prompt: z.string().optional(),
    staging: stagingObjectSchema,
    staging_json: z.string().optional(),
    video_prompt: z.string().optional(),
    bgm_prompt: z.string().optional(),
    sound_effect: z.string().optional(),
    description: z.string().optional(),
    scene_id: z.number().nullable().optional(),
    character_ids: z.array(z.number()).optional(),
    character_stylings: z.array(z.object({
      character_id: z.number(),
      styling_id: z.number(),
    })).optional(),
    prop_ids: z.array(z.number()).optional(),
    duration: z.number().optional(),
  }),
  execute: async ({ storyboard_id, ...fields }, context) => {
    const ids = requireIds(context)
    if ('error' in ids) return ids
    const { episodeId, dramaId } = ids
    const [storyboard] = await db.select().from(schema.storyboards).where(eq(schema.storyboards.id, storyboard_id))
    if (!storyboard || storyboard.episodeId !== episodeId || storyboard.deletedAt) return { error: `Storyboard ${storyboard_id} not found in this episode` }

    // 过滤模型回传的垃圾值：视频提示词 Agent 常把整行字段回传，
    // 拿不准的字符串字段写成 "null"/"undefined"，直接覆盖会毁掉已有内容
    for (const key of Object.keys(fields) as (keyof typeof fields)[]) {
      const v = fields[key]
      if (typeof v === 'string' && (v === 'null' || v === 'undefined' || v === 'NULL' || v === 'Null')) {
        delete fields[key]
      }
    }

    logTaskProgress('StoryboardTool', 'update-begin', {
      episodeId,
      storyboardId: storyboard_id,
      fields: Object.keys(fields),
    })

    if (fields.description || fields.atmosphere || fields.video_prompt || fields.image_prompt) {
      const [gScenes, gChars, gProps] = await Promise.all([
        db.select({ location: schema.scenes.location }).from(schema.scenes).where(and(eq(schema.scenes.dramaId, dramaId), isNull(schema.scenes.deletedAt))),
        db.select({ name: schema.characters.name }).from(schema.characters).where(and(eq(schema.characters.dramaId, dramaId), isNull(schema.characters.deletedAt))),
        db.select({ name: schema.props.name }).from(schema.props).where(and(eq(schema.props.dramaId, dramaId), isNull(schema.props.deletedAt))),
      ])
      const knownNames = [...gScenes.map(s => s.location), ...gChars.map(c => c.name), ...gProps.map(p => p.name)]
      assertChineseDirectorialText(fields.description, `分镜 #${storyboard.storyboardNumber} 的 description`, knownNames)
      assertChineseDirectorialText(fields.atmosphere, `分镜 #${storyboard.storyboardNumber} 的 atmosphere`, knownNames)
      assertChineseDirectorialText(fields.video_prompt, `分镜 #${storyboard.storyboardNumber} 的 video_prompt`, knownNames)
      assertChineseDirectorialText(fields.image_prompt, `分镜 #${storyboard.storyboardNumber} 的 image_prompt`, knownNames)
    }

    const currentCharacterIds = 'character_ids' in fields
      ? fields.character_ids
      : (await db.select().from(schema.storyboardCharacters)
          .where(eq(schema.storyboardCharacters.storyboardId, storyboard_id)))
          .map(link => link.characterId)

    const currentPropIds = 'prop_ids' in fields
      ? fields.prop_ids
      : (await db.select().from(schema.storyboardProps)
          .where(eq(schema.storyboardProps.storyboardId, storyboard_id)))
          .map(link => link.propId)

    await validateVideoPromptVoices(fields.video_prompt, dramaId, currentCharacterIds)
    await validateStoryboardBindings(
      episodeId,
      dramaId,
      'scene_id' in fields ? fields.scene_id : storyboard.sceneId,
      currentCharacterIds,
      currentPropIds,
    )

    const updates: Record<string, any> = { updatedAt: now() }
    if ('title' in fields) updates.title = fields.title
    if ('shot_type' in fields) updates.shotType = fields.shot_type
    if ('angle' in fields) updates.angle = fields.angle
    if ('movement' in fields) updates.movement = fields.movement
    if ('location' in fields) updates.location = fields.location
    if ('time' in fields) updates.time = fields.time
    if ('result' in fields) updates.result = fields.result
    if ('atmosphere' in fields) updates.atmosphere = fields.atmosphere
    if ('image_prompt' in fields) updates.imagePrompt = fields.image_prompt
    if ('blocking_prompt' in fields) updates.blockingPrompt = fields.blocking_prompt
    if ('staging_json' in fields) updates.stagingJson = fields.staging_json
    else if ('staging' in fields && fields.staging) {
      const normalized = parseStagingJson(JSON.stringify(fields.staging))
      if (normalized) updates.stagingJson = JSON.stringify(normalized)
    }
    if ('video_prompt' in fields) updates.videoPrompt = fields.video_prompt
    if ('bgm_prompt' in fields) updates.bgmPrompt = fields.bgm_prompt
    if ('sound_effect' in fields) updates.soundEffect = fields.sound_effect
    if ('description' in fields) updates.description = fields.description
    if ('scene_id' in fields) updates.sceneId = fields.scene_id
    if ('duration' in fields) updates.duration = fields.duration
    await db.update(schema.storyboards).set(updates).where(eq(schema.storyboards.id, storyboard_id))
    if ('character_ids' in fields || 'character_stylings' in fields) {
      await syncStoryboardCharacters(storyboard_id, currentCharacterIds || [], fields.character_stylings)
    }
    if ('prop_ids' in fields) await syncStoryboardProps(storyboard_id, fields.prop_ids || [])
    logTaskSuccess('StoryboardTool', 'update-complete', {
      episodeId,
      storyboardId: storyboard_id,
      updatedFields: Object.keys(updates),
      characterIds: 'character_ids' in fields ? (fields.character_ids || []).join(',') : undefined,
      propIds: 'prop_ids' in fields ? (fields.prop_ids || []).join(',') : undefined,
    })
    return { message: `Storyboard ${storyboard_id} updated` }
  },
})

export const storyboardTools = { readStoryboardContext, saveStoryboards, updateStoryboard }
