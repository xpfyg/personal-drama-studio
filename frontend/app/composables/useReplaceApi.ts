/**
 * 替换工作室（Replace Studio）前端 API 客户端
 */
import { api } from './useApi'

export type Orientation8 =
  | 'front'
  | 'front_left'
  | 'left'
  | 'back_left'
  | 'back'
  | 'back_right'
  | 'right'
  | 'front_right'

export const ORIENTATION_OPTIONS: Array<{ value: Orientation8; label: string }> = [
  { value: 'front', label: '正面' },
  { value: 'front_left', label: '左正面（左前45°）' },
  { value: 'left', label: '左侧面（左90°）' },
  { value: 'back_left', label: '左背面（左后过肩）' },
  { value: 'back', label: '正背面' },
  { value: 'back_right', label: '右背面（右后过肩）' },
  { value: 'right', label: '右侧面（右90°）' },
  { value: 'front_right', label: '右正面（右前45°）' },
]

export const ORIENTATION_SHORT_LABELS: Record<string, string> = {
  front: '正面',
  front_left: '左前45°',
  left: '左侧',
  back_left: '左后过肩',
  back: '背面',
  back_right: '右后过肩',
  right: '右侧',
  front_right: '右前45°',
}

export function mediaUrl(rel?: string | null): string {
  if (!rel) return ''
  if (/^https?:\/\//i.test(rel) || rel.startsWith('data:') || rel.startsWith('/')) return rel
  return `/${rel}`
}

export function formatSec(sec?: number | null): string {
  const s = Math.max(0, Number(sec || 0))
  const m = Math.floor(s / 60)
  const r = s - m * 60
  return `${String(m).padStart(2, '0')}:${r < 10 ? '0' : ''}${r.toFixed(1)}`
}

export type ReplaceProjectType = 'visual_replace' | 'video_translate'

export const DRAMADUB_SUPPORTED_LANGS = new Set([
  'en',
])

export const DUB_LANGUAGE_OPTIONS: Array<{ code: string; shortLabel: string; label: string }> = [
  { code: 'en', shortLabel: 'EN', label: 'English（英语）' },
  { code: 'es', shortLabel: 'ES', label: 'Español（西班牙语）' },
  { code: 'ja', shortLabel: 'JA', label: '日本語（日语）' },
  { code: 'ko', shortLabel: 'KO', label: '한국어（韩语）' },
  { code: 'id', shortLabel: 'ID', label: 'Bahasa Indonesia（印尼语）' },
  { code: 'th', shortLabel: 'TH', label: 'ภาษาไทย（泰语）' },
  { code: 'vi', shortLabel: 'VI', label: 'Tiếng Việt（越南语）' },
  { code: 'pt', shortLabel: 'PT', label: 'Português（葡萄牙语）' },
  { code: 'fr', shortLabel: 'FR', label: 'Français（法语）' },
  { code: 'de', shortLabel: 'DE', label: 'Deutsch（德语）' },
  { code: 'ar', shortLabel: 'AR', label: 'العربية（阿拉伯语）' },
  { code: 'ru', shortLabel: 'RU', label: 'Русский（俄语）' },
  { code: 'zh', shortLabel: 'ZH', label: '简体中文' },
]

export const replaceAPI = {
  list: () => api.get<{ items: any[] }>('/replace'),
  create: (title: string, projectType: ReplaceProjectType = 'visual_replace', settings?: Record<string, any>) =>
    api.post('/replace', { title, project_type: projectType, settings }),
  get: (id: number, episodeId?: number | null) => api.get<{
    project: any
    episodes: any[]
    active_episode: any
    segments: any[]
    characters: any[]
    scenes: any[]
    items: any[]
    takes: any[]
    dubs: any[]
  }>(episodeId ? `/replace/${id}?episode_id=${episodeId}` : `/replace/${id}`),
  createEpisode: (id: number, title?: string) => api.post<any>(`/replace/${id}/episodes`, title ? { title } : {}),
  patchEpisode: (
    id: number,
    eid: number,
    payload: { title?: string; glossary?: Array<{ source: string; target: string }>; copy_prev_glossary?: boolean },
  ) => api.patch<any>(`/replace/${id}/episodes/${eid}`, payload),
  deleteEpisode: (id: number, eid: number) => api.del(`/replace/${id}/episodes/${eid}`),
  patch: (id: number, data: { title?: string; settings?: Record<string, any> }) => api.patch(`/replace/${id}`, data),
  del: (id: number) => api.del(`/replace/${id}`),
  libraryAssets: () => api.get<{
    characters: any[]
    scenes: any[]
    props: any[]
    stylings: any[]
    cast_assets: any[]
    cast_lineups: any[]
    cast_roles: string[]
    happywan_configs: any[]
    image_configs: any[]
    seed_audio_configs: any[]
    media_relay_ready: boolean
  }>('/replace/library/assets'),

  /** 流式上传原片并回调上传进度（0-100） */
  uploadSourceWithProgress: (
    id: number,
    file: File,
    onProgress?: (pct: number) => void,
    episodeId?: number | null,
  ): Promise<any> => {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest()
      const url = episodeId ? `/api/v1/replace/${id}/source?episode_id=${episodeId}` : `/api/v1/replace/${id}/source`
      xhr.open('POST', url)
      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable && onProgress) {
          onProgress(Math.min(99, Math.round((ev.loaded / ev.total) * 100)))
        }
      }
      xhr.onload = () => {
        try {
          const json = JSON.parse(xhr.responseText || '{}')
          if (xhr.status >= 200 && xhr.status < 300 && (!json.code || json.code < 400)) {
            onProgress?.(100)
            resolve(json.data ?? json)
          } else {
            reject(new Error(json.message || `上传失败 (${xhr.status})`))
          }
        } catch {
          reject(new Error(`上传失败 (${xhr.status})`))
        }
      }
      xhr.onerror = () => reject(new Error('网络错误，上传中断'))
      const form = new FormData()
      form.append('file', file, file.name)
      xhr.send(form)
    })
  },

  /** 上传目标角色/场景参考图 */
  uploadImage: async (file: File): Promise<{ url: string; path: string }> => {
    const form = new FormData()
    form.append('file', file, file.name)
    const resp = await fetch('/api/v1/upload/image', { method: 'POST', body: form })
    const json = await resp.json()
    if (!resp.ok || (json.code && json.code >= 400)) {
      throw new Error(json.message || '图片上传失败')
    }
    return json.data ?? json
  },

  analyze: (
    id: number,
    payload: { max_segment_sec?: number; threshold?: number; segment_mode?: 'merged' | 'per_shot'; episode_id?: number | null } = {},
  ) =>
    api.post(`/replace/${id}/analyze`, payload),
  updateSegments: (id: number, cutPoints: number[], episodeId?: number | null) =>
    api.put<{ segments: any[] }>(`/replace/${id}/segments`, {
      cut_points: cutPoints,
      ...(episodeId ? { episode_id: episodeId } : {}),
    }),
  splitSegment: (id: number, sid: number, payload: { mode: 'sub_shots' | 'at_time'; time_sec?: number }) =>
    api.post<{ split_count: number; new_segment_ids: number[]; segments: any[] }>(
      `/replace/${id}/segments/${sid}/split`,
      payload,
    ),
  detect: (id: number, segmentIds?: number[], episodeId?: number | null) =>
    api.post(`/replace/${id}/detect`, {
      ...(segmentIds ? { segment_ids: segmentIds } : {}),
      ...(episodeId ? { episode_id: episodeId } : {}),
    }),
  cancelJob: (id: number) => api.post(`/replace/${id}/cancel-job`, {}),

  createCharacter: (id: number, payload: Record<string, any>) => api.post(`/replace/${id}/characters`, payload),
  patchCharacter: (id: number, cid: number, payload: Record<string, any>) => api.patch(`/replace/${id}/characters/${cid}`, payload),
  deleteCharacter: (id: number, cid: number) => api.del(`/replace/${id}/characters/${cid}`),
  mergeCharacters: (id: number, sourceId: number, targetId: number) =>
    api.post(`/replace/${id}/characters/merge`, { source_id: sourceId, target_id: targetId }),
  setCharacterTarget: (id: number, cid: number, payload: Record<string, any>) =>
    api.post(`/replace/${id}/characters/${cid}/target`, payload),

  createScene: (id: number, payload: Record<string, any>) => api.post(`/replace/${id}/scenes`, payload),
  patchScene: (id: number, sid: number, payload: Record<string, any>) => api.patch(`/replace/${id}/scenes/${sid}`, payload),
  deleteScene: (id: number, sid: number) => api.del(`/replace/${id}/scenes/${sid}`),
  setSceneTarget: (id: number, sid: number, payload: Record<string, any>) =>
    api.post(`/replace/${id}/scenes/${sid}/target`, payload),

  createItem: (id: number, payload: Record<string, any>) => api.post(`/replace/${id}/items`, payload),
  patchItem: (id: number, iid: number, payload: Record<string, any>) => api.patch(`/replace/${id}/items/${iid}`, payload),
  deleteItem: (id: number, iid: number) => api.del(`/replace/${id}/items/${iid}`),
  setItemTarget: (id: number, iid: number, payload: Record<string, any>) =>
    api.post(`/replace/${id}/items/${iid}/target`, payload),

  patchSegment: (id: number, sid: number, payload: Record<string, any>) =>
    api.patch(`/replace/${id}/segments/${sid}`, payload),
  redetectSegment: (id: number, sid: number) =>
    api.post<{ matchedCount: number; createdCount: number; segment: any; characters: any[] }>(
      `/replace/${id}/segments/${sid}/redetect`,
      {},
    ),
  drawSegmentCharacter: (
    id: number,
    sid: number,
    payload: {
      bbox: [number, number, number, number]
      character_id?: number
      new_name?: string
      orientation?: string
      original_appearance?: string
      anchor_time_sec?: number
    },
  ) => api.post<{ segment: any; character: any }>(`/replace/${id}/segments/${sid}/draw-character`, payload),
  drawSegmentItem: (
    id: number,
    sid: number,
    payload: {
      bbox: [number, number, number, number]
      item_id?: number
      item_type?: 'wardrobe' | 'prop'
      new_name?: string
      bound_character_id?: number | null
      original_description?: string
      anchor_time_sec?: number
    },
  ) => api.post<{ segment: any; item: any }>(`/replace/${id}/segments/${sid}/draw-item`, payload),
  promptPreview: (id: number, sid: number) =>
    api.get<{
      prompt: string
      referenceVideoUrls: string[]
      referenceImageUrls: string[]
      referenceAudioUrls?: string[]
      referenceLabels?: Array<{ tag: string; kind: string; label: string; path: string }>
      audioOutputMode?: 'native_voice' | 'external_dub_sync'
      directorPlan?: any
    }>(`/replace/${id}/segments/${sid}/prompt-preview`),
  getSegmentFrame: (id: number, sid: number, timeSec = 0) =>
    api.get<{ frame_path: string; time_sec: number; segment_idx: number }>(
      `/replace/${id}/segments/${sid}/frame?t=${encodeURIComponent(Number(timeSec || 0).toFixed(2))}`,
    ),

  /** 分镜复刻 v2：上传译制音轨 / 干声 / BGM / 字幕报告 */
  uploadEpisodeAudioTrack: async (
    id: number,
    eid: number,
    kind: 'dubbed_audio' | 'dry_vocal' | 'bgm_audio' | 'cues',
    file: File,
  ) => {
    const form = new FormData()
    form.append('kind', kind)
    form.append('file', file, file.name)
    const resp = await fetch(`/api/v1/replace/${id}/episodes/${eid}/audio-tracks`, { method: 'POST', body: form })
    const json = await resp.json()
    if (!resp.ok || (json.code && json.code >= 400)) throw new Error(json.message || '上传失败')
    return json.data ?? json
  },
  importEpisodeAudioFromDub: (id: number, eid: number, dubId: number) =>
    api.post(`/replace/${id}/episodes/${eid}/audio-tracks`, { from_dub_id: dubId }),
  transcribeEpisodeDub: (id: number, eid: number) =>
    api.post<{ cues: any[]; count: number }>(`/replace/${id}/episodes/${eid}/transcribe-dub`, {}),
  directorAnalyzeEpisode: (id: number, eid: number, segmentIds?: number[]) =>
    api.post(`/replace/${id}/episodes/${eid}/director-analyze`, segmentIds ? { segment_ids: segmentIds } : {}),
  prepareEpisodeAssets: (
    id: number,
    eid: number,
    payload: {
      segment_ids?: number[]
      force_scene_masters?: boolean
      force_look_sheets?: boolean
      force_opening_anchors?: boolean
      force_voice_extract?: boolean
      sync?: boolean
    } = {},
  ) => api.post(`/replace/${id}/episodes/${eid}/prepare-assets`, payload),
  uploadCharacterVoice: async (id: number, cid: number, file: File) => {
    const form = new FormData()
    form.append('file', file, file.name)
    const resp = await fetch(`/api/v1/replace/${id}/characters/${cid}/voice`, { method: 'POST', body: form })
    const json = await resp.json()
    if (!resp.ok || (json.code && json.code >= 400)) throw new Error(json.message || '上传角色音色失败')
    return json.data ?? json
  },
  clearCharacterVoice: (id: number, cid: number) =>
    api.post(`/replace/${id}/characters/${cid}/voice`, { clear: true }),
  autoExtractCharacterVoices: (id: number, cid: number, episodeId: number) =>
    api.post(`/replace/${id}/characters/${cid}/voice`, { auto_extract: true, episode_id: episodeId }),
  generateCharacterLookSheet: (id: number, cid: number, payload: { tag: string; label: string; outfit_desc: string }) =>
    api.post(`/replace/${id}/characters/${cid}/look-sheet`, payload),
  generateSceneMaster: (id: number, sid: number, episodeId?: number | null) =>
    api.post(`/replace/${id}/scenes/${sid}/master`, episodeId ? { episode_id: episodeId } : {}),
  generateOpeningAnchor: (id: number, sid: number) =>
    api.post<{ opening_anchor_path: string; segment: any }>(`/replace/${id}/segments/${sid}/opening-anchor`, {}),
  rerollSegment: (id: number, sid: number, payload: { prompt_override?: string; retry_hint?: string } = {}) =>
    api.post<{ queued: any[] }>(`/replace/${id}/segments/${sid}/reroll`, payload),

  generateKeyframes: (id: number, segmentIds: number[], configId?: number) =>
    api.post(`/replace/${id}/keyframes`, { segment_ids: segmentIds, config_id: configId }),
  estimate: (id: number, segmentIds: number[]) =>
    api.post(`/replace/${id}/estimate`, { segment_ids: segmentIds }),
  submitVideoTakes: (id: number, segmentIds: number[]) =>
    api.post(`/replace/${id}/video-takes`, { segment_ids: segmentIds, confirm: true }),

  adoptTake: (tid: number, force = false) => api.post(`/replace/takes/${tid}/adopt`, { force }),
  unadoptTake: (tid: number) => api.del(`/replace/takes/${tid}/adopt`),
  runTakeQa: (tid: number) => api.post(`/replace/takes/${tid}/qa`, {}),

  exportProject: (id: number, includeZip = false, episodeId?: number | null) =>
    api.post(`/replace/${id}/export`, {
      include_zip: includeZip,
      ...(episodeId ? { episode_id: episodeId } : {}),
    }),

  /** 独立「视频翻译与字幕」SeedAudio 1.5 / DramaDub 全自动翻配接口 */
  createDub: (
    id: number,
    payload: {
      episode_id?: number | null
      target_language: string
      dialogue_enhancement?: 'off' | 'low' | 'medium' | 'high'
      glossaries?: Array<{ source: string; target: string }>
      audio_config_id?: number | null
      audio_model?: string | null
    },
  ) => api.post<{ started?: boolean; completed?: boolean; dub: any }>(`/replace/${id}/dubs`, payload),

  patchDub: (
    id: number,
    dubId: number,
    payload: {
      cues?: Array<{ index: number; startSec: number; endSec: number; sourceText: string; targetText: string }>
      subtitle_mode?: 'target_only' | 'bilingual' | 'off'
      subtitle_preset?: 'comic_cinema' | 'drama_karaoke' | 'clean_minimal'
      subtitle_scale?: number
      margin_v_pct?: number | null
      dialogue_enhancement?: 'off' | 'low' | 'medium' | 'high'
      glossaries?: Array<{ source: string; target: string }>
    },
  ) => api.patch<any>(`/replace/${id}/dubs/${dubId}`, payload),

  exportDub: (
    id: number,
    dubId: number,
    sync = false,
    options?: {
      subtitle_mode?: 'target_only' | 'bilingual' | 'off'
      erase_mode?: 'off' | 'smart_stroke' | 'sttn_ai' | 'delogo' | 'frosted_bar'
      align_new_subtitle?: boolean
      margin_v_pct?: number
    },
  ) =>
    api.post<{ started?: boolean; dubbed_video_path?: string; dub?: any }>(
      `/replace/${id}/dubs/${dubId}/export`,
      { sync, ...(options || {}) },
    ),

  deleteDub: (id: number, dubId: number) => api.del(`/replace/${id}/dubs/${dubId}`),

  subtitleDownloadUrl: (
    id: number,
    dubId: number,
    format: 'srt' | 'ass' = 'srt',
    track: 'target' | 'source' | 'bilingual' = 'target',
  ) => `/api/v1/replace/${id}/dubs/${dubId}/subtitle-file?format=${format}&track=${track}`,

  getSubtitleEraserStatus: () =>
    api.get<any>('/replace/subtitle-eraser/status'),

  installSubtitleEraser: (sync = false) =>
    api.post<any>('/replace/subtitle-eraser/install', { sync }),

  detectEpisodeSubtitles: (id: number, eid: number) =>
    api.post<{ subtitle_erase: any; recommended_margin_v_pct: number }>(`/replace/${id}/episodes/${eid}/detect-subtitles`, {}),

  patchEpisodeSubtitleErase: (
    id: number,
    eid: number,
    payload: {
      mode?: 'off' | 'smart_stroke' | 'sttn_ai' | 'delogo' | 'frosted_bar'
      only_during_cues?: boolean
      align_new_subtitle?: boolean
      box?: { xPct: number; yPct: number; wPct: number; hPct: number }
    },
  ) => api.patch<{ subtitle_erase: any; recommended_margin_v_pct: number }>(`/replace/${id}/episodes/${eid}/subtitle-erase`, payload),

  previewEpisodeSubtitleErase: (
    id: number,
    eid: number,
    payload: {
      mode?: 'smart_stroke' | 'sttn_ai' | 'delogo' | 'frosted_bar'
      box?: { xPct: number; yPct: number; wPct: number; hPct: number }
      time_sec?: number
      duration_sec?: number
    } = {},
  ) => api.post<{
    mode: 'smart_stroke' | 'sttn_ai' | 'delogo' | 'frosted_bar'
    box: { xPct: number; yPct: number; wPct: number; hPct: number }
    focus_sec: number
    start_sec: number
    end_sec: number
    duration_sec: number
    elapsed_ms: number
    before_video_path: string
    after_video_path: string
    before_frame_path: string
    after_frame_path: string
  }>(`/replace/${id}/episodes/${eid}/preview-erase`, payload),
}
