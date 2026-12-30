/**
 * Drizzle schema - SQLite column mappings.
 * 自 MySQL 迁移：varchar(x)→text（SQLite 不校验长度）、int→integer、
 * boolean→integer boolean mode、时间戳仍为 text 存 ISO 字符串，表/列名不变。
 */
import { sqliteTable, text, integer, real, primaryKey } from 'drizzle-orm/sqlite-core'

export const dramas = sqliteTable('dramas', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  title: text('title').notNull(),
  description: text('description'),
  genre: text('genre'),
  style: text('style').default('3d'),
  aspectRatio: text('aspect_ratio').default('16:9'),
  language: text('language'),
  totalEpisodes: integer('total_episodes').default(1),
  totalDuration: integer('total_duration').default(0),
  status: text('status').notNull().default('draft'),
  thumbnail: text('thumbnail'),
  tags: text('tags'),
  metadata: text('metadata'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
  deletedAt: text('deleted_at'),
})

export const episodes = sqliteTable('episodes', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  dramaId: integer('drama_id').notNull(),
  episodeNumber: integer('episode_number').notNull(),
  title: text('title').notNull(),
  content: text('content'),
  scriptContent: text('script_content'),
  description: text('description'),
  duration: integer('duration').default(0),
  status: text('status').default('draft'),
  videoUrl: text('video_url'),
  thumbnail: text('thumbnail'),
  imageConfigId: integer('image_config_id'),
  videoConfigId: integer('video_config_id'),
  resolution: text('resolution').default('720p'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
  deletedAt: text('deleted_at'),
})

export const characters = sqliteTable('characters', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  dramaId: integer('drama_id').notNull(),
  name: text('name').notNull(),
  role: text('role'),
  description: text('description'),
  appearance: text('appearance'),
  styling: text('styling'),
  finalPrompt: text('final_prompt'),
  personality: text('personality'),
  imageUrl: text('image_url'),
  voiceAudioUrl: text('voice_audio_url'),
  voiceAudioName: text('voice_audio_name'),
  voiceLibraryId: integer('voice_library_id'),
  referenceImages: text('reference_images'),
  seedValue: text('seed_value'),
  sortOrder: integer('sort_order'),
  localPath: text('local_path'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
  deletedAt: text('deleted_at'),
})

export const characterStylings = sqliteTable('character_stylings', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  dramaId: integer('drama_id').notNull(),
  characterId: integer('character_id').notNull(),
  name: text('name').notNull(),
  styling: text('styling'),
  finalPrompt: text('final_prompt'),
  imageUrl: text('image_url'),
  localPath: text('local_path'),
  sortOrder: integer('sort_order').default(0),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
  deletedAt: text('deleted_at'),
})

// Episode-Character many-to-many
export const episodeCharacters = sqliteTable('episode_characters', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  episodeId: integer('episode_id').notNull(),
  characterId: integer('character_id').notNull(),
  createdAt: text('created_at').notNull(),
})

// Episode-Scene many-to-many
export const episodeScenes = sqliteTable('episode_scenes', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  episodeId: integer('episode_id').notNull(),
  sceneId: integer('scene_id').notNull(),
  createdAt: text('created_at').notNull(),
})

// Episode-Prop many-to-many
export const episodeProps = sqliteTable('episode_props', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  episodeId: integer('episode_id').notNull(),
  propId: integer('prop_id').notNull(),
  createdAt: text('created_at').notNull(),
})

export const scenes = sqliteTable('scenes', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  dramaId: integer('drama_id').notNull(),
  episodeId: integer('episode_id'),
  location: text('location').notNull(),
  time: text('time').notNull(),
  prompt: text('prompt').notNull(),
  lighting: text('lighting'),
  finalPrompt: text('final_prompt'),
  storyboardCount: integer('storyboard_count').default(1),
  imageUrl: text('image_url'),
  status: text('status').default('pending'),
  localPath: text('local_path'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
  deletedAt: text('deleted_at'),
})

export const storyboards = sqliteTable('storyboards', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  episodeId: integer('episode_id').notNull(),
  sceneId: integer('scene_id'),
  storyboardNumber: integer('storyboard_number').notNull(),
  title: text('title'),
  location: text('location'),
  time: text('time'),
  shotType: text('shot_type'),
  angle: text('angle'),
  movement: text('movement'),
  result: text('result'),
  atmosphere: text('atmosphere'),
  imagePrompt: text('image_prompt'),
  blockingPrompt: text('blocking_prompt'),
  videoPrompt: text('video_prompt'),
  bgmPrompt: text('bgm_prompt'),
  soundEffect: text('sound_effect'),
  description: text('description'),
  duration: integer('duration').default(0),
  composedImage: text('composed_image'),
  blockingImage: text('blocking_image'),
  stagingJson: text('staging_json'),
  clayVideoUrl: text('clay_video_url'),
  claySceneJson: text('clay_scene_json'),
  firstFrameImage: text('first_frame_image'),
  lastFrameImage: text('last_frame_image'),
  referenceImages: text('reference_images'),
  videoUrl: text('video_url'),
  subtitleUrl: text('subtitle_url'),
  composedVideoUrl: text('composed_video_url'),
  status: text('status').default('pending'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
  deletedAt: text('deleted_at'),
})

export const storyboardCharacters = sqliteTable('storyboard_characters', {
  storyboardId: integer('storyboard_id').notNull(),
  characterId: integer('character_id').notNull(),
  stylingId: integer('styling_id'),
}, (table) => [
  primaryKey({ columns: [table.storyboardId, table.characterId] }),
])

export const storyboardProps = sqliteTable('storyboard_props', {
  storyboardId: integer('storyboard_id').notNull(),
  propId: integer('prop_id').notNull(),
}, (table) => [
  primaryKey({ columns: [table.storyboardId, table.propId] }),
])

export const aiServiceConfigs = sqliteTable('ai_service_configs', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  serviceType: text('service_type').notNull(),
  provider: text('provider'),
  name: text('name').notNull(),
  baseUrl: text('base_url').notNull(),
  apiKey: text('api_key').notNull(),
  model: text('model'),
  endpoint: text('endpoint'),
  queryEndpoint: text('query_endpoint'),
  priority: integer('priority').default(0),
  isDefault: integer('is_default', { mode: 'boolean' }).default(false),
  isActive: integer('is_active', { mode: 'boolean' }).default(true),
  settings: text('settings'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
  // 注意: 此表无 deleted_at
})

export const aiServiceProviders = sqliteTable('ai_service_providers', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  name: text('name').notNull(),
  displayName: text('display_name'),
  serviceType: text('service_type').notNull(),
  provider: text('provider').notNull(),
  defaultUrl: text('default_url'),
  presetModels: text('preset_models'),
  description: text('description'),
  isActive: integer('is_active', { mode: 'boolean' }).default(true),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
})

export const stylePresets = sqliteTable('style_presets', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  name: text('name').notNull(),
  value: text('value').notNull(),
  prompt: text('prompt').notNull(),
  description: text('description'),
  sortOrder: integer('sort_order').default(0),
  isActive: integer('is_active', { mode: 'boolean' }).default(true),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
  // 注意: 此表无 deleted_at（硬删除），value 列有唯一索引（见 sqlite-schema.ts DDL）
})

// 统一生成任务表：图片/视频生成共用，type 区分，生成参数存 params(JSON)
export const sysTask = sqliteTable('sys_task', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  configId: integer('config_id'),
  configBaseUrl: text('config_base_url'),
  stage: text('stage'),
  errorCode: text('error_code'),
  type: text('type').notNull(), // image | video
  storyboardId: integer('storyboard_id'),
  dramaId: integer('drama_id'),
  sceneId: integer('scene_id'),
  characterId: integer('character_id'),
  stylingId: integer('styling_id'),
  propId: integer('prop_id'),
  provider: text('provider'),
  prompt: text('prompt'),
  model: text('model'),
  // image: {size, frameType, referenceImages[]}
  // video: {referenceMode, firstFrameUrl, lastFrameUrl, referenceImageUrls[], referenceVideoUrls[], referenceAudioUrls[], referenceFileUrl, referenceLinkUrl, generateAudio, duration, aspectRatio, resolution, seed, promptExtend, watermark}
  params: text('params'),
  taskId: text('task_id'),
  resultUrl: text('result_url'),
  localPath: text('local_path'),
  costInfo: text('cost_info'),
  status: text('status').default('processing'),
  errorMsg: text('error_msg'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
  completedAt: text('completed_at'),
})

export const videoMerges = sqliteTable('video_merges', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  episodeId: integer('episode_id'),
  dramaId: integer('drama_id'),
  title: text('title'),
  provider: text('provider'),
  model: text('model'),
  status: text('status').default('pending'),
  scenes: text('scenes'), // JSON
  timelineJson: text('timeline_json'), // JSON snapshot of EpisodeTimelineSpec
  mergedUrl: text('merged_url'),
  duration: integer('duration'),
  taskId: text('task_id'),
  errorMsg: text('error_msg'),
  createdAt: text('created_at').notNull(),
  completedAt: text('completed_at'),
  deletedAt: text('deleted_at'),
})

export const props = sqliteTable('props', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  dramaId: integer('drama_id').notNull(),
  name: text('name').notNull(),
  type: text('type'),
  description: text('description'),
  prompt: text('prompt'),
  finalPrompt: text('final_prompt'),
  imageUrl: text('image_url'),
  referenceImages: text('reference_images'),
  localPath: text('local_path'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
  deletedAt: text('deleted_at'),
})

export const assets = sqliteTable('assets', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  dramaId: integer('drama_id'),
  episodeId: integer('episode_id'),
  storyboardId: integer('storyboard_id'),
  storyboardNum: integer('storyboard_num'),
  name: text('name'),
  description: text('description'),
  type: text('type'),
  category: text('category'),
  url: text('url'),
  thumbnailUrl: text('thumbnail_url'),
  localPath: text('local_path'),
  fileSize: integer('file_size'),
  mimeType: text('mime_type'),
  width: integer('width'),
  height: integer('height'),
  duration: integer('duration'),
  format: text('format'),
  imageGenId: integer('image_gen_id'),
  videoGenId: integer('video_gen_id'),
  isFavorite: integer('is_favorite', { mode: 'boolean' }).default(false),
  viewCount: integer('view_count').default(0),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
  deletedAt: text('deleted_at'),
})

export const appSettings = sqliteTable('app_settings', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
  updatedAt: text('updated_at').notNull(),
})

export const episodeSnapshots = sqliteTable('episode_snapshots', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  dramaId: integer('drama_id').notNull(),
  episodeId: integer('episode_id').notNull(),
  snapshotType: text('snapshot_type').notNull(), // 'script' | 'storyboards'
  label: text('label'),
  payload: text('payload').notNull(),
  createdAt: text('created_at').notNull(),
})

export const episodeTimelines = sqliteTable('episode_timelines', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  episodeId: integer('episode_id').notNull(),
  dramaId: integer('drama_id').notNull(),
  timelineJson: text('timeline_json').notNull(),
  qaReportJson: text('qa_report_json'),
  subtitlePreset: text('subtitle_preset').default('comic_cinema'),
  burnSubtitles: integer('burn_subtitles', { mode: 'boolean' }).default(true),
  enableDucking: integer('enable_ducking', { mode: 'boolean' }).default(true),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
})

export const bgmTracks = sqliteTable('bgm_tracks', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  title: text('title').notNull(),
  mood: text('mood').notNull(),
  tags: text('tags'),
  bpm: integer('bpm').default(90),
  durationSec: real('duration_sec').default(36),
  audioUrl: text('audio_url').notNull(),
  source: text('source').notNull().default('builtin'), // 'builtin' | 'curated' | 'upload' | 'ai_generated'
  prompt: text('prompt'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
})

export const sfxTracks = sqliteTable('sfx_tracks', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  title: text('title').notNull(),
  category: text('category').notNull(), // 'action_impact' | 'foley_life' | 'digital_office' | 'weather_env' | 'human_crowd' | 'cinematic_transition'
  tags: text('tags'),
  durationSec: real('duration_sec').default(2.0),
  audioUrl: text('audio_url').notNull(),
  source: text('source').notNull().default('curated'), // 'curated' | 'upload'
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
})

export const voiceTracks = sqliteTable('voice_tracks', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  title: text('title').notNull(),
  gender: text('gender').notNull().default('neutral'), // 'male' | 'female' | 'child' | 'elder' | 'neutral'
  language: text('language').notNull().default('zh'), // 'zh' | 'en' | 'multi'
  tags: text('tags'),
  sampleText: text('sample_text'),
  durationSec: real('duration_sec').default(3.8),
  audioUrl: text('audio_url').notNull(),
  source: text('source').notNull().default('curated'), // 'curated' | 'upload' | 'ai_designed'
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
})

export const assistantSessions = sqliteTable('assistant_sessions', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  title: text('title').notNull().default('新对话'),
  dramaId: integer('drama_id'),
  episodeId: integer('episode_id'),
  mode: text('mode').notNull().default('advisor'), // 'advisor' | 'co_producer' | 'autopilot'
  status: text('status').notNull().default('idle'), // 'idle' | 'running' | 'awaiting_confirmation' | 'error'
  pendingCheckpointJson: text('pending_checkpoint_json'),
  activeRunJson: text('active_run_json'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
})

export const assistantMessages = sqliteTable('assistant_messages', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  sessionId: integer('session_id').notNull(),
  role: text('role').notNull(), // 'user' | 'assistant' | 'system'
  content: text('content').notNull(),
  mode: text('mode'),
  pageContextJson: text('page_context_json'),
  cardsJson: text('cards_json'),
  toolCallsJson: text('tool_calls_json'),
  reasoningText: text('reasoning_text'),
  costJson: text('cost_json'),
  createdAt: text('created_at').notNull(),
})

// 替换工作室（Replace Studio）独立模块表
export const replaceProjects = sqliteTable('replace_projects', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  title: text('title').notNull(),
  projectType: text('project_type').notNull().default('visual_replace'), // 'visual_replace' | 'video_translate'
  sourcePath: text('source_path'),
  sourceAudioPath: text('source_audio_path'),
  posterPath: text('poster_path'),
  durationSec: real('duration_sec'),
  fps: real('fps'),
  width: integer('width'),
  height: integer('height'),
  aspectRatio: text('aspect_ratio'),
  hasAudio: integer('has_audio', { mode: 'boolean' }).default(false),
  settingsJson: text('settings_json'),
  jobJson: text('job_json'),
  exportPath: text('export_path'),
  exportZipPath: text('export_zip_path'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
})

export const replaceEpisodes = sqliteTable('replace_episodes', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  projectId: integer('project_id').notNull(),
  episodeNo: integer('episode_no').notNull().default(1),
  title: text('title').notNull(),
  sourcePath: text('source_path'),
  sourceAudioPath: text('source_audio_path'),
  posterPath: text('poster_path'),
  durationSec: real('duration_sec'),
  fps: real('fps'),
  width: integer('width'),
  height: integer('height'),
  aspectRatio: text('aspect_ratio'),
  hasAudio: integer('has_audio', { mode: 'boolean' }).default(false),
  exportPath: text('export_path'),
  exportZipPath: text('export_zip_path'),
  subtitleEraseJson: text('subtitle_erase_json'),
  glossaryJson: text('glossary_json'),
  audioContextJson: text('audio_context_json'),
  dubbedAudioPath: text('dubbed_audio_path'),
  dryVocalPath: text('dry_vocal_path'),
  bgmAudioPath: text('bgm_audio_path'),
  dubCuesJson: text('dub_cues_json'),
  episodeGenreAndTone: text('episode_genre_and_tone'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
})

export const replaceSegments = sqliteTable('replace_segments', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  projectId: integer('project_id').notNull(),
  episodeId: integer('episode_id'),
  idx: integer('idx').notNull(),
  startSec: real('start_sec').notNull(),
  endSec: real('end_sec').notNull(),
  clipPath: text('clip_path'),
  keyframePath: text('keyframe_path'),
  sceneId: integer('scene_id'),
  sceneOverrideMode: text('scene_override_mode').default('inherit'), // 'inherit' | 'keep_original' | 'custom'
  subShotsJson: text('sub_shots_json'),
  bindingsJson: text('bindings_json'),
  itemBindingsJson: text('item_bindings_json'),
  directorPlanJson: text('director_plan_json'),
  openingAnchorPath: text('opening_anchor_path'),
  openingAnchorTaskId: integer('opening_anchor_task_id'),
  compiledPromptOverride: text('compiled_prompt_override'),
  sceneGroupsJson: text('scene_groups_json'),
  promptExtra: text('prompt_extra'),
  skipKeyframe: integer('skip_keyframe', { mode: 'boolean' }).default(false),
  adoptedKeyframeTakeId: integer('adopted_keyframe_take_id'),
  adoptedVideoTakeId: integer('adopted_video_take_id'),
  selected: integer('selected', { mode: 'boolean' }).default(true),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
})

export const replaceCharacters = sqliteTable('replace_characters', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  projectId: integer('project_id').notNull(),
  name: text('name').notNull(),
  thumbPath: text('thumb_path'),
  originalAppearance: text('original_appearance'),
  defaultOrientation: text('default_orientation').default('front'),
  appearancesJson: text('appearances_json'),
  replaceEnabled: integer('replace_enabled', { mode: 'boolean' }).default(true),
  replaceMode: text('replace_mode').default('replace_actor'), // 'replace_actor' | 'wardrobe_only' | 'keep'
  targetImagePath: text('target_image_path'),
  targetDescription: text('target_description'),
  targetOrigin: text('target_origin'), // 'upload' | 'generated' | 'library' | 'cast_asset'
  libraryCharacterId: integer('library_character_id'),
  castAssetId: integer('cast_asset_id'),
  gender: text('gender').default('unknown'), // 'male' | 'female' | 'unknown'
  speakerLabel: text('speaker_label'),
  voiceAudioPath: text('voice_audio_path'),
  lookSheetsJson: text('look_sheets_json'),
  targetTaskId: integer('target_task_id'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
})

export const replaceScenes = sqliteTable('replace_scenes', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  projectId: integer('project_id').notNull(),
  name: text('name').notNull(),
  thumbPath: text('thumb_path'),
  sourceWideFramePath: text('source_wide_frame_path'),
  originalDescription: text('original_description'),
  replaceEnabled: integer('replace_enabled', { mode: 'boolean' }).default(true),
  targetImagePath: text('target_image_path'),
  targetDescription: text('target_description'),
  targetOrigin: text('target_origin'), // 'upload' | 'generated' | 'library'
  librarySceneId: integer('library_scene_id'),
  targetTaskId: integer('target_task_id'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
})

export const replaceItems = sqliteTable('replace_items', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  projectId: integer('project_id').notNull(),
  itemType: text('item_type').notNull().default('prop'), // 'wardrobe' | 'prop'
  name: text('name').notNull(),
  thumbPath: text('thumb_path'),
  originalDescription: text('original_description'),
  boundCharacterId: integer('bound_character_id'),
  appearancesJson: text('appearances_json'),
  replaceEnabled: integer('replace_enabled', { mode: 'boolean' }).default(true),
  targetImagePath: text('target_image_path'),
  targetDescription: text('target_description'),
  targetOrigin: text('target_origin'), // 'upload' | 'generated' | 'library'
  libraryItemId: integer('library_item_id'),
  targetTaskId: integer('target_task_id'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
})

export const replaceTakes = sqliteTable('replace_takes', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  projectId: integer('project_id').notNull(),
  episodeId: integer('episode_id'),
  segmentId: integer('segment_id').notNull(),
  kind: text('kind').notNull(), // 'keyframe' | 'video'
  sysTaskId: integer('sys_task_id'),
  status: text('status').notNull().default('queued'), // 'queued' | 'processing' | 'completed' | 'failed' | 'mismatch'
  prompt: text('prompt'),
  rawPath: text('raw_path'),
  normalizedPath: text('normalized_path'),
  actualDurationSec: real('actual_duration_sec'),
  durationFix: text('duration_fix'), // 'trim' | 'stretch' | 'mismatch'
  costJson: text('cost_json'),
  qaJson: text('qa_json'),
  errorMsg: text('error_msg'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
})

export const replaceDubs = sqliteTable('replace_dubs', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  projectId: integer('project_id').notNull(),
  episodeId: integer('episode_id').notNull(),
  targetLanguage: text('target_language').notNull(),
  languageLabel: text('language_label').notNull(),
  status: text('status').notNull().default('pending'), // 'pending' | 'running' | 'completed' | 'failed'
  dialogueEnhancement: text('dialogue_enhancement').default('medium'), // 'off' | 'low' | 'medium' | 'high'
  glossariesJson: text('glossaries_json'),
  cuesJson: text('cues_json'),
  subtitleMode: text('subtitle_mode').notNull().default('target_only'), // 'target_only' | 'bilingual' | 'off'
  subtitlePreset: text('subtitle_preset').notNull().default('comic_cinema'), // 'comic_cinema' | 'drama_karaoke' | 'clean_minimal'
  subtitleScale: real('subtitle_scale').notNull().default(0.85),
  marginVPct: real('margin_v_pct').default(15.5),
  dubbedAudioPath: text('dubbed_audio_path'),
  seedVideoPath: text('seed_video_path'),
  dubbedVideoPath: text('dubbed_video_path'),
  sourceSrtPath: text('source_srt_path'),
  targetSrtPath: text('target_srt_path'),
  assPath: text('ass_path'),
  upstreamTaskId: text('upstream_task_id'),
  durationMs: integer('duration_ms'),
  errorMsg: text('error_msg'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
})

// 独立人物资产库（演职员表 / 选角库，供视觉替换与原创短剧全局复用）
export const castAssets = sqliteTable('cast_assets', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  sourceKey: text('source_key').unique(),
  role: text('role').notNull().default('未分类'),
  name: text('name').notNull(),
  enName: text('en_name').default(''),
  series: text('series').default('通用'),
  ageRange: text('age_range').default('未知'),
  gender: text('gender').default('未知'),
  variantGroup: text('variant_group').default(''),
  variantLabel: text('variant_label').default(''),
  tagsJson: text('tags_json').default('[]'),
  appearance: text('appearance').default(''),
  outfit: text('outfit').default(''),
  notes: text('notes').default(''),
  favorite: integer('favorite', { mode: 'boolean' }).default(false),
  headshotPos: text('headshot_pos').default('79% 18%'),
  imagePath: text('image_path').notNull(),
  voiceAudioPath: text('voice_audio_path'),
  width: integer('width').default(0),
  height: integer('height').default(0),
  sizeBytes: integer('size_bytes').default(0),
  ext: text('ext').default('PNG'),
  sourceAbsPath: text('source_abs_path'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
})

export const castLineups = sqliteTable('cast_lineups', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  slug: text('slug').unique(),
  name: text('name').notNull(),
  description: text('description').default(''),
  assetIdsJson: text('asset_ids_json').notNull().default('[]'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
})

// 火山方舟私域素材库（Volcengine Ark Asset Library）远端资产映射与状态同步表
// 严格遵循：仅 status === 'Active' 的素材允许以 asset://<ark_asset_id> 参与 Seedance 推理
export const volcengineArkAssets = sqliteTable('volcengine_ark_assets', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  arkAssetId: text('ark_asset_id').notNull().unique(),
  arkGroupId: text('ark_group_id').notNull().default(''),
  arkGroupName: text('ark_group_name').default(''),
  groupType: text('group_type').notNull().default('AIGC'),
  assetType: text('asset_type').notNull().default('Image'), // 'Image' | 'Video' | 'Audio'
  name: text('name').default(''),
  status: text('status').notNull().default('Processing'), // 'Processing' | 'Active' | 'Failed' | 'Deleted'
  sourceUrl: text('source_url').default(''),
  remoteUrl: text('remote_url').default(''),
  errorCode: text('error_code').default(''),
  errorMessage: text('error_message').default(''),
  castAssetId: integer('cast_asset_id'),
  localImagePath: text('local_image_path').default(''),
  imageSha256: text('image_sha256').default(''),
  projectName: text('project_name').notNull().default('default'),
  remoteCreatedAt: text('remote_created_at').default(''),
  lastSyncedAt: text('last_synced_at').notNull(),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
})

// ─── 复刻工作室（视频编辑本土化翻拍 · 跨集服饰/场景/道具/音色资产圣经） ───

export const remakeProjects = sqliteTable('remake_projects', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  title: text('title').notNull(),
  targetLanguage: text('target_language').notNull().default('English'),
  targetLocale: text('target_locale').notNull().default('欧美写实电影质感短剧'),
  sceneStyle: text('scene_style').default(''),
  videoModel: text('video_model').notNull().default('happywan'),
  directorModel: text('director_model').notNull().default('seed-2-2-turbo-261215'), // 全模态拉片导演模型：seed-2-2-turbo-261215 | coze-2-2-turbo | qwen3.8-omni-flash | qwen3.5-omni-plus
  allowPrivacyFallback: integer('allow_privacy_fallback', { mode: 'boolean' }).notNull().default(false),
  audioStrategy: text('audio_strategy').notNull().default('native_all'), // 'native_all' | 'hybrid_native_spoken' | 'external_dub_all'
  glossaryText: text('glossary_text').default(''),
  directorMemoryJson: text('director_memory_json'), // 拉片导演对整部剧的持久跨集记忆（人物/造型/场景/道具/逐集衔接时间轴）
  settingsJson: text('settings_json'),
  jobJson: text('job_json'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
})

export const remakeEpisodes = sqliteTable('remake_episodes', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  projectId: integer('project_id').notNull(),
  episodeNo: integer('episode_no').notNull().default(1),
  title: text('title').notNull(),
  sourceVideoPath: text('source_video_path'),
  posterPath: text('poster_path'),
  durationSec: real('duration_sec'),
  width: integer('width'),
  height: integer('height'),
  fps: real('fps'),
  aspectRatio: text('aspect_ratio'),
  dubbedAudioPath: text('dubbed_audio_path'),
  dryVocalPath: text('dry_vocal_path'),
  bgmAudioPath: text('bgm_audio_path'),
  dubCuesJson: text('dub_cues_json'),
  episodeGenreAndTone: text('episode_genre_and_tone'),
  continuityLedgerJson: text('continuity_ledger_json'), // 跨集连续状态账本（伤痕/服装/损毁道具）
  continuityLinkJson: text('continuity_link_json'), // 本集与前序集的衔接判定（seamless_continuation / scene_cut_non_contiguous / flashback_or_mixed）
  directorModelUsed: text('director_model_used'), // 本集拉片实际使用的全模态导演模型
  lastFramePath: text('last_frame_path'), // 本集尾帧（供下一集首段连贯参照）
  exportPath: text('export_path'),
  exportSrtPath: text('export_srt_path'),
  status: text('status').notNull().default('draft'), // 'draft' | 'analyzed' | 'ready' | 'rendering' | 'exported'
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
})

export const remakeCharacters = sqliteTable('remake_characters', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  projectId: integer('project_id').notNull(),
  charKey: text('char_key').notNull(), // e.g. 'elena', 'pearl'
  name: text('name').notNull(),
  speakerLabel: text('speaker_label'),
  gender: text('gender').default('unknown'), // 'male' | 'female' | 'unknown'
  castAssetId: integer('cast_asset_id'), // 关联 /assets 独立演员库
  originalVisualLocator: text('original_visual_locator').default(''),
  sourceThumbPath: text('source_thumb_path'),
  baseImagePath: text('base_image_path'), // 演员资产库基础定妆照
  voiceSamplePath: text('voice_sample_path'), // 3-6s 纯净单人音色样音（跨集复用）
  lookSheetsJson: text('look_sheets_json').default('[]'), // 跨集多造型定妆照数组 [{ lookId, label, sceneTags, outfitDesc, sourceRefPath, imagePath, createdInEpisodeNo }]
  firstEpisodeNo: integer('first_episode_no').notNull().default(1),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
})

export const remakeScenes = sqliteTable('remake_scenes', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  projectId: integer('project_id').notNull(),
  sceneKey: text('scene_key').notNull(), // e.g. 'scene_ocean_underwater'
  name: text('name').notNull(),
  lightingMood: text('lighting_mood').default(''),
  sourceAnchorPath: text('source_anchor_path'), // 原片宽景锚点帧（跨集 VLM 匹配用）
  masterImagePath: text('master_image_path'), // 本土化欧美场景母版（跨集锁定复用）
  enPrompt: text('en_prompt').default(''),
  isCloseupOnly: integer('is_closeup_only', { mode: 'boolean' }).default(false),
  firstEpisodeNo: integer('first_episode_no').notNull().default(1),
  usedEpisodesJson: text('used_episodes_json').default('[]'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
})

export const remakeProps = sqliteTable('remake_props', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  projectId: integer('project_id').notNull(),
  propKey: text('prop_key').notNull(), // e.g. 'prop_surfboard'
  name: text('name').notNull(),
  category: text('category').notNull().default('prop'), // 'prop' | 'vehicle' | 'creature' | 'injury_state'
  description: text('description').default(''),
  sourceCropPath: text('source_crop_path'),
  masterImagePath: text('master_image_path'), // 白底标准道具参考图（跨集锁定）
  stateNotes: text('state_notes').default(''),
  firstEpisodeNo: integer('first_episode_no').notNull().default(1),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
})

export const remakeSegments = sqliteTable('remake_segments', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  projectId: integer('project_id').notNull(),
  episodeId: integer('episode_id').notNull(),
  segmentIndex: integer('segment_index').notNull(), // 1-based
  startSec: real('start_sec').notNull(),
  endSec: real('end_sec').notNull(),
  durationSec: real('duration_sec').notNull(),
  primarySceneId: integer('primary_scene_id'),
  secondarySceneId: integer('secondary_scene_id'),
  sourceClipPath: text('source_clip_path'), // 静音 -an 原片切片（供视频编辑避免音轨打架）
  sourceDubClipPath: text('source_dub_clip_path'), // 本段外部配音切片（供 OS / 回退使用）
  contactSheetPath: text('contact_sheet_path'),
  subShotsJson: text('sub_shots_json').default('[]'),
  activeCharactersJson: text('active_characters_json').default('[]'), // [{ characterId, lookId, originalLocator }]
  activePropIdsJson: text('active_prop_ids_json').default('[]'),
  dialogueLinesJson: text('dialogue_lines_json').default('[]'), // [{ id, startSec, endSec, speaker, mode, visibility, visibleSpeakerCharId, sourceText, targetText, isochronicText, emotion }]
  directorPlanJson: text('director_plan_json'),
  audioMode: text('audio_mode').notNull().default('external_dub_os'), // 'native_spoken' | 'external_dub_os'
  compiledPrompt: text('compiled_prompt'),
  compiledInputsJson: text('compiled_inputs_json'), // 与提示词 1:1 对照的参考图/视频/音频槽位清单及缺失资产告警
  promptOverride: text('prompt_override'),
  adoptedTakeId: integer('adopted_take_id'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
})

export const remakeTakes = sqliteTable('remake_takes', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  projectId: integer('project_id').notNull(),
  episodeId: integer('episode_id').notNull(),
  segmentId: integer('segment_id').notNull(),
  sysTaskId: integer('sys_task_id'),
  videoModelRequested: text('video_model_requested').notNull().default('seedance-2-0-fast-260128'),
  videoModelActual: text('video_model_actual'),
  referenceModeActual: text('reference_mode_actual').notNull().default('edit'), // 'edit' | 'reference'
  fallbackReason: text('fallback_reason').default(''),
  attemptNo: integer('attempt_no').notNull().default(1),
  status: text('status').notNull().default('queued'), // 'queued' | 'processing' | 'completed' | 'failed'
  prompt: text('prompt'),
  refImagesJson: text('ref_images_json').default('[]'),
  refVideoPath: text('ref_video_path'),
  refAudiosJson: text('ref_audios_json').default('[]'),
  rawVideoPath: text('raw_video_path'),
  normVideoPath: text('norm_video_path'),
  actualDurationSec: real('actual_duration_sec'),
  visualQaJson: text('visual_qa_json'),
  audioQaJson: text('audio_qa_json'), // Whisper/多模态原生英文语音听审 WER 报告
  audioTrackChoice: text('audio_track_choice').notNull().default('native'), // 'native' | 'external_dub'
  errorMsg: text('error_msg'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
})
