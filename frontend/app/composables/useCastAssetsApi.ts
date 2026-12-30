/**
 * 独立人物资产库（Cast Assets Library）+ 火山方舟私域素材库（Volcengine Ark Assets）前端 API 客户端
 */
import { api } from './useApi'

export type ArkAssetStatus = 'Processing' | 'Active' | 'Failed' | 'Deleted'

export interface ArkAssetBinding {
  id: number
  ark_asset_id: string
  asset_uri: string | null
  ark_group_id: string
  ark_group_name: string
  group_type: string
  asset_type: string
  name: string
  status: ArkAssetStatus
  is_usable: boolean
  source_url: string
  remote_url: string
  error_code: string
  error_message: string
  cast_asset_id: number | null
  local_image_path: string
  project_name: string
  remote_created_at: string
  last_synced_at: string
  created_at: string
  updated_at: string
  cast_asset?: {
    id: number
    name: string
    en_name: string
    role: string
    series: string
    image_path: string
    image_url: string
  } | null
}

export interface ArkAssetConfig {
  enabled: boolean
  configured: boolean
  access_key_id: string
  has_secret_key: boolean
  secret_key_masked: string
  region: string
  project_name: string
  group_type: string
  default_group_id: string
  default_group_name: string
  quota_limit: number
  use_for_seedance: boolean
  summary?: ArkQuotaSummary
}

export interface ArkQuotaSummary {
  total: number
  active: number
  processing: number
  failed: number
  deleted: number
  bound: number
  unbound: number
  quota_limit: number
}

export interface ArkAssetGroupItem {
  id: string
  name: string
  description: string
  group_type: string
  project_name: string
  create_time: string
}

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
  ark_asset?: ArkAssetBinding | null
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
      ark_config?: ArkAssetConfig
      ark_summary?: ArkQuotaSummary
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

  del: (id: number, opts?: { deleteRemote?: boolean }) =>
    api.del(`/cast-assets/${id}${opts?.deleteRemote ? '?delete_remote=1' : ''}`),

  createLineup: (payload: { name: string; description?: string; asset_ids: number[] }) =>
    api.post<CastLineupItem>('/cast-assets/lineups', payload),

  patchLineup: (lid: number, payload: { name?: string; description?: string; asset_ids?: number[] }) =>
    api.patch<CastLineupItem>(`/cast-assets/lineups/${lid}`, payload),

  deleteLineup: (lid: number) => api.del(`/cast-assets/lineups/${lid}`),

  // ─── 火山方舟（Volcengine Ark）私域素材库 API ───
  arkGetConfig: () => api.get<ArkAssetConfig>('/cast-assets/ark/config'),

  arkSaveConfig: (payload: Record<string, any>) =>
    api.put<ArkAssetConfig>('/cast-assets/ark/config', payload),

  arkTestConnection: (payload?: Record<string, any>) =>
    api.post<{
      ok: boolean
      message: string
      group_count: number
      asset_count: number
      active_count: number
      processing_count: number
      failed_count: number
      groups: ArkAssetGroupItem[]
    }>('/cast-assets/ark/test', payload || {}),

  arkListGroups: () =>
    api.get<{ groups: ArkAssetGroupItem[]; config: ArkAssetConfig }>('/cast-assets/ark/groups'),

  arkCreateGroup: (payload: { name: string; description?: string; group_type?: string; set_default?: boolean }) =>
    api.post<{ group: ArkAssetGroupItem; config: ArkAssetConfig }>('/cast-assets/ark/groups', payload),

  arkDeleteGroup: (groupId: string) =>
    api.del<{ deleted: boolean; group_id: string }>(`/cast-assets/ark/groups/${encodeURIComponent(groupId)}`),

  arkListAssets: (opts?: { includeDeleted?: boolean }) =>
    api.get<{ items: ArkAssetBinding[]; summary: ArkQuotaSummary; config: ArkAssetConfig }>(
      `/cast-assets/ark/assets${opts?.includeDeleted ? '?include_deleted=1' : ''}`,
    ),

  arkSyncAll: (payload?: { group_id?: string }) =>
    api.post<{
      groups: ArkAssetGroupItem[]
      synced_count: number
      items: ArkAssetBinding[]
      summary: ArkQuotaSummary
      config: ArkAssetConfig
    }>('/cast-assets/ark/sync', payload || {}),

  arkSyncOne: (arkAssetId: string) =>
    api.post<{ ark_asset: ArkAssetBinding; summary: ArkQuotaSummary }>(
      `/cast-assets/ark/assets/${encodeURIComponent(arkAssetId)}/sync`,
      {},
    ),

  arkUploadCastAsset: (payload: { cast_asset_id: number; group_id?: string; name?: string; replace_existing?: boolean }) =>
    api.post<{ ark_asset: ArkAssetBinding; character: CastAssetItem | null; summary: ArkQuotaSummary }>(
      '/cast-assets/ark/upload',
      payload,
    ),

  arkBindAsset: (arkAssetId: string, castAssetId: number | null) =>
    api.post<{ ark_asset: ArkAssetBinding; character: CastAssetItem | null; summary: ArkQuotaSummary }>(
      `/cast-assets/ark/assets/${encodeURIComponent(arkAssetId)}/bind`,
      { cast_asset_id: castAssetId },
    ),

  arkDeleteAsset: (arkAssetId: string, opts?: { localOnly?: boolean }) =>
    api.del<{ deleted: boolean; ark_asset_id: string; cast_asset_id: number | null; remote_deleted: boolean; character: CastAssetItem | null; summary: ArkQuotaSummary }>(
      `/cast-assets/ark/assets/${encodeURIComponent(arkAssetId)}${opts?.localOnly ? '?local_only=1' : ''}`,
    ),
}
