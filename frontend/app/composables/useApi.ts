const BASE = '/api/v1'

async function req<T = any>(method: string, path: string, body?: any): Promise<T> {
  const opts: RequestInit = { method, headers: { 'Content-Type': 'application/json' } }
  if (body) opts.body = JSON.stringify(body)

  const start = performance.now()
  console.log(`%c[API] %c${method} %c${path}`, 'color:#888', 'color:#4fc3f7;font-weight:bold', 'color:#ccc', body || '')

  try {
    const resp = await fetch(`${BASE}${path}`, opts)
    const json = await resp.json()
    const ms = Math.round(performance.now() - start)

    if (!resp.ok || (json.code && json.code >= 400)) {
      console.log(`%c[API] %c${method} ${path} %c${resp.status} %c${ms}ms`, 'color:#888', 'color:#ef5350', 'color:#ef5350;font-weight:bold', 'color:#888', json.message || '')
      throw new Error(json.message || `${resp.status}`)
    }

    console.log(`%c[API] %c${method} ${path} %c${resp.status} %c${ms}ms`, 'color:#888', 'color:#66bb6a', 'color:#66bb6a;font-weight:bold', 'color:#888')
    return json.data ?? json
  } catch (err: any) {
    if (!err.message?.match(/^\d{3}$/)) {
      const ms = Math.round(performance.now() - start)
      console.log(`%c[API] %c${method} ${path} %cERROR %c${ms}ms`, 'color:#888', 'color:#ef5350', 'color:#ef5350;font-weight:bold', 'color:#888', err.message)
    }
    throw err
  }
}

export const api = {
  get: <T = any>(p: string) => req<T>('GET', p),
  post: <T = any>(p: string, b?: any) => req<T>('POST', p, b),
  put: <T = any>(p: string, b?: any) => req<T>('PUT', p, b),
  patch: <T = any>(p: string, b?: any) => req<T>('PATCH', p, b),
  del: <T = any>(p: string) => req<T>('DELETE', p),
}

export const dramaAPI = {
  list: () => api.get<{ items: any[] }>('/dramas'),
  get: (id: number) => api.get(`/dramas/${id}`),
  create: (data: any) => api.post('/dramas', data),
  update: (id: number, data: any) => api.put(`/dramas/${id}`, data),
  del: (id: number) => api.del(`/dramas/${id}`),
}

export const episodeAPI = {
  create: (data: any) => api.post('/episodes', data),
  update: (id: number, data: any) => api.put(`/episodes/${id}`, data),
  del: (id: number) => api.del(`/episodes/${id}`),
  characters: (id: number) => api.get(`/episodes/${id}/characters`),
  scenes: (id: number) => api.get(`/episodes/${id}/scenes`),
  props: (id: number) => api.get(`/episodes/${id}/props`),
  storyboards: (id: number) => api.get(`/episodes/${id}/storyboards`),
  pipelineStatus: (id: number) => api.get(`/episodes/${id}/pipeline-status`),
  extract: (id: number, target: string, model?: string, configId?: number) => api.post(`/episodes/${id}/extract`, { target, model: model || undefined, config_id: configId || undefined }),
  extractStatus: (id: number) => api.get(`/episodes/${id}/extract-status`),
  generateVideoPrompts: (id: number, model?: string, configId?: number, storyboardIds?: number[]) => api.post(`/episodes/${id}/generate-video-prompts`, { model: model || undefined, config_id: configId || undefined, storyboard_ids: storyboardIds?.length ? storyboardIds : undefined }),
  videoPromptsStatus: (id: number) => api.get(`/episodes/${id}/video-prompts-status`),
  generateStoryboardImages: (id: number, payload: { storyboard_ids?: number[]; model?: string; config_id?: number; auto_rewrite_prompt?: boolean; include_blocking_for_complex?: boolean; vision_model?: string; vision_config_id?: number; force?: boolean } = {}) => api.post(`/episodes/${id}/generate-storyboard-images`, payload),
  storyboardRewriteStatus: (id: number) => api.get<{ episode_id: number; rewriting_storyboard_ids: number[] }>(`/episodes/${id}/storyboard-rewrite-status`),
  generateVideos: (id: number, payload: { mode?: 'sequential' | 'concurrent'; chain_prev_tail?: boolean; storyboard_ids?: number[]; model?: string; config_id?: number; vision_model?: string; vision_config_id?: number; force_new?: boolean } = {}) => api.post(`/episodes/${id}/generate-videos`, payload),
  videoChainStatus: (id: number) => api.get<any>(`/episodes/${id}/video-chain-status`),
  cancelVideoChain: (id: number) => api.post<any>(`/episodes/${id}/video-chain-cancel`),
  dubClay: (id: number, payload: { storyboard_ids?: number[]; mode?: 'auto' | 'seed_audio' | 'seedaudio' | 'tts_foley'; ref_video?: 'auto' | 'none' | 'always'; speech_rate?: number; include_bgm?: boolean; bgm_style?: string } = {}) => api.post<{
    episode_id: number
    dubbed_count: number
    succeeded?: number
    total?: number
    failed?: number
    has_bgm: boolean
    bgm_style?: string
    items?: any[]
    errors?: Array<{ storyboard_id: number; storyboard_number: number; error: string }>
  }>(`/episodes/${id}/dub-clay`, payload),
  mergeClayAnimatic: (id: number, payload: { with_bgm?: boolean; bgm_id?: number; bgm_volume?: number } = {}) => api.post<{
    episode_id: number
    animatic_video_url: string
    shot_count: number
    total_duration_sec: number
    has_audio?: boolean
    has_bgm?: boolean
    bgm_track_id?: number | null
    bgm_name?: string | null
  }>(`/episodes/${id}/merge-clay-animatic`, payload),
  snapshots: (id: number, type?: 'script' | 'storyboards') => api.get<any[]>(`/episodes/${id}/snapshots${type ? `?type=${type}` : ''}`),
  createSnapshot: (id: number, type: 'script' | 'storyboards', label?: string) => api.post(`/episodes/${id}/snapshots`, { type, label }),
  restoreSnapshot: (id: number, snapshotId: number) => api.post(`/episodes/${id}/snapshots/${snapshotId}/restore`),
}

export const storyboardAPI = {
  create: (data: any) => api.post('/storyboards', data),
  update: (id: number, data: any) => api.put(`/storyboards/${id}`, data),
  del: (id: number) => api.del(`/storyboards/${id}`),
  generateStoryboardImage: (id: number, payload: { model?: string; config_id?: number; include_prev_tail?: boolean; auto_rewrite_prompt?: boolean; vision_model?: string; vision_config_id?: number } = {}) => api.post(`/storyboards/${id}/generate-storyboard-image`, payload),
  generateStoryboardPrompt: (id: number, payload: { model?: string; config_id?: number } = {}) => api.post(`/storyboards/${id}/generate-storyboard-prompt`, payload),
  deriveStagingPlan: (id: number, payload: { model?: string; config_id?: number; use_ai?: boolean } = {}) => api.post(`/storyboards/${id}/derive-staging-plan`, payload),
  syncSequenceStaging: (id: number, payload: { staging_plan: any; sync_camera_axis?: boolean }) => api.post<{ storyboard_id: number; synced_storyboard_ids: number[]; synced_count: number }>(`/storyboards/${id}/sync-sequence-staging`, payload),
  generateBlockingImage: (id: number, payload: { model?: string; config_id?: number; staging_plan?: any; blocking_prompt?: string; include_prev_tail?: boolean; auto_generate_storyboard?: boolean; auto_rewrite_prompt?: boolean; vision_model?: string; vision_config_id?: number } = {}) => api.post(`/storyboards/${id}/generate-blocking-image`, payload),
  syncPrevTail: (id: number, payload: { vision_model?: string; vision_config_id?: number; use_vision?: boolean } = {}) => api.post(`/storyboards/${id}/sync-prev-tail`, payload),
  rewriteVideoPrompt: (id: number, payload: { vision_model?: string; vision_config_id?: number; video_model?: string; video_config_id?: number } = {}) => api.post(`/storyboards/${id}/rewrite-video-prompt`, payload),
  syncClayToVideoPrompt: (id: number, payload: { instruction?: string; scene_json?: any; beats?: any[]; rerender?: boolean } = {}) => api.post<{
    storyboard_id: number
    before_prompt: string
    video_prompt: string
    clay_video_url: string | null
    clay_scene: any
  }>(`/storyboards/${id}/clay-render/sync-prompt`, payload),
  uploadClayRender: (id: number, file: File) => uploadReq<{
    storyboard_id: number
    clay_video_url: string
    poster_url: string | null
    contact_sheet_url: string | null
    blend_url: string | null
    duration_sec: number
    clay_scene: any
    color_legend: Array<{ name: string; color: string; archetype?: string }>
  }>(`/storyboards/${id}/clay-render/upload`, file),
  dubClayRender: (id: number, payload: { mode?: 'auto' | 'seed_audio' | 'seedaudio' | 'tts_foley'; ref_video?: 'auto' | 'none' | 'always'; speech_rate?: number; include_bgm?: boolean; bgm_style?: string; prompt?: string } = {}) => api.post<{
    storyboard_id: number
    storyboard_number: number
    clay_video_url: string
    engine: string
    used_video_ref?: boolean
    dialogue_count: number
    sfx_count: number
    duration_sec: number
    has_bgm: boolean
    bgm_style?: string
    warning?: string | null
  }>(`/storyboards/${id}/clay-render/dub`, payload),
  clearClayRender: (id: number) => api.del(`/storyboards/${id}/clay-render`),
}

export const characterAPI = {
  uploadVoice: (id: number, file: File) => uploadReq<CharacterVoice>(`/characters/${id}/voice`, file),
  selectVoice: (id: number, voiceId: number) => api.post<CharacterVoice>(`/characters/${id}/voice/select`, { voice_id: voiceId }),
  removeVoice: (id: number) => api.del<CharacterVoice>(`/characters/${id}/voice`),
  create: (data: any) => api.post('/characters', data),
  update: (id: number, data: any) => api.put(`/characters/${id}`, data),
  del: (id: number) => api.del(`/characters/${id}`),
  generatePrompt: (id: number, episodeId: number, force = false, textModel?: string, textConfigId?: number) => api.post(`/characters/${id}/generate-prompt`, { episode_id: episodeId, force, text_model: textModel || undefined, text_config_id: textConfigId || undefined }),
  generateImage: (id: number, episodeId: number, model?: string, configId?: number, textModel?: string, textConfigId?: number) => api.post(`/characters/${id}/generate-image`, { episode_id: episodeId, model: model || undefined, config_id: configId || undefined, text_model: textModel || undefined, text_config_id: textConfigId || undefined }),
  batchImages: (ids: number[], episodeId: number, model?: string, configId?: number, textModel?: string, textConfigId?: number, includeStylings = true) => api.post('/characters/batch-generate-images', { character_ids: ids, include_stylings: includeStylings, episode_id: episodeId, model: model || undefined, config_id: configId || undefined, text_model: textModel || undefined, text_config_id: textConfigId || undefined }),
  // 角色造型卡（Character Styling Cards）
  stylings: (charId: number) => api.get<any[]>(`/characters/${charId}/stylings`),
  createStyling: (charId: number, data: { name: string; styling?: string; final_prompt?: string }) => api.post(`/characters/${charId}/stylings`, data),
  updateStyling: (charId: number, stylingId: number, data: any) => api.put(`/characters/${charId}/stylings/${stylingId}`, data),
  delStyling: (charId: number, stylingId: number) => api.del(`/characters/${charId}/stylings/${stylingId}`),
  generateStylingPrompt: (charId: number, stylingId: number, episodeId: number, force = false, textModel?: string, textConfigId?: number) => api.post(`/characters/${charId}/stylings/${stylingId}/generate-prompt`, { episode_id: episodeId, force, text_model: textModel || undefined, text_config_id: textConfigId || undefined }),
  generateStylingImage: (charId: number, stylingId: number, episodeId: number, model?: string, configId?: number, textModel?: string, textConfigId?: number) => api.post(`/characters/${charId}/stylings/${stylingId}/generate-image`, { episode_id: episodeId, model: model || undefined, config_id: configId || undefined, text_model: textModel || undefined, text_config_id: textConfigId || undefined }),
  // 火山方舟私域素材库（Seedance asset://）一键上传、状态同步与删云释额
  arkUpload: (charId: number, payload: { styling_id?: number | null; replace_existing?: boolean } = {}) =>
    api.post<{ ark_asset: any }>(`/characters/${charId}/ark-upload`, payload),
  arkSync: (charId: number, payload: { styling_id?: number | null } = {}) =>
    api.post<{ ark_asset: any }>(`/characters/${charId}/ark-sync`, payload),
  arkDelete: (charId: number, stylingId?: number | null) =>
    api.del<{ deleted: boolean; ark_asset: null }>(`/characters/${charId}/ark-asset${stylingId ? `?styling_id=${stylingId}` : ''}`),
}

export interface CharacterVoice {
  voice_audio_url: string | null
  voice_audio_name: string | null
}

export const sceneAPI = {
  create: (data: any) => api.post('/scenes', data),
  update: (id: number, data: any) => api.put(`/scenes/${id}`, data),
  del: (id: number) => api.del(`/scenes/${id}`),
  generatePrompt: (id: number, episodeId: number, force = false, textModel?: string, textConfigId?: number) => api.post(`/scenes/${id}/generate-prompt`, { episode_id: episodeId, force, text_model: textModel || undefined, text_config_id: textConfigId || undefined }),
  generateImage: (id: number, episodeId: number, model?: string, configId?: number, textModel?: string, textConfigId?: number) => api.post(`/scenes/${id}/generate-image`, { episode_id: episodeId, model: model || undefined, config_id: configId || undefined, text_model: textModel || undefined, text_config_id: textConfigId || undefined }),
}

export const propAPI = {
  create: (data: any) => api.post('/props', data),
  update: (id: number, data: any) => api.put(`/props/${id}`, data),
  del: (id: number) => api.del(`/props/${id}`),
  generatePrompt: (id: number, episodeId: number, force = false, textModel?: string, textConfigId?: number) => api.post(`/props/${id}/generate-prompt`, { episode_id: episodeId, force, text_model: textModel || undefined, text_config_id: textConfigId || undefined }),
  generateImage: (id: number, episodeId: number, model?: string, configId?: number, textModel?: string, textConfigId?: number) => api.post(`/props/${id}/generate-image`, { episode_id: episodeId, model: model || undefined, config_id: configId || undefined, text_model: textModel || undefined, text_config_id: textConfigId || undefined }),
}

// 统一生成任务（图片/视频）：POST 带 type 字段，列表按 type 过滤
export const taskAPI = {
  generate: (d: any) => api.post('/tasks', d),
  recover: (id: number) => api.post(`/tasks/${id}/recover`),
  diagnostics: (id: number) => api.get(`/tasks/${id}/diagnostics`),
  get: (id: number) => api.get(`/tasks/${id}`),
  del: (id: number) => api.del(`/tasks/${id}`),
  list: (params?: { type?: 'image' | 'video'; drama_id?: number; storyboard_id?: number }) => {
    const query = new URLSearchParams()
    if (params?.type) query.set('type', params.type)
    if (params?.drama_id) query.set('drama_id', String(params.drama_id))
    if (params?.storyboard_id) query.set('storyboard_id', String(params.storyboard_id))
    return api.get(`/tasks${query.size ? `?${query.toString()}` : ''}`)
  },
  // 按集聚合生成任务（sys_task + video_merges）
  listByEpisode: (episodeId: number) => api.get<{ tasks: any[]; merges: any[] }>(`/episodes/${episodeId}/generation-tasks`),
}

async function uploadReq<T = any>(path: string, file: File): Promise<T> {
  const fd = new FormData()
  fd.append('file', file)
  console.log(`%c[API] %cPOST %c${path} %c${file.name}`, 'color:#888', 'color:#4fc3f7;font-weight:bold', 'color:#ccc', 'color:#888')
  const resp = await fetch(`${BASE}${path}`, { method: 'POST', body: fd })
  const json = await resp.json()
  if (!resp.ok || (json.code && json.code >= 400)) {
    console.log(`%c[API] %cPOST ${path} %c${resp.status}`, 'color:#888', 'color:#ef5350', 'color:#ef5350;font-weight:bold')
    throw new Error(json.message || `${resp.status}`)
  }
  return json.data ?? json
}

export const uploadAPI = {
  image: (f: File) => uploadReq<{ url: string; path: string }>('/upload/image', f),
  video: (f: File) => uploadReq<{ url: string; path: string }>('/upload/video', f),
  audio: (f: File) => uploadReq<{ url: string; path: string }>('/upload/audio', f),
}
export const mergeAPI = {
  merge: (epId: number, storyboardIds?: number[], burnSubtitles = false) => {
    const payload: Record<string, any> = {}
    if (storyboardIds?.length) payload.storyboard_ids = storyboardIds
    if (burnSubtitles) payload.burn_subtitles = true
    return api.post(`/merge/episodes/${epId}/merge`, payload)
  },
  status: (epId: number) => api.get(`/merge/episodes/${epId}/merge`),
  list: (epId: number) => api.get<any[]>(`/merge/episodes/${epId}/merges`),
  subtitlesUrl: (epId: number, format: 'srt' | 'ass' = 'srt', storyboardIds?: number[]) => {
    const q = new URLSearchParams({ format })
    if (storyboardIds?.length) q.set('storyboard_ids', storyboardIds.join(','))
    return `${BASE}/merge/episodes/${epId}/subtitles?${q.toString()}`
  },
  jianyingDraftUrl: (epId: number, storyboardIds?: number[]) => {
    const q = new URLSearchParams()
    if (storyboardIds?.length) q.set('storyboard_ids', storyboardIds.join(','))
    return `${BASE}/merge/episodes/${epId}/jianying-draft${q.size ? `?${q.toString()}` : ''}`
  },
}
export const timelineAPI = {
  get: (epId: number) => api.get<{ timeline: any; qa_report: any[]; bgm_tracks: any[]; sfx_tracks: any[] }>(`/timeline/episodes/${epId}`),
  analyze: (epId: number, opts?: { subtitle_preset?: string; enable_cloud_probe?: boolean }) =>
    api.post<{ timeline: any; qa_report: any[]; bgm_tracks: any[]; sfx_tracks: any[] }>(`/timeline/episodes/${epId}/analyze`, opts || {}),
  save: (epId: number, timeline: any) => api.put<{ timeline: any }>(`/timeline/episodes/${epId}`, { timeline }),
  render: (epId: number, timeline?: any) =>
    api.post<{ merge_id: number; status: string }>(`/timeline/episodes/${epId}/render`, timeline ? { timeline } : {}),
  listBgm: () => api.get<any[]>('/timeline/bgm'),
  generateBgm: (payload: { title?: string; mood?: string; prompt?: string; duration_sec?: number }) =>
    api.post<any>('/timeline/bgm/generate', payload),
  uploadBgm: async (file: File, meta?: { title?: string; mood?: string; tags?: string; bpm?: number }) => {
    const fd = new FormData()
    fd.append('file', file)
    if (meta?.title) fd.append('title', meta.title)
    if (meta?.mood) fd.append('mood', meta.mood)
    if (meta?.tags) fd.append('tags', meta.tags)
    if (meta?.bpm != null && Number.isFinite(Number(meta.bpm))) fd.append('bpm', String(meta.bpm))
    const resp = await fetch(`${BASE}/timeline/bgm/upload`, { method: 'POST', body: fd })
    const json = await resp.json()
    if (!resp.ok || (json.code && json.code >= 400)) throw new Error(json.message || `${resp.status}`)
    return json.data ?? json
  },
  syncCuratedBgm: (onlyMissing = true) =>
    api.post<{ added_count: number; skipped_count: number; error_count: number; total_library_count: number; tracks: any[] }>('/timeline/bgm/sync-curated', { only_missing: onlyMissing }),
  updateBgm: (id: number, patch: { title?: string; mood?: string; tags?: string; bpm?: number }) =>
    api.patch<any>(`/timeline/bgm/${id}`, patch),
  deleteBgm: (id: number) => api.del<{ deleted_id: number; title: string }>(`/timeline/bgm/${id}`),
  // 音效库（SFX）
  listSfx: () => api.get<any[]>('/timeline/sfx'),
  uploadSfx: async (file: File, meta?: { title?: string; category?: string; tags?: string }) => {
    const fd = new FormData()
    fd.append('file', file)
    if (meta?.title) fd.append('title', meta.title)
    if (meta?.category) fd.append('category', meta.category)
    if (meta?.tags) fd.append('tags', meta.tags)
    const resp = await fetch(`${BASE}/timeline/sfx/upload`, { method: 'POST', body: fd })
    const json = await resp.json()
    if (!resp.ok || (json.code && json.code >= 400)) throw new Error(json.message || `${resp.status}`)
    return json.data ?? json
  },
  syncCuratedSfx: (onlyMissing = true) =>
    api.post<{ added_count: number; skipped_count: number; error_count: number; total_library_count: number; tracks: any[] }>('/timeline/sfx/sync-curated', { only_missing: onlyMissing }),
  updateSfx: (id: number, patch: { title?: string; category?: string; tags?: string }) =>
    api.patch<any>(`/timeline/sfx/${id}`, patch),
  deleteSfx: (id: number) => api.del<{ deleted_id: number; title: string }>(`/timeline/sfx/${id}`),
}

export const voiceLibraryAPI = {
  list: () => api.get<any[]>('/voice-library'),
  upload: async (file: File, meta?: { title?: string; gender?: string; language?: string; tags?: string; sample_text?: string }) => {
    const fd = new FormData()
    fd.append('file', file)
    if (meta?.title) fd.append('title', meta.title)
    if (meta?.gender) fd.append('gender', meta.gender)
    if (meta?.language) fd.append('language', meta.language)
    if (meta?.tags) fd.append('tags', meta.tags)
    if (meta?.sample_text) fd.append('sample_text', meta.sample_text)
    const resp = await fetch(`${BASE}/voice-library/upload`, { method: 'POST', body: fd })
    const json = await resp.json()
    if (!resp.ok || (json.code && json.code >= 400)) throw new Error(json.message || `${resp.status}`)
    return json.data ?? json
  },
  syncCurated: (onlyMissing = true) =>
    api.post<{ added_count: number; backfilled_count: number; skipped_count: number; error_count: number; total_library_count: number; tracks: any[] }>('/voice-library/sync-curated', { only_missing: onlyMissing }),
  update: (id: number, patch: { title?: string; gender?: string; language?: string; tags?: string; sample_text?: string }) =>
    api.patch<any>(`/voice-library/${id}`, patch),
  del: (id: number) => api.del<{ deleted_id: number; title: string }>(`/voice-library/${id}`),
  bindCharacter: (voiceId: number, characterId: number) =>
    api.post<any>(`/voice-library/${voiceId}/bind`, { character_id: characterId }),
  unbindCharacter: (voiceId: number, characterId: number) =>
    api.post<any>(`/voice-library/${voiceId}/unbind`, { character_id: characterId }),
}
export const aiConfigAPI = {
  list: (t?: string) => api.get(`/ai-configs${t ? `?service_type=${t}` : ''}`),
  create: (d: any) => api.post('/ai-configs', d),
  update: (id: number, d: any) => api.put(`/ai-configs/${id}`, d),
  del: (id: number) => api.del(`/ai-configs/${id}`),
  test: (d: any) => api.post('/ai-configs/test', d),
  firemuxPricing: (baseUrl?: string) => api.get(`/ai-configs/firemux-pricing${baseUrl ? `?base_url=${encodeURIComponent(baseUrl)}` : ''}`),
}

// lang 缺省/为 zh 时读写基础版（不带 query，保持原请求形态）
const langQ = (lang?: string) => (lang && lang !== 'zh' ? `?lang=${lang}` : '')

export const promptAPI = {
  list: () => api.get('/prompts'),
  get: (type: string, lang?: string) => api.get(`/prompts/${type}${langQ(lang)}`),
  update: (type: string, d: any, lang?: string) => api.put(`/prompts/${type}${langQ(lang)}`, d),
  reset: (type: string, lang?: string) => api.post(`/prompts/${type}/reset${langQ(lang)}`),
}

export const skillsAPI = {
  list: (lang?: string) => api.get(`/skills${langQ(lang)}`),
  get: (id: string, lang?: string) => api.get(`/skills/${id}${langQ(lang)}`),
  create: (data: { id: string; name: string; description?: string }) => api.post('/skills', data),
  update: (id: string, content: string, lang?: string) => api.put(`/skills/${id}${langQ(lang)}`, { content }),
  del: (id: string) => api.del(`/skills/${id}`),
  toggle: (id: string, enabled: boolean) => api.post<{ id: string; enabled: boolean }>('/skills/toggle', { id, enabled }),
  importZip: (file: File) => uploadReq<any>('/skills/import-zip', file),
  reference: (id: string, path: string) =>
    api.get<{ skill_id: string; reference_path: string; content: string; truncated: boolean }>(
      `/skills/reference?id=${encodeURIComponent(id)}&path=${encodeURIComponent(path)}`,
    ),
  externalStatus: (opts?: { checkRemote?: boolean; refresh?: boolean; repo?: string }) => {
    const qs = new URLSearchParams()
    if (opts?.checkRemote) qs.set('check_remote', '1')
    if (opts?.refresh) qs.set('refresh', '1')
    if (opts?.repo) qs.set('repo', opts.repo)
    const q = qs.toString()
    return api.get<any>(`/skills/external/status${q ? `?${q}` : ''}`)
  },
  installExternal: (data?: { source?: 'bundled' | 'github'; agents?: string[]; skills?: string[]; force?: boolean; repo?: string }) =>
    api.post<any>('/skills/external/install', data || {}),
}

export const stylePresetAPI = {
  list: (all = false) => api.get(`/style-presets${all ? '?all=1' : ''}`),
  create: (d: any) => api.post('/style-presets', d),
  update: (id: number, d: any) => api.put(`/style-presets/${id}`, d),
  del: (id: number) => api.del(`/style-presets/${id}`),
}

export const storageAPI = {
  info: () => api.get('/storage'),
  orphans: (keepDays = 7) => api.get<{ total_files: number; total_bytes: number; by_bucket: Record<string, { files: number; bytes: number }> }>(`/storage/orphans?keep_days=${keepDays}`),
  gc: (keepDays = 7) => api.post<{ deleted_files: number; freed_bytes: number; usage: any }>('/storage/gc', { keep_days: keepDays }),
  getRelay: () => api.get<any>('/storage/relay'),
  saveRelay: (data: any) => api.put<any>('/storage/relay', data),
  testRelay: (data?: any) => api.post<{ ok: boolean; message: string }>('/storage/relay/test', data || {}),
}

export const authAPI = {
  status: () => api.get<{ required: boolean; authenticated: boolean }>('/auth/status'),
  login: (token: string) => api.post<{ required: boolean; authenticated: boolean }>('/auth/login', { token }),
  logout: () => api.post('/auth/logout'),
}

export const settingsAPI = {
  contentLanguage: () => api.get<{ language: string }>('/settings/content-language'),
  setContentLanguage: (language: string) => api.put('/settings/content-language', { language }),
  bannedWords: () => api.get<{ words: { word: string; replace: string }[] }>('/settings/banned-words'),
  setBannedWords: (words: { word: string; replace?: string }[]) => api.put('/settings/banned-words', { words }),
  floatingAssistant: () => api.get<{ enabled: boolean }>('/settings/floating-assistant'),
  setFloatingAssistant: (enabled: boolean) => api.put<{ enabled: boolean }>('/settings/floating-assistant', { enabled }),
}

// 服务器/Docker 部署的版本检查与更新（桌面版走 useDesktopBridge，不用此 API）
export const serverUpdateAPI = {
  state: () => api.get('/server-update/state'),
  check: () => api.post('/server-update/check'),
  apply: () => api.post('/server-update/apply'),
}

// 全局 PDS 导演 Agent 助手接口
export const assistantAPI = {
  listSessions: (dramaId?: number | null) =>
    api.get<{ sessions: any[]; recommended_session_id: number | null }>(
      `/assistant/sessions${dramaId ? `?drama_id=${dramaId}` : ''}`,
    ),
  createSession: (data: { title?: string; drama_id?: number | null; episode_id?: number | null; mode?: string } = {}) =>
    api.post<any>('/assistant/sessions', data),
  getSession: (id: number) =>
    api.get<{ session: any; messages: any[] }>(`/assistant/sessions/${id}`),
  updateSession: (id: number, data: { title?: string; mode?: string; drama_id?: number | null; episode_id?: number | null }) =>
    api.patch<any>(`/assistant/sessions/${id}`, data),
  deleteSession: (id: number) =>
    api.del<{ deleted_id: number }>(`/assistant/sessions/${id}`),
  clearSessions: (params?: { drama_id?: number | null; keep_id?: number | null }) => {
    const q = new URLSearchParams()
    if (params?.drama_id && Number(params.drama_id) > 0) q.set('drama_id', String(params.drama_id))
    if (params?.keep_id && Number(params.keep_id) > 0) q.set('keep_id', String(params.keep_id))
    const qs = q.toString()
    return api.del<{ deleted_count: number; deleted_ids: number[] }>(`/assistant/sessions${qs ? `?${qs}` : ''}`)
  },
  sendMessage: (id: number, payload: {
    content: string
    mode?: string
    page_context?: any
    model?: string
    config_id?: number
    attachments?: Array<{ docId: string; fileName: string; charCount?: number; chapterCount?: number; titleGuess?: string }>
  }) =>
    api.post<{ run_id: string; session: any; user_message: any }>(`/assistant/sessions/${id}/messages`, payload),
  uploadDocument: async (file: File) => {
    const fd = new FormData()
    fd.append('file', file)
    const resp = await fetch(`${BASE}/assistant/documents/upload`, {
      method: 'POST',
      body: fd,
    })
    const json = await resp.json().catch(() => ({}))
    if (!resp.ok || (json.code && json.code >= 400)) {
      throw new Error(json.message || `上传失败 (${resp.status})`)
    }
    return (json.data ?? json) as {
      doc_id: string
      file_name: string
      ext: string
      size_bytes: number
      char_count: number
      chapter_count: number
      title_guess: string
      chapters?: Array<{ index: number; title: string; char_count: number }>
      preview: string
    }
  },
  checkpointAction: (id: number, payload: { action: 'approve' | 'feedback'; feedback?: string; page_context?: any; model?: string; config_id?: number }) =>
    api.post<{ run_id: string; session: any; user_message: any }>(`/assistant/sessions/${id}/checkpoint-action`, payload),
  abortRun: (id: number) =>
    api.post<{ session_id: number; aborted: boolean }>(`/assistant/sessions/${id}/abort`),
  eventsUrl: (id: number, afterSeq = 0) =>
    `${BASE}/assistant/sessions/${id}/events${afterSeq > 0 ? `?after_seq=${afterSeq}` : ''}`,
  revertPromptDiff: (payload: { target_kind: string; target_id: number; before_prompt: string }) =>
    api.post<{ reverted: boolean }>('/assistant/prompt-diff/revert', payload),
  regeneratePromptDiff: (payload: { target_kind: string; target_id: number; parent_id?: number; episode_id?: number }) =>
    api.post<any>('/assistant/prompt-diff/regenerate', payload),
}
