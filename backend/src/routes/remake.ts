/**
 * 复刻工作室（Remake Studio · 视频编辑本土化翻拍）HTTP API 路由
 *
 * 挂载路径：/api/v1/remake
 * 独立于「视觉替换（/replace，HappyWan 全模态参考分镜复刻）」与「视频翻译」，
 * 专注视频编辑路线（严格所选即所得，不自动降级，支持 Seedance 2.6/2.5/2.0 & HappyWan）、
 * 项目级跨集资产圣经（服饰定妆照 char#look / 场景母版 / 核心道具 / 角色样音）、
 * 以及说话段静音编辑 + 原生英文改声保对嘴 + 语音 WER 听审 + 混合音轨导出。
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { asc, desc, eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { db, schema } from '../db/index.js'
import { createZipArchiveBuffer, type ZipEntryInput } from '../services/jianying-export.js'
import { parseSrt } from '../services/subtitle.js'
import { inferAspectRatio, probeSourceVideo } from '../services/replace/ffmpeg-ops.js'
import { streamMultipartFileToDisk } from '../services/replace/multipart-stream.js'
import { exportRemakeEpisode } from '../services/remake/exporter.js'
import { cancelRemakeProjectJob } from '../services/remake/job-control.js'
import {
  enqueueRemakeEpisodeBatch,
  enqueueRemakeSegmentTakes,
  stopRemakeEpisodeRenders,
} from '../services/remake/runner.js'
import {
  analyzeRemakeEpisode,
  deriveRemakeSegmentAudioMode,
  ensureRemakeEpisodeDubbedVideo,
  generateRemakeCharacterLookSheet,
  generateRemakePropMaster,
  generateRemakeSceneMaster,
  prepareRemakeEpisodeAssets,
  recompileRemakeSegmentPrompt,
  resolveEpisodePropStateNotes,
  runRemakeAutoCast,
  runRemakeEpisodeDubbing,
} from '../services/remake/series-bible.js'
import { formatRemakePromptsMarkdown } from '../services/remake/prompt-builder.js'
import {
  DEFAULT_REMAKE_AUDIO_STRATEGY,
  DEFAULT_REMAKE_SETTINGS,
  DEFAULT_REMAKE_VIDEO_MODEL,
  normalizeRemakeDirectorModel,
  normalizeRemakeVideoModel,
  parseJsonSafe,
  parseRemakeSettings,
  slugifyAssetKey,
  SUPPORTED_DIRECTOR_MODELS,
  SUPPORTED_REMAKE_MODELS,
  type RemakeAudioQaReport,
  type RemakeCompiledInputsPayload,
  type RemakeContinuityLedger,
  type RemakeDialogueLine,
  type RemakeDirectorMemory,
  type RemakeDubCue,
  type RemakeEpisodeContinuityLink,
  type RemakeJobState,
  type RemakeLookAsset,
  type RemakeReferenceMode,
  type RemakeSegmentCharacterBinding,
  type RemakeSegmentDirectorPlan,
  type RemakeVisualQaReport,
} from '../services/remake/types.js'
import { AudioUploadError, saveAudioUpload } from '../utils/audio-upload.js'
import { DATA_ROOT, STORAGE_ROOT } from '../utils/paths.js'
import { badRequest, created, notFound, now, success } from '../utils/response.js'
import {
  deleteArkAssetAndFreeQuota,
  getArkAssetByLocalImage,
  syncArkAssetStatus,
  uploadLocalImageToArk,
} from '../services/volcengine-ark-assets.js'
import { generateImageThumb } from '../utils/storage.js'
import { extractVideoPoster } from '../utils/video-poster.js'

const app = new Hono()

function toAbsPath(rel: string): string {
  return path.isAbsolute(rel) ? rel : path.join(DATA_ROOT, rel.replace(/^\/+/, ''))
}

function toRelPath(abs: string): string {
  return path.relative(DATA_ROOT, abs).replace(/\\/g, '/')
}

function formatProject(row: typeof schema.remakeProjects.$inferSelect) {
  return {
    id: row.id,
    title: row.title,
    target_language: row.targetLanguage,
    target_locale: row.targetLocale,
    scene_style: row.sceneStyle || '',
    video_model: row.videoModel,
    director_model: normalizeRemakeDirectorModel(row.directorModel),
    allow_privacy_fallback: Boolean(row.allowPrivacyFallback),
    audio_strategy: row.audioStrategy,
    glossary_text: row.glossaryText || '',
    director_memory: parseJsonSafe<RemakeDirectorMemory | null>(row.directorMemoryJson, null),
    settings: parseRemakeSettings(row.settingsJson),
    job: parseJsonSafe<RemakeJobState | null>(row.jobJson, null),
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  }
}

function formatEpisode(ep: typeof schema.remakeEpisodes.$inferSelect) {
  const firstFrameRel = `static/remake/${ep.projectId}/ep_${ep.id}/source_first_frame.jpg`
  const firstFramePath = fs.existsSync(toAbsPath(firstFrameRel)) ? firstFrameRel : ep.posterPath
  const dubbedVideoRel = `static/remake/${ep.projectId}/ep_${ep.id}/dub/source_dubbed.mp4`
  const dubbedVideoPath = fs.existsSync(toAbsPath(dubbedVideoRel)) ? dubbedVideoRel : null
  return {
    id: ep.id,
    project_id: ep.projectId,
    episode_no: ep.episodeNo,
    title: ep.title,
    source_video_path: ep.sourceVideoPath,
    dubbed_video_path: dubbedVideoPath,
    poster_path: ep.posterPath,
    first_frame_path: firstFramePath,
    duration_sec: ep.durationSec,
    width: ep.width,
    height: ep.height,
    fps: ep.fps,
    aspect_ratio: ep.aspectRatio,
    dubbed_audio_path: ep.dubbedAudioPath,
    dry_vocal_path: ep.dryVocalPath,
    bgm_audio_path: ep.bgmAudioPath,
    dub_cues: parseJsonSafe<RemakeDubCue[]>(ep.dubCuesJson, []),
    episode_genre_and_tone: ep.episodeGenreAndTone || '',
    continuity_ledger: parseJsonSafe<RemakeContinuityLedger | null>(ep.continuityLedgerJson, null),
    continuity_link: parseJsonSafe<RemakeEpisodeContinuityLink | null>(ep.continuityLinkJson, null),
    director_model_used: ep.directorModelUsed || null,
    last_frame_path: ep.lastFramePath,
    export_path: ep.exportPath,
    export_srt_path: ep.exportSrtPath,
    status: ep.status,
    created_at: ep.createdAt,
    updated_at: ep.updatedAt,
  }
}

function formatCharacter(ch: typeof schema.remakeCharacters.$inferSelect) {
  const looks = parseJsonSafe<RemakeLookAsset[]>(ch.lookSheetsJson, []).map(lk => ({
    ...lk,
    ark_asset: lk.imagePath ? getArkAssetByLocalImage(lk.imagePath) : null,
  }))
  return {
    id: ch.id,
    project_id: ch.projectId,
    char_key: ch.charKey,
    name: ch.name,
    speaker_label: ch.speakerLabel || ch.charKey,
    gender: ch.gender || 'unknown',
    cast_asset_id: ch.castAssetId,
    original_visual_locator: ch.originalVisualLocator || '',
    source_thumb_path: ch.sourceThumbPath,
    base_image_path: ch.baseImagePath,
    ark_asset: ch.baseImagePath ? getArkAssetByLocalImage(ch.baseImagePath) : null,
    voice_sample_path: ch.voiceSamplePath,
    look_sheets: looks,
    first_episode_no: ch.firstEpisodeNo,
    created_at: ch.createdAt,
    updated_at: ch.updatedAt,
  }
}

function formatScene(sc: typeof schema.remakeScenes.$inferSelect) {
  return {
    id: sc.id,
    project_id: sc.projectId,
    scene_key: sc.sceneKey,
    name: sc.name,
    lighting_mood: sc.lightingMood || '',
    source_anchor_path: sc.sourceAnchorPath,
    master_image_path: sc.masterImagePath,
    en_prompt: sc.enPrompt || '',
    is_closeup_only: Boolean(sc.isCloseupOnly),
    first_episode_no: sc.firstEpisodeNo,
    used_episodes: parseJsonSafe<number[]>(sc.usedEpisodesJson, [sc.firstEpisodeNo]),
    created_at: sc.createdAt,
    updated_at: sc.updatedAt,
  }
}

function formatProp(pr: typeof schema.remakeProps.$inferSelect) {
  return {
    id: pr.id,
    project_id: pr.projectId,
    prop_key: pr.propKey,
    name: pr.name,
    category: pr.category,
    description: pr.description || '',
    source_crop_path: pr.sourceCropPath,
    master_image_path: pr.masterImagePath,
    state_notes: pr.stateNotes || '',
    first_episode_no: pr.firstEpisodeNo,
    created_at: pr.createdAt,
    updated_at: pr.updatedAt,
  }
}

function formatSegment(seg: typeof schema.remakeSegments.$inferSelect) {
  return {
    id: seg.id,
    project_id: seg.projectId,
    episode_id: seg.episodeId,
    segment_index: seg.segmentIndex,
    start_sec: seg.startSec,
    end_sec: seg.endSec,
    duration_sec: seg.durationSec,
    primary_scene_id: seg.primarySceneId,
    secondary_scene_id: seg.secondarySceneId,
    source_clip_path: seg.sourceClipPath,
    source_dub_clip_path: seg.sourceDubClipPath,
    contact_sheet_path: seg.contactSheetPath,
    sub_shots: parseJsonSafe<Array<{ startSec: number; endSec: number }>>(seg.subShotsJson, []),
    active_characters: parseJsonSafe<RemakeSegmentCharacterBinding[]>(seg.activeCharactersJson, []),
    active_prop_ids: parseJsonSafe<number[]>(seg.activePropIdsJson, []),
    dialogue_lines: parseJsonSafe<RemakeDialogueLine[]>(seg.dialogueLinesJson, []),
    director_plan: parseJsonSafe<RemakeSegmentDirectorPlan | null>(seg.directorPlanJson, null),
    audio_mode: seg.audioMode,
    compiled_prompt: seg.compiledPrompt || '',
    compiled_inputs: parseJsonSafe<RemakeCompiledInputsPayload | null>(seg.compiledInputsJson, null),
    prompt_override: seg.promptOverride || '',
    adopted_take_id: seg.adoptedTakeId,
    created_at: seg.createdAt,
    updated_at: seg.updatedAt,
  }
}

function formatTake(tk: typeof schema.remakeTakes.$inferSelect) {
  return {
    id: tk.id,
    project_id: tk.projectId,
    episode_id: tk.episodeId,
    segment_id: tk.segmentId,
    sys_task_id: tk.sysTaskId,
    video_model_requested: tk.videoModelRequested,
    video_model_actual: tk.videoModelActual,
    reference_mode_actual: tk.referenceModeActual,
    fallback_reason: tk.fallbackReason || '',
    attempt_no: tk.attemptNo,
    status: tk.status,
    prompt: tk.prompt || '',
    ref_images: parseJsonSafe<string[]>(tk.refImagesJson, []),
    ref_video_path: tk.refVideoPath,
    ref_audios: parseJsonSafe<string[]>(tk.refAudiosJson, []),
    raw_video_path: tk.rawVideoPath,
    norm_video_path: tk.normVideoPath,
    actual_duration_sec: tk.actualDurationSec,
    visual_qa: parseJsonSafe<RemakeVisualQaReport | null>(tk.visualQaJson, null),
    audio_qa: parseJsonSafe<RemakeAudioQaReport | null>(tk.audioQaJson, null),
    audio_track_choice: tk.audioTrackChoice,
    error_msg: tk.errorMsg,
    created_at: tk.createdAt,
    updated_at: tk.updatedAt,
  }
}

async function saveImageUpload(file: File, projectId: number, subDir: string, stem: string): Promise<string> {
  const buf = Buffer.from(await file.arrayBuffer())
  if (!buf.length) throw new Error('图片内容为空')
  const ext = path.extname(file.name || '').toLowerCase() || '.png'
  const safeExt = ['.png', '.jpg', '.jpeg', '.webp'].includes(ext) ? ext : '.png'
  const destDir = path.join(STORAGE_ROOT, 'remake', String(projectId), subDir)
  await fsp.mkdir(destDir, { recursive: true })
  const destAbs = path.join(destDir, `${stem}_${Date.now()}${safeExt}`)
  await fsp.writeFile(destAbs, buf)
  const rel = toRelPath(destAbs)
  await generateImageThumb(rel).catch(() => {})
  return rel
}

// ─── 1. 项目列表与 CRUD ───

app.get('/', async (c) => {
  const projects = await db.select().from(schema.remakeProjects).orderBy(desc(schema.remakeProjects.updatedAt))
  const allEps = await db.select().from(schema.remakeEpisodes).orderBy(asc(schema.remakeEpisodes.episodeNo))
  const allChars = await db.select().from(schema.remakeCharacters)
  const allScenes = await db.select().from(schema.remakeScenes)
  const allProps = await db.select().from(schema.remakeProps)

  const items = projects.map(p => {
    const eps = allEps.filter(e => e.projectId === p.id)
    const chars = allChars.filter(ch => ch.projectId === p.id)
    const scenes = allScenes.filter(sc => sc.projectId === p.id)
    const props = allProps.filter(pr => pr.projectId === p.id)
    const lookCount = chars.reduce((sum, ch) => sum + parseJsonSafe<RemakeLookAsset[]>(ch.lookSheetsJson, []).length, 0)
    const lockedLookCount = chars.reduce(
      (sum, ch) => sum + parseJsonSafe<RemakeLookAsset[]>(ch.lookSheetsJson, []).filter(l => Boolean(l.imagePath)).length,
      0,
    )
    const cover = eps.find(e => e.posterPath)?.posterPath || null
    const exportedCount = eps.filter(e => Boolean(e.exportPath)).length
    return {
      ...formatProject(p),
      poster_path: cover,
      episode_count: eps.length,
      exported_count: exportedCount,
      character_count: chars.length,
      look_count: lookCount,
      locked_look_count: lockedLookCount,
      scene_count: scenes.length,
      prop_count: props.length,
    }
  })
  return success(c, { items, models: SUPPORTED_REMAKE_MODELS, director_models: SUPPORTED_DIRECTOR_MODELS })
})

app.post('/', async (c) => {
  const body = await c.req.json().catch(() => ({}))
  const title = String(body.title || '').trim()
  if (!title) return badRequest(c, '请输入复刻项目名称')

  const videoModel = normalizeRemakeVideoModel(body.video_model || DEFAULT_REMAKE_VIDEO_MODEL)
  const directorModel = normalizeRemakeDirectorModel(body.director_model)
  const audioStrategy = ['hybrid_native_spoken', 'native_all', 'external_dub_all'].includes(String(body.audio_strategy || ''))
    ? String(body.audio_strategy)
    : DEFAULT_REMAKE_AUDIO_STRATEGY
  const settings = parseRemakeSettings(body.settings ? JSON.stringify(body.settings) : JSON.stringify(DEFAULT_REMAKE_SETTINGS))
  const ts = now()

  const [proj] = await db.insert(schema.remakeProjects).values({
    title,
    targetLanguage: String(body.target_language || 'English').trim() || 'English',
    targetLocale: String(body.target_locale || '欧美写实电影质感短剧').trim() || '欧美写实电影质感短剧',
    sceneStyle: String(body.scene_style || '').trim(),
    videoModel,
    directorModel,
    allowPrivacyFallback: false,
    audioStrategy,
    glossaryText: String(body.glossary_text || '').trim(),
    settingsJson: JSON.stringify(settings),
    createdAt: ts,
    updatedAt: ts,
  }).returning()

  return created(c, formatProject(proj))
})

app.get('/:id', async (c) => {
  const id = Number(c.req.param('id'))
  if (!Number.isInteger(id) || id <= 0) return badRequest(c, '无效的项目 ID')
  const [project] = await db.select().from(schema.remakeProjects).where(eq(schema.remakeProjects.id, id))
  if (!project) return notFound(c, '复刻项目不存在')

  const episodes = await db.select().from(schema.remakeEpisodes)
    .where(eq(schema.remakeEpisodes.projectId, id))
    .orderBy(asc(schema.remakeEpisodes.episodeNo), asc(schema.remakeEpisodes.id))

  const reqEpId = Number(c.req.query('episode_id') || 0)
  const activeEpisode = (reqEpId ? episodes.find(e => e.id === reqEpId) : episodes[0]) || episodes[0] || null

  const characters = await db.select().from(schema.remakeCharacters)
    .where(eq(schema.remakeCharacters.projectId, id))
    .orderBy(asc(schema.remakeCharacters.id))
  const scenes = await db.select().from(schema.remakeScenes)
    .where(eq(schema.remakeScenes.projectId, id))
    .orderBy(asc(schema.remakeScenes.id))
  const props = await db.select().from(schema.remakeProps)
    .where(eq(schema.remakeProps.projectId, id))
    .orderBy(asc(schema.remakeProps.id))

  let segments = activeEpisode
    ? await db.select().from(schema.remakeSegments)
        .where(eq(schema.remakeSegments.episodeId, activeEpisode.id))
        .orderBy(asc(schema.remakeSegments.segmentIndex))
    : []
  if (segments.some(s => !s.compiledInputsJson)) {
    for (const s of segments) {
      if (!s.compiledInputsJson) await recompileRemakeSegmentPrompt(s.id).catch(() => {})
    }
    if (activeEpisode) {
      segments = await db.select().from(schema.remakeSegments)
        .where(eq(schema.remakeSegments.episodeId, activeEpisode.id))
        .orderBy(asc(schema.remakeSegments.segmentIndex))
    }
  }
  const takes = activeEpisode
    ? await db.select().from(schema.remakeTakes)
        .where(eq(schema.remakeTakes.episodeId, activeEpisode.id))
        .orderBy(desc(schema.remakeTakes.id))
    : []

  return success(c, {
    project: formatProject(project),
    episodes: episodes.map(formatEpisode),
    active_episode: activeEpisode ? formatEpisode(activeEpisode) : null,
    characters: characters.map(formatCharacter),
    scenes: scenes.map(formatScene),
    props: props.map(formatProp),
    segments: segments.map(formatSegment),
    takes: takes.map(formatTake),
    models: SUPPORTED_REMAKE_MODELS,
    director_models: SUPPORTED_DIRECTOR_MODELS,
  })
})

app.patch('/:id', async (c) => {
  const id = Number(c.req.param('id'))
  const [project] = await db.select().from(schema.remakeProjects).where(eq(schema.remakeProjects.id, id))
  if (!project) return notFound(c, '复刻项目不存在')
  const body = await c.req.json().catch(() => ({}))

  const updates: Partial<typeof schema.remakeProjects.$inferInsert> = { updatedAt: now() }
  let needRecompile = false
  if (typeof body.title === 'string' && body.title.trim()) updates.title = body.title.trim()
  if (typeof body.target_language === 'string' && body.target_language.trim()) {
    updates.targetLanguage = body.target_language.trim()
    needRecompile = true
  }
  if (typeof body.target_locale === 'string') {
    updates.targetLocale = body.target_locale.trim()
    needRecompile = true
  }
  if (typeof body.scene_style === 'string') {
    updates.sceneStyle = body.scene_style.trim()
    needRecompile = true
  }
  if (typeof body.video_model === 'string') {
    updates.videoModel = normalizeRemakeVideoModel(body.video_model)
    needRecompile = true
  }
  if (typeof body.director_model === 'string') {
    updates.directorModel = normalizeRemakeDirectorModel(body.director_model)
  }
  if (typeof body.allow_privacy_fallback === 'boolean') updates.allowPrivacyFallback = false
  const prevSettings = parseRemakeSettings(project.settingsJson)
  let nextRefModeOverride: RemakeReferenceMode | undefined
  let audioStrategyChanged = false
  let clearPromptOverridesOnModeSwitch = false

  if (['hybrid_native_spoken', 'native_all', 'external_dub_all'].includes(String(body.audio_strategy || ''))) {
    const nextAudioStrategy = String(body.audio_strategy)
    if (nextAudioStrategy !== project.audioStrategy) {
      audioStrategyChanged = true
      clearPromptOverridesOnModeSwitch = true
    }
    updates.audioStrategy = nextAudioStrategy
    needRecompile = true
  }
  if (typeof body.glossary_text === 'string') updates.glossaryText = body.glossary_text
  if (body.director_memory && typeof body.director_memory === 'object') {
    updates.directorMemoryJson = JSON.stringify({ ...body.director_memory, updatedAt: now() })
  }
  if (body.settings && typeof body.settings === 'object') {
    const incomingSettings: Record<string, any> = { ...body.settings }
    if (incomingSettings.editAudioMode === undefined && typeof incomingSettings.keepSourceAudioInEdit === 'boolean') {
      incomingSettings.editAudioMode = incomingSettings.keepSourceAudioInEdit ? 'source' : 'silent'
    } else if (incomingSettings.editAudioMode !== undefined) {
      incomingSettings.keepSourceAudioInEdit = incomingSettings.editAudioMode === 'source'
    }
    const merged = parseRemakeSettings(JSON.stringify({ ...prevSettings, ...incomingSettings }))
    if (merged.referenceMode !== prevSettings.referenceMode) {
      nextRefModeOverride = merged.referenceMode
      needRecompile = true
      clearPromptOverridesOnModeSwitch = true
    }
    if (
      merged.editAudioMode !== prevSettings.editAudioMode
      || merged.keepSourceAudioInEdit !== prevSettings.keepSourceAudioInEdit
    ) {
      needRecompile = true
      clearPromptOverridesOnModeSwitch = true
    }
    updates.settingsJson = JSON.stringify(merged)
  }

  const [updated] = await db.update(schema.remakeProjects)
    .set(updates)
    .where(eq(schema.remakeProjects.id, id))
    .returning()
  if (audioStrategyChanged) {
    const projSegs = await db.select().from(schema.remakeSegments).where(eq(schema.remakeSegments.projectId, id))
    for (const s of projSegs) {
      const dlg = parseJsonSafe<RemakeDialogueLine[]>(s.dialogueLinesJson, [])
      const plan = parseJsonSafe<RemakeSegmentDirectorPlan | null>(s.directorPlanJson, null)
      const derivedMode = deriveRemakeSegmentAudioMode(updated.audioStrategy, dlg, Boolean(plan?.isUnmannedShot))
      await db.update(schema.remakeSegments)
        .set({ audioMode: derivedMode, promptOverride: '', updatedAt: now() })
        .where(eq(schema.remakeSegments.id, s.id))
    }
  } else if (clearPromptOverridesOnModeSwitch) {
    await db.update(schema.remakeSegments)
      .set({ promptOverride: '', updatedAt: now() })
      .where(eq(schema.remakeSegments.projectId, id))
  }
  if (needRecompile) {
    await recompileAllProjectSegments(id, nextRefModeOverride)
  }
  return success(c, formatProject(updated))
})

app.delete('/:id', async (c) => {
  const id = Number(c.req.param('id'))
  const [project] = await db.select().from(schema.remakeProjects).where(eq(schema.remakeProjects.id, id))
  if (!project) return notFound(c, '复刻项目不存在')
  cancelRemakeProjectJob(id)
  await db.delete(schema.remakeTakes).where(eq(schema.remakeTakes.projectId, id))
  await db.delete(schema.remakeSegments).where(eq(schema.remakeSegments.projectId, id))
  await db.delete(schema.remakeProps).where(eq(schema.remakeProps.projectId, id))
  await db.delete(schema.remakeScenes).where(eq(schema.remakeScenes.projectId, id))
  await db.delete(schema.remakeCharacters).where(eq(schema.remakeCharacters.projectId, id))
  await db.delete(schema.remakeEpisodes).where(eq(schema.remakeEpisodes.projectId, id))
  await db.delete(schema.remakeProjects).where(eq(schema.remakeProjects.id, id))
  return success(c, { deleted: true, id })
})

app.post('/:id/cancel-job', async (c) => {
  const id = Number(c.req.param('id'))
  cancelRemakeProjectJob(id)
  await db.update(schema.remakeProjects)
    .set({ jobJson: null, updatedAt: now() })
    .where(eq(schema.remakeProjects.id, id))
  return success(c, { cancelled: true })
})

// ─── 2. 多集剧集上传、译制与拉片分析 ───

app.post('/:id/episodes', async (c) => {
  const id = Number(c.req.param('id'))
  const [project] = await db.select().from(schema.remakeProjects).where(eq(schema.remakeProjects.id, id))
  if (!project) return notFound(c, '复刻项目不存在')

  const existingEps = await db.select().from(schema.remakeEpisodes)
    .where(eq(schema.remakeEpisodes.projectId, id))
  const nextEpNo = existingEps.reduce((m, e) => Math.max(m, e.episodeNo), 0) + 1

  const ct = String(c.req.header('content-type') || '').toLowerCase()
  let epNo = nextEpNo
  let title = `第 ${nextEpNo} 集`
  let savedVideoAbs = ''

  const epBaseDir = path.join(STORAGE_ROOT, 'remake', String(id), 'uploads')
  await fsp.mkdir(epBaseDir, { recursive: true })

  if (ct.includes('multipart/form-data')) {
    const streamed = await streamMultipartFileToDisk(c.req.raw, {
      destDir: epBaseDir,
      maxBytes: 2 * 1024 * 1024 * 1024,
      allowedExt: new Set(['.mp4', '.mov', '.mkv', '.webm']),
      targetBaseName: `ep${nextEpNo}_src_${Date.now()}`,
    })
    savedVideoAbs = streamed.destPath
    const qEpNo = Number(c.req.query('episode_no') || 0)
    const qTitle = String(c.req.query('title') || '').trim()
    if (qEpNo > 0) epNo = qEpNo
    if (qTitle) title = qTitle
    else if (streamed.filename) title = path.basename(streamed.filename, path.extname(streamed.filename))
  } else {
    const body = await c.req.json().catch(() => ({}))
    if (body.episode_no && Number(body.episode_no) > 0) epNo = Number(body.episode_no)
    if (typeof body.title === 'string' && body.title.trim()) title = body.title.trim()
    const localPath = String(body.local_video_path || '').trim()
    if (localPath) {
      if (!fs.existsSync(localPath)) return badRequest(c, `本地视频不存在: ${localPath}`)
      const ext = path.extname(localPath) || '.mp4'
      savedVideoAbs = path.join(epBaseDir, `ep${epNo}_${Date.now()}${ext}`)
      await fsp.copyFile(localPath, savedVideoAbs)
    }
  }

  let probe: { durationSec: number; width: number; height: number; fps: number } | null = null
  let posterRel: string | null = null
  let sourceVideoRel: string | null = null

  if (savedVideoAbs && fs.existsSync(savedVideoAbs)) {
    sourceVideoRel = toRelPath(savedVideoAbs)
    probe = await probeSourceVideo(savedVideoAbs)
    posterRel = await extractVideoPoster(sourceVideoRel).catch(() => null)
  }

  const ts = now()
  const [ep] = await db.insert(schema.remakeEpisodes).values({
    projectId: id,
    episodeNo: epNo,
    title,
    sourceVideoPath: sourceVideoRel,
    posterPath: posterRel,
    durationSec: probe?.durationSec ?? null,
    width: probe?.width ?? null,
    height: probe?.height ?? null,
    fps: probe?.fps ?? null,
    aspectRatio: probe ? inferAspectRatio(probe.width, probe.height) : null,
    status: 'draft',
    createdAt: ts,
    updatedAt: ts,
  }).returning()

  return created(c, formatEpisode(ep))
})

app.delete('/:id/episodes/:eid', async (c) => {
  const id = Number(c.req.param('id'))
  const eid = Number(c.req.param('eid'))
  const [ep] = await db.select().from(schema.remakeEpisodes).where(eq(schema.remakeEpisodes.id, eid))
  if (!ep || ep.projectId !== id) return notFound(c, '剧集不存在')
  await db.delete(schema.remakeTakes).where(eq(schema.remakeTakes.episodeId, eid))
  await db.delete(schema.remakeSegments).where(eq(schema.remakeSegments.episodeId, eid))
  await db.delete(schema.remakeEpisodes).where(eq(schema.remakeEpisodes.id, eid))
  return success(c, { deleted: true, episode_id: eid })
})

// 一键 DramaDub 自动译制（异步后台运行，或传 sync=true 同步等待）
app.post('/:id/episodes/:eid/dub', async (c) => {
  const id = Number(c.req.param('id'))
  const eid = Number(c.req.param('eid'))
  const body = await c.req.json().catch(() => ({}))
  if (body.sync === true) {
    try {
      const res = await runRemakeEpisodeDubbing(id, eid)
      return success(c, res)
    } catch (err: any) {
      return badRequest(c, err?.message || '自动译制失败')
    }
  }
  void runRemakeEpisodeDubbing(id, eid).catch(() => {})
  return success(c, { started: true, episode_id: eid })
})

// 上传外部译制音轨 / 干声 / 去人声 BGM / SRT 字幕（支持 multipart 或本地路径 JSON）
app.post('/:id/episodes/:eid/audio', async (c) => {
  const id = Number(c.req.param('id'))
  const eid = Number(c.req.param('eid'))
  const [ep] = await db.select().from(schema.remakeEpisodes).where(eq(schema.remakeEpisodes.id, eid))
  if (!ep || ep.projectId !== id) return notFound(c, '剧集不存在')

  const audioDir = path.join(STORAGE_ROOT, 'remake', String(id), `ep_${eid}`, 'audio')
  await fsp.mkdir(audioDir, { recursive: true })
  const updates: Partial<typeof schema.remakeEpisodes.$inferInsert> = { updatedAt: now() }
  const ct = String(c.req.header('content-type') || '').toLowerCase()

  const copyLocal = async (localPath: string, prefix: string): Promise<string> => {
    if (!fs.existsSync(localPath)) throw new Error(`文件不存在: ${localPath}`)
    const ext = path.extname(localPath) || '.mp3'
    const dst = path.join(audioDir, `${prefix}_${Date.now()}${ext}`)
    await fsp.copyFile(localPath, dst)
    return toRelPath(dst)
  }

  try {
    if (ct.includes('multipart/form-data')) {
      const form = await c.req.parseBody()
      for (const [field, col] of [
        ['dubbed_audio', 'dubbedAudioPath'],
        ['dry_vocal', 'dryVocalPath'],
        ['bgm_audio', 'bgmAudioPath'],
      ] as const) {
        const f = form[field]
        if (f && f instanceof File) {
          const saved = await saveAudioUpload(f)
          ;(updates as any)[col] = saved.path
        }
      }
      const srtFile = form['srt']
      if (srtFile && srtFile instanceof File) {
        const srtText = await srtFile.text()
        const cues: RemakeDubCue[] = parseSrt(srtText).map((item, idx) => ({
          index: idx + 1,
          startSec: Number(item.startSec.toFixed(3)),
          endSec: Number(Math.max(item.startSec + 0.1, item.endSec).toFixed(3)),
          targetText: item.text.trim(),
        }))
        updates.dubCuesJson = JSON.stringify(cues)
      }
    } else {
      const body = await c.req.json().catch(() => ({}))
      if (typeof body.dubbed_audio_path === 'string' && body.dubbed_audio_path.trim()) {
        updates.dubbedAudioPath = await copyLocal(body.dubbed_audio_path.trim(), 'dubbed_audio')
      }
      if (typeof body.dry_vocal_path === 'string' && body.dry_vocal_path.trim()) {
        updates.dryVocalPath = await copyLocal(body.dry_vocal_path.trim(), 'dry_vocal')
      }
      if (typeof body.bgm_audio_path === 'string' && body.bgm_audio_path.trim()) {
        updates.bgmAudioPath = await copyLocal(body.bgm_audio_path.trim(), 'bgm_audio')
      }
      if (typeof body.srt_path === 'string' && body.srt_path.trim() && fs.existsSync(body.srt_path.trim())) {
        const srtText = await fsp.readFile(body.srt_path.trim(), 'utf-8')
        const cues: RemakeDubCue[] = parseSrt(srtText).map((item, idx) => ({
          index: idx + 1,
          startSec: Number(item.startSec.toFixed(3)),
          endSec: Number(Math.max(item.startSec + 0.1, item.endSec).toFixed(3)),
          targetText: item.text.trim(),
        }))
        updates.dubCuesJson = JSON.stringify(cues)
      } else if (Array.isArray(body.dub_cues)) {
        updates.dubCuesJson = JSON.stringify(body.dub_cues)
      }
    }
  } catch (err: any) {
    if (err instanceof AudioUploadError) return badRequest(c, err.message)
    return badRequest(c, err?.message || '音频上传失败')
  }

  const [updated] = await db.update(schema.remakeEpisodes)
    .set(updates)
    .where(eq(schema.remakeEpisodes.id, eid))
    .returning()

  // 若手动上传/更新了译制音轨，立即合成替换整集有声底片（source_dubbed.mp4）并重编译本集已有分段切片
  if (updates.dubbedAudioPath && updated.sourceVideoPath && fs.existsSync(toAbsPath(updated.sourceVideoPath))) {
    await ensureRemakeEpisodeDubbedVideo({
      projectId: id,
      episodeId: eid,
      sourceVideoRelOrAbs: updated.sourceVideoPath,
      dubbedAudioRelOrAbs: updates.dubbedAudioPath,
      durationSec: updated.durationSec,
      force: true,
    }).catch(() => null)
    const epSegs = await db.select({ id: schema.remakeSegments.id })
      .from(schema.remakeSegments)
      .where(eq(schema.remakeSegments.episodeId, eid))
    for (const s of epSegs) {
      await recompileRemakeSegmentPrompt(s.id, undefined, undefined, { persist: true }).catch(() => {})
    }
  }

  return success(c, formatEpisode(updated))
})

// 多模态拉片 + 跨集导演记忆建档与资产查重复用
app.post('/:id/episodes/:eid/analyze', async (c) => {
  const id = Number(c.req.param('id'))
  const eid = Number(c.req.param('eid'))
  const body = await c.req.json().catch(() => ({}))
  const analyzeOpts = {
    directorModelOverride: typeof body.director_model === 'string' && body.director_model.trim() ? body.director_model.trim() : undefined,
    forceRetranscribe: body.force_retranscribe === true,
    autoDub: body.auto_dub !== false,
  }
  if (body.sync === true) {
    try {
      const res = await analyzeRemakeEpisode(id, eid, analyzeOpts)
      return success(c, res)
    } catch (err: any) {
      return badRequest(c, err?.message || '多模态拉片失败')
    }
  }
  void analyzeRemakeEpisode(id, eid, analyzeOpts).catch(() => {})
  return success(c, { started: true, episode_id: eid })
})

// 一键重编译本集全部分段提示词与 1:1 参考槽位清单
app.post('/:id/episodes/:eid/recompile-prompts', async (c) => {
  const id = Number(c.req.param('id'))
  const eid = Number(c.req.param('eid'))
  const segs = await db.select({ id: schema.remakeSegments.id }).from(schema.remakeSegments)
    .where(eq(schema.remakeSegments.episodeId, eid))
    .orderBy(asc(schema.remakeSegments.segmentIndex))
  for (const s of segs) {
    await recompileRemakeSegmentPrompt(s.id)
  }
  return success(c, { recompiled: segs.length, project_id: id, episode_id: eid })
})

// 直接导出本集分镜提示词总表 Markdown（无需先跑视频生成！）
app.get('/:id/episodes/:eid/prompts.md', async (c) => {
  const id = Number(c.req.param('id'))
  const eid = Number(c.req.param('eid'))
  const [project] = await db.select().from(schema.remakeProjects).where(eq(schema.remakeProjects.id, id))
  const [ep] = await db.select().from(schema.remakeEpisodes).where(eq(schema.remakeEpisodes.id, eid))
  if (!project || !ep || ep.projectId !== id) return notFound(c, '剧集不存在')

  const chars = await db.select().from(schema.remakeCharacters).where(eq(schema.remakeCharacters.projectId, id))
  const scenes = await db.select().from(schema.remakeScenes).where(eq(schema.remakeScenes.projectId, id))
  const props = await db.select().from(schema.remakeProps).where(eq(schema.remakeProps.projectId, id))
  const segs = await db.select().from(schema.remakeSegments)
    .where(eq(schema.remakeSegments.episodeId, eid))
    .orderBy(asc(schema.remakeSegments.segmentIndex))

  const projectMemory = parseJsonSafe<RemakeDirectorMemory | null>(project.directorMemoryJson, null)
  const epLedger = parseJsonSafe<RemakeContinuityLedger | null>(ep.continuityLedgerJson, null)
  const md = formatRemakePromptsMarkdown({
    projectTitle: project.title,
    episodeNo: ep.episodeNo,
    episodeTitle: ep.title,
    targetLanguage: project.targetLanguage,
    videoModel: project.videoModel,
    directorModel: ep.directorModelUsed || project.directorModel,
    episodeGenreAndTone: ep.episodeGenreAndTone || '',
    continuityLink: parseJsonSafe<RemakeEpisodeContinuityLink | null>(ep.continuityLinkJson, null),
    characters: chars.map(ch => ({
      charKey: ch.charKey,
      name: ch.name,
      looks: parseJsonSafe<RemakeLookAsset[]>(ch.lookSheetsJson, []),
      voiceSamplePath: ch.voiceSamplePath,
      firstEpisodeNo: ch.firstEpisodeNo,
    })),
    scenes: scenes.map(sc => ({
      sceneKey: sc.sceneKey,
      name: sc.name,
      masterImagePath: sc.masterImagePath,
      firstEpisodeNo: sc.firstEpisodeNo,
    })),
    props: props.map(pr => ({
      propKey: pr.propKey,
      name: pr.name,
      category: pr.category,
      stateNotes: resolveEpisodePropStateNotes({
        propKey: pr.propKey,
        propName: pr.name,
        fallbackNotes: pr.stateNotes,
        episodeNo: ep.episodeNo,
        directorMemory: projectMemory,
        continuityLedger: epLedger,
      }),
      masterImagePath: pr.masterImagePath,
      firstEpisodeNo: pr.firstEpisodeNo,
    })),
    segments: segs.map(s => {
      const ci = parseJsonSafe<RemakeCompiledInputsPayload | null>(s.compiledInputsJson, null)
      return {
        segmentIndex: s.segmentIndex,
        startSec: s.startSec,
        endSec: s.endSec,
        durationSec: s.durationSec,
        audioMode: s.audioMode,
        compiledPrompt: s.compiledPrompt || '',
        promptOverride: s.promptOverride,
        inputs: ci?.inputs || [],
      }
    }),
  })

  const pad = String(ep.episodeNo).padStart(2, '0')
  c.header('Content-Type', 'text/markdown; charset=utf-8')
  c.header('Content-Disposition', `attachment; filename="remake_ep${pad}_prompts.md"`)
  return c.body(md)
})

// 一键自动选角（优先匹配独立资产库合适风格现成角色；无合适风格则参考图生图生成三视图并入库；同步生成同人脸剧情换装写入全剧资产）
app.post('/:id/auto-cast', async (c) => {
  const id = Number(c.req.param('id'))
  const [project] = await db.select().from(schema.remakeProjects).where(eq(schema.remakeProjects.id, id))
  if (!project) return notFound(c, '复刻项目不存在')
  const body = await c.req.json().catch(() => ({}))
  const opts = {
    episodeId: Number(body.episode_id) > 0 ? Number(body.episode_id) : undefined,
    characterIds: Array.isArray(body.character_ids)
      ? body.character_ids.map(Number).filter((n: number) => Number.isInteger(n) && n > 0)
      : undefined,
    generateMissingLooks: body.generate_looks !== false,
    allowReuseLibrary: body.allow_reuse_library !== false,
    forceRegenerate: body.force_regenerate === true,
    enrollToLibrary: body.enroll_to_library !== false,
  }
  if (body.sync === true) {
    try {
      const res = await runRemakeAutoCast(id, opts)
      return success(c, res)
    } catch (err: any) {
      return badRequest(c, err?.message || '自动选角失败')
    }
  }
  void runRemakeAutoCast(id, opts).catch(() => {})
  return success(c, { started: true, project_id: id })
})

// 单角色自动选角 / 参考图生图生成标准三视图并入库（同时补齐该角色全剧剧情换装）
app.post('/:id/characters/:cid/auto-cast', async (c) => {
  const id = Number(c.req.param('id'))
  const cid = Number(c.req.param('cid'))
  const [ch] = await db.select().from(schema.remakeCharacters).where(eq(schema.remakeCharacters.id, cid))
  if (!ch || ch.projectId !== id) return notFound(c, '角色不存在')
  const body = await c.req.json().catch(() => ({}))
  const opts = {
    characterIds: [cid],
    generateMissingLooks: body.generate_looks !== false,
    allowReuseLibrary: body.allow_reuse_library !== false,
    forceRegenerate: body.force_regenerate === true,
    enrollToLibrary: body.enroll_to_library !== false,
  }
  if (body.sync === false) {
    void runRemakeAutoCast(id, opts).catch(() => {})
    return success(c, { started: true, project_id: id, character_id: cid })
  }
  try {
    const res = await runRemakeAutoCast(id, opts)
    return success(c, res)
  } catch (err: any) {
    return badRequest(c, err?.message || '角色自动选角失败')
  }
})

// 一键备齐跨集资产圣经（自动选角 + 仅合成缺失的新造型定妆照/场景母版/道具图卡，已有全部直接复用！）
app.post('/:id/episodes/:eid/prepare-assets', async (c) => {
  const id = Number(c.req.param('id'))
  const eid = Number(c.req.param('eid'))
  const body = await c.req.json().catch(() => ({}))
  if (body.sync === true) {
    try {
      const res = await prepareRemakeEpisodeAssets(id, eid)
      return success(c, res)
    } catch (err: any) {
      return badRequest(c, err?.message || '资产圣经备齐失败')
    }
  }
  void prepareRemakeEpisodeAssets(id, eid).catch(() => {})
  return success(c, { started: true, episode_id: eid })
})

// ─── 3. 跨集资产圣经管理（角色选角+多造型定妆照 / 场景母版 / 核心道具） ───

async function recompileAllProjectSegments(projectId: number, refModeOverride?: RemakeReferenceMode): Promise<void> {
  const segs = await db.select({ id: schema.remakeSegments.id }).from(schema.remakeSegments)
    .where(eq(schema.remakeSegments.projectId, projectId))
  for (const s of segs) {
    await recompileRemakeSegmentPrompt(s.id, undefined, refModeOverride, { persist: true }).catch(() => {})
  }
}

app.patch('/:id/characters/:cid', async (c) => {
  const id = Number(c.req.param('id'))
  const cid = Number(c.req.param('cid'))
  const [ch] = await db.select().from(schema.remakeCharacters).where(eq(schema.remakeCharacters.id, cid))
  if (!ch || ch.projectId !== id) return notFound(c, '角色不存在')

  const body = await c.req.json().catch(() => ({}))
  const updates: Partial<typeof schema.remakeCharacters.$inferInsert> = { updatedAt: now() }
  if (typeof body.name === 'string' && body.name.trim()) updates.name = body.name.trim()
  if (typeof body.speaker_label === 'string') updates.speakerLabel = body.speaker_label.trim().toLowerCase()
  if (['male', 'female', 'unknown'].includes(String(body.gender || ''))) updates.gender = String(body.gender)
  if (typeof body.original_visual_locator === 'string') updates.originalVisualLocator = body.original_visual_locator.trim()

  // 从 /assets 独立演员资产库一键选角（自动继承演员基础照 + 演员默认样音！）
  if (body.cast_asset_id !== undefined) {
    const assetId = Number(body.cast_asset_id)
    if (assetId > 0) {
      const [asset] = await db.select().from(schema.castAssets).where(eq(schema.castAssets.id, assetId))
      if (!asset) return badRequest(c, '所选资产库演员不存在')
      updates.castAssetId = asset.id
      updates.baseImagePath = asset.imagePath
      if (asset.voiceAudioPath && fs.existsSync(toAbsPath(asset.voiceAudioPath)) && body.keep_existing_voice !== true) {
        updates.voiceSamplePath = asset.voiceAudioPath
      }
    } else {
      updates.castAssetId = null
    }
  }

  const [updated] = await db.update(schema.remakeCharacters)
    .set(updates)
    .where(eq(schema.remakeCharacters.id, cid))
    .returning()

  // 同步重编译相关分段提示词
  await recompileAllProjectSegments(id)

  return success(c, formatCharacter(updated))
})

app.post('/:id/characters/:cid/voice', async (c) => {
  const id = Number(c.req.param('id'))
  const cid = Number(c.req.param('cid'))
  const [ch] = await db.select().from(schema.remakeCharacters).where(eq(schema.remakeCharacters.id, cid))
  if (!ch || ch.projectId !== id) return notFound(c, '角色不存在')

  const form = await c.req.parseBody()
  const f = form['file']
  if (!f || !(f instanceof File)) return badRequest(c, '请上传 3–6 秒单人纯净音色参考音频')
  const voiceDir = path.join(STORAGE_ROOT, 'remake', String(id), 'voices')
  await fsp.mkdir(voiceDir, { recursive: true })
  try {
    const saved = await saveAudioUpload(f)
    const [updated] = await db.update(schema.remakeCharacters)
      .set({ voiceSamplePath: saved.path, updatedAt: now() })
      .where(eq(schema.remakeCharacters.id, cid))
      .returning()
    await recompileAllProjectSegments(id)
    return success(c, formatCharacter(updated))
  } catch (err: any) {
    if (err instanceof AudioUploadError) return badRequest(c, err.message)
    return badRequest(c, err?.message || '音色上传失败')
  }
})

// 新增/AI换装生成/上传角色跨集锁定造型定妆照（char#look）
app.post('/:id/characters/:cid/looks', async (c) => {
  const id = Number(c.req.param('id'))
  const cid = Number(c.req.param('cid'))
  const [ch] = await db.select().from(schema.remakeCharacters).where(eq(schema.remakeCharacters.id, cid))
  if (!ch || ch.projectId !== id) return notFound(c, '角色不存在')

  const ct = String(c.req.header('content-type') || '').toLowerCase()
  if (ct.includes('multipart/form-data')) {
    const form = await c.req.parseBody()
    const f = form['file']
    if (!f || !(f instanceof File)) return badRequest(c, '请上传造型定妆照图片')
    const lookId = slugifyAssetKey(String(form['look_id'] || form['label'] || `look_${Date.now()}`), 'look')
    const label = String(form['label'] || lookId).trim()
    const outfitDesc = String(form['outfit_desc'] || label).trim()
    const imgRel = await saveImageUpload(f, id, 'looks', `char_${cid}_${lookId}`)
    const looks = parseJsonSafe<RemakeLookAsset[]>(ch.lookSheetsJson, [])
    const idx = looks.findIndex(l => l.lookId === lookId)
    const entry: RemakeLookAsset = {
      lookId,
      label,
      sceneTags: [],
      outfitDesc,
      imagePath: imgRel,
      createdInEpisodeNo: idx >= 0 ? looks[idx].createdInEpisodeNo : Number(form['episode_no'] || 1),
      usedEpisodes: idx >= 0 ? looks[idx].usedEpisodes : [Number(form['episode_no'] || 1)],
      updatedAt: now(),
    }
    if (idx >= 0) looks[idx] = entry
    else looks.push(entry)
    const [updated] = await db.update(schema.remakeCharacters)
      .set({ lookSheetsJson: JSON.stringify(looks), updatedAt: now() })
      .where(eq(schema.remakeCharacters.id, cid))
      .returning()
    await recompileAllProjectSegments(id)
    return success(c, { character: formatCharacter(updated), look: entry })
  }

  const body = await c.req.json().catch(() => ({}))
  const lookId = slugifyAssetKey(String(body.look_id || body.label || `look_${Date.now()}`), 'look')
  const label = String(body.label || lookId).trim()
  const outfitDesc = String(body.outfit_desc || label).trim()

  // 支持直接从 /assets 资产库一键导入为锁定造型定妆照（无需重复生图！）
  // 优先使用资产库真实记录的服装/外貌描述，杜绝旧 Pass 1 猜测穿搭与所选参考图实景穿搭互相打架！
  if (Number(body.cast_asset_id) > 0) {
    const [asset] = await db.select().from(schema.castAssets).where(eq(schema.castAssets.id, Number(body.cast_asset_id)))
    if (!asset) return badRequest(c, '所选资产库图片不存在')
    const looks = parseJsonSafe<RemakeLookAsset[]>(ch.lookSheetsJson, [])
    const idx = looks.findIndex(l => l.lookId === lookId)
    const epNo = Number(body.episode_no || 1)
    const assetRealOutfit = [asset.appearance, asset.outfit].map(s => String(s || '').trim()).filter(Boolean).join('；')
    const resolvedOutfitDesc = String(body.explicit_outfit_override || '').trim()
      || assetRealOutfit
      || (String(body.outfit_desc || '').trim() && body.prefer_body_outfit === true ? String(body.outfit_desc).trim() : '')
      || '严格以参考图人物实际穿着的服装、发型、配色与材质为准，跨镜头完整复刻'
    const entry: RemakeLookAsset = {
      lookId,
      label: label || asset.variantLabel || asset.name,
      sceneTags: Array.isArray(body.scene_tags) ? body.scene_tags : [],
      outfitDesc: resolvedOutfitDesc,
      imagePath: asset.imagePath,
      createdInEpisodeNo: idx >= 0 ? looks[idx].createdInEpisodeNo : epNo,
      usedEpisodes: Array.from(new Set([...(idx >= 0 ? (looks[idx].usedEpisodes || []) : []), epNo])),
      updatedAt: now(),
    }
    if (idx >= 0) looks[idx] = entry
    else looks.push(entry)
    const [updated] = await db.update(schema.remakeCharacters)
      .set({ lookSheetsJson: JSON.stringify(looks), updatedAt: now() })
      .where(eq(schema.remakeCharacters.id, cid))
      .returning()
    await recompileAllProjectSegments(id)
    return success(c, { character: formatCharacter(updated), look: entry })
  }

  try {
    const look = await generateRemakeCharacterLookSheet({
      projectId: id,
      characterId: cid,
      lookId,
      label,
      outfitDesc,
      sceneTags: Array.isArray(body.scene_tags) ? body.scene_tags : [],
      sourceRefPath: typeof body.source_ref_path === 'string' ? body.source_ref_path : undefined,
      episodeNo: Number(body.episode_no || 1),
    })
    const [updated] = await db.select().from(schema.remakeCharacters).where(eq(schema.remakeCharacters.id, cid))
    await recompileAllProjectSegments(id)
    return success(c, { character: formatCharacter(updated), look })
  } catch (err: any) {
    return badRequest(c, err?.message || '角色换装定妆照生成失败')
  }
})

app.delete('/:id/characters/:cid/looks/:lookId', async (c) => {
  const id = Number(c.req.param('id'))
  const cid = Number(c.req.param('cid'))
  const lookId = c.req.param('lookId')
  const [ch] = await db.select().from(schema.remakeCharacters).where(eq(schema.remakeCharacters.id, cid))
  if (!ch || ch.projectId !== id) return notFound(c, '角色不存在')
  const next = parseJsonSafe<RemakeLookAsset[]>(ch.lookSheetsJson, []).filter(l => l.lookId !== lookId)
  const [updated] = await db.update(schema.remakeCharacters)
    .set({ lookSheetsJson: JSON.stringify(next), updatedAt: now() })
    .where(eq(schema.remakeCharacters.id, cid))
    .returning()
  await recompileAllProjectSegments(id)
  return success(c, formatCharacter(updated))
})

// POST /remake/:id/characters/:cid/ark-upload — 将复刻工作室角色基础形象或指定造型照一键上传至火山方舟私域素材库
app.post('/:id/characters/:cid/ark-upload', async (c) => {
  const id = Number(c.req.param('id'))
  const cid = Number(c.req.param('cid'))
  const body = await c.req.json().catch(() => ({}))
  const [ch] = await db.select().from(schema.remakeCharacters).where(eq(schema.remakeCharacters.id, cid))
  if (!ch || ch.projectId !== id) return notFound(c, '角色不存在')

  const lookId = typeof body?.look_id === 'string' && body.look_id.trim() ? body.look_id.trim() : ''
  let imgPath = ch.baseImagePath || ''
  let label = ch.name
  let castAssetId = ch.castAssetId ?? null
  if (lookId) {
    const lk = parseJsonSafe<RemakeLookAsset[]>(ch.lookSheetsJson, []).find(l => l.lookId === lookId)
    if (!lk) return notFound(c, '造型不存在')
    imgPath = lk.imagePath || ''
    label = `${ch.name}_${lk.label}`
    castAssetId = null
  }
  if (!imgPath) return badRequest(c, '当前角色/造型暂无定妆照，请先选角或生成定妆照')
  try {
    const arkAsset = await uploadLocalImageToArk({
      localImagePath: imgPath,
      name: label,
      castAssetId,
      replaceExisting: Boolean(body?.replace_existing),
    })
    return created(c, { ark_asset: arkAsset, character: formatCharacter(ch) })
  } catch (err: any) {
    return badRequest(c, err?.message || '上传至火山方舟素材库失败')
  }
})

app.post('/:id/characters/:cid/ark-sync', async (c) => {
  const id = Number(c.req.param('id'))
  const cid = Number(c.req.param('cid'))
  const body = await c.req.json().catch(() => ({}))
  const [ch] = await db.select().from(schema.remakeCharacters).where(eq(schema.remakeCharacters.id, cid))
  if (!ch || ch.projectId !== id) return notFound(c, '角色不存在')

  const lookId = typeof body?.look_id === 'string' && body.look_id.trim() ? body.look_id.trim() : ''
  const imgPath = lookId
    ? (parseJsonSafe<RemakeLookAsset[]>(ch.lookSheetsJson, []).find(l => l.lookId === lookId)?.imagePath || '')
    : (ch.baseImagePath || '')
  const existing = getArkAssetByLocalImage(imgPath)
  if (!existing) return badRequest(c, '当前角色/造型尚未上传至火山方舟')
  try {
    const synced = await syncArkAssetStatus(existing.ark_asset_id)
    return success(c, { ark_asset: synced, character: formatCharacter(ch) })
  } catch (err: any) {
    return badRequest(c, err?.message || '同步字节素材状态失败')
  }
})

app.delete('/:id/characters/:cid/ark-asset', async (c) => {
  const id = Number(c.req.param('id'))
  const cid = Number(c.req.param('cid'))
  const lookId = (c.req.query('look_id') || '').trim()
  const [ch] = await db.select().from(schema.remakeCharacters).where(eq(schema.remakeCharacters.id, cid))
  if (!ch || ch.projectId !== id) return notFound(c, '角色不存在')

  const imgPath = lookId
    ? (parseJsonSafe<RemakeLookAsset[]>(ch.lookSheetsJson, []).find(l => l.lookId === lookId)?.imagePath || '')
    : (ch.baseImagePath || '')
  const existing = getArkAssetByLocalImage(imgPath)
  if (!existing) return success(c, { deleted: true, character: formatCharacter(ch) })
  try {
    const res = await deleteArkAssetAndFreeQuota(existing.ark_asset_id)
    return success(c, { ...res, character: formatCharacter(ch) })
  } catch (err: any) {
    return badRequest(c, err?.message || '删除字节云端资产失败')
  }
})

app.patch('/:id/scenes/:sid', async (c) => {
  const id = Number(c.req.param('id'))
  const sid = Number(c.req.param('sid'))
  const [sc] = await db.select().from(schema.remakeScenes).where(eq(schema.remakeScenes.id, sid))
  if (!sc || sc.projectId !== id) return notFound(c, '场景不存在')
  const body = await c.req.json().catch(() => ({}))
  const updates: Partial<typeof schema.remakeScenes.$inferInsert> = { updatedAt: now() }
  if (typeof body.name === 'string' && body.name.trim()) updates.name = body.name.trim()
  if (typeof body.lighting_mood === 'string') updates.lightingMood = body.lighting_mood.trim()
  if (typeof body.en_prompt === 'string') updates.enPrompt = body.en_prompt.trim()
  const [updated] = await db.update(schema.remakeScenes).set(updates).where(eq(schema.remakeScenes.id, sid)).returning()
  await recompileAllProjectSegments(id)
  return success(c, formatScene(updated))
})

app.post('/:id/scenes/:sid/master', async (c) => {
  const id = Number(c.req.param('id'))
  const sid = Number(c.req.param('sid'))
  const [sc] = await db.select().from(schema.remakeScenes).where(eq(schema.remakeScenes.id, sid))
  if (!sc || sc.projectId !== id) return notFound(c, '场景不存在')

  const ct = String(c.req.header('content-type') || '').toLowerCase()
  if (ct.includes('multipart/form-data')) {
    const form = await c.req.parseBody()
    const f = form['file']
    if (!f || !(f instanceof File)) return badRequest(c, '请上传场景母版图')
    const imgRel = await saveImageUpload(f, id, 'scenes', `scene_${sid}_custom`)
    const [updated] = await db.update(schema.remakeScenes)
      .set({ masterImagePath: imgRel, updatedAt: now() })
      .where(eq(schema.remakeScenes.id, sid))
      .returning()
    await recompileAllProjectSegments(id)
    return success(c, formatScene(updated))
  }

  const body = await c.req.json().catch(() => ({}))
  if (Number(body.cast_asset_id) > 0) {
    const [asset] = await db.select().from(schema.castAssets).where(eq(schema.castAssets.id, Number(body.cast_asset_id)))
    if (!asset) return badRequest(c, '所选资产库场景图不存在')
    const [updated] = await db.update(schema.remakeScenes)
      .set({ masterImagePath: asset.imagePath, updatedAt: now() })
      .where(eq(schema.remakeScenes.id, sid))
      .returning()
    await recompileAllProjectSegments(id)
    return success(c, formatScene(updated))
  }

  try {
    await generateRemakeSceneMaster({ projectId: id, sceneId: sid })
    const [updated] = await db.select().from(schema.remakeScenes).where(eq(schema.remakeScenes.id, sid))
    await recompileAllProjectSegments(id)
    return success(c, formatScene(updated))
  } catch (err: any) {
    return badRequest(c, err?.message || '场景母版生成失败')
  }
})

app.post('/:id/props', async (c) => {
  const id = Number(c.req.param('id'))
  const body = await c.req.json().catch(() => ({}))
  const name = String(body.name || '').trim()
  if (!name) return badRequest(c, '请输入道具名称')
  const propKey = slugifyAssetKey(String(body.prop_key || name), 'prop')
  const ts = now()
  const [pr] = await db.insert(schema.remakeProps).values({
    projectId: id,
    propKey,
    name,
    category: ['prop', 'vehicle', 'creature', 'injury_state'].includes(String(body.category || '')) ? String(body.category) : 'prop',
    description: String(body.description || '').trim(),
    stateNotes: String(body.state_notes || '').trim(),
    firstEpisodeNo: Number(body.first_episode_no || 1),
    createdAt: ts,
    updatedAt: ts,
  }).returning()
  return created(c, formatProp(pr))
})

app.patch('/:id/props/:pid', async (c) => {
  const id = Number(c.req.param('id'))
  const pid = Number(c.req.param('pid'))
  const [pr] = await db.select().from(schema.remakeProps).where(eq(schema.remakeProps.id, pid))
  if (!pr || pr.projectId !== id) return notFound(c, '道具不存在')
  const body = await c.req.json().catch(() => ({}))
  const updates: Partial<typeof schema.remakeProps.$inferInsert> = { updatedAt: now() }
  if (typeof body.name === 'string' && body.name.trim()) updates.name = body.name.trim()
  if (typeof body.description === 'string') updates.description = body.description.trim()
  if (typeof body.state_notes === 'string') updates.stateNotes = body.state_notes.trim()
  if (['prop', 'vehicle', 'creature', 'injury_state'].includes(String(body.category || ''))) updates.category = String(body.category)
  const [updated] = await db.update(schema.remakeProps).set(updates).where(eq(schema.remakeProps.id, pid)).returning()
  await recompileAllProjectSegments(id)
  return success(c, formatProp(updated))
})

app.post('/:id/props/:pid/master', async (c) => {
  const id = Number(c.req.param('id'))
  const pid = Number(c.req.param('pid'))
  const [pr] = await db.select().from(schema.remakeProps).where(eq(schema.remakeProps.id, pid))
  if (!pr || pr.projectId !== id) return notFound(c, '道具不存在')

  const ct = String(c.req.header('content-type') || '').toLowerCase()
  if (ct.includes('multipart/form-data')) {
    const form = await c.req.parseBody()
    const f = form['file']
    if (!f || !(f instanceof File)) return badRequest(c, '请上传道具参考图')
    const imgRel = await saveImageUpload(f, id, 'props', `prop_${pid}_custom`)
    const [updated] = await db.update(schema.remakeProps)
      .set({ masterImagePath: imgRel, updatedAt: now() })
      .where(eq(schema.remakeProps.id, pid))
      .returning()
    await recompileAllProjectSegments(id)
    return success(c, formatProp(updated))
  }

  const body = await c.req.json().catch(() => ({}))
  if (Number(body.cast_asset_id) > 0) {
    const [asset] = await db.select().from(schema.castAssets).where(eq(schema.castAssets.id, Number(body.cast_asset_id)))
    if (!asset) return badRequest(c, '所选资产库道具图不存在')
    const [updated] = await db.update(schema.remakeProps)
      .set({ masterImagePath: asset.imagePath, updatedAt: now() })
      .where(eq(schema.remakeProps.id, pid))
      .returning()
    await recompileAllProjectSegments(id)
    return success(c, formatProp(updated))
  }

  try {
    await generateRemakePropMaster({ projectId: id, propId: pid })
    const [updated] = await db.select().from(schema.remakeProps).where(eq(schema.remakeProps.id, pid))
    await recompileAllProjectSegments(id)
    return success(c, formatProp(updated))
  } catch (err: any) {
    return badRequest(c, err?.message || '道具参考图生成失败')
  }
})

app.delete('/:id/props/:pid', async (c) => {
  const id = Number(c.req.param('id'))
  const pid = Number(c.req.param('pid'))
  const [pr] = await db.select().from(schema.remakeProps).where(eq(schema.remakeProps.id, pid))
  if (!pr || pr.projectId !== id) return notFound(c, '道具不存在')
  await db.delete(schema.remakeProps).where(eq(schema.remakeProps.id, pid))
  await recompileAllProjectSegments(id)
  return success(c, { deleted: true, id: pid })
})

// ─── 4. 分段微调、视频编辑批量生成、单段重抽与双质检 ───

app.patch('/:id/segments/:sid', async (c) => {
  const id = Number(c.req.param('id'))
  const sid = Number(c.req.param('sid'))
  const [seg] = await db.select().from(schema.remakeSegments).where(eq(schema.remakeSegments.id, sid))
  if (!seg || seg.projectId !== id) return notFound(c, '分段不存在')
  const body = await c.req.json().catch(() => ({}))

  const prevInputs = parseJsonSafe<RemakeCompiledInputsPayload | null>(seg.compiledInputsJson, null)
  const prevRefMode: RemakeReferenceMode = prevInputs?.referenceMode || 'edit'
  const nextRefMode: RemakeReferenceMode | undefined =
    body.reference_mode === 'edit' || body.reference_mode === 'reference'
      ? body.reference_mode
      : undefined
  const nextAudioMode = ['native_spoken', 'external_dub_os'].includes(String(body.audio_mode || ''))
    ? String(body.audio_mode)
    : undefined

  const modeSwitched =
    Boolean(nextAudioMode && nextAudioMode !== seg.audioMode)
    || Boolean(nextRefMode && nextRefMode !== prevRefMode)

  const updates: Partial<typeof schema.remakeSegments.$inferInsert> = { updatedAt: now() }
  if (typeof body.prompt_override === 'string') {
    updates.promptOverride = modeSwitched && body.keep_prompt_override !== true ? '' : body.prompt_override
  } else if (modeSwitched && body.keep_prompt_override !== true) {
    updates.promptOverride = ''
  }
  if (nextAudioMode) updates.audioMode = nextAudioMode
  if (body.primary_scene_id !== undefined) updates.primarySceneId = body.primary_scene_id ? Number(body.primary_scene_id) : null
  if (body.secondary_scene_id !== undefined) updates.secondarySceneId = body.secondary_scene_id ? Number(body.secondary_scene_id) : null
  if (Array.isArray(body.active_characters)) updates.activeCharactersJson = JSON.stringify(body.active_characters)
  if (Array.isArray(body.active_prop_ids)) updates.activePropIdsJson = JSON.stringify(body.active_prop_ids.map(Number).filter(Boolean))
  if (Array.isArray(body.dialogue_lines)) updates.dialogueLinesJson = JSON.stringify(body.dialogue_lines)

  await db.update(schema.remakeSegments).set(updates).where(eq(schema.remakeSegments.id, sid))
  await recompileRemakeSegmentPrompt(sid, undefined, nextRefMode, { persist: true })
  const [updated] = await db.select().from(schema.remakeSegments).where(eq(schema.remakeSegments.id, sid))
  return success(c, formatSegment(updated))
})

app.post('/:id/episodes/:eid/generate', async (c) => {
  const id = Number(c.req.param('id'))
  const eid = Number(c.req.param('eid'))
  const body = await c.req.json().catch(() => ({}))

  let segIds: number[] = Array.isArray(body.segment_ids) ? body.segment_ids.map(Number).filter(Boolean) : []
  if (!segIds.length) {
    const allSegs = await db.select({ id: schema.remakeSegments.id }).from(schema.remakeSegments)
      .where(eq(schema.remakeSegments.episodeId, eid))
      .orderBy(asc(schema.remakeSegments.segmentIndex))
    segIds = allSegs.map(s => s.id)
  }

  try {
    const res = await enqueueRemakeEpisodeBatch(id, eid, segIds, {
      videoModelOverride: typeof body.video_model === 'string' && body.video_model.trim() ? body.video_model.trim() : undefined,
      referenceModeOverride: (body.reference_mode === 'edit' || body.reference_mode === 'reference') ? body.reference_mode : undefined,
      concurrency: body.concurrency !== undefined ? Number(body.concurrency) : undefined,
    })
    return success(c, res)
  } catch (err: any) {
    return badRequest(c, err?.message || '批量提交复刻生成失败')
  }
})

app.post('/:id/episodes/:eid/stop-renders', async (c) => {
  const id = Number(c.req.param('id'))
  const eid = Number(c.req.param('eid'))
  const body = await c.req.json().catch(() => ({}))
  const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : '用户手动停止渲染任务'
  const res = await stopRemakeEpisodeRenders(id, eid, reason)
  return success(c, res)
})

app.post('/:id/segments/:sid/reroll', async (c) => {
  const id = Number(c.req.param('id'))
  const sid = Number(c.req.param('sid'))
  const [seg] = await db.select().from(schema.remakeSegments).where(eq(schema.remakeSegments.id, sid))
  if (!seg || seg.projectId !== id) return notFound(c, '分段不存在')
  const body = await c.req.json().catch(() => ({}))

  try {
    const queued = await enqueueRemakeSegmentTakes(id, seg.episodeId, [sid], {
      videoModelOverride: typeof body.video_model === 'string' && body.video_model.trim() ? body.video_model.trim() : undefined,
      referenceModeOverride: (body.reference_mode === 'edit' || body.reference_mode === 'reference') ? body.reference_mode as RemakeReferenceMode : undefined,
      promptOverride: typeof body.prompt_override === 'string' && body.prompt_override.trim() ? body.prompt_override.trim() : undefined,
      promptAppend: typeof body.prompt_append === 'string' && body.prompt_append.trim() ? body.prompt_append.trim() : undefined,
      retryHint: typeof body.retry_hint === 'string' && body.retry_hint.trim() ? body.retry_hint.trim() : undefined,
    })
    return success(c, { queued })
  } catch (err: any) {
    return badRequest(c, err?.message || '单段重抽失败')
  }
})

app.post('/takes/:tid/adopt', async (c) => {
  const tid = Number(c.req.param('tid'))
  const [tk] = await db.select().from(schema.remakeTakes).where(eq(schema.remakeTakes.id, tid))
  if (!tk) return notFound(c, '渲染版本不存在')
  if (tk.status !== 'completed') return badRequest(c, '仅已完成的渲染版本可采纳')
  await db.update(schema.remakeSegments)
    .set({ adoptedTakeId: tk.id, updatedAt: now() })
    .where(eq(schema.remakeSegments.id, tk.segmentId))
  return success(c, { adopted: true, take_id: tk.id, segment_id: tk.segmentId })
})

app.patch('/takes/:tid/audio-choice', async (c) => {
  const tid = Number(c.req.param('tid'))
  const [tk] = await db.select().from(schema.remakeTakes).where(eq(schema.remakeTakes.id, tid))
  if (!tk) return notFound(c, '渲染版本不存在')
  const body = await c.req.json().catch(() => ({}))
  const choice = body.audio_track_choice === 'native' ? 'native' : 'external_dub'
  const [updated] = await db.update(schema.remakeTakes)
    .set({ audioTrackChoice: choice, updatedAt: now() })
    .where(eq(schema.remakeTakes.id, tid))
    .returning()
  return success(c, formatTake(updated))
})

app.post('/takes/:tid/qa', async (c) => {
  const tid = Number(c.req.param('tid'))
  const [tk] = await db.select().from(schema.remakeTakes).where(eq(schema.remakeTakes.id, tid))
  if (!tk) return notFound(c, '渲染版本不存在')
  return success(c, {
    disabled: true,
    take_id: tid,
    message: '复刻工作室已关闭渲染双质检以节省 Token，请直接在工作台播放审片',
    errors: [],
  })
})

// ─── 5. 混合音轨合成导出 & 全套资产包 ZIP 下载 ───

app.post('/:id/episodes/:eid/export', async (c) => {
  const id = Number(c.req.param('id'))
  const eid = Number(c.req.param('eid'))
  const body = await c.req.json().catch(() => ({}))
  try {
    const res = await exportRemakeEpisode(id, eid, {
      burnSubtitles: typeof body.burn_subtitles === 'boolean' ? body.burn_subtitles : undefined,
    })
    return success(c, res)
  } catch (err: any) {
    return badRequest(c, err?.message || '整集导出失败')
  }
})

app.get('/:id/episodes/:eid/bundle.zip', async (c) => {
  const id = Number(c.req.param('id'))
  const eid = Number(c.req.param('eid'))
  const [ep] = await db.select().from(schema.remakeEpisodes).where(eq(schema.remakeEpisodes.id, eid))
  if (!ep || ep.projectId !== id) return notFound(c, '剧集不存在')

  const exportDir = path.join(STORAGE_ROOT, 'remake', String(id), `ep_${eid}`, 'export')
  if (!fs.existsSync(exportDir)) return badRequest(c, '请先执行整集导出后再下载资产包')

  const entries: ZipEntryInput[] = []
  const addFileIfExists = async (absPath: string, zipName: string) => {
    if (fs.existsSync(absPath)) {
      entries.push({ name: zipName, data: await fsp.readFile(absPath) })
    }
  }

  if (ep.exportPath) await addFileIfExists(toAbsPath(ep.exportPath), `ep${String(ep.episodeNo).padStart(2, '0')}_remake.mp4`)
  if (ep.exportSrtPath) await addFileIfExists(toAbsPath(ep.exportSrtPath), `ep${String(ep.episodeNo).padStart(2, '0')}_remake.srt`)

  const pad = String(ep.episodeNo).padStart(2, '0')
  await addFileIfExists(path.join(exportDir, `ep${pad}_prompts.md`), `ep${pad}_prompts.md`)
  await addFileIfExists(path.join(exportDir, `ep${pad}_manifest.json`), `ep${pad}_manifest.json`)

  const clipsDir = path.join(exportDir, 'segments')
  if (fs.existsSync(clipsDir)) {
    const files = (await fsp.readdir(clipsDir)).filter(f => f.endsWith('.mp4')).sort()
    for (const f of files) {
      await addFileIfExists(path.join(clipsDir, f), `segments/${f}`)
    }
  }

  if (!entries.length) return badRequest(c, '导出目录为空')
  const zipBuf = createZipArchiveBuffer(entries)
  c.header('Content-Type', 'application/zip')
  c.header('Content-Disposition', `attachment; filename="remake_ep${pad}_bundle.zip"`)
  return c.body(new Uint8Array(zipBuf))
})

export default app
