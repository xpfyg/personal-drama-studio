/**
 * 独立人物资产库（Cast Assets Library）前端 API 客户端
 */
import { api } from './useApi'

export interface CastAssetItem {
  id: number
  source_key: string
  role: string
  name: string
  en_name: string
  series: string
  age_range: string
  gender: string
  variant_group: string
  variant_label: string
  tags: string[]
  appearance: string
  outfit: string
  notes: string
  favorite: boolean
  headshot_pos: string
  image_path: string
  image_url: string
  voice_audio_path: string | null
  voice_audio_url: string | null
  width: number
  height: number
  size_bytes: number
  ext: string
  source_abs_path: string
  created_at: string
  updated_at: string
}

export interface CastLineupItem {
  id: number
  slug: string
  name: string
  description: string
  asset_ids: number[]
  created_at: string
  updated_at: string
}

export const castAssetsAPI = {
  list: () =>
    api.get<{
      roles: string[]
      characters: CastAssetItem[]
      lineups: CastLineupItem[]
      default_source_dir: string
    }>('/cast-assets'),

  importDir: (payload: { source_dir?: string; metadata_file?: string; force_overwrite?: boolean } = {}) =>
    api.post<{
      imported: number
      updated: number
      skipped: number
      lineupsImported: number
      sourceDir: string
      roles: string[]
      characters: CastAssetItem[]
      lineups: CastLineupItem[]
    }>('/cast-assets/import-dir', payload),

  upload: async (formData: FormData): Promise<CastAssetItem> => {
    const resp = await fetch('/api/v1/cast-assets', { method: 'POST', body: formData })
    const json = await resp.json()
    if (!resp.ok || (json.code && json.code >= 400)) {
      throw new Error(json.message || '上传人物资产失败')
    }
    return json.data ?? json
  },

  patch: (id: number, payload: Record<string, any>) =>
    api.patch<CastAssetItem>(`/cast-assets/${id}`, payload),

  uploadVoice: async (id: number, file: File): Promise<CastAssetItem> => {
    const form = new FormData()
    form.append('file', file, file.name)
    const resp = await fetch(`/api/v1/cast-assets/${id}/voice`, { method: 'POST', body: form })
    const json = await resp.json()
    if (!resp.ok || (json.code && json.code >= 400)) {
      throw new Error(json.message || '上传默认音色失败')
    }
    return json.data ?? json
  },

  del: (id: number) => api.del(`/cast-assets/${id}`),

  createLineup: (payload: { name: string; description?: string; asset_ids: number[] }) =>
    api.post<CastLineupItem>('/cast-assets/lineups', payload),

  patchLineup: (lid: number, payload: { name?: string; description?: string; asset_ids?: number[] }) =>
    api.patch<CastLineupItem>(`/cast-assets/lineups/${lid}`, payload),

  deleteLineup: (lid: number) => api.del(`/cast-assets/lineups/${lid}`),
}
