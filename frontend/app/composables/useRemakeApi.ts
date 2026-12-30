/**
 * 复刻工作室（Remake Studio · 视频编辑本土化翻拍）前端 API 封装
 * 对应后端 /api/v1/remake
 */
import { api } from './useApi'

export interface RemakeModelOption {
  id: string
  label: string
  family: 'seedance' | 'happywan'
  maxSec: number
}

export interface RemakeDirectorModelOption {
  id: string
  label: string
  shortLabel: string
  provider: 'volcengine' | 'coze' | 'qwen'
  summary: string
}

export type EpisodeContinuityMode =
  | 'series_opening'
  | 'seamless_continuation'
  | 'scene_cut_non_contiguous'
  | 'flashback_or_mixed'

export interface RemakeEpisodeContinuityLink {
  mode: EpisodeContinuityMode
  reason: string
  prevEpisodeNo?: number | null
  inheritsPrevEndingLook: boolean
  inheritedSceneKeys: string[]
  reusedFromEpisodes: number[]
  reusedAssetsSummary: string
  openingState: string
  endingState: string
  plotSummary: string
  directorModel: string
  updatedAt: string
}

export interface RemakeDirectorMemory {
  seriesPremise: string
  visualStyleBible: string
  characterMemories: Array<{
    charKey: string
    name: string
    rolePosition: string
    relationships: string
    originalVisualFingerprint: string
    knownLooks: Array<{
      lookId: string
      label: string
      outfitDesc: string
      episodes: number[]
      applicableScenes: string[]
    }>
    latestState: {
      episodeNo: number
      lookId: string
      condition: string
    }
  }>
  sceneMemories: Array<{
    sceneKey: string
    name: string
    spatialLayout: string
    lightingMood: string
    episodes: number[]
  }>
  propMemories: Array<{
    propKey: string
    name: string
    category: string
    appearance: string
    stateHistory: Array<{ episodeNo: number; status: string; notes: string }>
  }>
  episodeLogs: Array<{
    episodeNo: number
    title: string
    continuityMode: EpisodeContinuityMode
    continuityReason: string
    reusedFromEpisodes: number[]
    reusedAssetsSummary: string
    plotSummary: string
    openingState: string
    endingState: string
    directorModel: string
    updatedAt: string
  }>
  updatedAt: string
}

export interface CompiledRemakeSlotInput {
  kind: 'image' | 'video' | 'audio'
  slot: number
  tag: string
  role:
    | 'character_look'
    | 'character_base'
    | 'scene_master'
    | 'prop_master'
    | 'reference_video_silent'
    | 'reference_video_with_audio'
    | 'reference_video_dubbed'
    | 'voice_sample'
  entityId?: number
  entityKey?: string
  lookId?: string
  label: string
  subLabel?: string
  path: string
}

export interface RemakeMissingAssetWarning {
  role: 'character' | 'scene' | 'prop' | 'voice'
  entityId: number
  entityKey: string
  lookId?: string
  label: string
  reason: string
}

export interface RemakeCompiledInputsPayload {
  model: string
  referenceMode: 'edit' | 'reference'
  inputs: CompiledRemakeSlotInput[]
  missingAssets: RemakeMissingAssetWarning[]
}

export interface RemakeJobState {
  type: 'dub' | 'analyze' | 'auto_cast' | 'prepare_assets' | 'render' | 'export'
  episodeId?: number
  status: 'running' | 'completed' | 'failed' | 'cancelled'
  progress: number
  message: string
  startedAt: string
  updatedAt: string
  error?: string
}

export interface RemakeSettings {
  maxSegmentSec: number
  resolution: '480p' | '720p' | '1080p'
  referenceMode?: 'edit' | 'reference'
  editAudioMode?: 'dubbed' | 'silent' | 'source'
  keepSourceAudioInEdit?: boolean
  concurrency: number
  enableVisualQa: boolean
  enableAudioQa: boolean
  maxQaAttempts: number
  autoGenerateLookSheets: boolean
  autoGenerateProps: boolean
  bgmDuckDb: number
  burnSubtitles: boolean
}

export interface RemakeProjectItem {
  id: number
  title: string
  target_language: string
  target_locale: string
  scene_style: string
  video_model: string
  director_model: string
  allow_privacy_fallback: boolean
  audio_strategy: 'hybrid_native_spoken' | 'native_all' | 'external_dub_all'
  glossary_text: string
  director_memory: RemakeDirectorMemory | null
  settings: RemakeSettings
  job: RemakeJobState | null
  poster_path?: string | null
  episode_count?: number
  exported_count?: number
  character_count?: number
  look_count?: number
  locked_look_count?: number
  scene_count?: number
  prop_count?: number
  created_at: string
  updated_at: string
}

export interface RemakeLookAsset {
  lookId: string
  label: string
  sceneTags: string[]
  outfitDesc: string
  sourceRefPath?: string | null
  imagePath?: string | null
  ark_asset?: {
    ark_asset_id: string
    asset_uri: string | null
    status: 'Processing' | 'Active' | 'Failed' | 'Deleted'
    is_usable: boolean
    error_code: string
    error_message: string
  } | null
  createdInEpisodeNo: number
  usedEpisodes?: number[]
  updatedAt: string
}

export interface RemakeEpisodeItem {
  id: number
  project_id: number
  episode_no: number
  title: string
  source_video_path: string | null
  dubbed_video_path?: string | null
  poster_path: string | null
  first_frame_path?: string | null
  duration_sec: number | null
  width: number | null
  height: number | null
  fps: number | null
  aspect_ratio: string | null
  dubbed_audio_path: string | null
  dry_vocal_path: string | null
  bgm_audio_path: string | null
  dub_cues: Array<{ index: number; startSec: number; endSec: number; speaker?: string; mode?: string; sourceText?: string; targetText: string }>
  episode_genre_and_tone: string
  continuity_ledger: {
    episodeNo: number
    characterStates: Array<{ charKey: string; name: string; activeLookId: string; injuryOrCondition: string; holdingProps: string[] }>
    propStates: Array<{ propKey: string; name: string; status: string; notes: string }>
    endingSummary: string
    updatedAt: string
  } | null
  continuity_link: RemakeEpisodeContinuityLink | null
  director_model_used: string | null
  last_frame_path: string | null
  export_path: string | null
  export_srt_path: string | null
  status: string
  created_at: string
  updated_at: string
}

export interface RemakeCharacterItem {
  id: number
  project_id: number
  char_key: string
  name: string
  speaker_label: string
  gender: string
  cast_asset_id: number | null
  original_visual_locator: string
  source_thumb_path: string | null
  base_image_path: string | null
  ark_asset?: {
    ark_asset_id: string
    asset_uri: string | null
    status: 'Processing' | 'Active' | 'Failed' | 'Deleted'
    is_usable: boolean
    error_code: string
    error_message: string
  } | null
  voice_sample_path: string | null
  look_sheets: RemakeLookAsset[]
  first_episode_no: number
}

export interface RemakeSceneItem {
  id: number
  project_id: number
  scene_key: string
  name: string
  lighting_mood: string
  source_anchor_path: string | null
  master_image_path: string | null
  en_prompt: string
  is_closeup_only: boolean
  first_episode_no: number
  used_episodes: number[]
}

export interface RemakePropItem {
  id: number
  project_id: number
  prop_key: string
  name: string
  category: string
  description: string
  source_crop_path: string | null
  master_image_path: string | null
  state_notes: string
  first_episode_no: number
}

export interface RemakeDialogueLine {
  id: number
  startSec: number
  endSec: number
  speaker: string
  mode: 'spoken' | 'os'
  visibility: 'onscreen' | 'partial_offscreen' | 'offscreen'
  visibleSpeakerCharId?: number | null
  sourceText: string
  targetText: string
  isochronicText: string
  emotion: string
}

export interface RemakeSegmentItem {
  id: number
  project_id: number
  episode_id: number
  segment_index: number
  start_sec: number
  end_sec: number
  duration_sec: number
  primary_scene_id: number | null
  secondary_scene_id: number | null
  source_clip_path: string | null
  source_dub_clip_path: string | null
  contact_sheet_path: string | null
  sub_shots: Array<{ startSec: number; endSec: number }>
  active_characters: Array<{ characterId: number; charKey: string; lookId: string; originalLocator: string }>
  active_prop_ids: number[]
  dialogue_lines: RemakeDialogueLine[]
  director_plan: {
    isUnmannedShot: boolean
    shotBeats: string[]
    sfxBeats: string[]
    nonSpeechMouthEvents: Array<string | { t?: string; character?: string; action?: string }>
    visualToneShifts: string
    sceneTransitionNote?: string
    audioAtmosphere: string
    keyPropsSummary: string
    chineseTextToErase: string
    actionSummary: string
    usedMultimodalAudio?: boolean
    directorModelUsed?: string
  } | null
  audio_mode: 'native_spoken' | 'external_dub_os'
  compiled_prompt: string
  compiled_inputs: RemakeCompiledInputsPayload | null
  prompt_override: string
  adopted_take_id: number | null
}

export interface RemakeTakeItem {
  id: number
  project_id: number
  episode_id: number
  segment_id: number
  sys_task_id: number | null
  video_model_requested: string
  video_model_actual: string | null
  reference_mode_actual: 'edit' | 'reference'
  fallback_reason: string
  attempt_no: number
  status: 'queued' | 'processing' | 'completed' | 'failed'
  prompt: string
  ref_images: string[]
  ref_video_path: string | null
  ref_audios: string[]
  raw_video_path: string | null
  norm_video_path: string | null
  actual_duration_sec: number | null
  visual_qa: {
    pass: boolean
    score: number
    identityScore: number
    wardrobeConsistencyScore: number
    lipMotionScore: number
    failedChecks: string[]
    issues: string[]
    retryHint: string
    summary: string
    checkedAt: string
  } | null
  audio_qa: {
    pass: boolean
    wordOverlapScore: number
    expectedText: string
    heardText: string
    detectedGlitches: string[]
    recommendedTrackChoice: 'native' | 'external_dub'
    summary: string
    checkedAt: string
  } | null
  audio_track_choice: 'native' | 'external_dub'
  error_msg: string | null
  created_at: string
  updated_at: string
}

export interface RemakeProjectDetail {
  project: RemakeProjectItem
  episodes: RemakeEpisodeItem[]
  active_episode: RemakeEpisodeItem | null
  characters: RemakeCharacterItem[]
  scenes: RemakeSceneItem[]
  props: RemakePropItem[]
  segments: RemakeSegmentItem[]
  takes: RemakeTakeItem[]
  models: RemakeModelOption[]
  director_models: RemakeDirectorModelOption[]
}

export function remakeMediaUrl(rel?: string | null): string {
  if (!rel) return ''
  if (/^https?:\/\//i.test(rel)) return rel
  return `/${rel.replace(/^\/+/, '')}`
}

export const remakeAPI = {
  list: () => api.get<{ items: RemakeProjectItem[]; models: RemakeModelOption[]; director_models: RemakeDirectorModelOption[] }>('/remake'),
  create: (payload: Record<string, any>) => api.post<RemakeProjectItem>('/remake', payload),
  get: (id: number, episodeId?: number | null) =>
    api.get<RemakeProjectDetail>(episodeId ? `/remake/${id}?episode_id=${episodeId}` : `/remake/${id}`),
  update: (id: number, payload: Record<string, any>) => api.patch<RemakeProjectItem>(`/remake/${id}`, payload),
  remove: (id: number) => api.delete(`/remake/${id}`),
  cancelJob: (id: number) => api.post(`/remake/${id}/cancel-job`, {}),

  uploadEpisode: (projectId: number, file: File, opts?: { title?: string; episodeNo?: number }) => {
    const fd = new FormData()
    fd.append('file', file)
    const qs = new URLSearchParams()
    if (opts?.title) qs.set('title', opts.title)
    if (opts?.episodeNo) qs.set('episode_no', String(opts.episodeNo))
    const q = qs.toString()
    return api.upload<RemakeEpisodeItem>(`/remake/${projectId}/episodes${q ? `?${q}` : ''}`, fd)
  },
  deleteEpisode: (projectId: number, episodeId: number) => api.delete(`/remake/${projectId}/episodes/${episodeId}`),

  runDub: (projectId: number, episodeId: number, sync = false) =>
    api.post(`/remake/${projectId}/episodes/${episodeId}/dub`, { sync }),
  uploadAudio: (projectId: number, episodeId: number, files: { dubbed_audio?: File; dry_vocal?: File; bgm_audio?: File; srt?: File }) => {
    const fd = new FormData()
    if (files.dubbed_audio) fd.append('dubbed_audio', files.dubbed_audio)
    if (files.dry_vocal) fd.append('dry_vocal', files.dry_vocal)
    if (files.bgm_audio) fd.append('bgm_audio', files.bgm_audio)
    if (files.srt) fd.append('srt', files.srt)
    return api.upload<RemakeEpisodeItem>(`/remake/${projectId}/episodes/${episodeId}/audio`, fd)
  },
  analyzeEpisode: (projectId: number, episodeId: number, opts: { sync?: boolean; directorModel?: string; forceRetranscribe?: boolean } = {}) =>
    api.post(`/remake/${projectId}/episodes/${episodeId}/analyze`, {
      sync: Boolean(opts.sync),
      ...(opts.directorModel ? { director_model: opts.directorModel } : {}),
      ...(opts.forceRetranscribe ? { force_retranscribe: true } : {}),
    }),
  recompilePrompts: (projectId: number, episodeId: number) =>
    api.post(`/remake/${projectId}/episodes/${episodeId}/recompile-prompts`, {}),
  promptsMdUrl: (projectId: number, episodeId: number) => `/api/v1/remake/${projectId}/episodes/${episodeId}/prompts.md`,
  prepareAssets: (projectId: number, episodeId: number, sync = false) =>
    api.post(`/remake/${projectId}/episodes/${episodeId}/prepare-assets`, { sync }),
  autoCast: (
    projectId: number,
    payload: {
      sync?: boolean
      episode_id?: number
      character_ids?: number[]
      generate_looks?: boolean
      allow_reuse_library?: boolean
      force_regenerate?: boolean
    } = {},
  ) => api.post(`/remake/${projectId}/auto-cast`, payload),
  autoCastCharacter: (
    projectId: number,
    charId: number,
    payload: {
      sync?: boolean
      generate_looks?: boolean
      allow_reuse_library?: boolean
      force_regenerate?: boolean
    } = {},
  ) => api.post(`/remake/${projectId}/characters/${charId}/auto-cast`, payload),

  updateCharacter: (projectId: number, charId: number, payload: Record<string, any>) =>
    api.patch<RemakeCharacterItem>(`/remake/${projectId}/characters/${charId}`, payload),
  uploadCharacterVoice: (projectId: number, charId: number, file: File) => {
    const fd = new FormData()
    fd.append('file', file)
    return api.upload<RemakeCharacterItem>(`/remake/${projectId}/characters/${charId}/voice`, fd)
  },
  createOrGenerateLook: (projectId: number, charId: number, payload: Record<string, any>) =>
    api.post<{ character: RemakeCharacterItem; look: RemakeLookAsset }>(`/remake/${projectId}/characters/${charId}/looks`, payload),
  uploadLookImage: (projectId: number, charId: number, file: File, meta: { lookId: string; label: string; outfitDesc: string; episodeNo?: number }) => {
    const fd = new FormData()
    fd.append('file', file)
    fd.append('look_id', meta.lookId)
    fd.append('label', meta.label)
    fd.append('outfit_desc', meta.outfitDesc)
    if (meta.episodeNo) fd.append('episode_no', String(meta.episodeNo))
    return api.upload<{ character: RemakeCharacterItem; look: RemakeLookAsset }>(`/remake/${projectId}/characters/${charId}/looks`, fd)
  },
  deleteLook: (projectId: number, charId: number, lookId: string) =>
    api.delete<RemakeCharacterItem>(`/remake/${projectId}/characters/${charId}/looks/${encodeURIComponent(lookId)}`),

  arkUploadCharacter: (projectId: number, charId: number, payload: { look_id?: string; replace_existing?: boolean } = {}) =>
    api.post<{ ark_asset: any; character: RemakeCharacterItem }>(`/remake/${projectId}/characters/${charId}/ark-upload`, payload),
  arkSyncCharacter: (projectId: number, charId: number, payload: { look_id?: string } = {}) =>
    api.post<{ ark_asset: any; character: RemakeCharacterItem }>(`/remake/${projectId}/characters/${charId}/ark-sync`, payload),
  arkDeleteCharacter: (projectId: number, charId: number, lookId?: string) =>
    api.delete<{ deleted: boolean; character: RemakeCharacterItem }>(
      `/remake/${projectId}/characters/${charId}/ark-asset${lookId ? `?look_id=${encodeURIComponent(lookId)}` : ''}`,
    ),

  updateScene: (projectId: number, sceneId: number, payload: Record<string, any>) =>
    api.patch<RemakeSceneItem>(`/remake/${projectId}/scenes/${sceneId}`, payload),
  generateOrBindSceneMaster: (projectId: number, sceneId: number, payload: { cast_asset_id?: number } = {}) =>
    api.post<RemakeSceneItem>(`/remake/${projectId}/scenes/${sceneId}/master`, payload),
  uploadSceneMaster: (projectId: number, sceneId: number, file: File) => {
    const fd = new FormData()
    fd.append('file', file)
    return api.upload<RemakeSceneItem>(`/remake/${projectId}/scenes/${sceneId}/master`, fd)
  },

  createProp: (projectId: number, payload: Record<string, any>) =>
    api.post<RemakePropItem>(`/remake/${projectId}/props`, payload),
  updateProp: (projectId: number, propId: number, payload: Record<string, any>) =>
    api.patch<RemakePropItem>(`/remake/${projectId}/props/${propId}`, payload),
  generateOrBindPropMaster: (projectId: number, propId: number, payload: { cast_asset_id?: number } = {}) =>
    api.post<RemakePropItem>(`/remake/${projectId}/props/${propId}/master`, payload),
  uploadPropMaster: (projectId: number, propId: number, file: File) => {
    const fd = new FormData()
    fd.append('file', file)
    return api.upload<RemakePropItem>(`/remake/${projectId}/props/${propId}/master`, fd)
  },
  deleteProp: (projectId: number, propId: number) => api.delete(`/remake/${projectId}/props/${propId}`),

  updateSegment: (projectId: number, segId: number, payload: Record<string, any>) =>
    api.patch<RemakeSegmentItem>(`/remake/${projectId}/segments/${segId}`, payload),
  generateEpisode: (projectId: number, episodeId: number, payload: { segment_ids?: number[]; video_model?: string; reference_mode?: string; concurrency?: number } = {}) =>
    api.post<{
      queued: Array<{ takeId: number; segmentId: number }>
      skipped_active?: Array<{ segmentId: number; segmentIndex?: number; activeTakeId?: number | null }>
      failed?: Array<{ segmentId: number; segmentIndex?: number; error: string }>
    }>(`/remake/${projectId}/episodes/${episodeId}/generate`, payload),
  rerollSegment: (projectId: number, segId: number, payload: { video_model?: string; reference_mode?: string; prompt_override?: string; prompt_append?: string; retry_hint?: string } = {}) =>
    api.post<{ queued: Array<{ takeId: number; segmentId: number }> }>(`/remake/${projectId}/segments/${segId}/reroll`, payload),
  stopEpisodeRenders: (projectId: number, episodeId: number, reason?: string) =>
    api.post<{ stoppedCount: number; takeIds: number[]; sysTaskIds: number[] }>(
      `/remake/${projectId}/episodes/${episodeId}/stop-renders`,
      reason ? { reason } : {},
    ),

  adoptTake: (takeId: number) => api.post(`/remake/takes/${takeId}/adopt`, {}),
  setTakeAudioChoice: (takeId: number, choice: 'native' | 'external_dub') =>
    api.patch<RemakeTakeItem>(`/remake/takes/${takeId}/audio-choice`, { audio_track_choice: choice }),
  runTakeQa: (takeId: number, opts: { visual?: boolean; audio?: boolean } = {}) =>
    api.post(`/remake/takes/${takeId}/qa`, opts),

  exportEpisode: (projectId: number, episodeId: number, burnSubtitles = false) =>
    api.post(`/remake/${projectId}/episodes/${episodeId}/export`, { burn_subtitles: burnSubtitles }),
  bundleZipUrl: (projectId: number, episodeId: number) => `/api/v1/remake/${projectId}/episodes/${episodeId}/bundle.zip`,
}
