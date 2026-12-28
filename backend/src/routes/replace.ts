/**
 * 替换工作室（Replace Studio）HTTP API 路由
 *
 * 挂载路径：/api/v1/replace
 * 覆盖完整五步工作流：项目 CRUD → 流式上传原片(2GB) → 智能切镜/手动改切点 →
 * 视觉识别角色/场景 → 目标形象管理 → 关键帧定妆 → 费用预估与 HappyWan 视频编辑 →
 * 多版本采用/可选视觉质检 → 成片 MP4 + 分段 ZIP 导出
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { and, desc, eq, inArray, isNull } from 'drizzle-orm'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { db, schema } from '../db/index.js'
import { createZipArchiveBuffer, type ZipEntryInput } from '../services/jianying-export.js'
import { estimateReplaceSubmission, listAvailableHappyWanConfigs, parseConfigModels } from '../services/replace/estimate.js'
import {
  concatSegmentsAndMuxAudio,
  concatSegmentsWithNativeAudioAndBgm,
  cropCharacterThumb,
  cropCharacterThumbFromVideoAtTime,
  cutSegmentClip,
  detectBlackTransitions,
  detectHardSceneBreakCuts,
  detectSceneCuts,
  extractSegmentKeyframe,
  extractSourceAudio,
  muxDubAudioAndBurnSubtitles,
  probeSourceVideo,
  renderSubtitleErasePreview,
} from '../services/replace/ffmpeg-ops.js'
import { listCastAssetsAndLineups } from '../services/cast-assets.js'
import { runEpisodeDirectorBreakdown } from '../services/replace/director-analysis.js'
import {
  autoExtractCharacterVoiceSamples,
  autoTranscribeEpisodeDubTrack,
  generateCharacterLookSheet,
  generateLocalizedSceneMaster,
  generateSegmentOpeningAnchor,
  prepareEpisodeStoryboardAssets,
} from '../services/replace/storyboard-assets.js'
import { AudioUploadError, saveAudioUpload } from '../utils/audio-upload.js'
import { parseSrt } from '../services/subtitle.js'
import {
  extractAudioTrackFromMedia,
  getAudioUnderstandingCapabilityStatus,
  normalizeAudioUnderstandMode,
  runAudioUnderstandingAndTranslation,
  SUPPORTED_AUDIO_UNDERSTAND_EXT,
} from '../services/replace/audio-understand.js'
import {
  buildAssForDub,
  buildSrtForTrack,
  isDubbingMediaInputReachable,
  listAvailableSeedAudioConfigs,
  normalizeDialogueEnhancement,
  normalizeSubtitleMode,
  normalizeSubtitlePreset,
  runEpisodeVideoDubbing,
  writeDubSubtitleArtifacts,
} from '../services/replace/dubbing.js'
import { streamMultipartFileToDisk } from '../services/replace/multipart-stream.js'
import { cancelProjectJob, setProjectJobIfActive, startProjectJobToken } from '../services/replace/job-control.js'
import {
  enqueueVideoEditTakes,
  previewSegmentVideoEditPrompt,
  startCharacterTargetGeneration,
  startItemTargetGeneration,
  startSceneTargetGeneration,
  submitKeyframeTakes,
} from '../services/replace/runner.js'
import { deriveSubShotsFromCuts, planSegments, validateManualCutPoints } from '../services/replace/segment-planner.js'
import {
  COPYRIGHT_ERROR_CODE,
  COPYRIGHT_USER_DECISION_HINT,
  DEFAULT_DUB_MARGIN_V_PCT,
  DEFAULT_DUB_SUBTITLE_MODE,
  DEFAULT_DUB_SUBTITLE_PRESET,
  DEFAULT_DUB_SUBTITLE_SCALE,
  DEFAULT_REPLACE_SETTINGS,
  isCopyrightRestrictionError,
  MAX_EPISODE_GLOSSARY_ITEMS,
  normalizeCharacterGender,
  normalizeCharacterMode,
  normalizeItemType,
  normalizeOrientation8,
  normalizeProjectType,
  normalizeSubtitleEraseBox,
  normalizeSubtitleEraseMode,
  parseEpisodeAudioContext,
  parseEpisodeGlossary,
  parseReplaceSettings,
  parseSubtitleEraseConfig,
  resolveDubLanguageOption,
  type ReplaceCharacterLookSheet,
  type ReplaceDubCue,
  type ReplaceEpisodeAudioContext,
  type ReplaceEpisodeDubCue,
  type ReplaceGlossaryItem,
  type ReplaceJobState,
  type ReplaceSegmentBinding,
  type ReplaceSegmentItemBinding,
  type ReplaceSegmentMode,
  type ReplaceSubShot,
  type ReplaceSubtitleEraseMode,
  type SegmentDirectorPlan,
} from '../services/replace/types.js'
import {
  computeRecommendedMarginVPct,
  detectEpisodeHardSubtitles,
  pickSubtitleSampleTimestamps,
} from '../services/replace/subtitle-erase.js'
import {
  getSubtitleEraserStatus,
  isSubtitleEraserRouteBInstalled,
  startSubtitleEraserInstall,
} from '../services/replace/subtitle-eraser-env.js'
import { ensureValidSubtitleEraseBox } from '../services/replace/stroke-inpaint.js'
import { redetectSegmentWithCast, runProjectDetection, runVideoTakeVisionQa } from '../services/replace/vision.js'
import { DATA_ROOT, STORAGE_ROOT } from '../utils/paths.js'
import { badRequest, created, notFound, now, success } from '../utils/response.js'
import { generateImageThumb } from '../utils/storage.js'

const app = new Hono()

const SOURCE_VIDEO_MAX = 2 * 1024 * 1024 * 1024 // 2GB
const SOURCE_VIDEO_EXT = new Set(['.mp4', '.mov', '.m4v', '.webm'])

function toAbsPath(rel: string): string {
  if (path.isAbsolute(rel)) return rel
  return path.join(DATA_ROOT, rel.replace(/^\/+/, ''))
}

function toRelPath(abs: string): string {
  return path.relative(DATA_ROOT, abs).replace(/\\/g, '/')
}

function parseJsonSafe<T>(raw?: string | null, fallback?: T): T {
  if (!raw) return fallback as T
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback as T
  }
}

function resolveProjectEpisodesGlossaries(
  orderedEpisodes: Array<typeof schema.replaceEpisodes.$inferSelect>,
  legacyProjectGlossary: ReplaceGlossaryItem[] = [],
): Map<number, { glossary: ReplaceGlossaryItem[]; inherited: boolean }> {
  const result = new Map<number, { glossary: ReplaceGlossaryItem[]; inherited: boolean }>()
  let carry = (legacyProjectGlossary || []).slice(0, MAX_EPISODE_GLOSSARY_ITEMS)
  for (const ep of orderedEpisodes) {
    const own = parseEpisodeGlossary(ep.glossaryJson)
    if (own !== null) {
      result.set(ep.id, { glossary: own, inherited: false })
      carry = own
    } else {
      result.set(ep.id, { glossary: carry, inherited: carry.length > 0 })
    }
  }
  return result
}

function formatEpisode(
  ep: typeof schema.replaceEpisodes.$inferSelect,
  stats?: {
    segmentCount?: number
    adoptedCount?: number
    dubCount?: number
    dubLanguages?: string[]
    glossary?: ReplaceGlossaryItem[]
    glossaryInherited?: boolean
  },
) {
  const fallbackGlossary = parseEpisodeGlossary(ep.glossaryJson) || []
  return {
    id: ep.id,
    project_id: ep.projectId,
    episode_no: ep.episodeNo,
    title: ep.title,
    source_path: ep.sourcePath,
    source_audio_path: ep.sourceAudioPath,
    poster_path: ep.posterPath,
    duration_sec: ep.durationSec,
    fps: ep.fps,
    width: ep.width,
    height: ep.height,
    aspect_ratio: ep.aspectRatio,
    has_audio: Boolean(ep.hasAudio),
    export_path: ep.exportPath,
    export_zip_path: ep.exportZipPath,
    subtitle_erase: parseSubtitleEraseConfig(ep.subtitleEraseJson, Number(ep.height || 0) > Number(ep.width || 0)),
    glossary: stats?.glossary ?? fallbackGlossary,
    glossary_inherited: Boolean(stats?.glossaryInherited),
    audio_context: parseEpisodeAudioContext(ep.audioContextJson),
    dubbed_audio_path: ep.dubbedAudioPath || null,
    dry_vocal_path: ep.dryVocalPath || null,
    bgm_audio_path: ep.bgmAudioPath || null,
    dub_cues: parseJsonSafe<ReplaceEpisodeDubCue[]>(ep.dubCuesJson, []),
    episode_genre_and_tone: ep.episodeGenreAndTone || '',
    segment_count: stats?.segmentCount ?? 0,
    adopted_count: stats?.adoptedCount ?? 0,
    dub_count: stats?.dubCount ?? 0,
    dub_languages: stats?.dubLanguages ?? [],
    created_at: ep.createdAt,
    updated_at: ep.updatedAt,
  }
}

function formatDub(row: typeof schema.replaceDubs.$inferSelect) {
  const lang = resolveDubLanguageOption(row.targetLanguage)
  return {
    id: row.id,
    project_id: row.projectId,
    episode_id: row.episodeId,
    target_language: row.targetLanguage,
    short_label: lang.shortLabel,
    language_label: row.languageLabel || lang.label,
    status: row.status,
    dialogue_enhancement: normalizeDialogueEnhancement(row.dialogueEnhancement),
    glossaries: parseJsonSafe<ReplaceGlossaryItem[]>(row.glossariesJson, []),
    cues: parseJsonSafe<ReplaceDubCue[]>(row.cuesJson, []),
    subtitle_mode: normalizeSubtitleMode(row.subtitleMode),
    subtitle_preset: normalizeSubtitlePreset(row.subtitlePreset),
    subtitle_scale: Number.isFinite(Number(row.subtitleScale)) ? Number(row.subtitleScale) : DEFAULT_DUB_SUBTITLE_SCALE,
    margin_v_pct: row.marginVPct ?? DEFAULT_DUB_MARGIN_V_PCT,
    dubbed_audio_path: row.dubbedAudioPath,
    seed_video_path: row.seedVideoPath ?? null,
    dubbed_video_path: row.dubbedVideoPath,
    source_srt_path: row.sourceSrtPath,
    target_srt_path: row.targetSrtPath,
    ass_path: row.assPath,
    upstream_task_id: row.upstreamTaskId,
    duration_ms: row.durationMs,
    error_msg: row.errorMsg,
    error_code: row.errorMsg && isCopyrightRestrictionError(row.errorMsg) ? COPYRIGHT_ERROR_CODE : null,
    is_copyright_error: Boolean(row.errorMsg && isCopyrightRestrictionError(row.errorMsg)),
    requires_user_decision: Boolean(row.errorMsg && isCopyrightRestrictionError(row.errorMsg)),
    user_decision_hint: row.errorMsg && isCopyrightRestrictionError(row.errorMsg) ? COPYRIGHT_USER_DECISION_HINT : null,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  }
}

function formatProject(
  row: typeof schema.replaceProjects.$inferSelect,
  activeEp?: typeof schema.replaceEpisodes.$inferSelect | null,
  extra?: { episodeCount?: number },
) {
  return {
    id: row.id,
    title: row.title,
    project_type: normalizeProjectType(row.projectType),
    active_episode_id: activeEp?.id ?? null,
    episode_count: extra?.episodeCount ?? 1,
    source_path: activeEp ? activeEp.sourcePath : row.sourcePath,
    source_audio_path: activeEp ? activeEp.sourceAudioPath : row.sourceAudioPath,
    poster_path: activeEp?.posterPath ?? row.posterPath,
    duration_sec: activeEp ? activeEp.durationSec : row.durationSec,
    fps: activeEp ? activeEp.fps : row.fps,
    width: activeEp ? activeEp.width : row.width,
    height: activeEp ? activeEp.height : row.height,
    aspect_ratio: activeEp ? activeEp.aspectRatio : row.aspectRatio,
    has_audio: activeEp ? Boolean(activeEp.hasAudio) : Boolean(row.hasAudio),
    settings: parseReplaceSettings(row.settingsJson),
    job: parseJsonSafe<ReplaceJobState | null>(row.jobJson, null),
    export_path: activeEp ? activeEp.exportPath : row.exportPath,
    export_zip_path: activeEp ? activeEp.exportZipPath : row.exportZipPath,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  }
}

function formatSegment(row: typeof schema.replaceSegments.$inferSelect) {
  const dur = Math.round((row.endSec - row.startSec) * 1000) / 1000
  const parsedSubShots = parseJsonSafe<ReplaceSubShot[]>(row.subShotsJson, [])
  const subShots = parsedSubShots.length ? parsedSubShots : [{ startSec: 0, endSec: dur }]
  return {
    id: row.id,
    project_id: row.projectId,
    episode_id: row.episodeId ?? null,
    idx: row.idx,
    start_sec: row.startSec,
    end_sec: row.endSec,
    duration_sec: dur,
    clip_path: row.clipPath,
    keyframe_path: row.keyframePath,
    scene_id: row.sceneId,
    scene_override_mode: row.sceneOverrideMode || 'inherit',
    sub_shots: subShots,
    bindings: parseJsonSafe<ReplaceSegmentBinding[]>(row.bindingsJson, []),
    item_bindings: parseJsonSafe<ReplaceSegmentItemBinding[]>(row.itemBindingsJson, []),
    director_plan: parseJsonSafe<SegmentDirectorPlan | null>(row.directorPlanJson, null),
    opening_anchor_path: row.openingAnchorPath || null,
    opening_anchor_task_id: row.openingAnchorTaskId ?? null,
    compiled_prompt_override: row.compiledPromptOverride || '',
    scene_groups: parseJsonSafe<number[]>(row.sceneGroupsJson, []),
    prompt_extra: row.promptExtra || '',
    skip_keyframe: Boolean(row.skipKeyframe),
    adopted_keyframe_take_id: row.adoptedKeyframeTakeId,
    adopted_video_take_id: row.adoptedVideoTakeId,
    selected: row.selected !== false,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  }
}

function formatCharacter(row: typeof schema.replaceCharacters.$inferSelect) {
  const replaceMode = normalizeCharacterMode(row.replaceMode, row.replaceEnabled)
  return {
    id: row.id,
    project_id: row.projectId,
    name: row.name,
    thumb_path: row.thumbPath,
    original_appearance: row.originalAppearance || '',
    default_orientation: normalizeOrientation8(row.defaultOrientation),
    appearances: parseJsonSafe<any[]>(row.appearancesJson, []),
    replace_enabled: replaceMode !== 'keep',
    replace_mode: replaceMode,
    target_image_path: row.targetImagePath,
    target_description: row.targetDescription || '',
    target_origin: row.targetOrigin,
    library_character_id: row.libraryCharacterId,
    cast_asset_id: row.castAssetId ?? null,
    gender: normalizeCharacterGender(row.gender),
    speaker_label: row.speakerLabel || '',
    voice_audio_path: row.voiceAudioPath || null,
    look_sheets: parseJsonSafe<ReplaceCharacterLookSheet[]>(row.lookSheetsJson, []),
    target_task_id: row.targetTaskId,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  }
}

function formatItem(row: typeof schema.replaceItems.$inferSelect) {
  return {
    id: row.id,
    project_id: row.projectId,
    item_type: normalizeItemType(row.itemType),
    name: row.name,
    thumb_path: row.thumbPath,
    original_description: row.originalDescription || '',
    bound_character_id: row.boundCharacterId ?? null,
    appearances: parseJsonSafe<any[]>(row.appearancesJson, []),
    replace_enabled: Boolean(row.replaceEnabled),
    target_image_path: row.targetImagePath,
    target_description: row.targetDescription || '',
    target_origin: row.targetOrigin,
    library_item_id: row.libraryItemId,
    target_task_id: row.targetTaskId,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  }
}

function formatScene(row: typeof schema.replaceScenes.$inferSelect) {
  return {
    id: row.id,
    project_id: row.projectId,
    name: row.name,
    thumb_path: row.thumbPath,
    source_wide_frame_path: row.sourceWideFramePath || null,
    original_description: row.originalDescription || '',
    replace_enabled: Boolean(row.replaceEnabled),
    target_image_path: row.targetImagePath,
    target_description: row.targetDescription || '',
    target_origin: row.targetOrigin,
    library_scene_id: row.librarySceneId,
    target_task_id: row.targetTaskId,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  }
}

function formatTake(row: typeof schema.replaceTakes.$inferSelect) {
  return {
    id: row.id,
    project_id: row.projectId,
    episode_id: row.episodeId ?? null,
    segment_id: row.segmentId,
    kind: row.kind,
    sys_task_id: row.sysTaskId,
    status: row.status,
    prompt: row.prompt || '',
    raw_path: row.rawPath,
    normalized_path: row.normalizedPath,
    actual_duration_sec: row.actualDurationSec,
    duration_fix: row.durationFix,
    cost: parseJsonSafe<any>(row.costJson, null),
    qa: parseJsonSafe<any>(row.qaJson, null),
    error_msg: row.errorMsg,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  }
}

async function setProjectJob(projectId: number, job: ReplaceJobState | null) {
  await db.update(schema.replaceProjects)
    .set({ jobJson: job ? JSON.stringify(job) : null, updatedAt: now() })
    .where(eq(schema.replaceProjects.id, projectId))
}

async function copyImageIntoProjectTargets(projectId: number, srcRelPath: string, prefix: string): Promise<string> {
  const cleanRel = srcRelPath.trim().replace(/^\/+/, '')
  const srcAbs = toAbsPath(cleanRel)
  if (!fs.existsSync(srcAbs)) throw new Error('源图片文件不存在')
  const ext = path.extname(srcAbs) || '.png'
  const destDir = path.join(STORAGE_ROOT, 'replace', String(projectId), 'targets')
  await fsp.mkdir(destDir, { recursive: true })
  const destAbs = path.join(destDir, `${prefix}_${Date.now()}${ext}`)
  await fsp.copyFile(srcAbs, destAbs)
  const rel = toRelPath(destAbs)
  await generateImageThumb(rel).catch(() => {})
  return rel
}

async function resolveEpisodeForProject(
  projectId: number,
  rawEpisodeId?: unknown,
): Promise<typeof schema.replaceEpisodes.$inferSelect> {
  const explicitId = Number(rawEpisodeId)
  if (Number.isInteger(explicitId) && explicitId > 0) {
    const [ep] = await db.select().from(schema.replaceEpisodes).where(eq(schema.replaceEpisodes.id, explicitId))
    if (ep && ep.projectId === projectId) return ep
    throw new Error('所选剧集不存在')
  }
  const eps = await db.select().from(schema.replaceEpisodes)
    .where(eq(schema.replaceEpisodes.projectId, projectId))
    .orderBy(schema.replaceEpisodes.episodeNo, schema.replaceEpisodes.id)
  if (eps.length) return eps[0]

  const ts = now()
  return db.insert(schema.replaceEpisodes).values({
    projectId,
    episodeNo: 1,
    title: '第 1 集',
    createdAt: ts,
    updatedAt: ts,
  }).returning().get()
}

async function stripEpisodeAppearancesFromCharacters(projectId: number, episodeId: number, segmentIds: number[]) {
  const segIdSet = new Set(segmentIds)
  const chars = await db.select().from(schema.replaceCharacters)
    .where(eq(schema.replaceCharacters.projectId, projectId))
  const ts = now()
  for (const ch of chars) {
    const apps = parseJsonSafe<any[]>(ch.appearancesJson, [])
    const filtered = apps.filter(a => {
      if (Number(a?.episodeId) === episodeId) return false
      if (segIdSet.size && segIdSet.has(Number(a?.segmentId))) return false
      return true
    })
    if (filtered.length !== apps.length) {
      await db.update(schema.replaceCharacters)
        .set({ appearancesJson: JSON.stringify(filtered), updatedAt: ts })
        .where(eq(schema.replaceCharacters.id, ch.id))
    }
  }
}

// ─── 工作台资产库与 HappyWan 配置只读列表 ───

app.get('/library/assets', async (c) => {
  const activeDramas = await db.select().from(schema.dramas).where(isNull(schema.dramas.deletedAt))
  const dramaMap = new Map(activeDramas.map(d => [d.id, d.title]))

  const chars = (await db.select().from(schema.characters).where(isNull(schema.characters.deletedAt)))
    .filter(ch => dramaMap.has(ch.dramaId) && Boolean(ch.imageUrl))
    .map(ch => ({
      id: ch.id,
      drama_id: ch.dramaId,
      drama_title: dramaMap.get(ch.dramaId) || '',
      name: ch.name,
      appearance: ch.appearance || ch.description || '',
      image_url: ch.imageUrl,
    }))

  const scenes = (await db.select().from(schema.scenes).where(isNull(schema.scenes.deletedAt)))
    .filter(sc => dramaMap.has(sc.dramaId) && Boolean(sc.imageUrl))
    .map(sc => ({
      id: sc.id,
      drama_id: sc.dramaId,
      drama_title: dramaMap.get(sc.dramaId) || '',
      name: sc.location || '未命名场景',
      description: sc.prompt || '',
      image_url: sc.imageUrl,
    }))

  const props = (await db.select().from(schema.props).where(isNull(schema.props.deletedAt)))
    .filter(p => dramaMap.has(p.dramaId) && Boolean(p.imageUrl))
    .map(p => ({
      id: p.id,
      source_table: 'prop',
      drama_id: p.dramaId,
      drama_title: dramaMap.get(p.dramaId) || '',
      name: p.name,
      description: p.description || p.prompt || '',
      image_url: p.imageUrl,
    }))

  const charNameById = new Map(chars.map(ch => [ch.id, ch.name]))
  const stylings = (await db.select().from(schema.characterStylings).where(isNull(schema.characterStylings.deletedAt)))
    .filter(st => dramaMap.has(st.dramaId) && Boolean(st.imageUrl))
    .map(st => ({
      id: st.id,
      source_table: 'styling',
      drama_id: st.dramaId,
      drama_title: dramaMap.get(st.dramaId) || '',
      name: charNameById.has(st.characterId) ? `${charNameById.get(st.characterId)} · ${st.name}` : st.name,
      description: st.styling || '',
      image_url: st.imageUrl,
    }))

  const happywanConfigs = await listAvailableHappyWanConfigs()
  const imageConfigs = (await db.select().from(schema.aiServiceConfigs)
    .where(eq(schema.aiServiceConfigs.serviceType, 'image')))
    .filter(r => Boolean(String(r.apiKey || '').trim()))
    .map(r => {
      const firstModel = parseConfigModels(r.model)[0] || ''
      return {
        id: r.id,
        name: String(r.name || firstModel).trim(),
        provider: r.provider,
        model: firstModel,
        is_active: Boolean(r.isActive),
      }
    })

  const seedAudioConfigs = await listAvailableSeedAudioConfigs()
  const subtitleEraser = await getSubtitleEraserStatus()
  const audioUnderstanding = await getAudioUnderstandingCapabilityStatus()
  const castLibrary = await listCastAssetsAndLineups()
  return success(c, {
    characters: chars,
    scenes,
    props,
    stylings,
    cast_assets: castLibrary.characters,
    cast_lineups: castLibrary.lineups,
    cast_roles: castLibrary.roles,
    happywan_configs: happywanConfigs,
    image_configs: imageConfigs,
    seed_audio_configs: seedAudioConfigs,
    media_relay_ready: isDubbingMediaInputReachable(),
    subtitle_eraser: subtitleEraser,
    audio_understanding: audioUnderstanding,
  })
})

/**
 * 独立音频文件提取接口（供视频翻译工作流第 1 步或外部 Agent 从视频中抽取标准化 16kHz 单声道 32kbps MP3）
 */
app.post('/audio/extract', async (c) => {
  const body = await c.req.json().catch(() => ({}))
  const rawFilePath = String(body.file_path ?? body.filePath ?? '').trim()
  if (!rawFilePath) {
    return badRequest(c, '请提供 file_path（本地视频或音频文件路径）')
  }
  const absPath = path.isAbsolute(rawFilePath) ? rawFilePath : toAbsPath(rawFilePath)
  if (!fs.existsSync(absPath)) {
    return badRequest(c, `音视频文件不存在: ${rawFilePath}`)
  }
  const ext = path.extname(absPath).toLowerCase()
  if (!SUPPORTED_AUDIO_UNDERSTAND_EXT.has(ext)) {
    return badRequest(c, `不支持的文件格式 ${ext || '(无扩展名)'}，支持 mp4/mov/m4v/webm/mkv/mp3/wav/m4a/aac/ogg/flac`)
  }
  const rawOut = typeof body.output_path === 'string' && body.output_path.trim()
    ? path.resolve(body.output_path.trim())
    : path.join(
        STORAGE_ROOT,
        'temp',
        `${path.basename(absPath, ext).replace(/[^a-zA-Z0-9_\u4e00-\u9fa5.-]/g, '_')}_16k.mp3`,
      )
  try {
    const extracted = await extractAudioTrackFromMedia({
      filePath: absPath,
      outputMp3Path: rawOut,
      startSec: body.start_sec !== undefined ? Number(body.start_sec) : undefined,
      durationSec: body.duration_sec !== undefined ? Number(body.duration_sec) : undefined,
      force: body.force === true,
    })
    return success(c, extracted)
  } catch (err: any) {
    return badRequest(c, err?.message || '提取视频音频失败')
  }
})

/**
 * 独立多模态音频理解与翻译能力（默认 TokenSatu 中转站 seed-2-2-turbo-261215）
 * 面向不具备原生音频听觉能力的外部 Agent 或独立脚本直接听译本地音视频文件。
 */
app.post('/audio/understand', async (c) => {
  const body = await c.req.json().catch(() => ({}))
  const rawFilePath = String(body.file_path ?? body.filePath ?? '').trim()
  if (!rawFilePath) {
    return badRequest(c, '请提供 file_path（本地视频或音频文件路径）')
  }
  const absPath = path.isAbsolute(rawFilePath) ? rawFilePath : toAbsPath(rawFilePath)
  if (!fs.existsSync(absPath)) {
    return badRequest(c, `音视频文件不存在: ${rawFilePath}`)
  }
  const ext = path.extname(absPath).toLowerCase()
  if (!SUPPORTED_AUDIO_UNDERSTAND_EXT.has(ext)) {
    return badRequest(c, `不支持的文件格式 ${ext || '(无扩展名)'}，支持 mp4/mov/m4v/webm/mkv/mp3/wav/m4a/aac/ogg/flac`)
  }

  const mode = normalizeAudioUnderstandMode(body.mode)
  const previousGlossary = Array.isArray(body.previous_glossary)
    ? sanitizeGlossaries(body.previous_glossary)
    : Array.isArray(body.previousGlossary)
      ? sanitizeGlossaries(body.previousGlossary)
      : []
  const rawPrevCtx = body.previous_context ?? body.previousContext
  const previousContextText = typeof rawPrevCtx === 'string'
    ? rawPrevCtx.trim()
    : rawPrevCtx && typeof rawPrevCtx === 'object'
      ? JSON.stringify(rawPrevCtx)
      : undefined
  const rawAudioFile = String(body.audio_file_path ?? body.extracted_audio_path ?? '').trim()
  const extractedAudioPath = rawAudioFile
    ? (path.isAbsolute(rawAudioFile) ? rawAudioFile : toAbsPath(rawAudioFile))
    : undefined

  try {
    const result = await runAudioUnderstandingAndTranslation({
      filePath: absPath,
      extractedAudioPath,
      mode,
      targetLanguage: typeof body.target_language === 'string'
        ? body.target_language
        : typeof body.targetLanguage === 'string'
          ? body.targetLanguage
          : 'en',
      previousGlossary,
      previousContextText,
      prompt: typeof body.prompt === 'string' ? body.prompt : undefined,
      startSec: body.start_sec !== undefined ? Number(body.start_sec) : undefined,
      durationSec: body.duration_sec !== undefined ? Number(body.duration_sec) : undefined,
      includeUtterances: body.include_utterances === true,
      model: typeof body.model === 'string' && body.model.trim() ? body.model.trim() : undefined,
      configId: body.config_id !== undefined ? Number(body.config_id) : undefined,
    })
    return success(c, result)
  } catch (err: any) {
    return badRequest(c, err?.message || '音频理解与翻译失败')
  }
})

// ─── 原片硬字幕擦除引擎（路线 A 默认 / 路线 B AI 小模型按需安装）───

app.get('/subtitle-eraser/status', async (c) => {
  return success(c, await getSubtitleEraserStatus())
})

app.post('/subtitle-eraser/install', async (c) => {
  const body = await c.req.json().catch(() => ({}))
  try {
    const status = await startSubtitleEraserInstall({ sync: body?.sync === true })
    return success(c, status)
  } catch (err: any) {
    return badRequest(c, err?.message || '安装路线 B AI 去字幕小模型失败')
  }
})

// ─── 项目 CRUD ───

app.get('/', async (c) => {
  const projects = await db.select().from(schema.replaceProjects).orderBy(desc(schema.replaceProjects.updatedAt))
  const allEpisodes = await db.select().from(schema.replaceEpisodes)
    .orderBy(schema.replaceEpisodes.episodeNo, schema.replaceEpisodes.id)
  const allSegs = await db.select().from(schema.replaceSegments)
  const allDubs = await db.select().from(schema.replaceDubs)

  const epsByProject = new Map<number, Array<typeof schema.replaceEpisodes.$inferSelect>>()
  for (const ep of allEpisodes) {
    const list = epsByProject.get(ep.projectId) || []
    list.push(ep)
    epsByProject.set(ep.projectId, list)
  }

  const segStats = new Map<number, { total: number; adopted: number }>()
  for (const s of allSegs) {
    const cur = segStats.get(s.projectId) || { total: 0, adopted: 0 }
    cur.total += 1
    if (s.adoptedVideoTakeId) cur.adopted += 1
    segStats.set(s.projectId, cur)
  }

  const dubStats = new Map<number, { count: number; languages: Set<string> }>()
  for (const d of allDubs) {
    const cur = dubStats.get(d.projectId) || { count: 0, languages: new Set<string>() }
    if (d.status === 'completed') {
      cur.count += 1
      cur.languages.add(resolveDubLanguageOption(d.targetLanguage).shortLabel)
    }
    dubStats.set(d.projectId, cur)
  }

  return success(c, {
    items: projects.map(p => {
      const eps = epsByProject.get(p.id) || []
      const coverEp = eps.find(e => Boolean(e.posterPath)) || eps[0] || null
      const dStat = dubStats.get(p.id)
      return {
        ...formatProject(p, coverEp, { episodeCount: eps.length || 1 }),
        episode_count: eps.length || 1,
        segment_count: segStats.get(p.id)?.total || 0,
        adopted_count: segStats.get(p.id)?.adopted || 0,
        dub_count: dStat?.count || 0,
        dub_languages: dStat ? Array.from(dStat.languages) : [],
      }
    }),
  })
})

app.post('/', async (c) => {
  const body = await c.req.json().catch(() => ({}))
  const projectType = normalizeProjectType(body.project_type)
  const defaultPrefix = projectType === 'video_translate' ? '视频翻译项目' : '替换项目'
  const title = String(body.title || '').trim() || `${defaultPrefix} ${new Date().toLocaleDateString('zh-CN')}`
  const rawInitGlossary = Array.isArray(body.glossary)
    ? body.glossary
    : (Array.isArray(body.settings?.translationGlossary) ? body.settings.translationGlossary : null)
  if (rawInitGlossary && countValidGlossaryInputs(rawInitGlossary) > MAX_EPISODE_GLOSSARY_ITEMS) {
    return badRequest(
      c,
      `单集术语表最多支持 ${MAX_EPISODE_GLOSSARY_ITEMS} 个词条（当前提交 ${countValidGlossaryInputs(rawInitGlossary)} 个），请仅保留本集核心人名与专有名词`,
    )
  }
  const initGlossary = rawInitGlossary ? sanitizeGlossaries(rawInitGlossary) : []
  const settings = parseReplaceSettings(body.settings ? JSON.stringify(body.settings) : JSON.stringify(DEFAULT_REPLACE_SETTINGS))
  settings.translationGlossary = []
  const ts = now()
  const inserted = db.insert(schema.replaceProjects).values({
    title,
    projectType,
    settingsJson: JSON.stringify(settings),
    createdAt: ts,
    updatedAt: ts,
  }).returning().get()

  const ep1 = db.insert(schema.replaceEpisodes).values({
    projectId: inserted.id,
    episodeNo: 1,
    title: '第 1 集',
    glossaryJson: initGlossary.length ? JSON.stringify(initGlossary) : null,
    createdAt: ts,
    updatedAt: ts,
  }).returning().get()

  return created(c, formatProject(inserted, ep1, { episodeCount: 1 }))
})

app.get('/:id', async (c) => {
  const id = Number(c.req.param('id'))
  if (!Number.isInteger(id) || id <= 0) return badRequest(c, '无效的项目 ID')
  const [project] = await db.select().from(schema.replaceProjects).where(eq(schema.replaceProjects.id, id))
  if (!project) return notFound(c, '替换项目不存在')

  const rawEpId = c.req.query('episode_id')
  let activeEp: typeof schema.replaceEpisodes.$inferSelect
  try {
    activeEp = await resolveEpisodeForProject(id, rawEpId)
  } catch (err: any) {
    return notFound(c, err?.message || '剧集不存在')
  }

  const allEpisodes = await db.select().from(schema.replaceEpisodes)
    .where(eq(schema.replaceEpisodes.projectId, id))
    .orderBy(schema.replaceEpisodes.episodeNo, schema.replaceEpisodes.id)

  const allProjectSegs = await db.select().from(schema.replaceSegments)
    .where(eq(schema.replaceSegments.projectId, id))
    .orderBy(schema.replaceSegments.idx)

  const allProjectDubs = await db.select().from(schema.replaceDubs)
    .where(eq(schema.replaceDubs.projectId, id))
    .orderBy(schema.replaceDubs.id)

  const epStats = new Map<number, { segmentCount: number; adoptedCount: number; dubCount: number; dubLanguages: string[] }>()
  const ensureEpStat = (eid: number) => {
    let cur = epStats.get(eid)
    if (!cur) {
      cur = { segmentCount: 0, adoptedCount: 0, dubCount: 0, dubLanguages: [] }
      epStats.set(eid, cur)
    }
    return cur
  }
  for (const s of allProjectSegs) {
    const cur = ensureEpStat(s.episodeId ?? activeEp.id)
    cur.segmentCount += 1
    if (s.adoptedVideoTakeId) cur.adoptedCount += 1
  }
  for (const d of allProjectDubs) {
    const cur = ensureEpStat(d.episodeId)
    if (d.status === 'completed') {
      cur.dubCount += 1
      const short = resolveDubLanguageOption(d.targetLanguage).shortLabel
      if (!cur.dubLanguages.includes(short)) cur.dubLanguages.push(short)
    }
  }

  const segments = allProjectSegs.filter(s => s.episodeId === activeEp.id)
  const epDubs = allProjectDubs.filter(d => d.episodeId === activeEp.id)
  const characters = await db.select().from(schema.replaceCharacters)
    .where(eq(schema.replaceCharacters.projectId, id))
    .orderBy(schema.replaceCharacters.id)
  const scenes = await db.select().from(schema.replaceScenes)
    .where(eq(schema.replaceScenes.projectId, id))
    .orderBy(schema.replaceScenes.id)
  const items = await db.select().from(schema.replaceItems)
    .where(eq(schema.replaceItems.projectId, id))
    .orderBy(schema.replaceItems.id)
  const allTakes = await db.select().from(schema.replaceTakes)
    .where(eq(schema.replaceTakes.projectId, id))
    .orderBy(desc(schema.replaceTakes.id))
  const segIdSet = new Set(segments.map(s => s.id))
  const takes = allTakes.filter(t => t.episodeId === activeEp.id || segIdSet.has(t.segmentId))

  const legacyProjectGlossary = parseReplaceSettings(project.settingsJson).translationGlossary || []
  const epGlossaries = resolveProjectEpisodesGlossaries(allEpisodes, legacyProjectGlossary)

  return success(c, {
    project: formatProject(project, activeEp, { episodeCount: allEpisodes.length }),
    episodes: allEpisodes.map((ep) => {
      const g = epGlossaries.get(ep.id)
      return formatEpisode(ep, {
        ...epStats.get(ep.id),
        glossary: g?.glossary ?? [],
        glossaryInherited: g?.inherited ?? false,
      })
    }),
    active_episode: formatEpisode(activeEp, {
      ...epStats.get(activeEp.id),
      glossary: epGlossaries.get(activeEp.id)?.glossary ?? [],
      glossaryInherited: epGlossaries.get(activeEp.id)?.inherited ?? false,
    }),
    segments: segments.map(formatSegment),
    characters: characters.map(formatCharacter),
    scenes: scenes.map(formatScene),
    items: items.map(formatItem),
    takes: takes.map(formatTake),
    dubs: epDubs.map(formatDub),
  })
})

// ─── 剧集 CRUD（一个替换项目下辖多集，共享角色与场景定妆库；术语表按集独立，上限 20 词，默认复用上一集）───

app.post('/:id/episodes', async (c) => {
  const id = Number(c.req.param('id'))
  const [project] = await db.select().from(schema.replaceProjects).where(eq(schema.replaceProjects.id, id))
  if (!project) return notFound(c, '替换项目不存在')
  const body = await c.req.json().catch(() => ({}))

  const existing = await db.select().from(schema.replaceEpisodes)
    .where(eq(schema.replaceEpisodes.projectId, id))
    .orderBy(schema.replaceEpisodes.episodeNo, schema.replaceEpisodes.id)
  const nextNo = existing.length ? Math.max(...existing.map(e => e.episodeNo || 0)) + 1 : 1
  const title = String(body.title || '').trim().slice(0, 60) || `第 ${nextNo} 集`
  const ts = now()

  let nextGlossary: ReplaceGlossaryItem[] = []
  let inheritedFromPrev = false
  if (Array.isArray(body.glossary)) {
    const rawCount = countValidGlossaryInputs(body.glossary)
    if (rawCount > MAX_EPISODE_GLOSSARY_ITEMS) {
      return badRequest(
        c,
        `单集术语表最多支持 ${MAX_EPISODE_GLOSSARY_ITEMS} 个词条（当前提交 ${rawCount} 个），请仅保留本集核心人名与专有名词`,
      )
    }
    nextGlossary = sanitizeGlossaries(body.glossary)
  } else {
    const legacyProjectGlossary = parseReplaceSettings(project.settingsJson).translationGlossary || []
    const epGlossaries = resolveProjectEpisodesGlossaries(existing, legacyProjectGlossary)
    const prevEp = existing[existing.length - 1]
    nextGlossary = prevEp
      ? (epGlossaries.get(prevEp.id)?.glossary || [])
      : legacyProjectGlossary.slice(0, MAX_EPISODE_GLOSSARY_ITEMS)
    inheritedFromPrev = nextGlossary.length > 0
  }

  const inserted = db.insert(schema.replaceEpisodes).values({
    projectId: id,
    episodeNo: nextNo,
    title,
    glossaryJson: nextGlossary.length ? JSON.stringify(nextGlossary) : null,
    createdAt: ts,
    updatedAt: ts,
  }).returning().get()

  await db.update(schema.replaceProjects).set({ updatedAt: ts }).where(eq(schema.replaceProjects.id, id))
  return created(c, formatEpisode(inserted, { glossary: nextGlossary, glossaryInherited: inheritedFromPrev }))
})

app.patch('/:id/episodes/:eid', async (c) => {
  const id = Number(c.req.param('id'))
  const eid = Number(c.req.param('eid'))
  const [project] = await db.select().from(schema.replaceProjects).where(eq(schema.replaceProjects.id, id))
  if (!project) return notFound(c, '替换项目不存在')
  const [ep] = await db.select().from(schema.replaceEpisodes).where(eq(schema.replaceEpisodes.id, eid))
  if (!ep || ep.projectId !== id) return notFound(c, '剧集不存在')
  const body = await c.req.json().catch(() => ({}))
  const updates: Record<string, any> = { updatedAt: now() }
  if (typeof body.title === 'string' && body.title.trim()) {
    updates.title = body.title.trim().slice(0, 60)
  }
  if (Array.isArray(body.glossary)) {
    const rawCount = countValidGlossaryInputs(body.glossary)
    if (rawCount > MAX_EPISODE_GLOSSARY_ITEMS) {
      return badRequest(
        c,
        `本集术语表最多支持 ${MAX_EPISODE_GLOSSARY_ITEMS} 个词条（当前提交 ${rawCount} 个），请仅保留本集实际出场人物与核心专有名词`,
      )
    }
    const cleanGlossary = sanitizeGlossaries(body.glossary)
    updates.glossaryJson = JSON.stringify(cleanGlossary)
    const existingCtx = parseEpisodeAudioContext(ep.audioContextJson)
    if (existingCtx) {
      updates.audioContextJson = JSON.stringify({
        ...existingCtx,
        glossary: cleanGlossary,
        updated_at: now(),
      })
    }
  } else if (body.copy_prev_glossary === true) {
    const allEps = await db.select().from(schema.replaceEpisodes)
      .where(eq(schema.replaceEpisodes.projectId, id))
      .orderBy(schema.replaceEpisodes.episodeNo, schema.replaceEpisodes.id)
    const legacyProjectGlossary = parseReplaceSettings(project.settingsJson).translationGlossary || []
    const epGlossaries = resolveProjectEpisodesGlossaries(allEps, legacyProjectGlossary)
    const curIdx = allEps.findIndex(e => e.id === eid)
    const prevEp = curIdx > 0 ? allEps[curIdx - 1] : null
    const prevGlossary = prevEp ? (epGlossaries.get(prevEp.id)?.glossary || []) : []
    updates.glossaryJson = JSON.stringify(prevGlossary)
  }
  await db.update(schema.replaceEpisodes).set(updates).where(eq(schema.replaceEpisodes.id, eid))
  const [updated] = await db.select().from(schema.replaceEpisodes).where(eq(schema.replaceEpisodes.id, eid))
  return success(c, formatEpisode(updated, {
    glossary: parseEpisodeGlossary(updated.glossaryJson) || [],
    glossaryInherited: false,
  }))
})

/**
 * 视频翻译工作流第 1 步：提取当前剧集原片的标准化音频文件（16kHz 单声道 32kbps MP3）并持久化到剧集记录
 */
app.post('/:id/episodes/:eid/extract-audio', async (c) => {
  const id = Number(c.req.param('id'))
  const eid = Number(c.req.param('eid'))
  const [project] = await db.select().from(schema.replaceProjects).where(eq(schema.replaceProjects.id, id))
  if (!project) return notFound(c, '替换项目不存在')
  const [ep] = await db.select().from(schema.replaceEpisodes).where(eq(schema.replaceEpisodes.id, eid))
  if (!ep || ep.projectId !== id) return notFound(c, '剧集不存在')

  const body = await c.req.json().catch(() => ({}))
  const rawFilePath = typeof body.file_path === 'string' && body.file_path.trim()
    ? body.file_path.trim()
    : ep.sourcePath
  if (!rawFilePath) {
    return badRequest(c, '当前剧集尚未上传原片视频，请先上传原片后再提取音频')
  }
  const absVideoPath = path.isAbsolute(rawFilePath) ? rawFilePath : toAbsPath(rawFilePath)
  if (!fs.existsSync(absVideoPath)) {
    return badRequest(c, `剧集原片文件不存在: ${rawFilePath}`)
  }

  const destMp3Abs = path.join(STORAGE_ROOT, 'replace', String(id), `ep_${eid}`, 'source_audio_16k.mp3')
  try {
    const extracted = await extractAudioTrackFromMedia({
      filePath: absVideoPath,
      outputMp3Path: destMp3Abs,
      force: body.force === true,
    })
    const audioRel = toRelPath(destMp3Abs)
    if (ep.sourceAudioPath !== audioRel) {
      await db.update(schema.replaceEpisodes)
        .set({ sourceAudioPath: audioRel, updatedAt: now() })
        .where(eq(schema.replaceEpisodes.id, eid))
    }
    return success(c, {
      project_id: id,
      episode_id: eid,
      episode_no: ep.episodeNo,
      episode_title: ep.title,
      audio_path: audioRel,
      audio_abs_path: extracted.audio_abs_path,
      duration_sec: extracted.duration_sec,
      source_duration_sec: extracted.source_duration_sec,
      size_bytes: extracted.size_bytes,
      format: extracted.format,
      sample_rate: extracted.sample_rate,
      channels: extracted.channels,
      bitrate_kbps: extracted.bitrate_kbps,
      cached: extracted.cached,
    })
  } catch (err: any) {
    return badRequest(c, err?.message || '提取剧集音频失败')
  }
})

/**
 * 视频翻译工作流第 2 步：剧集绑定多模态音频理解与翻译（默认 TokenSatu 中转站 seed-2-2-turbo-261215）
 * - 优先复用第 1 步已提取的剧集音频文件（若未提取则自动提取并缓存至 ep.sourceAudioPath）
 * - 自动携带前序所有已处理剧集的剧情摘要、人物关系人设及累计已定术语表上下文
 * - 默认启用极速精简模式：仅提取剧情摘要 + 人物 + 关键专名术语表（≤20 词），不输出整集逐句 utterances
 * - 自动将本集理解得到的剧情摘要与人物表持久化至 replace_episodes.audio_context_json，供下一集连续传递
 * - 若传 apply_glossary: true，则自动把 recommended_glossary（≤20 词）写入本集 replace_episodes.glossary_json
 */
app.post('/:id/episodes/:eid/understand-audio', async (c) => {
  const id = Number(c.req.param('id'))
  const eid = Number(c.req.param('eid'))
  const [project] = await db.select().from(schema.replaceProjects).where(eq(schema.replaceProjects.id, id))
  if (!project) return notFound(c, '替换项目不存在')
  const [ep] = await db.select().from(schema.replaceEpisodes).where(eq(schema.replaceEpisodes.id, eid))
  if (!ep || ep.projectId !== id) return notFound(c, '剧集不存在')

  const body = await c.req.json().catch(() => ({}))
  const rawFilePath = typeof body.file_path === 'string' && body.file_path.trim()
    ? body.file_path.trim()
    : ep.sourcePath
  if (!rawFilePath) {
    return badRequest(c, '当前剧集尚未上传原片视频，请先上传原片或传入 file_path')
  }
  const absPath = path.isAbsolute(rawFilePath) ? rawFilePath : toAbsPath(rawFilePath)
  if (!fs.existsSync(absPath)) {
    return badRequest(c, `剧集原片文件不存在: ${rawFilePath}`)
  }

  // 汇聚前序剧集（1 .. curIdx-1）的剧情上下文、人物身份与累计已确立术语译名库
  const allEps = await db.select().from(schema.replaceEpisodes)
    .where(eq(schema.replaceEpisodes.projectId, id))
    .orderBy(schema.replaceEpisodes.episodeNo, schema.replaceEpisodes.id)
  const legacyProjectGlossary = parseReplaceSettings(project.settingsJson).translationGlossary || []
  const curIdx = allEps.findIndex(e => e.id === eid)
  const priorEps = curIdx > 0 ? allEps.slice(0, curIdx) : []

  const previousEpisodesContext: ReplaceEpisodeAudioContext[] = []
  const cumulativeTerms = new Map<string, ReplaceGlossaryItem>()
  for (const item of legacyProjectGlossary) {
    const src = String(item?.source || '').trim()
    if (src) cumulativeTerms.set(src.toLowerCase(), { source: src, target: String(item?.target || '').trim() })
  }

  for (const prev of priorEps) {
    const prevSavedGlossary = parseEpisodeGlossary(prev.glossaryJson)
    const prevAudioCtx = parseEpisodeAudioContext(prev.audioContextJson)
    for (const g of (prevSavedGlossary || prevAudioCtx?.glossary || [])) {
      const src = String(g?.source || '').trim()
      if (src) cumulativeTerms.set(src.toLowerCase(), { source: src, target: String(g?.target || '').trim() })
    }
    if (prevAudioCtx) {
      // 若用户在第 3 步录入过确认版术语表，以确认版译名刷新该集人物 suggested_translation
      const confirmedMap = new Map(
        (prevSavedGlossary || []).map(g => [g.source.toLowerCase(), g.target]),
      )
      const syncedChars = (prevAudioCtx.characters || []).map(ch => ({
        ...ch,
        suggested_translation: confirmedMap.get(ch.name.toLowerCase()) || ch.suggested_translation,
      }))
      previousEpisodesContext.push({
        ...prevAudioCtx,
        episode_no: prev.episodeNo,
        episode_title: prev.title,
        characters: syncedChars,
        glossary: prevSavedGlossary || prevAudioCtx.glossary,
      })
    } else if (prevSavedGlossary && prevSavedGlossary.length) {
      previousEpisodesContext.push({
        episode_no: prev.episodeNo,
        episode_title: prev.title,
        episode_summary: `已录入本集确认术语：${prevSavedGlossary.map(g => `${g.source}=>${g.target}`).join('，')}`,
        characters: [],
        glossary: prevSavedGlossary,
        updated_at: prev.updatedAt,
      })
    }
  }

  // 若当前集在开始理解前已有手动新增词条（仅补前序剧集尚未定义的新词，绝不覆盖前序剧集已确认译名）
  const ownCurGlossary = parseEpisodeGlossary(ep.glossaryJson)
  if (ownCurGlossary) {
    for (const g of ownCurGlossary) {
      const src = String(g?.source || '').trim()
      if (src && !cumulativeTerms.has(src.toLowerCase())) {
        cumulativeTerms.set(src.toLowerCase(), { source: src, target: String(g?.target || '').trim() })
      }
    }
  }

  if (Array.isArray(body.previous_glossary)) {
    for (const g of sanitizeGlossaries(body.previous_glossary)) {
      cumulativeTerms.set(g.source.toLowerCase(), g)
    }
  }
  const previousGlossary = Array.from(cumulativeTerms.values()).slice(0, 80)

  const rawPrevCtx = body.previous_context ?? body.previousContext
  const previousContextText = typeof rawPrevCtx === 'string'
    ? rawPrevCtx.trim()
    : rawPrevCtx && typeof rawPrevCtx === 'object'
      ? JSON.stringify(rawPrevCtx)
      : undefined

  // 优先使用第 1 步已提取的剧集音频文件；若尚未提取且使用的是当前集原片，则顺手提取并缓存
  let extractedAudioAbs: string | undefined
  let audioRelPath = ep.sourceAudioPath || null
  const explicitAudioRaw = typeof body.audio_file_path === 'string' ? body.audio_file_path.trim() : ''
  if (explicitAudioRaw) {
    const candidate = path.isAbsolute(explicitAudioRaw) ? explicitAudioRaw : toAbsPath(explicitAudioRaw)
    if (fs.existsSync(candidate)) extractedAudioAbs = candidate
  } else if (ep.sourceAudioPath && fs.existsSync(toAbsPath(ep.sourceAudioPath))) {
    extractedAudioAbs = toAbsPath(ep.sourceAudioPath)
  } else if (!body.file_path && ep.sourcePath) {
    const destMp3Abs = path.join(STORAGE_ROOT, 'replace', String(id), `ep_${eid}`, 'source_audio_16k.mp3')
    const extracted = await extractAudioTrackFromMedia({
      filePath: absPath,
      outputMp3Path: destMp3Abs,
    })
    extractedAudioAbs = extracted.audio_abs_path
    audioRelPath = toRelPath(destMp3Abs)
    await db.update(schema.replaceEpisodes)
      .set({ sourceAudioPath: audioRelPath, updatedAt: now() })
      .where(eq(schema.replaceEpisodes.id, eid))
  }

  const mode = normalizeAudioUnderstandMode(body.mode)
  try {
    const result = await runAudioUnderstandingAndTranslation({
      filePath: absPath,
      extractedAudioPath: extractedAudioAbs,
      mode,
      targetLanguage: typeof body.target_language === 'string'
        ? body.target_language
        : typeof body.targetLanguage === 'string'
          ? body.targetLanguage
          : 'en',
      previousGlossary,
      previousEpisodesContext,
      previousContextText,
      prompt: typeof body.prompt === 'string' ? body.prompt : undefined,
      startSec: body.start_sec !== undefined ? Number(body.start_sec) : undefined,
      durationSec: body.duration_sec !== undefined ? Number(body.duration_sec) : undefined,
      includeUtterances: body.include_utterances === true,
      model: typeof body.model === 'string' && body.model.trim() ? body.model.trim() : undefined,
      configId: body.config_id !== undefined ? Number(body.config_id) : undefined,
    })

    const ts = now()
    let glossaryApplied = false
    const epUpdates: Record<string, any> = { updatedAt: ts }
    const nextRecommended = Array.isArray(result.recommended_glossary)
      ? sanitizeGlossaries(result.recommended_glossary)
      : []

    if (mode === 'episode_translate' && (result.episode_summary || (result.characters && result.characters.length) || nextRecommended.length)) {
      const persistedCtx: ReplaceEpisodeAudioContext = {
        episode_no: ep.episodeNo,
        episode_title: ep.title,
        detected_language: result.detected_language,
        episode_summary: result.episode_summary || '',
        characters: result.characters || [],
        glossary: body.apply_glossary === true ? nextRecommended : (ownCurGlossary || nextRecommended),
        updated_at: ts,
      }
      epUpdates.audioContextJson = JSON.stringify(persistedCtx)
    }

    if (body.apply_glossary === true && Array.isArray(result.recommended_glossary)) {
      epUpdates.glossaryJson = JSON.stringify(nextRecommended)
      glossaryApplied = true
    }

    if (Object.keys(epUpdates).length > 1) {
      await db.update(schema.replaceEpisodes)
        .set(epUpdates)
        .where(eq(schema.replaceEpisodes.id, eid))
    }

    return success(c, {
      ...result,
      project_id: id,
      episode_id: eid,
      episode_no: ep.episodeNo,
      episode_title: ep.title,
      audio_path: audioRelPath,
      previous_context_episodes_count: previousEpisodesContext.length,
      previous_glossary_count: previousGlossary.length,
      glossary_applied: glossaryApplied,
    })
  } catch (err: any) {
    return badRequest(c, err?.message || '剧集音频理解与翻译失败')
  }
})

app.delete('/:id/episodes/:eid', async (c) => {
  const id = Number(c.req.param('id'))
  const eid = Number(c.req.param('eid'))
  const allEps = await db.select().from(schema.replaceEpisodes)
    .where(eq(schema.replaceEpisodes.projectId, id))
  const target = allEps.find(e => e.id === eid)
  if (!target) return notFound(c, '剧集不存在')
  if (allEps.length <= 1) {
    return badRequest(c, '替换项目至少需保留 1 集')
  }

  const epSegs = await db.select({ id: schema.replaceSegments.id }).from(schema.replaceSegments)
    .where(and(eq(schema.replaceSegments.projectId, id), eq(schema.replaceSegments.episodeId, eid)))
  const epSegIds = epSegs.map(s => s.id)
  if (epSegIds.length) {
    await db.delete(schema.replaceTakes).where(inArray(schema.replaceTakes.segmentId, epSegIds))
  }
  await db.delete(schema.replaceTakes)
    .where(and(eq(schema.replaceTakes.projectId, id), eq(schema.replaceTakes.episodeId, eid)))
  await db.delete(schema.replaceSegments)
    .where(and(eq(schema.replaceSegments.projectId, id), eq(schema.replaceSegments.episodeId, eid)))
  await db.delete(schema.replaceDubs)
    .where(and(eq(schema.replaceDubs.projectId, id), eq(schema.replaceDubs.episodeId, eid)))
  await db.delete(schema.replaceEpisodes).where(eq(schema.replaceEpisodes.id, eid))

  await stripEpisodeAppearancesFromCharacters(id, eid, epSegIds)
  const epDir = path.join(STORAGE_ROOT, 'replace', String(id), `ep_${eid}`)
  await fsp.rm(epDir, { recursive: true, force: true }).catch(() => {})

  return success(c, { deleted: true })
})

app.patch('/:id', async (c) => {
  const id = Number(c.req.param('id'))
  const [project] = await db.select().from(schema.replaceProjects).where(eq(schema.replaceProjects.id, id))
  if (!project) return notFound(c, '替换项目不存在')
  const body = await c.req.json().catch(() => ({}))

  const updates: Record<string, any> = { updatedAt: now() }
  if (typeof body.title === 'string' && body.title.trim()) {
    updates.title = body.title.trim().slice(0, 120)
  }
  if (body.settings && typeof body.settings === 'object') {
    const merged = { ...parseReplaceSettings(project.settingsJson), ...body.settings }
    updates.settingsJson = JSON.stringify(parseReplaceSettings(JSON.stringify(merged)))
  }

  await db.update(schema.replaceProjects).set(updates).where(eq(schema.replaceProjects.id, id))
  const [updated] = await db.select().from(schema.replaceProjects).where(eq(schema.replaceProjects.id, id))
  return success(c, formatProject(updated))
})

app.delete('/:id', async (c) => {
  const id = Number(c.req.param('id'))
  const [project] = await db.select().from(schema.replaceProjects).where(eq(schema.replaceProjects.id, id))
  if (!project) return notFound(c, '替换项目不存在')

  await db.delete(schema.replaceTakes).where(eq(schema.replaceTakes.projectId, id))
  await db.delete(schema.replaceSegments).where(eq(schema.replaceSegments.projectId, id))
  await db.delete(schema.replaceDubs).where(eq(schema.replaceDubs.projectId, id))
  await db.delete(schema.replaceEpisodes).where(eq(schema.replaceEpisodes.projectId, id))
  await db.delete(schema.replaceCharacters).where(eq(schema.replaceCharacters.projectId, id))
  await db.delete(schema.replaceScenes).where(eq(schema.replaceScenes.projectId, id))
  await db.delete(schema.replaceItems).where(eq(schema.replaceItems.projectId, id))
  await db.delete(schema.replaceProjects).where(eq(schema.replaceProjects.id, id))

  const projectDir = path.join(STORAGE_ROOT, 'replace', String(id))
  await fsp.rm(projectDir, { recursive: true, force: true }).catch(() => {})

  return success(c, { deleted: true })
})

// ─── 阶段 ①：流式上传原片（上限 2GB）───

app.post(
  '/:id/source',
  bodyLimit({
    maxSize: SOURCE_VIDEO_MAX + 1024 * 1024,
    onError: c => badRequest(c, '原片大小不能超过 2GB'),
  }),
  async (c) => {
    const id = Number(c.req.param('id'))
    const [project] = await db.select().from(schema.replaceProjects).where(eq(schema.replaceProjects.id, id))
    if (!project) return notFound(c, '替换项目不存在')

    let ep: typeof schema.replaceEpisodes.$inferSelect
    try {
      ep = await resolveEpisodeForProject(id, c.req.query('episode_id'))
    } catch (err: any) {
      return notFound(c, err?.message || '剧集不存在')
    }

    const sourceDir = path.join(STORAGE_ROOT, 'replace', String(id), `ep_${ep.id}`, 'source')
    let uploaded: { destPath: string }
    const contentType = String(c.req.header('content-type') || '').toLowerCase()
    if (contentType.includes('application/json')) {
      const body = await c.req.json().catch(() => ({}))
      const rawFilePath = typeof body?.file_path === 'string' ? body.file_path.trim() : ''
      if (!rawFilePath) {
        return badRequest(c, '请提供有效的本地视频路径 file_path')
      }
      const absSrc = path.resolve(rawFilePath)
      if (!fs.existsSync(absSrc)) {
        return badRequest(c, `本地视频文件不存在: ${absSrc}`)
      }
      const stat = await fsp.stat(absSrc)
      if (!stat.isFile() || stat.size <= 0) {
        return badRequest(c, '本地视频文件无效或为空')
      }
      if (stat.size > SOURCE_VIDEO_MAX) {
        return badRequest(c, '原片大小不能超过 2GB')
      }
      const ext = path.extname(absSrc).toLowerCase()
      if (!SOURCE_VIDEO_EXT.has(ext)) {
        return badRequest(c, `不支持的视频格式 ${ext || '(无扩展名)'}，仅支持 ${Array.from(SOURCE_VIDEO_EXT).join(' / ')}`)
      }
      await fsp.mkdir(sourceDir, { recursive: true })
      const destPath = path.join(sourceDir, `source_${Date.now()}${ext}`)
      await fsp.copyFile(absSrc, destPath)
      uploaded = { destPath }
    } else {
      try {
        uploaded = await streamMultipartFileToDisk(c.req.raw, {
          destDir: sourceDir,
          allowedExt: SOURCE_VIDEO_EXT,
          maxBytes: SOURCE_VIDEO_MAX,
          targetBaseName: `source_${Date.now()}`,
        })
      } catch (err: any) {
        return badRequest(c, err?.message || '原片上传失败')
      }
    }

    let probe
    try {
      probe = await probeSourceVideo(uploaded.destPath)
    } catch (err: any) {
      await fsp.rm(uploaded.destPath, { force: true }).catch(() => {})
      return badRequest(c, err?.message || '无法解析上传的视频文件')
    }

    if (probe.durationSec < 2.0) {
      await fsp.rm(uploaded.destPath, { force: true }).catch(() => {})
      return badRequest(c, `原片总时长仅 ${probe.durationSec.toFixed(2)} 秒，低于 HappyWan 最低 2 秒要求`)
    }

    // 提取封面帧
    const posterAbs = path.join(sourceDir, `poster_${Date.now()}.jpg`)
    let posterRel: string | null = null
    try {
      await extractSegmentKeyframe(uploaded.destPath, posterAbs, Math.min(0.5, probe.durationSec * 0.1))
      posterRel = toRelPath(posterAbs)
    } catch {
      posterRel = null
    }

    // 仅清空当前集的旧分段与旧 takes，完整保留全剧共享的角色与场景定妆库
    const oldSegs = await db.select({ id: schema.replaceSegments.id }).from(schema.replaceSegments)
      .where(and(eq(schema.replaceSegments.projectId, id), eq(schema.replaceSegments.episodeId, ep.id)))
    const oldSegIds = oldSegs.map(s => s.id)
    if (oldSegIds.length) {
      await db.delete(schema.replaceTakes).where(inArray(schema.replaceTakes.segmentId, oldSegIds))
    }
    await db.delete(schema.replaceTakes)
      .where(and(eq(schema.replaceTakes.projectId, id), eq(schema.replaceTakes.episodeId, ep.id)))
    await db.delete(schema.replaceSegments)
      .where(and(eq(schema.replaceSegments.projectId, id), eq(schema.replaceSegments.episodeId, ep.id)))
    await stripEpisodeAppearancesFromCharacters(id, ep.id, oldSegIds)

    const sourceRel = toRelPath(uploaded.destPath)
    const ts = now()
    await db.update(schema.replaceEpisodes).set({
      sourcePath: sourceRel,
      sourceAudioPath: null,
      posterPath: posterRel,
      durationSec: probe.durationSec,
      fps: probe.workingFps,
      width: probe.width,
      height: probe.height,
      aspectRatio: probe.aspectRatio,
      hasAudio: probe.hasAudio,
      exportPath: null,
      exportZipPath: null,
      subtitleEraseJson: null,
      audioContextJson: null,
      updatedAt: ts,
    }).where(eq(schema.replaceEpisodes.id, ep.id))

    const projUpdates: Record<string, any> = { jobJson: null, updatedAt: ts }
    if (!project.posterPath && posterRel) projUpdates.posterPath = posterRel
    if (!project.sourcePath) {
      projUpdates.sourcePath = sourceRel
      projUpdates.durationSec = probe.durationSec
      projUpdates.fps = probe.workingFps
      projUpdates.width = probe.width
      projUpdates.height = probe.height
      projUpdates.aspectRatio = probe.aspectRatio
      projUpdates.hasAudio = probe.hasAudio
    }
    await db.update(schema.replaceProjects).set(projUpdates).where(eq(schema.replaceProjects.id, id))

    const [updatedProj] = await db.select().from(schema.replaceProjects).where(eq(schema.replaceProjects.id, id))
    const [updatedEp] = await db.select().from(schema.replaceEpisodes).where(eq(schema.replaceEpisodes.id, ep.id))
    return success(c, formatProject(updatedProj, updatedEp))
  },
)

// ─── 阶段 ①：智能切镜分析与切段（异步作业）───

async function executeAnalyzeProject(
  projectId: number,
  episodeId: number,
  opts: { maxSegmentSec?: number; threshold?: number; segmentMode?: ReplaceSegmentMode },
) {
  const [project] = await db.select().from(schema.replaceProjects).where(eq(schema.replaceProjects.id, projectId))
  const [ep] = await db.select().from(schema.replaceEpisodes).where(eq(schema.replaceEpisodes.id, episodeId))
  if (!project || !ep || !ep.sourcePath) throw new Error('请先上传本集原片视频')
  const sourceAbs = toAbsPath(ep.sourcePath)
  if (!fs.existsSync(sourceAbs)) throw new Error('原片文件不存在')

  const settings = parseReplaceSettings(project.settingsJson)
  const maxSec = opts.maxSegmentSec ?? settings.maxSegmentSec
  const threshold = opts.threshold ?? settings.sceneThreshold ?? 0.22
  const segmentMode: ReplaceSegmentMode = opts.segmentMode ?? settings.segmentMode ?? 'merged'
  const ctl = startProjectJobToken(projectId)

  await setProjectJobIfActive(projectId, ctl.token, {
    type: 'analyze',
    status: 'running',
    progress: 10,
    episodeId: ep.id,
    message: `正在检测 ${ep.title} 原片切镜点与黑场转场边界…`,
    updatedAt: now(),
  })

  try {
    const probe = await probeSourceVideo(sourceAbs)
    if (ctl.isCancelled()) return
    const [cuts, blackTransitions] = await Promise.all([
      detectSceneCuts(sourceAbs, threshold),
      detectBlackTransitions(sourceAbs),
    ])
    if (ctl.isCancelled()) return

    let hardBreakCuts: number[] = []
    if (segmentMode === 'merged' && cuts.length > 0) {
      await setProjectJobIfActive(projectId, ctl.token, {
        type: 'analyze',
        status: 'running',
        progress: 22,
        episodeId: ep.id,
        message: `检测到 ${cuts.length} 处切镜与 ${blackTransitions.length} 处黑场转场，正在分析同场景分镜边界（目标 ≤${maxSec}s）…`,
        updatedAt: now(),
      })
      hardBreakCuts = await detectHardSceneBreakCuts(sourceAbs, cuts, probe.durationSec)
      if (ctl.isCancelled()) return
    }

    const planned = planSegments(cuts, probe.durationSec, maxSec, {
      mode: segmentMode,
      hardBreakCutsSec: hardBreakCuts,
      blackTransitions,
    })

    await setProjectJobIfActive(projectId, ctl.token, {
      type: 'analyze',
      status: 'running',
      progress: 30,
      episodeId: ep.id,
      message: segmentMode === 'merged'
        ? `检测到 ${cuts.length} 处切镜（${hardBreakCuts.length} 处大场景切换），已智能合并为 ${planned.length} 个长段，正在切段…`
        : `检测到 ${cuts.length} 处切镜，已规划 ${planned.length} 个逐镜处理段，正在抽取音轨与切段…`,
      updatedAt: now(),
    })

    const epRoot = path.join(STORAGE_ROOT, 'replace', String(projectId), `ep_${ep.id}`)
    const clipsDir = path.join(epRoot, 'clips')
    const keyframesDir = path.join(epRoot, 'keyframes')
    await fsp.rm(clipsDir, { recursive: true, force: true }).catch(() => {})
    await fsp.rm(keyframesDir, { recursive: true, force: true }).catch(() => {})
    await fsp.mkdir(clipsDir, { recursive: true })
    await fsp.mkdir(keyframesDir, { recursive: true })

    // 抽取本集完整原音轨
    let audioRel: string | null = null
    if (probe.hasAudio) {
      const audioDir = path.join(epRoot, 'source')
      await fsp.mkdir(audioDir, { recursive: true })
      const audioAbs = path.join(audioDir, 'source_audio.m4a')
      const ok = await extractSourceAudio(sourceAbs, audioAbs)
      if (ok) audioRel = toRelPath(audioAbs)
    }

    // 仅清空本集旧分段与旧 takes，完整保留全剧共享角色与场景定妆库
    const oldSegs = await db.select({ id: schema.replaceSegments.id }).from(schema.replaceSegments)
      .where(and(eq(schema.replaceSegments.projectId, projectId), eq(schema.replaceSegments.episodeId, ep.id)))
    const oldSegIds = oldSegs.map(s => s.id)
    if (oldSegIds.length) {
      await db.delete(schema.replaceTakes).where(inArray(schema.replaceTakes.segmentId, oldSegIds))
    }
    await db.delete(schema.replaceTakes)
      .where(and(eq(schema.replaceTakes.projectId, projectId), eq(schema.replaceTakes.episodeId, ep.id)))
    await db.delete(schema.replaceSegments)
      .where(and(eq(schema.replaceSegments.projectId, projectId), eq(schema.replaceSegments.episodeId, ep.id)))
    await stripEpisodeAppearancesFromCharacters(projectId, ep.id, oldSegIds)

    const ts = now()
    for (let i = 0; i < planned.length; i++) {
      if (ctl.isCancelled()) return
      const seg = planned[i]
      const idx = i + 1
      const pad = String(idx).padStart(3, '0')
      const clipAbs = path.join(clipsDir, `seg_${pad}.mp4`)
      const kfAbs = path.join(keyframesDir, `seg_${pad}.jpg`)

      await cutSegmentClip(sourceAbs, clipAbs, {
        startSec: seg.startSec,
        endSec: seg.endSec,
        width: probe.width,
        height: probe.height,
        fps: probe.workingFps,
      })
      if (ctl.isCancelled()) return
      await extractSegmentKeyframe(clipAbs, kfAbs, Math.min(0.12, (seg.endSec - seg.startSec) * 0.05))

      db.insert(schema.replaceSegments).values({
        projectId,
        episodeId: ep.id,
        idx,
        startSec: seg.startSec,
        endSec: seg.endSec,
        clipPath: toRelPath(clipAbs),
        keyframePath: toRelPath(kfAbs),
        subShotsJson: JSON.stringify(seg.subShots),
        bindingsJson: '[]',
        selected: true,
        createdAt: ts,
        updatedAt: ts,
      }).run()

      const progress = Math.min(95, 30 + Math.round(((i + 1) / planned.length) * 65))
      await setProjectJobIfActive(projectId, ctl.token, {
        type: 'analyze',
        status: 'running',
        progress,
        episodeId: ep.id,
        message: `正在切出 ${ep.title} 第 ${idx}/${planned.length} 段与关键帧…`,
        updatedAt: now(),
      })
    }

    if (ctl.isCancelled()) return

    await db.update(schema.replaceEpisodes).set({
      sourceAudioPath: audioRel,
      durationSec: probe.durationSec,
      fps: probe.workingFps,
      width: probe.width,
      height: probe.height,
      aspectRatio: probe.aspectRatio,
      hasAudio: probe.hasAudio,
      updatedAt: now(),
    }).where(eq(schema.replaceEpisodes.id, ep.id))

    await setProjectJobIfActive(projectId, ctl.token, {
      type: 'analyze',
      status: 'completed',
      progress: 100,
      episodeId: ep.id,
      message: `${ep.title} 切镜完成：共 ${planned.length} 个处理段（${probe.durationSec.toFixed(1)}s · ${probe.workingFps}fps）`,
      updatedAt: now(),
    })
  } catch (err: any) {
    await setProjectJobIfActive(projectId, ctl.token, {
      type: 'analyze',
      status: 'failed',
      progress: 0,
      episodeId: ep.id,
      message: '智能切镜分析失败',
      error: err?.message || String(err),
      updatedAt: now(),
    })
    throw err
  }
}

app.post('/:id/analyze', async (c) => {
  const id = Number(c.req.param('id'))
  const [project] = await db.select().from(schema.replaceProjects).where(eq(schema.replaceProjects.id, id))
  if (!project) return notFound(c, '替换项目不存在')
  const body = await c.req.json().catch(() => ({}))

  let ep: typeof schema.replaceEpisodes.$inferSelect
  try {
    ep = await resolveEpisodeForProject(id, body.episode_id)
  } catch (err: any) {
    return notFound(c, err?.message || '剧集不存在')
  }
  if (!ep.sourcePath) return badRequest(c, '请先上传本集原片视频')

  const maxSegmentSec = Number.isFinite(Number(body.max_segment_sec))
    ? Math.min(45, Math.max(4, Math.round(Number(body.max_segment_sec))))
    : undefined
  const threshold = Number.isFinite(Number(body.threshold))
    ? Math.round(Math.min(0.6, Math.max(0.1, Number(body.threshold))) * 100) / 100
    : undefined
  const segmentMode: ReplaceSegmentMode | undefined =
    body.segment_mode === 'merged' || body.segment_mode === 'per_shot' ? body.segment_mode : undefined

  if (maxSegmentSec || threshold !== undefined || segmentMode) {
    const merged = {
      ...parseReplaceSettings(project.settingsJson),
      ...(maxSegmentSec ? { maxSegmentSec } : {}),
      ...(threshold !== undefined ? { sceneThreshold: threshold } : {}),
      ...(segmentMode ? { segmentMode } : {}),
    }
    await db.update(schema.replaceProjects)
      .set({ settingsJson: JSON.stringify(merged), updatedAt: now() })
      .where(eq(schema.replaceProjects.id, id))
  }

  // 支持 sync=true 供自动化测试同步等待
  if (body.sync === true) {
    await executeAnalyzeProject(id, ep.id, { maxSegmentSec, threshold, segmentMode })
    const segments = await db.select().from(schema.replaceSegments)
      .where(and(eq(schema.replaceSegments.projectId, id), eq(schema.replaceSegments.episodeId, ep.id)))
      .orderBy(schema.replaceSegments.idx)
    return success(c, { segments: segments.map(formatSegment) })
  }

  void executeAnalyzeProject(id, ep.id, { maxSegmentSec, threshold, segmentMode }).catch(() => {})
  return success(c, { started: true, episode_id: ep.id })
})

// ─── 阶段 ①：手动调整切点并重切 ───

app.put('/:id/segments', async (c) => {
  const id = Number(c.req.param('id'))
  const [project] = await db.select().from(schema.replaceProjects).where(eq(schema.replaceProjects.id, id))
  if (!project) return notFound(c, '替换项目不存在')
  const body = await c.req.json().catch(() => ({}))
  let ep: typeof schema.replaceEpisodes.$inferSelect
  try {
    ep = await resolveEpisodeForProject(id, body.episode_id)
  } catch (err: any) {
    return notFound(c, err?.message || '剧集不存在')
  }
  if (!ep.sourcePath || !ep.durationSec) {
    return badRequest(c, '请先上传并分析本集原片视频')
  }
  if (!Array.isArray(body.cut_points)) {
    return badRequest(c, 'cut_points 必须为时间点（秒）数组')
  }

  let planned
  try {
    planned = validateManualCutPoints(body.cut_points, ep.durationSec)
  } catch (err: any) {
    return badRequest(c, err?.message || '切点校验失败')
  }

  const sourceAbs = toAbsPath(ep.sourcePath)
  const existingSegs = await db.select().from(schema.replaceSegments)
    .where(and(eq(schema.replaceSegments.projectId, id), eq(schema.replaceSegments.episodeId, ep.id)))
    .orderBy(schema.replaceSegments.idx)

  const matchedExistingIds = new Set<number>()
  const planWithReuse = planned.map(seg => {
    const match = existingSegs.find(e =>
      !matchedExistingIds.has(e.id)
      && Math.abs(e.startSec - seg.startSec) < 0.02
      && Math.abs(e.endSec - seg.endSec) < 0.02
      && Boolean(e.clipPath && fs.existsSync(toAbsPath(e.clipPath))),
    )
    if (match) matchedExistingIds.add(match.id)
    return { seg, match }
  })

  // 删除失效旧分段及其 takes
  const obsoleteSegIds = existingSegs.filter(e => !matchedExistingIds.has(e.id)).map(e => e.id)
  if (obsoleteSegIds.length) {
    await db.delete(schema.replaceTakes).where(inArray(schema.replaceTakes.segmentId, obsoleteSegIds))
    await db.delete(schema.replaceSegments).where(inArray(schema.replaceSegments.id, obsoleteSegIds))
  }

  const clipsDir = path.join(STORAGE_ROOT, 'replace', String(id), `ep_${ep.id}`, 'clips')
  const keyframesDir = path.join(STORAGE_ROOT, 'replace', String(id), `ep_${ep.id}`, 'keyframes')
  await fsp.mkdir(clipsDir, { recursive: true })
  await fsp.mkdir(keyframesDir, { recursive: true })

  const ts = now()
  const stamp = Date.now()
  for (let i = 0; i < planWithReuse.length; i++) {
    const idx = i + 1
    const { seg, match } = planWithReuse[i]
    if (match) {
      await db.update(schema.replaceSegments)
        .set({ idx, startSec: seg.startSec, endSec: seg.endSec, updatedAt: ts })
        .where(eq(schema.replaceSegments.id, match.id))
      continue
    }

    const pad = String(idx).padStart(3, '0')
    const clipAbs = path.join(clipsDir, `seg_${pad}_${stamp}.mp4`)
    const kfAbs = path.join(keyframesDir, `seg_${pad}_${stamp}.jpg`)
    await cutSegmentClip(sourceAbs, clipAbs, {
      startSec: seg.startSec,
      endSec: seg.endSec,
      width: ep.width || project.width || 1280,
      height: ep.height || project.height || 720,
      fps: Math.min(60, Math.max(24, Math.round(ep.fps || project.fps || 24))),
    })
    await extractSegmentKeyframe(clipAbs, kfAbs, Math.min(0.12, (seg.endSec - seg.startSec) * 0.05))

    db.insert(schema.replaceSegments).values({
      projectId: id,
      episodeId: ep.id,
      idx,
      startSec: seg.startSec,
      endSec: seg.endSec,
      clipPath: toRelPath(clipAbs),
      keyframePath: toRelPath(kfAbs),
      subShotsJson: JSON.stringify(seg.subShots),
      bindingsJson: '[]',
      selected: true,
      createdAt: ts,
      updatedAt: ts,
    }).run()
  }

  const updatedSegs = await db.select().from(schema.replaceSegments)
    .where(and(eq(schema.replaceSegments.projectId, id), eq(schema.replaceSegments.episodeId, ep.id)))
    .orderBy(schema.replaceSegments.idx)

  return success(c, { segments: updatedSegs.map(formatSegment) })
})

// ─── 阶段 ①：对单个长段一键拆分（按内部子镜头拆成短镜头 / 按指定暂停时刻切开）───

app.post('/:id/segments/:sid/split', async (c) => {
  const id = Number(c.req.param('id'))
  const sid = Number(c.req.param('sid'))
  const [project] = await db.select().from(schema.replaceProjects).where(eq(schema.replaceProjects.id, id))
  if (!project) return notFound(c, '替换项目不存在')
  const [seg] = await db.select().from(schema.replaceSegments).where(eq(schema.replaceSegments.id, sid))
  if (!seg || seg.projectId !== id) return notFound(c, '分段不存在')
  const ep = await resolveEpisodeForProject(id, seg.episodeId)
  if (!ep.sourcePath) return badRequest(c, '原片信息不完整')

  const body = await c.req.json().catch(() => ({}))
  const mode = String(body.mode || 'sub_shots')
  const segDur = Math.round((seg.endSec - seg.startSec) * 1000) / 1000
  if (segDur < 4.0) {
    return badRequest(c, `该段时长仅 ${segDur.toFixed(1)}s，无法拆分为两段 ≥2s 的镜头`)
  }

  let childSpecs: Array<{ startSec: number; endSec: number; subShots: ReplaceSubShot[] }> = []
  const existingSubShots = parseJsonSafe<ReplaceSubShot[]>(seg.subShotsJson, [])

  if (mode === 'at_time') {
    const relTime = Math.round(Number(body.time_sec) * 1000) / 1000
    if (!Number.isFinite(relTime) || relTime < 2.0 || segDur - relTime < 2.0) {
      return badRequest(c, `切分时刻必须在 [2.0s, ${(segDur - 2.0).toFixed(1)}s] 之间，以确保拆分后的每段均 ≥2 秒`)
    }
    const absCut = Math.round((seg.startSec + relTime) * 1000) / 1000
    const allAbsInteriorCuts = existingSubShots.slice(0, -1).map(s => seg.startSec + s.endSec)
    childSpecs = [
      {
        startSec: seg.startSec,
        endSec: absCut,
        subShots: deriveSubShotsFromCuts(seg.startSec, absCut, allAbsInteriorCuts),
      },
      {
        startSec: absCut,
        endSec: seg.endSec,
        subShots: deriveSubShotsFromCuts(absCut, seg.endSec, allAbsInteriorCuts),
      },
    ]
  } else {
    // mode === 'sub_shots'：按段内真实子镜头边界拆分为短镜头
    let interiorRelCuts = existingSubShots.slice(0, -1).map(s => s.endSec)
    if (!interiorRelCuts.length && seg.clipPath && fs.existsSync(toAbsPath(seg.clipPath))) {
      const settings = parseReplaceSettings(project.settingsJson)
      interiorRelCuts = await detectSceneCuts(toAbsPath(seg.clipPath), settings.sceneThreshold ?? 0.22)
    }
    if (!interiorRelCuts.length) {
      // 无内部切镜点时按中点一分为二
      interiorRelCuts = [Math.round((segDur / 2) * 1000) / 1000]
    }
    const plannedLocal = planSegments(interiorRelCuts, segDur, segDur, { mode: 'per_shot' })
    if (plannedLocal.length < 2) {
      // 若子镜头因 <2s 都被并回 1 段，则按中点均分为 2 段
      const midRel = Math.round((segDur / 2) * 1000) / 1000
      const absMid = Math.round((seg.startSec + midRel) * 1000) / 1000
      childSpecs = [
        { startSec: seg.startSec, endSec: absMid, subShots: [{ startSec: 0, endSec: midRel }] },
        { startSec: absMid, endSec: seg.endSec, subShots: [{ startSec: 0, endSec: Math.round((segDur - midRel) * 1000) / 1000 }] },
      ]
    } else {
      childSpecs = plannedLocal.map(p => ({
        startSec: Math.round((seg.startSec + p.startSec) * 1000) / 1000,
        endSec: Math.round((seg.startSec + p.endSec) * 1000) / 1000,
        subShots: p.subShots,
      }))
      // 保证首尾与原段完全闭合
      childSpecs[0].startSec = seg.startSec
      childSpecs[childSpecs.length - 1].endSec = seg.endSec
    }
  }

  // 迁移原有 bindings 到对应子段（同步平移 anchorTimeSec）
  const oldBindings = parseJsonSafe<ReplaceSegmentBinding[]>(seg.bindingsJson, [])
  const sourceAbs = toAbsPath(ep.sourcePath)
  const clipsDir = path.join(STORAGE_ROOT, 'replace', String(id), `ep_${ep.id}`, 'clips')
  const keyframesDir = path.join(STORAGE_ROOT, 'replace', String(id), `ep_${ep.id}`, 'keyframes')
  await fsp.mkdir(clipsDir, { recursive: true })
  await fsp.mkdir(keyframesDir, { recursive: true })

  // 清除被拆原段的 takes 和记录
  await db.delete(schema.replaceTakes).where(eq(schema.replaceTakes.segmentId, sid))
  await db.delete(schema.replaceSegments).where(eq(schema.replaceSegments.id, sid))

  const ts = now()
  const stamp = Date.now()
  const insertedIds: number[] = []
  for (let i = 0; i < childSpecs.length; i++) {
    const child = childSpecs[i]
    const relStart = child.startSec - seg.startSec
    const relEnd = child.endSec - seg.startSec
    const childBindings = oldBindings
      .filter(b => {
        const t = Number(b.anchorTimeSec ?? 0)
        if (i === childSpecs.length - 1) return t >= relStart - 0.05 && t <= relEnd + 0.1
        return t >= relStart - 0.05 && t < relEnd - 0.05
      })
      .map(b => ({
        ...b,
        anchorTimeSec: Math.round(Math.max(0, Number(b.anchorTimeSec ?? 0) - relStart) * 100) / 100,
        subShotIndex: 0,
      }))

    const clipAbs = path.join(clipsDir, `seg_split_${stamp}_${i + 1}.mp4`)
    const kfAbs = path.join(keyframesDir, `seg_split_${stamp}_${i + 1}.jpg`)
    await cutSegmentClip(sourceAbs, clipAbs, {
      startSec: child.startSec,
      endSec: child.endSec,
      width: ep.width || project.width || 1280,
      height: ep.height || project.height || 720,
      fps: Math.min(60, Math.max(24, Math.round(ep.fps || project.fps || 24))),
    })
    await extractSegmentKeyframe(clipAbs, kfAbs, Math.min(0.12, (child.endSec - child.startSec) * 0.05))

    const inserted = db.insert(schema.replaceSegments).values({
      projectId: id,
      episodeId: ep.id,
      idx: seg.idx + i,
      startSec: child.startSec,
      endSec: child.endSec,
      clipPath: toRelPath(clipAbs),
      keyframePath: toRelPath(kfAbs),
      sceneId: seg.sceneId,
      sceneOverrideMode: seg.sceneOverrideMode || 'inherit',
      subShotsJson: JSON.stringify(child.subShots),
      bindingsJson: JSON.stringify(childBindings),
      promptExtra: seg.promptExtra,
      skipKeyframe: seg.skipKeyframe,
      selected: seg.selected !== false,
      createdAt: ts,
      updatedAt: ts,
    }).returning().get()
    insertedIds.push(inserted.id)
  }

  // 按 startSec 重新编号本集所有分段的 idx（1..N）
  const allSegs = await db.select().from(schema.replaceSegments)
    .where(and(eq(schema.replaceSegments.projectId, id), eq(schema.replaceSegments.episodeId, ep.id)))
    .orderBy(schema.replaceSegments.startSec, schema.replaceSegments.id)
  for (let i = 0; i < allSegs.length; i++) {
    if (allSegs[i].idx !== i + 1) {
      await db.update(schema.replaceSegments)
        .set({ idx: i + 1, updatedAt: ts })
        .where(eq(schema.replaceSegments.id, allSegs[i].id))
    }
  }

  const finalSegs = await db.select().from(schema.replaceSegments)
    .where(and(eq(schema.replaceSegments.projectId, id), eq(schema.replaceSegments.episodeId, ep.id)))
    .orderBy(schema.replaceSegments.idx)
  return success(c, {
    split_count: insertedIds.length,
    new_segment_ids: insertedIds,
    segments: finalSegs.map(formatSegment),
  })
})

// ─── 取消 / 重置项目级后台作业（切镜 / 视觉识别 / 导出）───

app.post('/:id/cancel-job', async (c) => {
  const id = Number(c.req.param('id'))
  const [project] = await db.select().from(schema.replaceProjects).where(eq(schema.replaceProjects.id, id))
  if (!project) return notFound(c, '替换项目不存在')
  await cancelProjectJob(id)
  const [updated] = await db.select().from(schema.replaceProjects).where(eq(schema.replaceProjects.id, id))
  return success(c, { cancelled: true, project: formatProject(updated) })
})

// ─── 阶段 ①：视觉 LLM 识别人物与场景（异步并行）───

app.post('/:id/detect', async (c) => {
  const id = Number(c.req.param('id'))
  const [project] = await db.select().from(schema.replaceProjects).where(eq(schema.replaceProjects.id, id))
  if (!project) return notFound(c, '替换项目不存在')
  const body = await c.req.json().catch(() => ({}))

  let ep: typeof schema.replaceEpisodes.$inferSelect
  try {
    ep = await resolveEpisodeForProject(id, body.episode_id)
  } catch (err: any) {
    return notFound(c, err?.message || '剧集不存在')
  }

  const epSegs = await db.select({ id: schema.replaceSegments.id }).from(schema.replaceSegments)
    .where(and(eq(schema.replaceSegments.projectId, id), eq(schema.replaceSegments.episodeId, ep.id)))
  if (!epSegs.length) return badRequest(c, '请先执行「智能切镜分析」后再识别人物与场景')

  let requestedIds: number[] | undefined
  if ('segment_ids' in body && body.segment_ids !== undefined) {
    if (!Array.isArray(body.segment_ids)) {
      return badRequest(c, 'segment_ids 必须为分段 ID 数组')
    }
    requestedIds = Array.from(
      new Set(body.segment_ids.map(Number).filter((n: number) => Number.isInteger(n) && n > 0)),
    )
    if (!requestedIds.length) {
      return badRequest(c, '请先在左侧勾选至少 1 个需要识别的分段')
    }
    const validSet = new Set(epSegs.map(s => s.id))
    requestedIds = requestedIds.filter(sid => validSet.has(sid))
    if (!requestedIds.length) {
      return badRequest(c, '所选分段不存在，请刷新后重试')
    }
  }

  if (body.sync === true) {
    try {
      await runProjectDetection(id, requestedIds, ep.id)
      return success(c, { completed: true, count: requestedIds?.length ?? epSegs.length, episode_id: ep.id })
    } catch (err: any) {
      return badRequest(c, err?.message || '人物与场景识别失败')
    }
  }

  void runProjectDetection(id, requestedIds, ep.id).catch(() => {})
  return success(c, { started: true, count: requestedIds?.length ?? epSegs.length, episode_id: ep.id })
})

// ─── 角色清单 CRUD、合并与目标定妆图 ───

app.post('/:id/characters', async (c) => {
  const id = Number(c.req.param('id'))
  const body = await c.req.json().catch(() => ({}))
  const name = String(body.name || '').trim() || '新角色'
  const replaceMode = normalizeCharacterMode(body.replace_mode, body.replace_enabled)
  const ts = now()
  const inserted = db.insert(schema.replaceCharacters).values({
    projectId: id,
    name,
    originalAppearance: String(body.original_appearance || '').trim(),
    defaultOrientation: normalizeOrientation8(body.default_orientation),
    appearancesJson: '[]',
    replaceEnabled: replaceMode !== 'keep',
    replaceMode,
    targetDescription: String(body.target_description || '').trim(),
    createdAt: ts,
    updatedAt: ts,
  }).returning().get()
  return created(c, formatCharacter(inserted))
})

app.patch('/:id/characters/:cid', async (c) => {
  const cid = Number(c.req.param('cid'))
  const [ch] = await db.select().from(schema.replaceCharacters).where(eq(schema.replaceCharacters.id, cid))
  if (!ch) return notFound(c, '角色不存在')
  const body = await c.req.json().catch(() => ({}))

  const updates: Record<string, any> = { updatedAt: now() }
  if (typeof body.name === 'string' && body.name.trim()) updates.name = body.name.trim().slice(0, 60)
  if (typeof body.original_appearance === 'string') updates.originalAppearance = body.original_appearance.trim()
  if (typeof body.default_orientation === 'string') updates.defaultOrientation = normalizeOrientation8(body.default_orientation)
  if (typeof body.replace_mode === 'string') {
    const mode = normalizeCharacterMode(body.replace_mode)
    updates.replaceMode = mode
    updates.replaceEnabled = mode !== 'keep'
  } else if (typeof body.replace_enabled === 'boolean') {
    updates.replaceEnabled = body.replace_enabled
    updates.replaceMode = body.replace_enabled
      ? (ch.replaceMode === 'wardrobe_only' ? 'wardrobe_only' : 'replace_actor')
      : 'keep'
  }
  if (typeof body.target_description === 'string') updates.targetDescription = body.target_description.trim()
  if (typeof body.gender === 'string') updates.gender = normalizeCharacterGender(body.gender)
  if (typeof body.speaker_label === 'string') updates.speakerLabel = body.speaker_label.trim().slice(0, 60)
  if (body.voice_audio_path === null) updates.voiceAudioPath = null
  else if (typeof body.voice_audio_path === 'string' && body.voice_audio_path.trim()) {
    updates.voiceAudioPath = body.voice_audio_path.trim()
  }
  if (body.target_image_path === null) {
    updates.targetImagePath = null
    updates.targetOrigin = null
  }

  await db.update(schema.replaceCharacters).set(updates).where(eq(schema.replaceCharacters.id, cid))
  const [updated] = await db.select().from(schema.replaceCharacters).where(eq(schema.replaceCharacters.id, cid))
  return success(c, formatCharacter(updated))
})

app.delete('/:id/characters/:cid', async (c) => {
  const id = Number(c.req.param('id'))
  const cid = Number(c.req.param('cid'))
  await db.delete(schema.replaceCharacters).where(eq(schema.replaceCharacters.id, cid))
  await db.update(schema.replaceItems)
    .set({ boundCharacterId: null, updatedAt: now() })
    .where(and(eq(schema.replaceItems.projectId, id), eq(schema.replaceItems.boundCharacterId, cid)))
  // 清理各段对该角色的绑定
  const segs = await db.select().from(schema.replaceSegments).where(eq(schema.replaceSegments.projectId, id))
  for (const s of segs) {
    const bindings = parseJsonSafe<ReplaceSegmentBinding[]>(s.bindingsJson, [])
    const filtered = bindings.filter(b => b.characterId !== cid)
    if (filtered.length !== bindings.length) {
      await db.update(schema.replaceSegments)
        .set({ bindingsJson: JSON.stringify(filtered), updatedAt: now() })
        .where(eq(schema.replaceSegments.id, s.id))
    }
  }
  return success(c, { deleted: true })
})

app.post('/:id/characters/merge', async (c) => {
  const id = Number(c.req.param('id'))
  const body = await c.req.json().catch(() => ({}))
  const sourceId = Number(body.source_id)
  const targetId = Number(body.target_id)
  if (!sourceId || !targetId || sourceId === targetId) {
    return badRequest(c, '请选择两个不同的角色进行合并')
  }
  const [src] = await db.select().from(schema.replaceCharacters).where(eq(schema.replaceCharacters.id, sourceId))
  const [dst] = await db.select().from(schema.replaceCharacters).where(eq(schema.replaceCharacters.id, targetId))
  if (!src || !dst || src.projectId !== id || dst.projectId !== id) {
    return notFound(c, '待合并的角色不存在')
  }

  const mergedApps = [
    ...parseJsonSafe<any[]>(dst.appearancesJson, []),
    ...parseJsonSafe<any[]>(src.appearancesJson, []),
  ]
  await db.update(schema.replaceCharacters)
    .set({ appearancesJson: JSON.stringify(mergedApps), updatedAt: now() })
    .where(eq(schema.replaceCharacters.id, targetId))

  const segs = await db.select().from(schema.replaceSegments).where(eq(schema.replaceSegments.projectId, id))
  for (const s of segs) {
    const bindings = parseJsonSafe<ReplaceSegmentBinding[]>(s.bindingsJson, [])
    let changed = false
    const next: ReplaceSegmentBinding[] = []
    for (const b of bindings) {
      const nextCid = b.characterId === sourceId ? targetId : b.characterId
      if (b.characterId === sourceId) changed = true
      if (!next.some(item => item.characterId === nextCid)) {
        next.push({ ...b, characterId: nextCid })
      }
    }
    if (changed) {
      await db.update(schema.replaceSegments)
        .set({ bindingsJson: JSON.stringify(next), updatedAt: now() })
        .where(eq(schema.replaceSegments.id, s.id))
    }
  }

  await db.delete(schema.replaceCharacters).where(eq(schema.replaceCharacters.id, sourceId))
  const [updated] = await db.select().from(schema.replaceCharacters).where(eq(schema.replaceCharacters.id, targetId))
  return success(c, formatCharacter(updated))
})

app.post('/:id/characters/:cid/target', async (c) => {
  const id = Number(c.req.param('id'))
  const cid = Number(c.req.param('cid'))
  const [ch] = await db.select().from(schema.replaceCharacters).where(eq(schema.replaceCharacters.id, cid))
  if (!ch || ch.projectId !== id) return notFound(c, '角色不存在')
  const body = await c.req.json().catch(() => ({}))
  const mode = String(body.mode || '')

  try {
    if (mode === 'upload') {
      const imagePath = String(body.image_path || '').trim()
      if (!imagePath) return badRequest(c, '缺少上传图片路径')
      const rel = await copyImageIntoProjectTargets(id, imagePath, `char_${cid}`)
      await db.update(schema.replaceCharacters).set({
        targetImagePath: rel,
        targetDescription: typeof body.target_description === 'string' ? body.target_description.trim() : ch.targetDescription,
        targetOrigin: 'upload',
        targetTaskId: null,
        replaceEnabled: true,
        updatedAt: now(),
      }).where(eq(schema.replaceCharacters.id, cid))
    } else if (mode === 'library') {
      const libId = Number(body.library_character_id)
      const [libChar] = await db.select().from(schema.characters).where(eq(schema.characters.id, libId))
      if (!libChar || !libChar.imageUrl) return notFound(c, '角色库角色不存在或暂无定妆图')
      const rel = await copyImageIntoProjectTargets(id, libChar.imageUrl, `char_${cid}_lib`)
      await db.update(schema.replaceCharacters).set({
        targetImagePath: rel,
        targetDescription: String(body.target_description || libChar.appearance || libChar.description || libChar.name).trim(),
        targetOrigin: 'library',
        libraryCharacterId: libChar.id,
        targetTaskId: null,
        replaceEnabled: true,
        updatedAt: now(),
      }).where(eq(schema.replaceCharacters.id, cid))
    } else if (mode === 'cast_asset') {
      const castId = Number(body.cast_asset_id)
      const [asset] = await db.select().from(schema.castAssets).where(eq(schema.castAssets.id, castId))
      if (!asset || !asset.imagePath) return notFound(c, '人物资产库中不存在该角色')
      const rel = await copyImageIntoProjectTargets(id, asset.imagePath, `char_${cid}_cast_${castId}`)
      const descParts = [asset.enName || asset.name, asset.appearance, asset.outfit].filter(Boolean)
      const updates: Record<string, any> = {
        targetImagePath: rel,
        targetDescription: String(body.target_description || descParts.join('；')).trim(),
        targetOrigin: 'cast_asset',
        castAssetId: asset.id,
        targetTaskId: null,
        replaceEnabled: true,
        updatedAt: now(),
      }
      if (asset.gender) updates.gender = normalizeCharacterGender(asset.gender)
      // 若人物资产绑定了默认音色样本，且角色尚未手动上传音色，自动一并带入！
      if (asset.voiceAudioPath && !ch.voiceAudioPath) {
        updates.voiceAudioPath = asset.voiceAudioPath
      }
      await db.update(schema.replaceCharacters).set(updates).where(eq(schema.replaceCharacters.id, cid))
    } else if (mode === 'generate') {
      const promptText = String(body.prompt || body.target_description || ch.targetDescription || '').trim()
      if (!promptText) return badRequest(c, '请先输入目标角色形象描述')
      const res = await startCharacterTargetGeneration(cid, promptText, body.config_id ? Number(body.config_id) : undefined)
      const [updated] = await db.select().from(schema.replaceCharacters).where(eq(schema.replaceCharacters.id, cid))
      return success(c, { character: formatCharacter(updated), task_id: res.taskId })
    } else {
      return badRequest(c, '不支持的 mode，仅支持 upload / library / cast_asset / generate')
    }
  } catch (err: any) {
    return badRequest(c, err?.message || '设置目标形象失败')
  }

  const [updated] = await db.select().from(schema.replaceCharacters).where(eq(schema.replaceCharacters.id, cid))
  return success(c, { character: formatCharacter(updated) })
})

// ─── 场景清单 CRUD 与目标图（可选替换）───

app.post('/:id/scenes', async (c) => {
  const id = Number(c.req.param('id'))
  const body = await c.req.json().catch(() => ({}))
  const name = String(body.name || '').trim() || '新场景'
  const ts = now()
  const inserted = db.insert(schema.replaceScenes).values({
    projectId: id,
    name,
    originalDescription: String(body.original_description || '').trim(),
    replaceEnabled: Boolean(body.replace_enabled),
    targetDescription: String(body.target_description || '').trim(),
    createdAt: ts,
    updatedAt: ts,
  }).returning().get()
  return created(c, formatScene(inserted))
})

app.patch('/:id/scenes/:sid', async (c) => {
  const sid = Number(c.req.param('sid'))
  const [sc] = await db.select().from(schema.replaceScenes).where(eq(schema.replaceScenes.id, sid))
  if (!sc) return notFound(c, '场景不存在')
  const body = await c.req.json().catch(() => ({}))

  const updates: Record<string, any> = { updatedAt: now() }
  if (typeof body.name === 'string' && body.name.trim()) updates.name = body.name.trim().slice(0, 60)
  if (typeof body.original_description === 'string') updates.originalDescription = body.original_description.trim()
  if (typeof body.replace_enabled === 'boolean') updates.replaceEnabled = body.replace_enabled
  if (typeof body.target_description === 'string') updates.targetDescription = body.target_description.trim()
  if (typeof body.gender === 'string') updates.gender = normalizeCharacterGender(body.gender)
  if (typeof body.speaker_label === 'string') updates.speakerLabel = body.speaker_label.trim().slice(0, 60)
  if (body.voice_audio_path === null) updates.voiceAudioPath = null
  else if (typeof body.voice_audio_path === 'string' && body.voice_audio_path.trim()) {
    updates.voiceAudioPath = body.voice_audio_path.trim()
  }
  if (body.target_image_path === null) {
    updates.targetImagePath = null
    updates.targetOrigin = null
  }

  await db.update(schema.replaceScenes).set(updates).where(eq(schema.replaceScenes.id, sid))
  const [updated] = await db.select().from(schema.replaceScenes).where(eq(schema.replaceScenes.id, sid))
  return success(c, formatScene(updated))
})

app.delete('/:id/scenes/:sid', async (c) => {
  const sid = Number(c.req.param('sid'))
  await db.delete(schema.replaceScenes).where(eq(schema.replaceScenes.id, sid))
  await db.update(schema.replaceSegments).set({ sceneId: null, updatedAt: now() }).where(eq(schema.replaceSegments.sceneId, sid))
  return success(c, { deleted: true })
})

app.post('/:id/scenes/:sid/target', async (c) => {
  const id = Number(c.req.param('id'))
  const sid = Number(c.req.param('sid'))
  const [sc] = await db.select().from(schema.replaceScenes).where(eq(schema.replaceScenes.id, sid))
  if (!sc || sc.projectId !== id) return notFound(c, '场景不存在')
  const body = await c.req.json().catch(() => ({}))
  const mode = String(body.mode || '')

  try {
    if (mode === 'upload') {
      const imagePath = String(body.image_path || '').trim()
      if (!imagePath) return badRequest(c, '缺少上传图片路径')
      const rel = await copyImageIntoProjectTargets(id, imagePath, `scene_${sid}`)
      await db.update(schema.replaceScenes).set({
        targetImagePath: rel,
        targetDescription: typeof body.target_description === 'string' ? body.target_description.trim() : sc.targetDescription,
        targetOrigin: 'upload',
        targetTaskId: null,
        replaceEnabled: true,
        updatedAt: now(),
      }).where(eq(schema.replaceScenes.id, sid))
    } else if (mode === 'library') {
      const libId = Number(body.library_scene_id)
      const [libScene] = await db.select().from(schema.scenes).where(eq(schema.scenes.id, libId))
      if (!libScene || !libScene.imageUrl) return notFound(c, '场景库场景不存在或暂无空景图')
      const rel = await copyImageIntoProjectTargets(id, libScene.imageUrl, `scene_${sid}_lib`)
      await db.update(schema.replaceScenes).set({
        targetImagePath: rel,
        targetDescription: String(body.target_description || libScene.prompt || libScene.location || '').trim(),
        targetOrigin: 'library',
        librarySceneId: libScene.id,
        targetTaskId: null,
        replaceEnabled: true,
        updatedAt: now(),
      }).where(eq(schema.replaceScenes.id, sid))
    } else if (mode === 'generate') {
      const promptText = String(body.prompt || body.target_description || sc.targetDescription || '').trim()
      if (!promptText) return badRequest(c, '请先输入目标场景描述')
      const res = await startSceneTargetGeneration(sid, promptText, body.config_id ? Number(body.config_id) : undefined)
      const [updated] = await db.select().from(schema.replaceScenes).where(eq(schema.replaceScenes.id, sid))
      return success(c, { scene: formatScene(updated), task_id: res.taskId })
    } else {
      return badRequest(c, '不支持的 mode，仅支持 upload / library / generate')
    }
  } catch (err: any) {
    return badRequest(c, err?.message || '设置目标场景失败')
  }

  const [updated] = await db.select().from(schema.replaceScenes).where(eq(schema.replaceScenes.id, sid))
  return success(c, { scene: formatScene(updated) })
})

// ─── 服装与商品道具清单 CRUD 与目标图（电商换装 / 换道具复刻）───

app.post('/:id/items', async (c) => {
  const id = Number(c.req.param('id'))
  const body = await c.req.json().catch(() => ({}))
  const itemType = normalizeItemType(body.item_type)
  const name = String(body.name || '').trim() || (itemType === 'wardrobe' ? '新换装服装' : '新商品/道具')
  const boundCharId = Number.isInteger(Number(body.bound_character_id)) && Number(body.bound_character_id) > 0
    ? Number(body.bound_character_id)
    : null
  const ts = now()
  const inserted = db.insert(schema.replaceItems).values({
    projectId: id,
    itemType,
    name,
    originalDescription: String(body.original_description || '').trim(),
    boundCharacterId: boundCharId,
    appearancesJson: '[]',
    replaceEnabled: body.replace_enabled !== false,
    targetDescription: String(body.target_description || '').trim(),
    createdAt: ts,
    updatedAt: ts,
  }).returning().get()
  return created(c, formatItem(inserted))
})

app.patch('/:id/items/:iid', async (c) => {
  const iid = Number(c.req.param('iid'))
  const [it] = await db.select().from(schema.replaceItems).where(eq(schema.replaceItems.id, iid))
  if (!it) return notFound(c, '服装/道具不存在')
  const body = await c.req.json().catch(() => ({}))

  const updates: Record<string, any> = { updatedAt: now() }
  if (typeof body.name === 'string' && body.name.trim()) updates.name = body.name.trim().slice(0, 60)
  if (typeof body.item_type === 'string') updates.itemType = normalizeItemType(body.item_type)
  if (typeof body.original_description === 'string') updates.originalDescription = body.original_description.trim()
  if ('bound_character_id' in body) {
    const cid = Number(body.bound_character_id)
    updates.boundCharacterId = Number.isInteger(cid) && cid > 0 ? cid : null
  }
  if (typeof body.replace_enabled === 'boolean') updates.replaceEnabled = body.replace_enabled
  if (typeof body.target_description === 'string') updates.targetDescription = body.target_description.trim()
  if (typeof body.gender === 'string') updates.gender = normalizeCharacterGender(body.gender)
  if (typeof body.speaker_label === 'string') updates.speakerLabel = body.speaker_label.trim().slice(0, 60)
  if (body.voice_audio_path === null) updates.voiceAudioPath = null
  else if (typeof body.voice_audio_path === 'string' && body.voice_audio_path.trim()) {
    updates.voiceAudioPath = body.voice_audio_path.trim()
  }
  if (body.target_image_path === null) {
    updates.targetImagePath = null
    updates.targetOrigin = null
  }

  await db.update(schema.replaceItems).set(updates).where(eq(schema.replaceItems.id, iid))
  const [updated] = await db.select().from(schema.replaceItems).where(eq(schema.replaceItems.id, iid))
  return success(c, formatItem(updated))
})

app.delete('/:id/items/:iid', async (c) => {
  const id = Number(c.req.param('id'))
  const iid = Number(c.req.param('iid'))
  await db.delete(schema.replaceItems).where(eq(schema.replaceItems.id, iid))
  const segs = await db.select().from(schema.replaceSegments).where(eq(schema.replaceSegments.projectId, id))
  for (const s of segs) {
    const bindings = parseJsonSafe<ReplaceSegmentItemBinding[]>(s.itemBindingsJson, [])
    const filtered = bindings.filter(b => b.itemId !== iid)
    if (filtered.length !== bindings.length) {
      await db.update(schema.replaceSegments)
        .set({ itemBindingsJson: JSON.stringify(filtered), updatedAt: now() })
        .where(eq(schema.replaceSegments.id, s.id))
    }
  }
  return success(c, { deleted: true })
})

app.post('/:id/items/:iid/target', async (c) => {
  const id = Number(c.req.param('id'))
  const iid = Number(c.req.param('iid'))
  const [it] = await db.select().from(schema.replaceItems).where(eq(schema.replaceItems.id, iid))
  if (!it || it.projectId !== id) return notFound(c, '服装/道具不存在')
  const body = await c.req.json().catch(() => ({}))
  const mode = String(body.mode || '')

  try {
    if (mode === 'upload') {
      const imagePath = String(body.image_path || '').trim()
      if (!imagePath) return badRequest(c, '缺少上传图片路径')
      const rel = await copyImageIntoProjectTargets(id, imagePath, `item_${iid}`)
      await db.update(schema.replaceItems).set({
        targetImagePath: rel,
        targetDescription: typeof body.target_description === 'string' ? body.target_description.trim() : it.targetDescription,
        targetOrigin: 'upload',
        targetTaskId: null,
        replaceEnabled: true,
        updatedAt: now(),
      }).where(eq(schema.replaceItems.id, iid))
    } else if (mode === 'library') {
      const sourceTable = String(body.source_table || 'prop')
      const libId = Number(body.library_item_id)
      let srcUrl: string | null = null
      let srcDesc = ''
      if (sourceTable === 'styling') {
        const [st] = await db.select().from(schema.characterStylings).where(eq(schema.characterStylings.id, libId))
        if (!st || !st.imageUrl) return notFound(c, '造型卡不存在或暂无图片')
        srcUrl = st.imageUrl
        srcDesc = st.styling || st.name
      } else {
        const [pr] = await db.select().from(schema.props).where(eq(schema.props.id, libId))
        if (!pr || !pr.imageUrl) return notFound(c, '道具库资产不存在或暂无图片')
        srcUrl = pr.imageUrl
        srcDesc = pr.description || pr.prompt || pr.name
      }
      const rel = await copyImageIntoProjectTargets(id, srcUrl, `item_${iid}_lib`)
      await db.update(schema.replaceItems).set({
        targetImagePath: rel,
        targetDescription: String(body.target_description || srcDesc || '').trim(),
        targetOrigin: 'library',
        libraryItemId: libId,
        targetTaskId: null,
        replaceEnabled: true,
        updatedAt: now(),
      }).where(eq(schema.replaceItems.id, iid))
    } else if (mode === 'generate') {
      const promptText = String(body.prompt || body.target_description || it.targetDescription || '').trim()
      if (!promptText) return badRequest(c, '请先输入目标服装或商品描述')
      const res = await startItemTargetGeneration(iid, promptText, body.config_id ? Number(body.config_id) : undefined)
      const [updated] = await db.select().from(schema.replaceItems).where(eq(schema.replaceItems.id, iid))
      return success(c, { item: formatItem(updated), task_id: res.taskId })
    } else {
      return badRequest(c, '不支持的 mode，仅支持 upload / library / generate')
    }
  } catch (err: any) {
    return badRequest(c, err?.message || '设置目标商品/服装图失败')
  }

  const [updated] = await db.select().from(schema.replaceItems).where(eq(schema.replaceItems.id, iid))
  return success(c, { item: formatItem(updated) })
})

// ─── 单段配置与 HappyWan 提示词预览 ───

app.patch('/:id/segments/:sid', async (c) => {
  const sid = Number(c.req.param('sid'))
  const [seg] = await db.select().from(schema.replaceSegments).where(eq(schema.replaceSegments.id, sid))
  if (!seg) return notFound(c, '分段不存在')
  const body = await c.req.json().catch(() => ({}))

  const updates: Record<string, any> = { updatedAt: now() }
  if (Array.isArray(body.bindings)) {
    const cleaned: ReplaceSegmentBinding[] = body.bindings
      .filter((b: any) => b && Number.isInteger(Number(b.characterId)))
      .map((b: any) => ({
        characterId: Number(b.characterId),
        orientation: normalizeOrientation8(b.orientation),
        originalAppearance: b.originalAppearance ? String(b.originalAppearance).trim() : undefined,
        screenPosition: b.screenPosition ? String(b.screenPosition).trim() : undefined,
        bbox: Array.isArray(b.bbox) && b.bbox.length === 4 ? b.bbox.map(Number) as [number, number, number, number] : undefined,
        anchorTimeSec: Number.isFinite(Number(b.anchorTimeSec)) && Number(b.anchorTimeSec) >= 0
          ? Math.round(Number(b.anchorTimeSec) * 100) / 100
          : undefined,
      }))
    updates.bindingsJson = JSON.stringify(cleaned)
  }
  if (Array.isArray(body.item_bindings)) {
    const cleanedItems: ReplaceSegmentItemBinding[] = body.item_bindings
      .filter((b: any) => b && Number.isInteger(Number(b.itemId)))
      .map((b: any) => ({
        itemId: Number(b.itemId),
        originalDescription: b.originalDescription ? String(b.originalDescription).trim() : undefined,
        screenPosition: b.screenPosition ? String(b.screenPosition).trim() : undefined,
        bbox: Array.isArray(b.bbox) && b.bbox.length === 4 ? b.bbox.map(Number) as [number, number, number, number] : undefined,
        anchorTimeSec: Number.isFinite(Number(b.anchorTimeSec)) && Number(b.anchorTimeSec) >= 0
          ? Math.round(Number(b.anchorTimeSec) * 100) / 100
          : undefined,
        disabled: Boolean(b.disabled),
      }))
    updates.itemBindingsJson = JSON.stringify(cleanedItems)
  }
  if ('scene_id' in body) {
    updates.sceneId = body.scene_id ? Number(body.scene_id) : null
  }
  if (typeof body.scene_override_mode === 'string' && ['inherit', 'keep_original', 'custom'].includes(body.scene_override_mode)) {
    updates.sceneOverrideMode = body.scene_override_mode
  }
  if (typeof body.prompt_extra === 'string') updates.promptExtra = body.prompt_extra.trim()
  if (typeof body.compiled_prompt_override === 'string') {
    updates.compiledPromptOverride = body.compiled_prompt_override.trim() || null
  }
  if (body.director_plan && typeof body.director_plan === 'object') {
    updates.directorPlanJson = JSON.stringify(body.director_plan)
  }
  if (typeof body.skip_keyframe === 'boolean') updates.skipKeyframe = body.skip_keyframe
  if (typeof body.selected === 'boolean') updates.selected = body.selected

  await db.update(schema.replaceSegments).set(updates).where(eq(schema.replaceSegments.id, sid))
  const [updated] = await db.select().from(schema.replaceSegments).where(eq(schema.replaceSegments.id, sid))
  return success(c, formatSegment(updated))
})

app.get('/:id/segments/:sid/prompt-preview', async (c) => {
  const sid = Number(c.req.param('sid'))
  try {
    const preview = await previewSegmentVideoEditPrompt(sid)
    return success(c, preview)
  } catch (err: any) {
    return badRequest(c, err?.message || '无法生成提示词预览')
  }
})

// 按需抽取并缓存某分段任意时刻的原片全分辨率单帧（供角色/场景小图点击放大查看 1080P 高清帧）
app.get('/:id/segments/:sid/frame', async (c) => {
  const id = Number(c.req.param('id'))
  const sid = Number(c.req.param('sid'))
  if (!Number.isInteger(id) || id <= 0 || !Number.isInteger(sid) || sid <= 0) {
    return badRequest(c, '无效的项目或分段 ID')
  }
  const [seg] = await db.select().from(schema.replaceSegments).where(eq(schema.replaceSegments.id, sid))
  if (!seg || seg.projectId !== id) return notFound(c, '分段不存在')
  if (!seg.clipPath || !fs.existsSync(toAbsPath(seg.clipPath))) {
    return badRequest(c, '该分段视频文件不存在')
  }

  const segDur = Math.max(0.2, seg.endSec - seg.startSec)
  const rawT = Number(c.req.query('t'))
  const safeT = Math.min(Math.max(0, Number.isFinite(rawT) ? rawT : 0), Math.max(0, segDur - 0.08))
  const snapT = Math.round(safeT * 20) / 20
  const tTag = snapT.toFixed(2).replace('.', '_')
  const frameAbs = path.join(STORAGE_ROOT, 'replace', String(id), 'frames', `seg_${sid}_t${tTag}.jpg`)

  try {
    if (!fs.existsSync(frameAbs)) {
      await extractSegmentKeyframe(toAbsPath(seg.clipPath), frameAbs, snapT)
    }
    return success(c, {
      frame_path: toRelPath(frameAbs),
      time_sec: snapT,
      segment_idx: seg.idx,
    })
  } catch (err: any) {
    return badRequest(c, err?.message || '抽取高清帧失败')
  }
})

// 带演员头像对照表的单段重识别（不清除已有角色与目标图）
app.post('/:id/segments/:sid/redetect', async (c) => {
  const id = Number(c.req.param('id'))
  const sid = Number(c.req.param('sid'))
  const [seg] = await db.select().from(schema.replaceSegments).where(eq(schema.replaceSegments.id, sid))
  if (!seg || seg.projectId !== id) return notFound(c, '分段不存在')
  try {
    const res = await redetectSegmentWithCast(sid)
    const [updatedSeg] = await db.select().from(schema.replaceSegments).where(eq(schema.replaceSegments.id, sid))
    const characters = await db.select().from(schema.replaceCharacters)
      .where(eq(schema.replaceCharacters.projectId, id))
      .orderBy(schema.replaceCharacters.id)
    return success(c, {
      ...res,
      segment: formatSegment(updatedSeg),
      characters: characters.map(formatCharacter),
    })
  } catch (err: any) {
    return badRequest(c, err?.message || '单段重识别失败')
  }
})

// 在画面上手动画框补人 / 更新已有角色框位
app.post('/:id/segments/:sid/draw-character', async (c) => {
  const id = Number(c.req.param('id'))
  const sid = Number(c.req.param('sid'))
  const [seg] = await db.select().from(schema.replaceSegments).where(eq(schema.replaceSegments.id, sid))
  if (!seg || seg.projectId !== id) return notFound(c, '分段不存在')

  const body = await c.req.json().catch(() => ({}))
  if (!Array.isArray(body.bbox) || body.bbox.length !== 4) {
    return badRequest(c, 'bbox 必须为 [x, y, w, h] 归一化数组')
  }
  const nums = body.bbox.map(Number)
  if (nums.some((n: number) => !Number.isFinite(n))) {
    return badRequest(c, 'bbox 坐标无效')
  }
  const x = Math.max(0, Math.min(0.98, nums[0]))
  const y = Math.max(0, Math.min(0.98, nums[1]))
  const w = Math.max(0.02, Math.min(1 - x, nums[2]))
  const h = Math.max(0.02, Math.min(1 - y, nums[3]))
  const bbox: [number, number, number, number] = [
    Math.round(x * 1000) / 1000,
    Math.round(y * 1000) / 1000,
    Math.round(w * 1000) / 1000,
    Math.round(h * 1000) / 1000,
  ]

  const centerX = x + w / 2
  const screenPosition = centerX < 0.28
    ? '左侧'
    : centerX < 0.44
      ? '左中'
      : centerX < 0.56
        ? '居中'
        : centerX < 0.72
          ? '右中'
          : '右侧'
  const orientation = normalizeOrientation8(body.orientation)
  const segDur = Math.max(0.5, seg.endSec - seg.startSec)
  const rawAnchor = Number(body.anchor_time_sec)
  const anchorTimeSec = Number.isFinite(rawAnchor) && rawAnchor >= 0
    ? Math.round(Math.min(rawAnchor, segDur) * 100) / 100
    : 0
  const ts = now()

  const cropFromAnchorFrame = async (thumbAbs: string): Promise<boolean> => {
    if (anchorTimeSec > 0.2 && seg.clipPath && fs.existsSync(toAbsPath(seg.clipPath))) {
      try {
        await cropCharacterThumbFromVideoAtTime(toAbsPath(seg.clipPath), anchorTimeSec, segDur, bbox, thumbAbs)
        return true
      } catch {}
    }
    if (seg.keyframePath && fs.existsSync(toAbsPath(seg.keyframePath))) {
      try {
        await cropCharacterThumb(toAbsPath(seg.keyframePath), bbox, thumbAbs)
        return true
      } catch {}
    }
    return false
  }

  let charRow: typeof schema.replaceCharacters.$inferSelect | undefined
  const explicitCharId = Number(body.character_id)
  if (Number.isInteger(explicitCharId) && explicitCharId > 0) {
    const [found] = await db.select().from(schema.replaceCharacters).where(eq(schema.replaceCharacters.id, explicitCharId))
    if (!found || found.projectId !== id) return notFound(c, '所选角色不存在')
    charRow = found
    // 若角色尚无缩略图，按当前暂停帧裁切头像
    if (!charRow.thumbPath) {
      const thumbsDir = path.join(STORAGE_ROOT, 'replace', String(id), 'thumbs')
      const thumbAbs = path.join(thumbsDir, `char_draw_${charRow.id}_${Date.now()}.jpg`)
      if (await cropFromAnchorFrame(thumbAbs)) {
        await db.update(schema.replaceCharacters)
          .set({ thumbPath: toRelPath(thumbAbs), updatedAt: ts })
          .where(eq(schema.replaceCharacters.id, charRow.id))
        const [reloaded] = await db.select().from(schema.replaceCharacters).where(eq(schema.replaceCharacters.id, charRow.id))
        charRow = reloaded
      }
    }
  } else {
    const newName = String(body.new_name || '').trim().slice(0, 60) || `手动补框角色 ${Date.now() % 1000}`
    let thumbRel: string | null = seg.keyframePath
    const thumbsDir = path.join(STORAGE_ROOT, 'replace', String(id), 'thumbs')
    const thumbAbs = path.join(thumbsDir, `char_draw_${Date.now()}.jpg`)
    if (await cropFromAnchorFrame(thumbAbs)) {
      thumbRel = toRelPath(thumbAbs)
    }
    charRow = db.insert(schema.replaceCharacters).values({
      projectId: id,
      name: newName,
      thumbPath: thumbRel,
      originalAppearance: String(body.original_appearance || '').trim(),
      defaultOrientation: orientation,
      appearancesJson: JSON.stringify([{
        segmentId: seg.id,
        segmentIdx: seg.idx,
        orientation,
        screenPosition,
        bbox,
        anchorTimeSec,
      }]),
      replaceEnabled: true,
      createdAt: ts,
      updatedAt: ts,
    }).returning().get()
  }

  const bindings = parseJsonSafe<ReplaceSegmentBinding[]>(seg.bindingsJson, [])
  const existingIdx = bindings.findIndex(b => b.characterId === charRow!.id)
  const nextBinding: ReplaceSegmentBinding = {
    characterId: charRow!.id,
    orientation,
    screenPosition,
    originalAppearance: String(body.original_appearance || charRow!.originalAppearance || '').trim() || undefined,
    bbox,
    anchorTimeSec,
  }
  if (existingIdx >= 0) bindings[existingIdx] = nextBinding
  else bindings.push(nextBinding)

  await db.update(schema.replaceSegments)
    .set({ bindingsJson: JSON.stringify(bindings), updatedAt: ts })
    .where(eq(schema.replaceSegments.id, sid))

  const [updatedSeg] = await db.select().from(schema.replaceSegments).where(eq(schema.replaceSegments.id, sid))
  return success(c, {
    segment: formatSegment(updatedSeg),
    character: formatCharacter(charRow!),
  })
})

// 在画面上手动画框绑定/新建商品道具或服装（适配电商特写镜与手持道具定位）
app.post('/:id/segments/:sid/draw-item', async (c) => {
  const id = Number(c.req.param('id'))
  const sid = Number(c.req.param('sid'))
  const [seg] = await db.select().from(schema.replaceSegments).where(eq(schema.replaceSegments.id, sid))
  if (!seg || seg.projectId !== id) return notFound(c, '分段不存在')

  const body = await c.req.json().catch(() => ({}))
  if (!Array.isArray(body.bbox) || body.bbox.length !== 4) {
    return badRequest(c, 'bbox 必须为 [x, y, w, h] 归一化数组')
  }
  const nums = body.bbox.map(Number)
  if (nums.some((n: number) => !Number.isFinite(n))) {
    return badRequest(c, 'bbox 坐标无效')
  }
  const x = Math.max(0, Math.min(0.98, nums[0]))
  const y = Math.max(0, Math.min(0.98, nums[1]))
  const w = Math.max(0.02, Math.min(1 - x, nums[2]))
  const h = Math.max(0.02, Math.min(1 - y, nums[3]))
  const bbox: [number, number, number, number] = [
    Math.round(x * 1000) / 1000,
    Math.round(y * 1000) / 1000,
    Math.round(w * 1000) / 1000,
    Math.round(h * 1000) / 1000,
  ]

  const centerX = x + w / 2
  const screenPosition = centerX < 0.28
    ? '左侧'
    : centerX < 0.44
      ? '左中'
      : centerX < 0.56
        ? '居中'
        : centerX < 0.72
          ? '右中'
          : '右侧'
  const segDur = Math.max(0.5, seg.endSec - seg.startSec)
  const rawAnchor = Number(body.anchor_time_sec)
  const anchorTimeSec = Number.isFinite(rawAnchor) && rawAnchor >= 0
    ? Math.round(Math.min(rawAnchor, segDur) * 100) / 100
    : 0
  const ts = now()

  const segEp = seg.episodeId
    ? (await db.select().from(schema.replaceEpisodes).where(eq(schema.replaceEpisodes.id, seg.episodeId)))[0]
    : null

  const cropFromAnchorFrame = async (thumbAbs: string): Promise<boolean> => {
    if (anchorTimeSec > 0.2 && seg.clipPath && fs.existsSync(toAbsPath(seg.clipPath))) {
      try {
        await cropCharacterThumbFromVideoAtTime(toAbsPath(seg.clipPath), anchorTimeSec, segDur, bbox, thumbAbs)
        return true
      } catch {}
    }
    if (seg.keyframePath && fs.existsSync(toAbsPath(seg.keyframePath))) {
      try {
        await cropCharacterThumb(toAbsPath(seg.keyframePath), bbox, thumbAbs)
        return true
      } catch {}
    }
    return false
  }

  let itemRow: typeof schema.replaceItems.$inferSelect | undefined
  const explicitItemId = Number(body.item_id)
  if (Number.isInteger(explicitItemId) && explicitItemId > 0) {
    const [found] = await db.select().from(schema.replaceItems).where(eq(schema.replaceItems.id, explicitItemId))
    if (!found || found.projectId !== id) return notFound(c, '所选商品/服装不存在')
    itemRow = found
    if (!itemRow.thumbPath) {
      const thumbsDir = path.join(STORAGE_ROOT, 'replace', String(id), 'thumbs')
      const thumbAbs = path.join(thumbsDir, `item_draw_${itemRow.id}_${Date.now()}.jpg`)
      if (await cropFromAnchorFrame(thumbAbs)) {
        await db.update(schema.replaceItems)
          .set({ thumbPath: toRelPath(thumbAbs), updatedAt: ts })
          .where(eq(schema.replaceItems.id, itemRow.id))
        const [reloaded] = await db.select().from(schema.replaceItems).where(eq(schema.replaceItems.id, itemRow.id))
        itemRow = reloaded
      }
    }
  } else {
    const itemType = normalizeItemType(body.item_type)
    const newName = String(body.new_name || '').trim().slice(0, 60)
      || (itemType === 'wardrobe' ? `换装服装 ${Date.now() % 1000}` : `商品道具 ${Date.now() % 1000}`)
    const boundCharId = Number.isInteger(Number(body.bound_character_id)) && Number(body.bound_character_id) > 0
      ? Number(body.bound_character_id)
      : null
    let thumbRel: string | null = seg.keyframePath
    const thumbsDir = path.join(STORAGE_ROOT, 'replace', String(id), 'thumbs')
    const thumbAbs = path.join(thumbsDir, `item_draw_${Date.now()}.jpg`)
    if (await cropFromAnchorFrame(thumbAbs)) thumbRel = toRelPath(thumbAbs)

    itemRow = db.insert(schema.replaceItems).values({
      projectId: id,
      itemType,
      name: newName,
      thumbPath: thumbRel,
      originalDescription: String(body.original_description || '').trim(),
      boundCharacterId: boundCharId,
      appearancesJson: JSON.stringify([{
        episodeId: segEp?.id ?? seg.episodeId ?? undefined,
        episodeNo: segEp?.episodeNo ?? undefined,
        segmentId: seg.id,
        segmentIdx: seg.idx,
        orientation: 'front',
        screenPosition,
        bbox,
        anchorTimeSec,
      }]),
      replaceEnabled: true,
      createdAt: ts,
      updatedAt: ts,
    }).returning().get()
  }

  const itemBindings = parseJsonSafe<ReplaceSegmentItemBinding[]>(seg.itemBindingsJson, [])
  const existingIdx = itemBindings.findIndex(b => b.itemId === itemRow!.id)
  const nextBinding: ReplaceSegmentItemBinding = {
    itemId: itemRow!.id,
    screenPosition,
    originalDescription: String(body.original_description || itemRow!.originalDescription || '').trim() || undefined,
    bbox,
    anchorTimeSec,
    disabled: false,
  }
  if (existingIdx >= 0) itemBindings[existingIdx] = nextBinding
  else itemBindings.push(nextBinding)

  await db.update(schema.replaceSegments)
    .set({ itemBindingsJson: JSON.stringify(itemBindings), updatedAt: ts })
    .where(eq(schema.replaceSegments.id, sid))

  const [updatedSeg] = await db.select().from(schema.replaceSegments).where(eq(schema.replaceSegments.id, sid))
  return success(c, {
    segment: formatSegment(updatedSeg),
    item: formatItem(itemRow!),
  })
})

// ─── 阶段 ②：关键帧定妆生成（可选/可跳过）───

app.post('/:id/keyframes', async (c) => {
  const id = Number(c.req.param('id'))
  const body = await c.req.json().catch(() => ({}))
  const segmentIds: number[] = Array.isArray(body.segment_ids)
    ? body.segment_ids.map(Number).filter((n: number) => Number.isInteger(n) && n > 0)
    : []
  if (!segmentIds.length) return badRequest(c, '请至少选择 1 个分段')

  try {
    const takes = await submitKeyframeTakes(id, segmentIds, body.config_id ? Number(body.config_id) : undefined)
    return success(c, { takes })
  } catch (err: any) {
    return badRequest(c, err?.message || '提交关键帧定妆失败')
  }
})

// ─── 阶段 ③：费用预估与批量提交 HappyWan 视频编辑 ───

app.post('/:id/estimate', async (c) => {
  const id = Number(c.req.param('id'))
  const body = await c.req.json().catch(() => ({}))
  const segmentIds: number[] = Array.isArray(body.segment_ids)
    ? body.segment_ids.map(Number).filter((n: number) => Number.isInteger(n) && n > 0)
    : []
  try {
    const est = await estimateReplaceSubmission(id, segmentIds)
    return success(c, est)
  } catch (err: any) {
    return badRequest(c, err?.message || '费用预估失败')
  }
})

app.post('/:id/video-takes', async (c) => {
  const id = Number(c.req.param('id'))
  const body = await c.req.json().catch(() => ({}))
  if (body.confirm !== true) {
    return badRequest(c, '提交 HappyWan 全模态参考分镜复刻将按输出时长计费，必须传 confirm: true 确认提交')
  }
  const segmentIds: number[] = Array.isArray(body.segment_ids)
    ? body.segment_ids.map(Number).filter((n: number) => Number.isInteger(n) && n > 0)
    : []
  if (!segmentIds.length) return badRequest(c, '请至少勾选 1 个分段')

  try {
    const queued = await enqueueVideoEditTakes(id, segmentIds, {
      promptOverride: typeof body.prompt_override === 'string' ? body.prompt_override : undefined,
      retryHint: typeof body.retry_hint === 'string' ? body.retry_hint : undefined,
    })
    return success(c, { queued })
  } catch (err: any) {
    return badRequest(c, err?.message || '提交分镜复刻视频失败')
  }
})

// ─── 分镜复刻 v2 专项接口：译制音轨/干声/BGM/台词导入、音色切片、资产矩阵生成、单段重抽 ───

function parseImportedDubCues(rawContent: string, ext: string): ReplaceEpisodeDubCue[] {
  const trimmed = String(rawContent || '').replace(/^\uFEFF/, '').trim()
  if (!trimmed) return []
  if (ext === '.json' || trimmed.startsWith('{') || trimmed.startsWith('[')) {
    const parsed = JSON.parse(trimmed)
    const arr = Array.isArray(parsed)
      ? parsed
      : (Array.isArray(parsed?.segments) ? parsed.segments : (Array.isArray(parsed?.cues) ? parsed.cues : []))
    const out: ReplaceEpisodeDubCue[] = []
    for (const item of arr) {
      if (!item || typeof item !== 'object') continue
      const st = Number(item.placed_start ?? item.target_start ?? item.startSec ?? item.start_sec ?? item.start ?? 0)
      const en = Number(item.placed_end ?? item.target_max_end ?? item.endSec ?? item.end_sec ?? item.end ?? st + 1)
      const targetText = String(item.en ?? item.targetText ?? item.target_text ?? item.target ?? item.text ?? '').trim()
      const sourceText = String(item.zh ?? item.sourceText ?? item.source_text ?? item.source ?? '').trim()
      if (!targetText && !sourceText) continue
      out.push({
        index: out.length + 1,
        startSec: Math.max(0, Number.isFinite(st) ? Math.round(st * 1000) / 1000 : 0),
        endSec: Math.max(st + 0.1, Number.isFinite(en) ? Math.round(en * 1000) / 1000 : st + 1),
        speaker: String(item.speaker || item.role || '').trim() || undefined,
        gender: item.gender ? normalizeCharacterGender(item.gender) : undefined,
        sourceText: sourceText || undefined,
        targetText: targetText || sourceText,
      })
    }
    return out
  }
  const parsedSrt = parseSrt(trimmed)
  return parsedSrt.map((s, idx) => ({
    index: idx + 1,
    startSec: Math.round(s.startSec * 1000) / 1000,
    endSec: Math.round(Math.max(s.startSec + 0.1, s.endSec) * 1000) / 1000,
    targetText: s.text.trim(),
  }))
}

app.post('/:id/episodes/:eid/audio-tracks', async (c) => {
  const id = Number(c.req.param('id'))
  const eid = Number(c.req.param('eid'))
  const [ep] = await db.select().from(schema.replaceEpisodes).where(eq(schema.replaceEpisodes.id, eid))
  if (!ep || ep.projectId !== id) return notFound(c, '剧集不存在')

  const audioDir = path.join(STORAGE_ROOT, 'replace', String(id), `ep_${eid}`, 'audio_tracks')
  await fsp.mkdir(audioDir, { recursive: true })
  const updates: Record<string, any> = { updatedAt: now() }
  const ct = String(c.req.header('content-type') || '').toLowerCase()

  try {
    if (ct.includes('multipart/form-data')) {
      const form = await c.req.parseBody()
      const kind = String(form['kind'] || 'dubbed_audio').trim()
      const file = form['file']
      if (!file || !(file instanceof File)) return badRequest(c, '请选择文件')
      if (kind === 'cues') {
        const text = await file.text()
        const ext = path.extname(file.name).toLowerCase()
        const cues = parseImportedDubCues(text, ext)
        if (!cues.length) return badRequest(c, '未能从字幕/报告文件中解析出有效台词')
        updates.dubCuesJson = JSON.stringify(cues)
      } else {
        const uploaded = await saveAudioUpload(file)
        const ext = path.extname(uploaded.path) || '.mp3'
        const destAbs = path.join(audioDir, `${kind}_${Date.now()}${ext}`)
        await fsp.copyFile(toAbsPath(uploaded.path), destAbs)
        const rel = toRelPath(destAbs)
        if (kind === 'dry_vocal') updates.dryVocalPath = rel
        else if (kind === 'bgm_audio') updates.bgmAudioPath = rel
        else updates.dubbedAudioPath = rel
      }
    } else {
      const body = await c.req.json().catch(() => ({}))
      if (body.from_dub_id) {
        const [dub] = await db.select().from(schema.replaceDubs).where(eq(schema.replaceDubs.id, Number(body.from_dub_id)))
        if (!dub || dub.projectId !== id) return notFound(c, '指定的译制任务不存在')
        if (dub.dubbedAudioPath) updates.dubbedAudioPath = dub.dubbedAudioPath
        if (dub.cuesJson) updates.dubCuesJson = dub.cuesJson
      }
      const copyLocalAudio = async (rawPath: unknown, prefix: string): Promise<string | null> => {
        if (typeof rawPath !== 'string' || !rawPath.trim()) return null
        const abs = path.resolve(rawPath.trim())
        if (!fs.existsSync(abs)) throw new Error(`本地音频文件不存在: ${abs}`)
        const ext = path.extname(abs) || '.mp3'
        const destAbs = path.join(audioDir, `${prefix}_${Date.now()}${ext}`)
        await fsp.copyFile(abs, destAbs)
        return toRelPath(destAbs)
      }
      if ('dubbed_audio_path' in body) {
        updates.dubbedAudioPath = body.dubbed_audio_path === null
          ? null
          : await copyLocalAudio(body.dubbed_audio_path, 'dubbed_audio')
      }
      if ('dry_vocal_path' in body) {
        updates.dryVocalPath = body.dry_vocal_path === null
          ? null
          : await copyLocalAudio(body.dry_vocal_path, 'dry_vocal')
      }
      if ('bgm_audio_path' in body) {
        updates.bgmAudioPath = body.bgm_audio_path === null
          ? null
          : await copyLocalAudio(body.bgm_audio_path, 'bgm_audio')
      }
      if (typeof body.cues_file_path === 'string' && body.cues_file_path.trim()) {
        const abs = path.resolve(body.cues_file_path.trim())
        if (!fs.existsSync(abs)) return badRequest(c, `台词/字幕文件不存在: ${abs}`)
        const text = await fsp.readFile(abs, 'utf8')
        const cues = parseImportedDubCues(text, path.extname(abs).toLowerCase())
        updates.dubCuesJson = JSON.stringify(cues)
      } else if (Array.isArray(body.cues)) {
        updates.dubCuesJson = JSON.stringify(body.cues)
      }
    }

    await db.update(schema.replaceEpisodes).set(updates).where(eq(schema.replaceEpisodes.id, eid))
    const [updated] = await db.select().from(schema.replaceEpisodes).where(eq(schema.replaceEpisodes.id, eid))
    return success(c, formatEpisode(updated))
  } catch (err: any) {
    if (err instanceof AudioUploadError) return badRequest(c, err.message)
    return badRequest(c, err?.message || '导入音频轨失败')
  }
})

app.post('/:id/episodes/:eid/transcribe-dub', async (c) => {
  const id = Number(c.req.param('id'))
  const eid = Number(c.req.param('eid'))
  try {
    const cues = await autoTranscribeEpisodeDubTrack(id, eid)
    return success(c, { cues, count: cues.length })
  } catch (err: any) {
    return badRequest(c, err?.message || '自动转写译制音轨失败')
  }
})

app.post('/:id/episodes/:eid/director-analyze', async (c) => {
  const id = Number(c.req.param('id'))
  const eid = Number(c.req.param('eid'))
  const body = await c.req.json().catch(() => ({}))
  const segIds = Array.isArray(body.segment_ids)
    ? body.segment_ids.map(Number).filter((n: number) => Number.isInteger(n) && n > 0)
    : undefined
  try {
    if (body.sync === true) {
      const res = await runEpisodeDirectorBreakdown(id, eid, segIds)
      return success(c, res)
    }
    const ctl = startProjectJobToken(id)
    await setProjectJobIfActive(id, ctl.token, {
      type: 'detect',
      status: 'running',
      progress: 10,
      episodeId: eid,
      message: '正在执行多模态音画 7 维导演拉片分析…',
      updatedAt: now(),
    })
    void runEpisodeDirectorBreakdown(
      id,
      eid,
      segIds,
      async (pct, msg) => {
        await setProjectJobIfActive(id, ctl.token, {
          type: 'detect',
          status: 'running',
          progress: pct,
          episodeId: eid,
          message: msg,
          updatedAt: now(),
        })
      },
      () => ctl.isCancelled(),
    )
      .then(async res => {
        if (ctl.isCancelled()) return
        await setProjectJobIfActive(id, ctl.token, {
          type: 'detect',
          status: 'completed',
          progress: 100,
          episodeId: eid,
          message: `多模态导演拉片完成（${res.analyzedCount} 段）`,
          updatedAt: now(),
        })
      })
      .catch(async err => {
        await setProjectJobIfActive(id, ctl.token, {
          type: 'detect',
          status: 'failed',
          progress: 0,
          episodeId: eid,
          message: '多模态导演拉片失败',
          error: err?.message || String(err),
          updatedAt: now(),
        })
      })
    return success(c, { started: true })
  } catch (err: any) {
    return badRequest(c, err?.message || '启动导演拉片失败')
  }
})

app.post('/:id/episodes/:eid/prepare-assets', async (c) => {
  const id = Number(c.req.param('id'))
  const eid = Number(c.req.param('eid'))
  const body = await c.req.json().catch(() => ({}))
  const opts = {
    segmentIds: Array.isArray(body.segment_ids)
      ? body.segment_ids.map(Number).filter((n: number) => Number.isInteger(n) && n > 0)
      : undefined,
    forceSceneMasters: Boolean(body.force_scene_masters),
    forceLookSheets: Boolean(body.force_look_sheets),
    forceOpeningAnchors: Boolean(body.force_opening_anchors),
    forceVoiceExtract: Boolean(body.force_voice_extract),
  }
  try {
    if (body.sync === true) {
      const res = await prepareEpisodeStoryboardAssets(id, eid, opts)
      return success(c, res)
    }
    void prepareEpisodeStoryboardAssets(id, eid, opts).catch(() => {})
    return success(c, { started: true, episode_id: eid })
  } catch (err: any) {
    return badRequest(c, err?.message || '启动资产矩阵准备失败')
  }
})

app.post('/:id/characters/:cid/voice', async (c) => {
  const id = Number(c.req.param('id'))
  const cid = Number(c.req.param('cid'))
  const [ch] = await db.select().from(schema.replaceCharacters).where(eq(schema.replaceCharacters.id, cid))
  if (!ch || ch.projectId !== id) return notFound(c, '角色不存在')
  const ct = String(c.req.header('content-type') || '').toLowerCase()
  try {
    if (ct.includes('multipart/form-data')) {
      const form = await c.req.parseBody()
      const file = form['file']
      if (!file || !(file instanceof File)) return badRequest(c, '请上传 MP3/WAV/M4A 音色文件')
      const uploaded = await saveAudioUpload(file)
      const vDir = path.join(STORAGE_ROOT, 'replace', String(id), 'voices')
      await fsp.mkdir(vDir, { recursive: true })
      const ext = path.extname(uploaded.path) || '.mp3'
      const destAbs = path.join(vDir, `char_${cid}_voice_${Date.now()}${ext}`)
      await fsp.copyFile(toAbsPath(uploaded.path), destAbs)
      const rel = toRelPath(destAbs)
      await db.update(schema.replaceCharacters).set({ voiceAudioPath: rel, updatedAt: now() }).where(eq(schema.replaceCharacters.id, cid))
    } else {
      const body = await c.req.json().catch(() => ({}))
      if (body.clear === true) {
        await db.update(schema.replaceCharacters).set({ voiceAudioPath: null, updatedAt: now() }).where(eq(schema.replaceCharacters.id, cid))
      } else if (body.auto_extract === true && body.episode_id) {
        await autoExtractCharacterVoiceSamples(id, Number(body.episode_id), true)
      } else if (typeof body.file_path === 'string' && body.file_path.trim()) {
        const abs = path.resolve(body.file_path.trim())
        if (!fs.existsSync(abs)) return badRequest(c, '音色文件不存在')
        const vDir = path.join(STORAGE_ROOT, 'replace', String(id), 'voices')
        await fsp.mkdir(vDir, { recursive: true })
        const destAbs = path.join(vDir, `char_${cid}_voice_${Date.now()}${path.extname(abs) || '.mp3'}`)
        await fsp.copyFile(abs, destAbs)
        await db.update(schema.replaceCharacters).set({ voiceAudioPath: toRelPath(destAbs), updatedAt: now() }).where(eq(schema.replaceCharacters.id, cid))
      } else {
        return badRequest(c, '请上传音色文件或指定 clear / auto_extract')
      }
    }
    const [updated] = await db.select().from(schema.replaceCharacters).where(eq(schema.replaceCharacters.id, cid))
    return success(c, formatCharacter(updated))
  } catch (err: any) {
    if (err instanceof AudioUploadError) return badRequest(c, err.message)
    return badRequest(c, err?.message || '角色音色设置失败')
  }
})

app.post('/:id/characters/:cid/look-sheet', async (c) => {
  const id = Number(c.req.param('id'))
  const cid = Number(c.req.param('cid'))
  const body = await c.req.json().catch(() => ({}))
  const tag = String(body.tag || `look_${Date.now()}`).trim()
  const label = String(body.label || '适配造型').trim()
  const outfitDesc = String(body.outfit_desc || '').trim()
  if (!outfitDesc) return badRequest(c, '请提供适配服装描述 outfit_desc')
  try {
    const sheet = await generateCharacterLookSheet(id, cid, { tag, label, outfitDesc })
    const [updated] = await db.select().from(schema.replaceCharacters).where(eq(schema.replaceCharacters.id, cid))
    return success(c, { look_sheet: sheet, character: formatCharacter(updated) })
  } catch (err: any) {
    return badRequest(c, err?.message || '生成适配造型定妆图失败')
  }
})

app.post('/:id/scenes/:sid/master', async (c) => {
  const id = Number(c.req.param('id'))
  const sid = Number(c.req.param('sid'))
  const body = await c.req.json().catch(() => ({}))
  try {
    const rel = await generateLocalizedSceneMaster(id, sid, body.episode_id ? Number(body.episode_id) : null)
    const [updated] = await db.select().from(schema.replaceScenes).where(eq(schema.replaceScenes.id, sid))
    return success(c, { target_image_path: rel, scene: formatScene(updated) })
  } catch (err: any) {
    return badRequest(c, err?.message || '生成本土化场景母版失败')
  }
})

app.post('/:id/segments/:sid/opening-anchor', async (c) => {
  const id = Number(c.req.param('id'))
  const sid = Number(c.req.param('sid'))
  try {
    const rel = await generateSegmentOpeningAnchor(id, sid)
    const [updated] = await db.select().from(schema.replaceSegments).where(eq(schema.replaceSegments.id, sid))
    return success(c, { opening_anchor_path: rel, segment: formatSegment(updated) })
  } catch (err: any) {
    return badRequest(c, err?.message || '生成开场构图锚点图失败')
  }
})

app.post('/:id/segments/:sid/reroll', async (c) => {
  const id = Number(c.req.param('id'))
  const sid = Number(c.req.param('sid'))
  const body = await c.req.json().catch(() => ({}))
  try {
    const queued = await enqueueVideoEditTakes(id, [sid], {
      promptOverride: typeof body.prompt_override === 'string' ? body.prompt_override : undefined,
      retryHint: typeof body.retry_hint === 'string' ? body.retry_hint : undefined,
    })
    return success(c, { queued })
  } catch (err: any) {
    return badRequest(c, err?.message || '单段重抽失败')
  }
})

// ─── 阶段 ④：版本采用/取消采用 与 可选 AI 视觉质检 ───

app.post('/takes/:tid/adopt', async (c) => {
  const tid = Number(c.req.param('tid'))
  const [take] = await db.select().from(schema.replaceTakes).where(eq(schema.replaceTakes.id, tid))
  if (!take) return notFound(c, '版本记录不存在')
  const body = await c.req.json().catch(() => ({}))

  if (take.status === 'mismatch' && body.force !== true) {
    return badRequest(c, '该版本时长与原段不符（超出 ±8% 变速区间），强行采用可能导致音画错位；如确认仍要采用请传 force: true')
  }
  if (take.status !== 'completed' && !(take.status === 'mismatch' && body.force === true)) {
    return badRequest(c, '仅已完成的生成版本可采用')
  }

  const updateCol = take.kind === 'keyframe'
    ? { adoptedKeyframeTakeId: take.id, updatedAt: now() }
    : { adoptedVideoTakeId: take.id, updatedAt: now() }
  await db.update(schema.replaceSegments).set(updateCol).where(eq(schema.replaceSegments.id, take.segmentId))
  return success(c, { adopted: true, take_id: take.id, segment_id: take.segmentId })
})

app.delete('/takes/:tid/adopt', async (c) => {
  const tid = Number(c.req.param('tid'))
  const [take] = await db.select().from(schema.replaceTakes).where(eq(schema.replaceTakes.id, tid))
  if (!take) return notFound(c, '版本记录不存在')

  const updateCol = take.kind === 'keyframe'
    ? { adoptedKeyframeTakeId: null, updatedAt: now() }
    : { adoptedVideoTakeId: null, updatedAt: now() }
  await db.update(schema.replaceSegments).set(updateCol).where(eq(schema.replaceSegments.id, take.segmentId))
  return success(c, { adopted: false, segment_id: take.segmentId })
})

app.post('/takes/:tid/qa', async (c) => {
  const tid = Number(c.req.param('tid'))
  try {
    const report = await runVideoTakeVisionQa(tid)
    return success(c, report)
  } catch (err: any) {
    return badRequest(c, err?.message || '视觉质检失败')
  }
})

// ─── 阶段 ⑤：拼接合成与验收导出（成片 MP4 + 可选分段 ZIP）───

async function executeExportProject(projectId: number, episodeId: number, includeZip: boolean) {
  const [project] = await db.select().from(schema.replaceProjects).where(eq(schema.replaceProjects.id, projectId))
  const [ep] = await db.select().from(schema.replaceEpisodes).where(eq(schema.replaceEpisodes.id, episodeId))
  if (!project || !ep || !ep.durationSec) throw new Error('项目或本集原片信息不完整')

  const segments = await db.select().from(schema.replaceSegments)
    .where(and(eq(schema.replaceSegments.projectId, projectId), eq(schema.replaceSegments.episodeId, ep.id)))
    .orderBy(schema.replaceSegments.idx)
  if (!segments.length) throw new Error('当前剧集没有可导出的分段')

  const ctl = startProjectJobToken(projectId)
  await setProjectJobIfActive(projectId, ctl.token, {
    type: 'export',
    status: 'running',
    progress: 15,
    episodeId: ep.id,
    message: `正在汇总 ${ep.title} 各段采用版本并准备拼接…`,
    updatedAt: now(),
  })

  try {
    const adoptedIds = segments.map(s => s.adoptedVideoTakeId).filter((v): v is number => Boolean(v))
    const takes = adoptedIds.length
      ? await db.select().from(schema.replaceTakes).where(inArray(schema.replaceTakes.id, adoptedIds))
      : []
    const takeMap = new Map(takes.map(t => [t.id, t]))

    const settings = parseReplaceSettings(project.settingsJson)
    const isNativeVoice = settings.audioOutputMode === 'native_voice'
    const resolvedClips: Array<{ idx: number; absPath: string; durationSec: number; source: 'replaced' | 'original' }> = []
    for (const seg of segments) {
      const adopted = seg.adoptedVideoTakeId ? takeMap.get(seg.adoptedVideoTakeId) : null
      const repRel = adopted?.normalizedPath || adopted?.rawPath
      const dur = Math.max(0.2, seg.endSec - seg.startSec)
      if (repRel && fs.existsSync(toAbsPath(repRel))) {
        resolvedClips.push({ idx: seg.idx, absPath: toAbsPath(repRel), durationSec: dur, source: 'replaced' })
      } else if (seg.clipPath && fs.existsSync(toAbsPath(seg.clipPath))) {
        resolvedClips.push({ idx: seg.idx, absPath: toAbsPath(seg.clipPath), durationSec: dur, source: 'original' })
      } else {
        throw new Error(`分段 #${seg.idx} 缺少可用视频文件`)
      }
    }

    if (ctl.isCancelled()) return { export_path: null, export_zip_path: null }

    const exportDir = path.join(STORAGE_ROOT, 'replace', String(projectId), `ep_${ep.id}`, 'export')
    await fsp.mkdir(exportDir, { recursive: true })
    const stamp = Date.now()
    const finalAbs = path.join(exportDir, `final_ep${ep.episodeNo}_${stamp}.mp4`)

    await setProjectJobIfActive(projectId, ctl.token, {
      type: 'export',
      status: 'running',
      progress: 50,
      episodeId: ep.id,
      message: isNativeVoice
        ? `正在无缝拼接 ${ep.title} 的 ${resolvedClips.length} 段 HappyWan 原生配音片段${settings.mixOriginalBgm && ep.bgmAudioPath ? '并轻柔铺底原片 BGM' : ''}…`
        : `正在无缝拼接 ${ep.title} 的 ${resolvedClips.length} 段视频并铺回译制/原片音轨…`,
      updatedAt: now(),
    })

    const dubAudioAbs = ep.dubbedAudioPath && fs.existsSync(toAbsPath(ep.dubbedAudioPath))
      ? toAbsPath(ep.dubbedAudioPath)
      : null
    const sourceAudioAbs = ep.sourceAudioPath && fs.existsSync(toAbsPath(ep.sourceAudioPath))
      ? toAbsPath(ep.sourceAudioPath)
      : null
    const bgmAudioAbs = ep.bgmAudioPath && fs.existsSync(toAbsPath(ep.bgmAudioPath))
      ? toAbsPath(ep.bgmAudioPath)
      : null
    const audioAbs = dubAudioAbs || sourceAudioAbs

    const hasAnyNativeTake = resolvedClips.some(c => c.source === 'replaced')
    if (isNativeVoice && hasAnyNativeTake) {
      await concatSegmentsWithNativeAudioAndBgm({
        segmentItems: resolvedClips.map(c => ({
          absPath: c.absPath,
          durationSec: c.durationSec,
          isNativeTake: c.source === 'replaced',
        })),
        absBgmPath: bgmAudioAbs,
        mixOriginalBgm: settings.mixOriginalBgm,
        totalDurationSec: ep.durationSec,
        width: ep.width || project.width || 720,
        height: ep.height || project.height || 1280,
        fps: ep.fps || project.fps || 24,
        absOutputMp4: finalAbs,
      })
    } else {
      await concatSegmentsAndMuxAudio({
        segmentVideoAbsPaths: resolvedClips.map(c => c.absPath),
        absAudioPath: audioAbs,
        totalDurationSec: ep.durationSec,
        absOutputMp4: finalAbs,
      })
    }

    if (ctl.isCancelled()) return { export_path: null, export_zip_path: null }

    const finalRel = toRelPath(finalAbs)
    let zipRel: string | null = null

    if (includeZip) {
      await setProjectJobIfActive(projectId, ctl.token, {
        type: 'export',
        status: 'running',
        progress: 82,
        episodeId: ep.id,
        message: '正在打包成片、分段独立视频、资产锚点与分镜提示词 ZIP…',
        updatedAt: now(),
      })

      const entries: ZipEntryInput[] = []
      entries.push({
        name: 'final_merged.mp4',
        data: await fsp.readFile(finalAbs),
      })
      const promptLines: string[] = [`# ${project.title} · ${ep.title} 分镜复刻提示词总表\n`]
      const manifestSegments: any[] = []
      for (let idx = 0; idx < resolvedClips.length; idx++) {
        const clip = resolvedClips[idx]
        const seg = segments[idx]
        const adopted = seg.adoptedVideoTakeId ? takeMap.get(seg.adoptedVideoTakeId) : null
        const tag = clip.source === 'replaced' ? 'replaced' : 'original'
        entries.push({
          name: `segments/seg_${String(clip.idx).padStart(3, '0')}_${tag}.mp4`,
          data: await fsp.readFile(clip.absPath),
        })
        if (seg.openingAnchorPath && fs.existsSync(toAbsPath(seg.openingAnchorPath))) {
          entries.push({
            name: `assets/anchors/seg_${String(clip.idx).padStart(3, '0')}_anchor${path.extname(seg.openingAnchorPath) || '.jpg'}`,
            data: await fsp.readFile(toAbsPath(seg.openingAnchorPath)),
          })
        }
        promptLines.push(`## Seg #${String(seg.idx).padStart(2, '0')} (${seg.startSec.toFixed(2)}s - ${seg.endSec.toFixed(2)}s)\n\n\`\`\`\n${adopted?.prompt || seg.compiledPromptOverride || '(尚未生成)'}\n\`\`\`\n`)
        manifestSegments.push({
          idx: seg.idx,
          start_sec: seg.startSec,
          end_sec: seg.endSec,
          source: clip.source,
          opening_anchor_path: seg.openingAnchorPath,
          director_plan: parseJsonSafe(seg.directorPlanJson, null),
        })
      }
      entries.push({ name: 'storyboard_prompts.md', data: Buffer.from(promptLines.join('\n'), 'utf8') })
      entries.push({
        name: 'manifest.json',
        data: Buffer.from(JSON.stringify({
          project_id: projectId,
          episode_id: ep.id,
          title: project.title,
          episode_title: ep.title,
          audio_output_mode: settings.audioOutputMode,
          episode_genre_and_tone: ep.episodeGenreAndTone || '',
          segments: manifestSegments,
        }, null, 2), 'utf8'),
      })
      if (audioAbs) {
        entries.push({
          name: `audio${path.extname(audioAbs) || '.m4a'}`,
          data: await fsp.readFile(audioAbs),
        })
      }
      const zipBuf = createZipArchiveBuffer(entries)
      const zipAbs = path.join(exportDir, `segments_ep${ep.episodeNo}_${stamp}.zip`)
      await fsp.writeFile(zipAbs, zipBuf)
      zipRel = toRelPath(zipAbs)
    }

    if (ctl.isCancelled()) return { export_path: null, export_zip_path: null }

    const replacedCount = resolvedClips.filter(c => c.source === 'replaced').length
    const fallbackCount = resolvedClips.length - replacedCount

    await db.update(schema.replaceEpisodes).set({
      exportPath: finalRel,
      exportZipPath: zipRel,
      updatedAt: now(),
    }).where(eq(schema.replaceEpisodes.id, ep.id))

    await setProjectJobIfActive(projectId, ctl.token, {
      type: 'export',
      status: 'completed',
      progress: 100,
      episodeId: ep.id,
      message: `${ep.title} 导出完成（${replacedCount} 段替换版 + ${fallbackCount} 段原片回退）`,
      updatedAt: now(),
    })

    return { export_path: finalRel, export_zip_path: zipRel }
  } catch (err: any) {
    await setProjectJobIfActive(projectId, ctl.token, {
      type: 'export',
      status: 'failed',
      progress: 0,
      episodeId: ep.id,
      message: '合成导出失败',
      error: err?.message || String(err),
      updatedAt: now(),
    })
    throw err
  }
}

app.post('/:id/export', async (c) => {
  const id = Number(c.req.param('id'))
  const [project] = await db.select().from(schema.replaceProjects).where(eq(schema.replaceProjects.id, id))
  if (!project) return notFound(c, '替换项目不存在')
  const body = await c.req.json().catch(() => ({}))
  const includeZip = Boolean(body.include_zip)

  let ep: typeof schema.replaceEpisodes.$inferSelect
  try {
    ep = await resolveEpisodeForProject(id, body.episode_id)
  } catch (err: any) {
    return notFound(c, err?.message || '剧集不存在')
  }

  if (body.sync === true) {
    try {
      const res = await executeExportProject(id, ep.id, includeZip)
      return success(c, res)
    } catch (err: any) {
      return badRequest(c, err?.message || '合成导出失败')
    }
  }

  void executeExportProject(id, ep.id, includeZip).catch(() => {})
  return success(c, { started: true, episode_id: ep.id })
})

// ─── 独立「视频翻译与字幕」SeedAudio 1.5 全自动翻配接口 ───

function countValidGlossaryInputs(raw: unknown): number {
  if (!Array.isArray(raw)) return 0
  let count = 0
  for (const g of raw) {
    if (String((g as any)?.source ?? (g as any)?.src ?? '').trim()) count++
  }
  return count
}

function sanitizeGlossaries(raw: unknown): ReplaceGlossaryItem[] {
  if (!Array.isArray(raw)) return []
  return raw
    .map((g: any) => ({
      source: String(g?.source ?? g?.src ?? '').trim().slice(0, 80),
      target: String(g?.target ?? g?.dst ?? '').trim().slice(0, 120),
    }))
    .filter((g: ReplaceGlossaryItem) => Boolean(g.source))
    .slice(0, MAX_EPISODE_GLOSSARY_ITEMS)
}

function sanitizeDubCues(raw: unknown): ReplaceDubCue[] {
  if (!Array.isArray(raw)) return []
  const list: ReplaceDubCue[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const startSec = Math.max(0, Number((item as any).startSec ?? (item as any).start_sec ?? 0))
    const rawEnd = Number((item as any).endSec ?? (item as any).end_sec ?? startSec + 1)
    const endSec = Math.max(startSec + 0.05, Number.isFinite(rawEnd) ? rawEnd : startSec + 1)
    const sourceText = String((item as any).sourceText ?? (item as any).source_text ?? '').trim()
    const targetText = String((item as any).targetText ?? (item as any).target_text ?? '').trim()
    if (!sourceText && !targetText) continue
    list.push({
      index: list.length + 1,
      startSec: Number(startSec.toFixed(3)),
      endSec: Number(endSec.toFixed(3)),
      sourceText,
      targetText,
    })
  }
  return list
    .sort((a, b) => a.startSec - b.startSec)
    .map((c, idx) => ({ ...c, index: idx + 1 }))
}

app.post('/:id/dubs', async (c) => {
  const id = Number(c.req.param('id'))
  const [project] = await db.select().from(schema.replaceProjects).where(eq(schema.replaceProjects.id, id))
  if (!project) return notFound(c, '项目不存在')
  const body = await c.req.json().catch(() => ({}))

  let ep: typeof schema.replaceEpisodes.$inferSelect
  try {
    ep = await resolveEpisodeForProject(id, body.episode_id)
  } catch (err: any) {
    return notFound(c, err?.message || '剧集不存在')
  }

  const sourceOverride = typeof body.source_video_override_url === 'string' && body.source_video_override_url.trim()
    ? body.source_video_override_url.trim()
    : undefined

  if (!sourceOverride && (!ep.sourcePath || !fs.existsSync(toAbsPath(ep.sourcePath)))) {
    return badRequest(c, '请先上传本集原片视频后再发起 AI 自动翻译配音')
  }

  const langOpt = resolveDubLanguageOption(body.target_language || 'en')
  const dialogueEnhancement = normalizeDialogueEnhancement(body.dialogue_enhancement)
  if (Array.isArray(body.glossaries) && countValidGlossaryInputs(body.glossaries) > MAX_EPISODE_GLOSSARY_ITEMS) {
    return badRequest(
      c,
      `本集术语表最多支持 ${MAX_EPISODE_GLOSSARY_ITEMS} 个词条（当前传入 ${countValidGlossaryInputs(body.glossaries)} 个），请精简后再发起翻配`,
    )
  }
  const glossaries = sanitizeGlossaries(body.glossaries)
  const requestedAudioConfigId = Number.isInteger(Number(body.audio_config_id)) && Number(body.audio_config_id) > 0
    ? Number(body.audio_config_id)
    : undefined
  const rawAudioModel = body.audio_model !== undefined ? body.audio_model : body.model
  const requestedAudioModel = typeof rawAudioModel === 'string' && rawAudioModel.trim()
    ? rawAudioModel.trim().slice(0, 120)
    : (rawAudioModel === null ? null : undefined)
  const ts = now()

  // 若传入了术语表，保存到当前剧集（按集独立，上限 20 词，不污染其他剧集）
  if (Array.isArray(body.glossaries)) {
    await db.update(schema.replaceEpisodes)
      .set({ glossaryJson: JSON.stringify(glossaries), updatedAt: ts })
      .where(eq(schema.replaceEpisodes.id, ep.id))
  }
  if (requestedAudioConfigId !== undefined || requestedAudioModel !== undefined) {
    const curSettings = parseReplaceSettings(project.settingsJson)
    const nextAudioConfigId = requestedAudioConfigId ?? curSettings.audioConfigId
    const nextAudioModel = requestedAudioModel !== undefined
      ? requestedAudioModel
      : (requestedAudioConfigId && requestedAudioConfigId !== curSettings.audioConfigId ? null : curSettings.audioModel)
    const nextSettings = {
      ...curSettings,
      audioConfigId: nextAudioConfigId,
      audioModel: nextAudioModel,
    }
    await db.update(schema.replaceProjects)
      .set({ settingsJson: JSON.stringify(nextSettings), updatedAt: ts })
      .where(eq(schema.replaceProjects.id, id))
  }

  const existingDubs = await db.select().from(schema.replaceDubs)
    .where(and(
      eq(schema.replaceDubs.projectId, id),
      eq(schema.replaceDubs.episodeId, ep.id),
      eq(schema.replaceDubs.targetLanguage, langOpt.code),
    ))

  let dubRow: typeof schema.replaceDubs.$inferSelect
  if (existingDubs.length > 0) {
    const targetId = existingDubs[0].id
    await db.update(schema.replaceDubs)
      .set({
        languageLabel: langOpt.label,
        status: 'pending',
        dialogueEnhancement,
        glossariesJson: JSON.stringify(glossaries),
        errorMsg: null,
        updatedAt: ts,
      })
      .where(eq(schema.replaceDubs.id, targetId))
    const [refetched] = await db.select().from(schema.replaceDubs).where(eq(schema.replaceDubs.id, targetId))
    dubRow = refetched
  } else {
    dubRow = db.insert(schema.replaceDubs).values({
      projectId: id,
      episodeId: ep.id,
      targetLanguage: langOpt.code,
      languageLabel: langOpt.label,
      status: 'pending',
      dialogueEnhancement,
      glossariesJson: JSON.stringify(glossaries),
      cuesJson: '[]',
      subtitleMode: DEFAULT_DUB_SUBTITLE_MODE,
      subtitlePreset: DEFAULT_DUB_SUBTITLE_PRESET,
      subtitleScale: DEFAULT_DUB_SUBTITLE_SCALE,
      marginVPct: DEFAULT_DUB_MARGIN_V_PCT,
      createdAt: ts,
      updatedAt: ts,
    }).returning().get()
  }

  if (body.sync === true) {
    try {
      const finished = await runEpisodeVideoDubbing({
        projectId: id,
        episodeId: ep.id,
        dubId: dubRow.id,
        audioConfigId: requestedAudioConfigId,
        audioModel: requestedAudioModel,
        sourceVideoOverrideUrl: sourceOverride,
      })
      return success(c, { completed: true, dub: formatDub(finished) })
    } catch (err: any) {
      return badRequest(c, err?.message || '自动翻译配音失败')
    }
  }

  void runEpisodeVideoDubbing({
    projectId: id,
    episodeId: ep.id,
    dubId: dubRow.id,
    audioConfigId: requestedAudioConfigId,
    audioModel: requestedAudioModel,
    sourceVideoOverrideUrl: sourceOverride,
  }).catch(() => {})

  return created(c, { started: true, dub: formatDub(dubRow) })
})

app.patch('/:id/dubs/:dubId', async (c) => {
  const id = Number(c.req.param('id'))
  const dubId = Number(c.req.param('dubId'))
  const [project] = await db.select().from(schema.replaceProjects).where(eq(schema.replaceProjects.id, id))
  if (!project) return notFound(c, '项目不存在')
  const [dub] = await db.select().from(schema.replaceDubs).where(eq(schema.replaceDubs.id, dubId))
  if (!dub || dub.projectId !== id) return notFound(c, '译制轨不存在')
  const [ep] = await db.select().from(schema.replaceEpisodes).where(eq(schema.replaceEpisodes.id, dub.episodeId))

  const body = await c.req.json().catch(() => ({}))
  const cues = Array.isArray(body.cues)
    ? sanitizeDubCues(body.cues)
    : parseJsonSafe<ReplaceDubCue[]>(dub.cuesJson, [])
  const subtitleMode = body.subtitle_mode !== undefined
    ? normalizeSubtitleMode(body.subtitle_mode)
    : normalizeSubtitleMode(dub.subtitleMode)
  const subtitlePreset = body.subtitle_preset !== undefined
    ? normalizeSubtitlePreset(body.subtitle_preset)
    : normalizeSubtitlePreset(dub.subtitlePreset)
  const subtitleScale = body.subtitle_scale !== undefined && Number.isFinite(Number(body.subtitle_scale))
    ? Math.min(1.6, Math.max(0.65, Number(body.subtitle_scale)))
    : (Number.isFinite(Number(dub.subtitleScale)) ? Number(dub.subtitleScale) : DEFAULT_DUB_SUBTITLE_SCALE)
  const marginVPct = body.margin_v_pct === null
    ? DEFAULT_DUB_MARGIN_V_PCT
    : (body.margin_v_pct !== undefined && Number.isFinite(Number(body.margin_v_pct))
      ? Math.min(35, Math.max(3, Number(body.margin_v_pct)))
      : (dub.marginVPct ?? DEFAULT_DUB_MARGIN_V_PCT))
  const dialogueEnhancement = body.dialogue_enhancement !== undefined
    ? normalizeDialogueEnhancement(body.dialogue_enhancement)
    : normalizeDialogueEnhancement(dub.dialogueEnhancement)
  const glossaries = Array.isArray(body.glossaries)
    ? sanitizeGlossaries(body.glossaries)
    : parseJsonSafe<ReplaceGlossaryItem[]>(dub.glossariesJson, [])

  const langOpt = resolveDubLanguageOption(dub.targetLanguage)
  const subArtifacts = await writeDubSubtitleArtifacts({
    projectId: id,
    episodeId: dub.episodeId,
    dubId,
    targetLanguage: dub.targetLanguage,
    title: `${project.title} - ${ep?.title || 'EP'} (${langOpt.shortLabel})`,
    width: ep?.width || project.width || 1280,
    height: ep?.height || project.height || 720,
    cues,
    subtitleMode,
    subtitlePreset,
    subtitleScale,
    marginVPct,
  })

  const ts = now()
  await db.update(schema.replaceDubs)
    .set({
      cuesJson: JSON.stringify(cues),
      subtitleMode,
      subtitlePreset,
      subtitleScale,
      marginVPct,
      dialogueEnhancement,
      glossariesJson: JSON.stringify(glossaries),
      sourceSrtPath: subArtifacts.sourceSrtPath,
      targetSrtPath: subArtifacts.targetSrtPath,
      assPath: subArtifacts.assPath,
      updatedAt: ts,
    })
    .where(eq(schema.replaceDubs.id, dubId))

  const [updated] = await db.select().from(schema.replaceDubs).where(eq(schema.replaceDubs.id, dubId))
  return success(c, formatDub(updated))
})

async function executeExportDubVideo(projectId: number, dubId: number) {
  const [project] = await db.select().from(schema.replaceProjects).where(eq(schema.replaceProjects.id, projectId))
  if (!project) throw new Error('项目不存在')
  const [dub] = await db.select().from(schema.replaceDubs).where(eq(schema.replaceDubs.id, dubId))
  if (!dub || dub.projectId !== projectId) throw new Error('译制轨不存在')
  const [ep] = await db.select().from(schema.replaceEpisodes).where(eq(schema.replaceEpisodes.id, dub.episodeId))
  if (!ep || !ep.sourcePath || !fs.existsSync(toAbsPath(ep.sourcePath))) {
    throw new Error('原片视频不存在，无法导出译制成片')
  }
  if (!dub.dubbedAudioPath || !fs.existsSync(toAbsPath(dub.dubbedAudioPath))) {
    throw new Error('译制音轨尚未生成，请先执行 AI 自动翻译配音')
  }

  const ctl = startProjectJobToken(projectId)
  const langOpt = resolveDubLanguageOption(dub.targetLanguage)
  const subtitleMode = normalizeSubtitleMode(dub.subtitleMode)
  const subtitlePreset = normalizeSubtitlePreset(dub.subtitlePreset)
  const subtitleScale = Number.isFinite(Number(dub.subtitleScale)) ? Number(dub.subtitleScale) : DEFAULT_DUB_SUBTITLE_SCALE
  const cues = parseJsonSafe<ReplaceDubCue[]>(dub.cuesJson, [])

  const eraseConfig = parseSubtitleEraseConfig(
    ep.subtitleEraseJson,
    Number(ep.height || project.height || 720) > Number(ep.width || project.width || 1280),
  )
  const eraseModeLabel = eraseConfig.mode === 'smart_stroke'
    ? '（路线 A 笔画无痕去字幕）'
    : eraseConfig.mode === 'sttn_ai'
      ? '（路线 B STTN AI 高清去字幕）'
      : eraseConfig.mode === 'frosted_bar'
        ? '（毛玻璃底条去字幕）'
        : eraseConfig.mode === 'delogo'
          ? '（delogo 去字幕）'
          : ''

  await setProjectJobIfActive(projectId, ctl.token, {
    type: 'dub_export',
    status: 'running',
    progress: 25,
    episodeId: ep.id,
    message: subtitleMode === 'off'
      ? `正在混流 ${ep.title} · ${langOpt.label} 译制音轨${eraseModeLabel}…`
      : `正在处理 ${ep.title} · ${langOpt.label} 字幕与译制音轨${eraseModeLabel}…`,
    updatedAt: now(),
  })

  let isolatedAssAbs: string | null = null
  try {
    // 若开启路线 A/B 擦除，导出前强制校验擦除框是否真的覆盖硬字幕带（防止旧误报框或默认框漏擦）
    if (eraseConfig.mode === 'smart_stroke' || eraseConfig.mode === 'sttn_ai') {
      const verified = await ensureValidSubtitleEraseBox({
        absVideoPath: toAbsPath(ep.sourcePath),
        videoW: Number(ep.width || project.width || 1080),
        videoH: Number(ep.height || project.height || 1920),
        durationSec: Number(ep.durationSec || 0),
        cues: cues.map(q => ({ start: Number(q.startSec || 0), end: Number(q.endSec || 0) })),
        currentBox: eraseConfig.box,
      }).catch(() => null)
      if (verified?.corrected) {
        eraseConfig.box = verified.box
        await db.update(schema.replaceEpisodes)
          .set({ subtitleEraseJson: JSON.stringify(eraseConfig), updatedAt: now() })
          .where(eq(schema.replaceEpisodes.id, ep.id))
      }
    }

    const effectiveMarginVPct =
      eraseConfig.mode !== 'off' && eraseConfig.alignNewSubtitle
        ? computeRecommendedMarginVPct(eraseConfig.box)
        : (dub.marginVPct ?? DEFAULT_DUB_MARGIN_V_PCT)

    const subArtifacts = await writeDubSubtitleArtifacts({
      projectId,
      episodeId: ep.id,
      dubId,
      targetLanguage: dub.targetLanguage,
      title: `${project.title} - ${ep.title} (${langOpt.shortLabel})`,
      width: ep.width || project.width || 1280,
      height: ep.height || project.height || 720,
      cues,
      subtitleMode,
      subtitlePreset,
      subtitleScale,
      marginVPct: effectiveMarginVPct,
    })

    // 为本次导出创建独立 .ass 快照，防止异步导出期间用户拖动样式滑块覆写共享 .ass 文件
    if (subtitleMode !== 'off' && subArtifacts.assPath) {
      const tempDir = path.join(STORAGE_ROOT, 'temp')
      await fsp.mkdir(tempDir, { recursive: true })
      isolatedAssAbs = path.join(tempDir, `export_burn_${dubId}_${Date.now()}.ass`)
      await fsp.copyFile(toAbsPath(subArtifacts.assPath), isolatedAssAbs)
    }

    const exportDir = path.join(STORAGE_ROOT, 'replace', String(projectId), `ep_${ep.id}`, 'export')
    await fsp.mkdir(exportDir, { recursive: true })
    const safeLang = dub.targetLanguage.replace(/[^a-z0-9_-]/gi, '') || 'dub'
    const outAbs = path.join(exportDir, `dub_${safeLang}_ep${ep.episodeNo}_${Date.now()}.mp4`)

    await muxDubAudioAndBurnSubtitles({
      absSourceVideo: toAbsPath(ep.sourcePath),
      absDubAudio: toAbsPath(dub.dubbedAudioPath),
      absAssPath: isolatedAssAbs,
      eraseConfig,
      cues,
      totalDurationSec: ep.durationSec,
      absOutputMp4: outAbs,
    })

    if (ctl.isCancelled()) return { dubbed_video_path: null }

    const outRel = toRelPath(outAbs)
    const ts = now()
    await db.update(schema.replaceDubs)
      .set({
        dubbedVideoPath: outRel,
        sourceSrtPath: subArtifacts.sourceSrtPath,
        targetSrtPath: subArtifacts.targetSrtPath,
        assPath: subArtifacts.assPath,
        updatedAt: ts,
      })
      .where(eq(schema.replaceDubs.id, dubId))

    await db.update(schema.replaceEpisodes)
      .set({ exportPath: outRel, updatedAt: ts })
      .where(eq(schema.replaceEpisodes.id, ep.id))

    await setProjectJobIfActive(projectId, ctl.token, {
      type: 'dub_export',
      status: 'completed',
      progress: 100,
      episodeId: ep.id,
      message: `${ep.title} · ${langOpt.label} 译制成片 MP4 导出完成`,
      updatedAt: ts,
    })

    const [updated] = await db.select().from(schema.replaceDubs).where(eq(schema.replaceDubs.id, dubId))
    return { dubbed_video_path: outRel, dub: formatDub(updated) }
  } catch (err: any) {
    await setProjectJobIfActive(projectId, ctl.token, {
      type: 'dub_export',
      status: 'failed',
      progress: 0,
      episodeId: ep.id,
      message: `${langOpt.label} 译制成片导出失败`,
      error: err?.message || String(err),
      updatedAt: now(),
    })
    throw err
  } finally {
    if (isolatedAssAbs) {
      await fsp.rm(isolatedAssAbs, { force: true }).catch(() => {})
    }
  }
}

app.post('/:id/dubs/:dubId/export', async (c) => {
  const id = Number(c.req.param('id'))
  const dubId = Number(c.req.param('dubId'))
  const [project] = await db.select().from(schema.replaceProjects).where(eq(schema.replaceProjects.id, id))
  if (!project) return notFound(c, '项目不存在')
  const [dub] = await db.select().from(schema.replaceDubs).where(eq(schema.replaceDubs.id, dubId))
  if (!dub || dub.projectId !== id) return notFound(c, '译制轨不存在')
  const body = await c.req.json().catch(() => ({}))

  // 原子同步导出界面勾选的字幕烧录 / 原字幕擦除 / 对齐擦除区设置，杜绝前端刚勾选就点导出时的竞态
  const [ep] = await db.select().from(schema.replaceEpisodes).where(eq(schema.replaceEpisodes.id, dub.episodeId))
  const ts = now()
  if (ep && (body.erase_mode !== undefined || body.align_new_subtitle !== undefined)) {
    const isPortrait = Number(ep.height || project.height || 720) > Number(ep.width || project.width || 1280)
    const curErase = parseSubtitleEraseConfig(ep.subtitleEraseJson, isPortrait)
    const nextEraseMode = body.erase_mode !== undefined
      ? normalizeSubtitleEraseMode(body.erase_mode, curErase.mode)
      : curErase.mode
    if (nextEraseMode === 'sttn_ai' && !isSubtitleEraserRouteBInstalled()) {
      return badRequest(
        c,
        '路线 B（PP-OCRv4 + STTN AI 高清去字幕独立引擎）尚未下载安装，请先点击一键高速下载后再导出',
      )
    }
    const nextAlign = typeof body.align_new_subtitle === 'boolean'
      ? body.align_new_subtitle
      : Boolean(curErase.alignNewSubtitle)
    const nextLastActive = nextEraseMode === 'smart_stroke' || nextEraseMode === 'sttn_ai'
      ? nextEraseMode
      : (curErase.lastActiveMode || 'smart_stroke')
    const nextEraseConfig = {
      ...curErase,
      detectStatus: curErase.detectStatus === 'unchecked' ? ('manual' as const) : curErase.detectStatus,
      mode: nextEraseMode,
      lastActiveMode: nextLastActive,
      alignNewSubtitle: nextAlign,
    }
    await db.update(schema.replaceEpisodes)
      .set({ subtitleEraseJson: JSON.stringify(nextEraseConfig), updatedAt: ts })
      .where(eq(schema.replaceEpisodes.id, ep.id))
  }

  if (body.subtitle_mode !== undefined || body.margin_v_pct !== undefined) {
    const dubUpdates: Record<string, any> = { updatedAt: ts }
    if (body.subtitle_mode !== undefined) {
      dubUpdates.subtitleMode = normalizeSubtitleMode(body.subtitle_mode)
    }
    if (body.margin_v_pct !== undefined && Number.isFinite(Number(body.margin_v_pct))) {
      dubUpdates.marginVPct = Math.min(35, Math.max(3, Number(body.margin_v_pct)))
    }
    await db.update(schema.replaceDubs)
      .set(dubUpdates)
      .where(eq(schema.replaceDubs.id, dubId))
  }

  if (body.sync === true) {
    try {
      const res = await executeExportDubVideo(id, dubId)
      return success(c, res)
    } catch (err: any) {
      return badRequest(c, err?.message || '译制成片导出失败')
    }
  }

  void executeExportDubVideo(id, dubId).catch(() => {})
  return success(c, { started: true, dub_id: dubId })
})

app.get('/:id/dubs/:dubId/subtitle-file', async (c) => {
  const id = Number(c.req.param('id'))
  const dubId = Number(c.req.param('dubId'))
  const [project] = await db.select().from(schema.replaceProjects).where(eq(schema.replaceProjects.id, id))
  if (!project) return notFound(c, '项目不存在')
  const [dub] = await db.select().from(schema.replaceDubs).where(eq(schema.replaceDubs.id, dubId))
  if (!dub || dub.projectId !== id) return notFound(c, '译制轨不存在')
  const [ep] = await db.select().from(schema.replaceEpisodes).where(eq(schema.replaceEpisodes.id, dub.episodeId))

  const fmt = c.req.query('format') === 'ass' ? 'ass' : 'srt'
  const rawTrack = c.req.query('track')
  const track: 'target' | 'source' | 'bilingual' =
    rawTrack === 'source' || rawTrack === 'bilingual' ? rawTrack : 'target'
  const cues = parseJsonSafe<ReplaceDubCue[]>(dub.cuesJson, [])
  const safeLang = dub.targetLanguage.replace(/[^a-z0-9_-]/gi, '') || 'dub'
  const langOpt = resolveDubLanguageOption(dub.targetLanguage)

  let content = ''
  if (fmt === 'ass') {
    const mode = track === 'bilingual' ? 'bilingual' : 'target_only'
    const isPortrait = Number(ep?.height || project.height || 720) > Number(ep?.width || project.width || 1280)
    const eraseConfig = parseSubtitleEraseConfig(ep?.subtitleEraseJson, isPortrait)
    const effectiveMarginVPct =
      eraseConfig.mode !== 'off' && eraseConfig.alignNewSubtitle
        ? computeRecommendedMarginVPct(eraseConfig.box)
        : (dub.marginVPct ?? DEFAULT_DUB_MARGIN_V_PCT)
    content = buildAssForDub({
      cues,
      subtitleMode: mode,
      subtitlePreset: normalizeSubtitlePreset(dub.subtitlePreset),
      subtitleScale: Number.isFinite(Number(dub.subtitleScale)) ? Number(dub.subtitleScale) : DEFAULT_DUB_SUBTITLE_SCALE,
      marginVPct: effectiveMarginVPct,
      width: ep?.width || project.width || 1280,
      height: ep?.height || project.height || 720,
      title: `${project.title} - ${ep?.title || 'EP'} (${langOpt.shortLabel})`,
    })
  } else {
    content = buildSrtForTrack(cues, track)
  }

  const filename = `ep${ep?.episodeNo || 1}_${safeLang}_${track}.${fmt}`
  return new Response(content, {
    status: 200,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Disposition': `attachment; filename="${filename}"`,
    },
  })
})

app.delete('/:id/dubs/:dubId', async (c) => {
  const id = Number(c.req.param('id'))
  const dubId = Number(c.req.param('dubId'))
  const [dub] = await db.select().from(schema.replaceDubs).where(eq(schema.replaceDubs.id, dubId))
  if (!dub || dub.projectId !== id) return notFound(c, '译制轨不存在')

  const rels = [
    dub.dubbedAudioPath,
    dub.seedVideoPath,
    dub.dubbedVideoPath,
    dub.sourceSrtPath,
    dub.targetSrtPath,
    dub.assPath,
  ].filter((p): p is string => Boolean(p))
  for (const rel of rels) {
    await fsp.rm(toAbsPath(rel), { force: true }).catch(() => {})
  }
  await db.delete(schema.replaceDubs).where(eq(schema.replaceDubs.id, dubId))
  return success(c, { deleted: true })
})

// ─── 原片硬字幕 AI 抽帧检测与擦除框配置 ───

app.post('/:id/episodes/:eid/detect-subtitles', async (c) => {
  const id = Number(c.req.param('id'))
  const eid = Number(c.req.param('eid'))
  const [ep] = await db.select().from(schema.replaceEpisodes).where(eq(schema.replaceEpisodes.id, eid))
  if (!ep || ep.projectId !== id) return notFound(c, '剧集不存在')
  if (!ep.sourcePath || !fs.existsSync(toAbsPath(ep.sourcePath))) {
    return badRequest(c, '请先上传本集原片视频后再检测原片硬字幕')
  }

  // 若本集已有译制轨，复用其对白时间轴以精准抽帧
  const epDubs = await db.select().from(schema.replaceDubs)
    .where(and(eq(schema.replaceDubs.projectId, id), eq(schema.replaceDubs.episodeId, eid)))
  const cues: ReplaceDubCue[] = []
  for (const d of epDubs) {
    const parsed = parseJsonSafe<ReplaceDubCue[]>(d.cuesJson, [])
    if (parsed.length > cues.length) {
      cues.splice(0, cues.length, ...parsed)
    }
  }

  try {
    const result = await detectEpisodeHardSubtitles({
      projectId: id,
      episodeId: eid,
      cues,
    })
    return success(c, {
      subtitle_erase: result.config,
      recommended_margin_v_pct: result.recommendedMarginVPct,
    })
  } catch (err: any) {
    return badRequest(c, err?.message || '原片硬字幕视觉检测失败')
  }
})

app.patch('/:id/episodes/:eid/subtitle-erase', async (c) => {
  const id = Number(c.req.param('id'))
  const eid = Number(c.req.param('eid'))
  const [ep] = await db.select().from(schema.replaceEpisodes).where(eq(schema.replaceEpisodes.id, eid))
  if (!ep || ep.projectId !== id) return notFound(c, '剧集不存在')

  const body = await c.req.json().catch(() => ({}))
  const isPortrait = Number(ep.height || 0) > Number(ep.width || 0)
  const cur = parseSubtitleEraseConfig(ep.subtitleEraseJson, isPortrait)

  const nextMode: ReplaceSubtitleEraseMode =
    body.mode !== undefined ? normalizeSubtitleEraseMode(body.mode, cur.mode) : cur.mode
  if (nextMode === 'sttn_ai' && body.allow_uninstalled !== true && !isSubtitleEraserRouteBInstalled()) {
    return badRequest(
      c,
      '路线 B（PP-OCRv4 + STTN AI 高清去字幕小模型）尚未安装下载，请先在界面点击一键安装或执行 ./pds translate install-eraser --wait',
    )
  }
  let nextBox = body.box && typeof body.box === 'object'
    ? normalizeSubtitleEraseBox({ ...cur.box, ...body.box }, isPortrait)
    : cur.box
  // 勾选开启擦除或切换路线（未手动传 box）时，自动本地像素校验并纠偏擦除框
  if (
    !(body.box && typeof body.box === 'object')
    && (nextMode === 'smart_stroke' || nextMode === 'sttn_ai')
    && ep.sourcePath
    && fs.existsSync(toAbsPath(ep.sourcePath))
  ) {
    const epDubs = await db.select().from(schema.replaceDubs)
      .where(and(eq(schema.replaceDubs.projectId, id), eq(schema.replaceDubs.episodeId, eid)))
    let cueIntervals: Array<{ start: number; end: number }> = []
    for (const d of epDubs) {
      const cList = parseJsonSafe<ReplaceDubCue[]>(d.cuesJson, [])
      if (cList.length) {
        cueIntervals = cList.map(q => ({ start: Number(q.startSec || 0), end: Number(q.endSec || 0) }))
        break
      }
    }
    const verified = await ensureValidSubtitleEraseBox({
      absVideoPath: toAbsPath(ep.sourcePath),
      videoW: Number(ep.width || 1080),
      videoH: Number(ep.height || 1920),
      durationSec: Number(ep.durationSec || 0),
      cues: cueIntervals,
      currentBox: nextBox,
    }).catch(() => null)
    if (verified?.corrected) {
      nextBox = verified.box
    }
  }
  const nextOnlyDuringCues = typeof body.only_during_cues === 'boolean'
    ? body.only_during_cues
    : cur.onlyDuringCues
  const nextAlignNewSubtitle = typeof body.align_new_subtitle === 'boolean'
    ? body.align_new_subtitle
    : Boolean(cur.alignNewSubtitle)
  const nextLastActiveMode: 'smart_stroke' | 'sttn_ai' =
    nextMode === 'smart_stroke' || nextMode === 'sttn_ai'
      ? nextMode
      : (cur.lastActiveMode || 'smart_stroke')

  const nextConfig = {
    ...cur,
    detectStatus: 'manual' as const,
    mode: nextMode,
    lastActiveMode: nextLastActiveMode,
    alignNewSubtitle: nextAlignNewSubtitle,
    onlyDuringCues: nextOnlyDuringCues,
    box: nextBox,
  }

  await db.update(schema.replaceEpisodes)
    .set({ subtitleEraseJson: JSON.stringify(nextConfig), updatedAt: now() })
    .where(eq(schema.replaceEpisodes.id, eid))

  return success(c, {
    subtitle_erase: nextConfig,
    recommended_margin_v_pct: computeRecommendedMarginVPct(nextBox),
  })
})

app.post('/:id/episodes/:eid/preview-erase', async (c) => {
  const id = Number(c.req.param('id'))
  const eid = Number(c.req.param('eid'))
  const [ep] = await db.select().from(schema.replaceEpisodes).where(eq(schema.replaceEpisodes.id, eid))
  if (!ep || ep.projectId !== id) return notFound(c, '剧集不存在')
  if (!ep.sourcePath || !fs.existsSync(toAbsPath(ep.sourcePath))) {
    return badRequest(c, '请先上传本集原片视频后再预览擦除效果')
  }

  const body = await c.req.json().catch(() => ({}))
  const isPortrait = Number(ep.height || 0) > Number(ep.width || 0)
  const cur = parseSubtitleEraseConfig(ep.subtitleEraseJson, isPortrait)

  const requestedMode = body.mode !== undefined
    ? normalizeSubtitleEraseMode(body.mode, cur.mode)
    : cur.mode
  const previewMode: Exclude<ReplaceSubtitleEraseMode, 'off'> =
    requestedMode === 'off' ? 'smart_stroke' : requestedMode

  if (previewMode === 'sttn_ai' && !isSubtitleEraserRouteBInstalled()) {
    return badRequest(
      c,
      '路线 B（PP-OCRv4 + STTN AI 高清去字幕小模型）尚未安装下载，请先在界面点击一键安装或执行 ./pds translate install-eraser --wait',
    )
  }

  let box = body.box && typeof body.box === 'object'
    ? normalizeSubtitleEraseBox({ ...cur.box, ...body.box }, isPortrait)
    : cur.box

  const absVideo = toAbsPath(ep.sourcePath)
  if (!(body.box && typeof body.box === 'object') && (previewMode === 'smart_stroke' || previewMode === 'sttn_ai')) {
    const epDubs = await db.select().from(schema.replaceDubs)
      .where(and(eq(schema.replaceDubs.projectId, id), eq(schema.replaceDubs.episodeId, eid)))
    let cueIntervals: Array<{ start: number; end: number }> = []
    for (const d of epDubs) {
      const cList = parseJsonSafe<ReplaceDubCue[]>(d.cuesJson, [])
      if (cList.length) {
        cueIntervals = cList.map(q => ({ start: Number(q.startSec || 0), end: Number(q.endSec || 0) }))
        break
      }
    }
    const verified = await ensureValidSubtitleEraseBox({
      absVideoPath: absVideo,
      videoW: Number(ep.width || 1080),
      videoH: Number(ep.height || 1920),
      durationSec: Number(ep.durationSec || 0),
      cues: cueIntervals,
      currentBox: box,
    }).catch(() => null)
    if (verified?.corrected) {
      box = verified.box
      await db.update(schema.replaceEpisodes)
        .set({ subtitleEraseJson: JSON.stringify({ ...cur, box }), updatedAt: now() })
        .where(eq(schema.replaceEpisodes.id, eid))
    }
  }
  const totalDur = Number(ep.durationSec || 10)
  let focusSec: number | null = null
  if (body.time_sec !== undefined && Number.isFinite(Number(body.time_sec)) && Number(body.time_sec) > 0.15) {
    focusSec = Number(body.time_sec)
  } else if (Array.isArray(cur.sampledAtSecs) && cur.sampledAtSecs.length > 0) {
    focusSec = cur.sampledAtSecs[0]
  } else {
    const epDubs = await db.select().from(schema.replaceDubs)
      .where(and(eq(schema.replaceDubs.projectId, id), eq(schema.replaceDubs.episodeId, eid)))
    for (const d of epDubs) {
      const cues = parseJsonSafe<ReplaceDubCue[]>(d.cuesJson, [])
      if (cues.length) {
        focusSec = (Number(cues[0].startSec || 0) + Number(cues[0].endSec || 1)) / 2
        break
      }
    }
    if (focusSec === null) {
      const picked = await pickSubtitleSampleTimestamps({
        absVideoPath: absVideo,
        durationSec: totalDur,
        maxSamples: 1,
      }).catch(() => ({ timestamps: [], vocalBurstCount: 0 }))
      focusSec = picked.timestamps[0] ?? Math.min(totalDur * 0.35, 2.0)
    }
  }

  try {
    const outDir = path.join(STORAGE_ROOT, 'replace', String(id), `ep_${eid}`, 'erase_preview')
    const res = await renderSubtitleErasePreview({
      absSourceVideo: absVideo,
      outDir,
      mode: previewMode,
      box,
      focusSec,
      clipDurationSec: body.duration_sec !== undefined ? Number(body.duration_sec) : 3.2,
    })
    return success(c, {
      mode: res.mode,
      box,
      focus_sec: res.focusSec,
      start_sec: res.startSec,
      end_sec: res.endSec,
      duration_sec: res.durationSec,
      elapsed_ms: res.elapsedMs,
      before_video_path: toRelPath(res.beforeVideoAbs),
      after_video_path: toRelPath(res.afterVideoAbs),
      before_frame_path: toRelPath(res.beforeFrameAbs),
      after_frame_path: toRelPath(res.afterFrameAbs),
    })
  } catch (err: any) {
    return badRequest(c, err?.message || '生成硬字幕擦除预览失败')
  }
})

export default app
