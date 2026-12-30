/**
 * 火山方舟（Volcengine Ark）私域素材库（Private Virtual Avatar / Asset Library）对接服务
 *
 * 官方文档：https://docs.volcengine.com/docs/ark/private-virtual-avatar-library-guide-preview?lang=zh
 * 控制面协议：POST https://ark.<region>.volcengineapi.com/?Action=<Action>&Version=2024-01-01
 * 鉴权协议：火山引擎 OpenAPI V4 HMAC-SHA256 签名（零外部 SDK 依赖，基于 Node crypto）
 *
 * 核心能力与业务约束：
 * 1. 素材组管理：ListAssetGroups / CreateAssetGroup / DeleteAssetGroup（默认 GroupType = 'AIGC'）
 * 2. 素材上传与删旧重传：CreateAsset（仅接受公网 URL，自动复用 PUBLIC_BASE_URL 或云存储临时中转）
 * 3. 状态同步与后台轮询：GetAsset / ListAssets，异步审核完成后自动从 Processing → Active / Failed
 * 4. 额度释放：DeleteAsset 删除字节侧资产并释放账号额度，保留本地人物资产库数据，支持随时重新上传
 * 5. 资产-人物关联：支持将本地 cast_assets 角色与字节远端资产绑定/解绑/重绑
 * 6. 严格 Active 门禁：仅当 status === 'Active' 时允许生成与使用 asset://<ark_asset_id> 供 Seedance 推理
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { and, desc, eq, inArray, ne } from 'drizzle-orm'
import { db, schema } from '../db/index.js'
import { maskApiKey } from '../routes/aiConfigs.js'
import { signPublicStaticUrl } from '../middleware/auth.js'
import { DATA_ROOT, STORAGE_ROOT } from '../utils/paths.js'
import { now } from '../utils/response.js'
import { isMediaRelayReady, uploadLocalMediaToRelay } from './media-relay.js'

const ARK_ASSET_SETTINGS_KEY = 'volcengine_ark_asset_config'
const ARK_API_VERSION = '2024-01-01'
const ARK_SERVICE_NAME = 'ark'
const DEFAULT_GROUP_NAME = '拓途短剧工作台-人物资产库'
const MAX_IMAGE_BYTES = 30 * 1024 * 1024 // 火山方舟单图上限 30MB
const ALLOWED_IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.tiff', '.tif', '.gif', '.heic', '.heif'])

export type VolcengineArkAssetStatus = 'Processing' | 'Active' | 'Failed' | 'Deleted'
export type VolcengineArkAssetType = 'Image' | 'Video' | 'Audio'

export interface VolcengineArkAssetConfig {
  enabled: boolean
  accessKeyId: string
  secretAccessKey: string
  region: string
  projectName: string
  groupType: string
  defaultGroupId: string
  defaultGroupName: string
  quotaLimit: number
  useForSeedance: boolean
}

export interface RedactedVolcengineArkAssetConfig {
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
}

export interface RemoteArkAssetGroup {
  id: string
  name: string
  description: string
  group_type: string
  project_name: string
  create_time: string
}

export interface RemoteArkAssetItem {
  id: string
  group_id: string
  name: string
  asset_type: VolcengineArkAssetType
  status: VolcengineArkAssetStatus
  url: string
  error_code: string
  error_message: string
  project_name: string
  create_time: string
}

export interface ArkAssetBindingSummary {
  id: number
  ark_asset_id: string
  asset_uri: string | null
  ark_group_id: string
  ark_group_name: string
  group_type: string
  asset_type: string
  name: string
  status: VolcengineArkAssetStatus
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
}

export interface ArkAssetQuotaSummary {
  total: number
  active: number
  processing: number
  failed: number
  deleted: number
  bound: number
  unbound: number
  quota_limit: number
}

export class VolcengineArkApiError extends Error {
  code: string
  httpStatus: number
  requestId: string
  action: string

  constructor(message: string, opts: { code?: string; httpStatus?: number; requestId?: string; action?: string }) {
    super(message)
    this.name = 'VolcengineArkApiError'
    this.code = opts.code || 'UnknownError'
    this.httpStatus = opts.httpStatus || 500
    this.requestId = opts.requestId || ''
    this.action = opts.action || ''
  }
}

export type ArkFetchImpl = typeof fetch

// ─── 配置持久化（app_settings） ──────────────────────────────────────────────

export function getVolcengineArkAssetConfig(): VolcengineArkAssetConfig {
  const row = db.select().from(schema.appSettings)
    .where(eq(schema.appSettings.key, ARK_ASSET_SETTINGS_KEY))
    .get()
  const defaults: VolcengineArkAssetConfig = {
    enabled: false,
    accessKeyId: '',
    secretAccessKey: '',
    region: 'cn-beijing',
    projectName: 'default',
    groupType: 'AIGC',
    defaultGroupId: '',
    defaultGroupName: '',
    quotaLimit: 0,
    useForSeedance: true,
  }
  if (!row?.value) return defaults
  try {
    const p = JSON.parse(row.value)
    const quotaNum = Number(p?.quotaLimit)
    return {
      enabled: Boolean(p?.enabled),
      accessKeyId: String(p?.accessKeyId || '').trim(),
      secretAccessKey: String(p?.secretAccessKey || '').trim(),
      region: String(p?.region || 'cn-beijing').trim() || 'cn-beijing',
      projectName: String(p?.projectName || 'default').trim() || 'default',
      groupType: String(p?.groupType || 'AIGC').trim() || 'AIGC',
      defaultGroupId: String(p?.defaultGroupId || '').trim(),
      defaultGroupName: String(p?.defaultGroupName || '').trim(),
      quotaLimit: Number.isFinite(quotaNum) && quotaNum >= 0 ? Math.floor(quotaNum) : 0,
      useForSeedance: p?.useForSeedance !== false,
    }
  } catch {
    return defaults
  }
}

export function isVolcengineArkAssetReady(cfg = getVolcengineArkAssetConfig()): boolean {
  return Boolean(cfg.enabled && cfg.accessKeyId && cfg.secretAccessKey)
}

export function getRedactedVolcengineArkAssetConfig(): RedactedVolcengineArkAssetConfig {
  const cfg = getVolcengineArkAssetConfig()
  return {
    enabled: cfg.enabled,
    configured: isVolcengineArkAssetReady(cfg),
    access_key_id: cfg.accessKeyId,
    has_secret_key: Boolean(cfg.secretAccessKey),
    secret_key_masked: maskApiKey(cfg.secretAccessKey),
    region: cfg.region,
    project_name: cfg.projectName,
    group_type: cfg.groupType,
    default_group_id: cfg.defaultGroupId,
    default_group_name: cfg.defaultGroupName,
    quota_limit: cfg.quotaLimit,
    use_for_seedance: cfg.useForSeedance,
  }
}

export function saveVolcengineArkAssetConfig(input: Record<string, any>): RedactedVolcengineArkAssetConfig {
  const prev = getVolcengineArkAssetConfig()
  const nextSecret = input.clear_secret_key === true
    ? ''
    : (typeof input.secret_access_key === 'string' && input.secret_access_key.trim() !== ''
        ? input.secret_access_key.trim()
        : prev.secretAccessKey)

  const rawQuota = 'quota_limit' in input ? Number(input.quota_limit) : prev.quotaLimit
  const next: VolcengineArkAssetConfig = {
    enabled: 'enabled' in input ? Boolean(input.enabled) : prev.enabled,
    accessKeyId: 'access_key_id' in input ? String(input.access_key_id || '').trim() : prev.accessKeyId,
    secretAccessKey: nextSecret,
    region: ('region' in input ? String(input.region || '').trim() : prev.region) || 'cn-beijing',
    projectName: ('project_name' in input ? String(input.project_name || '').trim() : prev.projectName) || 'default',
    groupType: ('group_type' in input ? String(input.group_type || '').trim() : prev.groupType) || 'AIGC',
    defaultGroupId: 'default_group_id' in input ? String(input.default_group_id || '').trim() : prev.defaultGroupId,
    defaultGroupName: 'default_group_name' in input ? String(input.default_group_name || '').trim() : prev.defaultGroupName,
    quotaLimit: Number.isFinite(rawQuota) && rawQuota >= 0 ? Math.floor(rawQuota) : prev.quotaLimit,
    useForSeedance: 'use_for_seedance' in input ? Boolean(input.use_for_seedance) : prev.useForSeedance,
  }

  const value = JSON.stringify(next)
  db.insert(schema.appSettings)
    .values({ key: ARK_ASSET_SETTINGS_KEY, value, updatedAt: now() })
    .onConflictDoUpdate({
      target: schema.appSettings.key,
      set: { value, updatedAt: now() },
    })
    .run()

  return getRedactedVolcengineArkAssetConfig()
}

function mergeDraftConfig(draftInput?: Record<string, any>): VolcengineArkAssetConfig {
  const saved = getVolcengineArkAssetConfig()
  if (!draftInput) return saved
  const draftSecret = typeof draftInput.secret_access_key === 'string' && draftInput.secret_access_key.trim()
    ? draftInput.secret_access_key.trim()
    : saved.secretAccessKey
  return {
    enabled: true,
    accessKeyId: String(draftInput.access_key_id ?? saved.accessKeyId).trim(),
    secretAccessKey: draftSecret,
    region: String(draftInput.region ?? saved.region).trim() || 'cn-beijing',
    projectName: String(draftInput.project_name ?? saved.projectName).trim() || 'default',
    groupType: String(draftInput.group_type ?? saved.groupType).trim() || 'AIGC',
    defaultGroupId: String(draftInput.default_group_id ?? saved.defaultGroupId).trim(),
    defaultGroupName: String(draftInput.default_group_name ?? saved.defaultGroupName).trim(),
    quotaLimit: Number.isFinite(Number(draftInput.quota_limit)) ? Math.max(0, Math.floor(Number(draftInput.quota_limit))) : saved.quotaLimit,
    useForSeedance: draftInput.use_for_seedance !== undefined ? Boolean(draftInput.use_for_seedance) : saved.useForSeedance,
  }
}

function assertConfigured(cfg: VolcengineArkAssetConfig) {
  if (!cfg.accessKeyId || !cfg.secretAccessKey) {
    throw new Error('请先在「设置 → 存储位置 → 火山方舟私域素材库」填写火山引擎 AccessKey ID 与 Secret Access Key')
  }
}

// ─── 火山引擎 OpenAPI V4 HMAC-SHA256 签名（零依赖） ────────────────────────────

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest()
}

function sha256Hex(data: Buffer | string): string {
  return crypto.createHash('sha256').update(data).digest('hex')
}

function encodeRfc3986(str: string): string {
  return encodeURIComponent(str).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
}

function formatVolcDates(date = new Date()): { xDate: string; shortDate: string } {
  const xDate = date.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
  return { xDate, shortDate: xDate.slice(0, 8) }
}

/**
 * 构造符合火山引擎 OpenAPI V4 规范的签名请求。
 * 注意：火山引擎签名派生键直接使用 SK（无 AWS4 前缀），终止符为 "request"。
 */
export function buildSignedVolcengineArkRequest(opts: {
  accessKeyId: string
  secretAccessKey: string
  region?: string
  action: string
  version?: string
  body?: Record<string, unknown>
  nowDate?: Date
}): { url: string; method: 'POST'; headers: Record<string, string>; body: string } {
  const region = (opts.region || 'cn-beijing').trim() || 'cn-beijing'
  const version = opts.version || ARK_API_VERSION
  const host = `ark.${region}.volcengineapi.com`
  const method = 'POST' as const
  const canonicalUri = '/'

  const queryParams: Record<string, string> = {
    Action: opts.action,
    Version: version,
  }
  const canonicalQuery = Object.keys(queryParams)
    .sort()
    .map(k => `${encodeRfc3986(k)}=${encodeRfc3986(queryParams[k])}`)
    .join('&')

  const bodyStr = JSON.stringify(opts.body ?? {})
  const payloadHash = sha256Hex(bodyStr)
  const { xDate, shortDate } = formatVolcDates(opts.nowDate)
  const contentType = 'application/json; charset=utf-8'

  const signHeaders: Record<string, string> = {
    'content-type': contentType,
    host,
    'x-content-sha256': payloadHash,
    'x-date': xDate,
  }
  const sortedKeys = Object.keys(signHeaders).sort()
  const signedHeaders = sortedKeys.join(';')
  const canonicalHeaders = sortedKeys.map(k => `${k}:${signHeaders[k]}\n`).join('')

  const canonicalRequest = [
    method,
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n')

  const credentialScope = `${shortDate}/${region}/${ARK_SERVICE_NAME}/request`
  const stringToSign = [
    'HMAC-SHA256',
    xDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n')

  const kDate = hmacSha256(opts.secretAccessKey, shortDate)
  const kRegion = hmacSha256(kDate, region)
  const kService = hmacSha256(kRegion, ARK_SERVICE_NAME)
  const kSigning = hmacSha256(kService, 'request')
  const signature = hmacSha256(kSigning, stringToSign).toString('hex')

  const authorization = `HMAC-SHA256 Credential=${opts.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`

  return {
    url: `https://${host}/?${canonicalQuery}`,
    method,
    headers: {
      'Content-Type': contentType,
      Host: host,
      'X-Date': xDate,
      'X-Content-Sha256': payloadHash,
      Authorization: authorization,
    },
    body: bodyStr,
  }
}

async function callVolcengineArkApi<T = any>(
  cfg: VolcengineArkAssetConfig,
  action: string,
  body: Record<string, unknown>,
  fetchImpl: ArkFetchImpl = fetch,
  timeoutMs = 30_000,
): Promise<{ result: T; requestId: string }> {
  assertConfigured(cfg)
  const req = buildSignedVolcengineArkRequest({
    accessKeyId: cfg.accessKeyId,
    secretAccessKey: cfg.secretAccessKey,
    region: cfg.region,
    action,
    body,
  })
  const resp = await fetchImpl(req.url, {
    method: req.method,
    headers: req.headers,
    body: req.body,
    signal: AbortSignal.timeout(timeoutMs),
  })
  const text = await resp.text()
  let json: any = null
  try {
    json = text ? JSON.parse(text) : {}
  } catch {
    throw new VolcengineArkApiError(`火山方舟 ${action} 返回非 JSON 响应 (HTTP ${resp.status}): ${text.slice(0, 200)}`, {
      code: 'InvalidResponse',
      httpStatus: resp.status,
      action,
    })
  }
  const meta = json?.ResponseMetadata || {}
  const requestId = String(meta.RequestId || '')
  const err = meta.Error
  if (!resp.ok || err) {
    const code = String(err?.Code || `HTTP_${resp.status}`)
    const msg = String(err?.Message || json?.message || text.slice(0, 240) || `HTTP ${resp.status}`)
    const codeLower = code.toLowerCase()
    let hint = ''
    if (codeLower.includes('subscriptionrequired')) {
      hint = '（请在火山方舟控制台开通私域素材库对应的高级/尊享创作权益包后再重试）'
    } else if (codeLower.includes('quota') || codeLower.includes('limitexceeded') || codeLower.includes('toomany')) {
      hint = '（云端素材数量已达账号额度上限，请先在「字节素材库」中删除暂不使用的云端资产释放额度后再上传）'
    }
    throw new VolcengineArkApiError(`火山方舟 ${action} 失败 [${code}]: ${msg}${hint}`, {
      code,
      httpStatus: resp.status,
      requestId,
      action,
    })
  }
  return { result: (json?.Result ?? {}) as T, requestId }
}

// ─── 远端字段归一化 ───────────────────────────────────────────────────────────

export function normalizeArkAssetStatus(raw: unknown): VolcengineArkAssetStatus {
  const v = String(raw || '').trim().toLowerCase()
  if (v === 'active' || v === 'ready' || v === 'succeeded') return 'Active'
  if (v === 'failed' || v === 'error' || v === 'rejected') return 'Failed'
  if (v === 'deleted' || v === 'removed') return 'Deleted'
  return 'Processing'
}

function normalizeRemoteGroup(raw: any): RemoteArkAssetGroup {
  return {
    id: String(raw?.Id || raw?.id || '').trim(),
    name: String(raw?.Name || raw?.name || '').trim(),
    description: String(raw?.Description || raw?.description || '').trim(),
    group_type: String(raw?.GroupType || raw?.groupType || 'AIGC').trim(),
    project_name: String(raw?.ProjectName || raw?.projectName || 'default').trim(),
    create_time: String(raw?.CreateTime || raw?.createTime || '').trim(),
  }
}

function normalizeRemoteAsset(raw: any): RemoteArkAssetItem {
  const errObj = raw?.Error && typeof raw.Error === 'object' ? raw.Error : null
  const rawType = String(raw?.AssetType || raw?.assetType || 'Image').trim()
  const assetType: VolcengineArkAssetType = rawType === 'Video' || rawType === 'Audio' ? rawType : 'Image'
  return {
    id: String(raw?.Id || raw?.id || '').trim(),
    group_id: String(raw?.GroupId || raw?.groupId || '').trim(),
    name: String(raw?.Name || raw?.name || '').trim(),
    asset_type: assetType,
    status: normalizeArkAssetStatus(raw?.Status ?? raw?.status),
    url: String(raw?.URL || raw?.Url || raw?.url || '').trim(),
    error_code: String(errObj?.Code || raw?.ErrorCode || '').trim(),
    error_message: String(errObj?.Message || raw?.ErrorMessage || '').trim(),
    project_name: String(raw?.ProjectName || raw?.projectName || 'default').trim(),
    create_time: String(raw?.CreateTime || raw?.createTime || '').trim(),
  }
}

function isNotFoundArkError(err: unknown): boolean {
  if (!(err instanceof VolcengineArkApiError)) return false
  const code = err.code.toLowerCase()
  return err.httpStatus === 404 || code.includes('notfound') || code.includes('not_found') || code.includes('doesnotexist')
}

// ─── 远端 OpenAPI 封装 ────────────────────────────────────────────────────────

export async function listRemoteAssetGroups(
  cfg = getVolcengineArkAssetConfig(),
  opts?: { groupType?: string; fetchImpl?: ArkFetchImpl },
): Promise<RemoteArkAssetGroup[]> {
  const groupType = (opts?.groupType || cfg.groupType || 'AIGC').trim() || 'AIGC'
  const out: RemoteArkAssetGroup[] = []
  let pageNumber = 1
  const pageSize = 50
  for (let i = 0; i < 20; i++) {
    const body: Record<string, unknown> = {
      Filter: { GroupType: groupType },
      PageNumber: pageNumber,
      PageSize: pageSize,
    }
    if (cfg.projectName && cfg.projectName !== 'default') {
      body.ProjectName = cfg.projectName
    }
    const { result } = await callVolcengineArkApi<any>(cfg, 'ListAssetGroups', body, opts?.fetchImpl)
    const items = Array.isArray(result?.Items) ? result.Items : []
    for (const item of items) {
      const normalized = normalizeRemoteGroup(item)
      if (normalized.id) out.push(normalized)
    }
    const total = Number(result?.TotalCount ?? items.length)
    if (items.length < pageSize || out.length >= total) break
    pageNumber += 1
  }
  return out
}

export async function createRemoteAssetGroup(
  input: { name: string; description?: string; groupType?: string; projectName?: string },
  cfg = getVolcengineArkAssetConfig(),
  fetchImpl: ArkFetchImpl = fetch,
): Promise<RemoteArkAssetGroup> {
  const name = String(input.name || '').trim().slice(0, 64)
  if (!name) throw new Error('素材组名称不能为空')
  const groupType = (input.groupType || cfg.groupType || 'AIGC').trim() || 'AIGC'
  const projectName = (input.projectName || cfg.projectName || 'default').trim() || 'default'
  const body: Record<string, unknown> = {
    Name: name,
    GroupType: groupType,
    ProjectName: projectName,
  }
  if (input.description?.trim()) {
    body.Description = input.description.trim().slice(0, 200)
  }
  const { result } = await callVolcengineArkApi<any>(cfg, 'CreateAssetGroup', body, fetchImpl)
  const id = String(result?.Id || result?.id || '').trim()
  if (!id) throw new Error('火山方舟 CreateAssetGroup 未返回素材组 Id')
  return {
    id,
    name,
    description: String(input.description || '').trim(),
    group_type: groupType,
    project_name: projectName,
    create_time: now(),
  }
}

export async function deleteRemoteAssetGroup(
  groupId: string,
  cfg = getVolcengineArkAssetConfig(),
  fetchImpl: ArkFetchImpl = fetch,
): Promise<{ deleted: boolean; group_id: string }> {
  const cleanId = String(groupId || '').trim()
  if (!cleanId) throw new Error('素材组 ID 不能为空')
  const body: Record<string, unknown> = { Id: cleanId }
  if (cfg.projectName && cfg.projectName !== 'default') {
    body.ProjectName = cfg.projectName
  }
  try {
    await callVolcengineArkApi(cfg, 'DeleteAssetGroup', body, fetchImpl)
  } catch (err) {
    if (!isNotFoundArkError(err)) throw err
  }
  // 清理本地该组对应的远端映射，并重置默认组配置（如命中）
  db.delete(schema.volcengineArkAssets)
    .where(eq(schema.volcengineArkAssets.arkGroupId, cleanId))
    .run()
  if (cfg.defaultGroupId === cleanId) {
    saveVolcengineArkAssetConfig({ default_group_id: '', default_group_name: '' })
  }
  return { deleted: true, group_id: cleanId }
}

export async function listRemoteAssets(
  cfg = getVolcengineArkAssetConfig(),
  opts?: { groupType?: string; groupId?: string; statuses?: VolcengineArkAssetStatus[]; fetchImpl?: ArkFetchImpl },
): Promise<RemoteArkAssetItem[]> {
  const groupType = (opts?.groupType || cfg.groupType || 'AIGC').trim() || 'AIGC'
  const filter: Record<string, unknown> = { GroupType: groupType }
  if (opts?.groupId?.trim()) {
    filter.GroupIds = [opts.groupId.trim()]
  }
  if (opts?.statuses?.length) {
    filter.Statuses = opts.statuses
  }
  const out: RemoteArkAssetItem[] = []
  let pageNumber = 1
  const pageSize = 50
  for (let i = 0; i < 40; i++) {
    const body: Record<string, unknown> = {
      Filter: filter,
      PageNumber: pageNumber,
      PageSize: pageSize,
    }
    if (cfg.projectName && cfg.projectName !== 'default') {
      body.ProjectName = cfg.projectName
    }
    const { result } = await callVolcengineArkApi<any>(cfg, 'ListAssets', body, opts?.fetchImpl)
    const items = Array.isArray(result?.Items) ? result.Items : []
    for (const item of items) {
      const normalized = normalizeRemoteAsset(item)
      if (normalized.id) out.push(normalized)
    }
    const total = Number(result?.TotalCount ?? items.length)
    if (items.length < pageSize || out.length >= total) break
    pageNumber += 1
  }
  return out
}

export async function getRemoteAsset(
  arkAssetId: string,
  cfg = getVolcengineArkAssetConfig(),
  fetchImpl: ArkFetchImpl = fetch,
): Promise<RemoteArkAssetItem> {
  const cleanId = String(arkAssetId || '').trim()
  if (!cleanId) throw new Error('素材 ID 不能为空')
  const body: Record<string, unknown> = { Id: cleanId }
  if (cfg.projectName && cfg.projectName !== 'default') {
    body.ProjectName = cfg.projectName
  }
  const { result } = await callVolcengineArkApi<any>(cfg, 'GetAsset', body, fetchImpl)
  const normalized = normalizeRemoteAsset({ Id: cleanId, ...result })
  return normalized
}

export async function createRemoteAsset(
  input: {
    groupId: string
    url: string
    assetType?: VolcengineArkAssetType
    name?: string
    projectName?: string
  },
  cfg = getVolcengineArkAssetConfig(),
  fetchImpl: ArkFetchImpl = fetch,
): Promise<{ id: string }> {
  const groupId = String(input.groupId || '').trim()
  const url = String(input.url || '').trim()
  if (!groupId) throw new Error('素材组 GroupId 不能为空')
  if (!/^https?:\/\//i.test(url)) {
    throw new Error('火山方舟 CreateAsset 仅支持公网 http(s) URL，不支持 Base64 或本地相对路径')
  }
  const body: Record<string, unknown> = {
    GroupId: groupId,
    URL: url,
    AssetType: input.assetType || 'Image',
    ProjectName: (input.projectName || cfg.projectName || 'default').trim() || 'default',
  }
  if (input.name?.trim()) {
    body.Name = input.name.trim().slice(0, 64)
  }
  const { result } = await callVolcengineArkApi<any>(cfg, 'CreateAsset', body, fetchImpl, 60_000)
  const id = String(result?.Id || result?.id || '').trim()
  if (!id) throw new Error('火山方舟 CreateAsset 未返回素材 Id')
  return { id }
}

export async function deleteRemoteAsset(
  arkAssetId: string,
  cfg = getVolcengineArkAssetConfig(),
  fetchImpl: ArkFetchImpl = fetch,
): Promise<void> {
  const cleanId = String(arkAssetId || '').trim()
  if (!cleanId) return
  const body: Record<string, unknown> = { Id: cleanId }
  if (cfg.projectName && cfg.projectName !== 'default') {
    body.ProjectName = cfg.projectName
  }
  await callVolcengineArkApi(cfg, 'DeleteAsset', body, fetchImpl)
}

export async function testVolcengineArkConnection(
  draftInput?: Record<string, any>,
  fetchImpl: ArkFetchImpl = fetch,
): Promise<{
  ok: boolean
  message: string
  group_count: number
  asset_count: number
  active_count: number
  processing_count: number
  failed_count: number
  groups: RemoteArkAssetGroup[]
}> {
  const cfg = mergeDraftConfig(draftInput)
  assertConfigured(cfg)
  try {
    const groups = await listRemoteAssetGroups(cfg, { fetchImpl })
    const assets = await listRemoteAssets(cfg, { fetchImpl })
    const active = assets.filter(a => a.status === 'Active').length
    const processing = assets.filter(a => a.status === 'Processing').length
    const failed = assets.filter(a => a.status === 'Failed').length
    return {
      ok: true,
      message: `火山方舟私域素材库连接成功（${cfg.region}）：已有 ${groups.length} 个素材组、${assets.length} 个云端资产（Active ${active} / 审核中 ${processing} / 失败 ${failed}）`,
      group_count: groups.length,
      asset_count: assets.length,
      active_count: active,
      processing_count: processing,
      failed_count: failed,
      groups,
    }
  } catch (err: any) {
    return {
      ok: false,
      message: err?.message || '火山方舟素材库连接失败，请核对 AccessKey ID / Secret Access Key 与 IAM 权限（ArkFullAccess / Asset 权限）',
      group_count: 0,
      asset_count: 0,
      active_count: 0,
      processing_count: 0,
      failed_count: 0,
      groups: [],
    }
  }
}

// ─── DB 格式化与聚合查询 ───────────────────────────────────────────────────────

export function normalizeStaticRelativePath(raw: string | null | undefined): string {
  const clean = String(raw || '').trim().split('?')[0].replace(/^\/+/, '')
  return clean
}

export function formatArkAssetRow(row: typeof schema.volcengineArkAssets.$inferSelect): ArkAssetBindingSummary {
  const status = normalizeArkAssetStatus(row.status)
  const isUsable = status === 'Active'
  return {
    id: row.id,
    ark_asset_id: row.arkAssetId,
    // 严格门禁：仅当状态为 Active 时暴露可用的 asset://<id> URI
    asset_uri: isUsable ? `asset://${row.arkAssetId}` : null,
    ark_group_id: row.arkGroupId || '',
    ark_group_name: row.arkGroupName || '',
    group_type: row.groupType || 'AIGC',
    asset_type: row.assetType || 'Image',
    name: row.name || '',
    status,
    is_usable: isUsable,
    source_url: row.sourceUrl || '',
    remote_url: row.remoteUrl || '',
    error_code: row.errorCode || '',
    error_message: row.errorMessage || '',
    cast_asset_id: row.castAssetId ?? null,
    local_image_path: row.localImagePath || '',
    project_name: row.projectName || 'default',
    remote_created_at: row.remoteCreatedAt || '',
    last_synced_at: row.lastSyncedAt,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  }
}

function statusSortPriority(status: string): number {
  if (status === 'Active') return 4
  if (status === 'Processing') return 3
  if (status === 'Failed') return 2
  return 1
}

/**
 * 批量查询 cast_asset_id -> 最佳关联字节资产摘要（排除 Deleted 优先返回 Active > Processing > Failed）。
 */
export function getArkAssetMapByCastAssetIds(castAssetIds?: number[]): Map<number, ArkAssetBindingSummary> {
  const rows = castAssetIds && castAssetIds.length > 0
    ? db.select().from(schema.volcengineArkAssets)
        .where(inArray(schema.volcengineArkAssets.castAssetId, castAssetIds))
        .orderBy(desc(schema.volcengineArkAssets.id))
        .all()
    : db.select().from(schema.volcengineArkAssets)
        .orderBy(desc(schema.volcengineArkAssets.id))
        .all()

  const map = new Map<number, ArkAssetBindingSummary>()
  for (const row of rows) {
    if (!row.castAssetId) continue
    const formatted = formatArkAssetRow(row)
    if (formatted.status === 'Deleted') continue
    const prev = map.get(row.castAssetId)
    if (!prev || statusSortPriority(formatted.status) > statusSortPriority(prev.status)) {
      map.set(row.castAssetId, formatted)
    }
  }
  return map
}

export function getArkAssetForCastAsset(castAssetId: number): ArkAssetBindingSummary | null {
  return getArkAssetMapByCastAssetIds([castAssetId]).get(castAssetId) ?? null
}

/**
 * 按本地图片路径（或跨目录同图 SHA-256）查询该图对应的最佳字节方舟资产状态（排除 Deleted）。
 * 用于原创短剧角色、造型卡、复刻工作室造型照、独立人物资产库跨处展示实时状态。
 */
export function getArkAssetByLocalImage(imagePathOrUrl: string | null | undefined): ArkAssetBindingSummary | null {
  const norm = normalizeStaticRelativePath(imagePathOrUrl)
  if (!norm || /^https?:\/\//i.test(norm) || norm.startsWith('data:')) return null

  let rows = db.select().from(schema.volcengineArkAssets)
    .where(eq(schema.volcengineArkAssets.localImagePath, norm))
    .orderBy(desc(schema.volcengineArkAssets.id))
    .all()
    .filter(r => normalizeArkAssetStatus(r.status) !== 'Deleted')

  if (!rows.length) {
    backfillMissingArkImageHashes()
    const sha = computeLocalFileSha256(norm)
    if (sha) {
      rows = db.select().from(schema.volcengineArkAssets)
        .where(eq(schema.volcengineArkAssets.imageSha256, sha))
        .orderBy(desc(schema.volcengineArkAssets.id))
        .all()
        .filter(r => normalizeArkAssetStatus(r.status) !== 'Deleted')
    }
  }
  if (!rows.length) return null

  let best = formatArkAssetRow(rows[0])
  for (let i = 1; i < rows.length; i++) {
    const cur = formatArkAssetRow(rows[i])
    if (statusSortPriority(cur.status) > statusSortPriority(best.status)) {
      best = cur
    }
  }
  return best
}

export function computeArkQuotaSummary(
  rows: Array<typeof schema.volcengineArkAssets.$inferSelect>,
  quotaLimit = getVolcengineArkAssetConfig().quotaLimit,
): ArkAssetQuotaSummary {
  let active = 0
  let processing = 0
  let failed = 0
  let deleted = 0
  let bound = 0
  let unbound = 0
  for (const row of rows) {
    const st = normalizeArkAssetStatus(row.status)
    if (st === 'Deleted') {
      deleted += 1
      continue
    }
    if (st === 'Active') active += 1
    else if (st === 'Processing') processing += 1
    else if (st === 'Failed') failed += 1
    if (row.castAssetId) bound += 1
    else unbound += 1
  }
  return {
    total: active + processing + failed,
    active,
    processing,
    failed,
    deleted,
    bound,
    unbound,
    quota_limit: quotaLimit,
  }
}

export function listLocalMirroredArkAssets(opts?: { includeDeleted?: boolean }) {
  const allRows = db.select().from(schema.volcengineArkAssets)
    .orderBy(desc(schema.volcengineArkAssets.id))
    .all()
  const castRows = db.select().from(schema.castAssets).all()
  const castMap = new Map(castRows.map(c => [c.id, c]))
  const visibleRows = opts?.includeDeleted
    ? allRows
    : allRows.filter(r => normalizeArkAssetStatus(r.status) !== 'Deleted')

  const items = visibleRows.map(row => {
    const formatted = formatArkAssetRow(row)
    const linked = row.castAssetId ? castMap.get(row.castAssetId) : undefined
    return {
      ...formatted,
      cast_asset: linked
        ? {
            id: linked.id,
            name: linked.name,
            en_name: linked.enName || '',
            role: linked.role || '未分类',
            series: linked.series || '通用',
            image_path: linked.imagePath,
            image_url: linked.imagePath ? `/${linked.imagePath.replace(/^\/+/, '')}` : '',
          }
        : null,
    }
  })

  return {
    items,
    summary: computeArkQuotaSummary(allRows),
    config: getRedactedVolcengineArkAssetConfig(),
  }
}

// ─── 后台自动轮询 Processing → Active / Failed ────────────────────────────────

const activePollTimers = new Map<string, ReturnType<typeof setTimeout>>()

export function stopArkAssetStatusPoll(arkAssetId: string) {
  const timer = activePollTimers.get(arkAssetId)
  if (timer) {
    clearTimeout(timer)
    activePollTimers.delete(arkAssetId)
  }
}

export function scheduleArkAssetStatusPoll(arkAssetId: string, attempt = 0) {
  const cleanId = String(arkAssetId || '').trim()
  if (!cleanId || activePollTimers.has(cleanId)) return
  if (attempt >= 36) return // 约 3 分钟后自动停止后台轮询，用户可随时点「同步状态」手动查询

  const delayMs = attempt < 6 ? 3_000 : (attempt < 16 ? 5_000 : 8_000)
  const timer = setTimeout(() => {
    activePollTimers.delete(cleanId)
    void (async () => {
      try {
        const cfg = getVolcengineArkAssetConfig()
        if (!cfg.accessKeyId || !cfg.secretAccessKey) return
        const row = db.select().from(schema.volcengineArkAssets)
          .where(eq(schema.volcengineArkAssets.arkAssetId, cleanId))
          .get()
        if (!row || normalizeArkAssetStatus(row.status) !== 'Processing') return
        const updated = await syncArkAssetStatus(cleanId)
        if (updated.status === 'Processing') {
          scheduleArkAssetStatusPoll(cleanId, attempt + 1)
        }
      } catch (err: any) {
        console.warn(`[VolcengineArkAssets] poll ${cleanId} attempt=${attempt + 1} failed:`, err?.message || err)
        if (attempt < 12) {
          scheduleArkAssetStatusPoll(cleanId, attempt + 1)
        }
      }
    })()
  }, delayMs)
  timer.unref?.()
  activePollTimers.set(cleanId, timer)
}

export function resumePendingArkAssetPolls() {
  try {
    const cfg = getVolcengineArkAssetConfig()
    if (!cfg.accessKeyId || !cfg.secretAccessKey) return
    const pending = db.select().from(schema.volcengineArkAssets)
      .where(eq(schema.volcengineArkAssets.status, 'Processing'))
      .all()
    for (const row of pending) {
      scheduleArkAssetStatusPoll(row.arkAssetId, 0)
    }
    if (pending.length > 0) {
      console.log(`☁️ 已恢复 ${pending.length} 个火山方舟审核中（Processing）资产的后台状态同步`)
    }
  } catch (err: any) {
    console.warn('[VolcengineArkAssets] resumePendingArkAssetPolls failed:', err?.message || err)
  }
}

// ─── 文件内容 SHA-256 缓存（跨目录副本精准命中同一字节资产，如 remake/looks 与 cast-assets） ──

const fileSha256Cache = new Map<string, { mtimeMs: number; size: number; sha256: string }>()

export function computeLocalFileSha256(relOrAbs: string | null | undefined): string {
  const raw = String(relOrAbs || '').trim()
  if (!raw || /^https?:\/\//i.test(raw) || raw.startsWith('data:') || raw.startsWith('asset://')) return ''
  try {
    const abs = resolveAbsLocalFile(raw)
    if (!fs.existsSync(abs)) return ''
    const st = fs.statSync(abs)
    if (!st.isFile()) return ''
    const cached = fileSha256Cache.get(abs)
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return cached.sha256
    }
    const sha256 = crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex')
    fileSha256Cache.set(abs, { mtimeMs: st.mtimeMs, size: st.size, sha256 })
    return sha256
  } catch {
    return ''
  }
}

function backfillMissingArkImageHashes() {
  const rows = db.select().from(schema.volcengineArkAssets)
    .where(eq(schema.volcengineArkAssets.imageSha256, ''))
    .all()
  if (!rows.length) return
  for (const row of rows) {
    let targetPath = row.localImagePath || ''
    if (!targetPath && row.castAssetId) {
      const ca = db.select({ imagePath: schema.castAssets.imagePath }).from(schema.castAssets)
        .where(eq(schema.castAssets.id, row.castAssetId))
        .get()
      targetPath = ca?.imagePath || ''
    }
    if (!targetPath) continue
    const hash = computeLocalFileSha256(targetPath)
    if (!hash) continue
    db.update(schema.volcengineArkAssets)
      .set({
        localImagePath: normalizeStaticRelativePath(targetPath),
        imageSha256: hash,
      })
      .where(eq(schema.volcengineArkAssets.id, row.id))
      .run()
  }
}

// ─── 高层业务编排：上传 / 删旧重传 / 同步 / 绑定 / 删云端释额度 ────────────────

function resolveAbsLocalFile(relOrAbs: string): string {
  const clean = normalizeStaticRelativePath(relOrAbs)
  const abs = path.isAbsolute(relOrAbs)
    ? relOrAbs
    : (clean.startsWith('static/') ? path.resolve(DATA_ROOT, clean) : path.resolve(STORAGE_ROOT, clean))
  return abs
}

export async function resolvePublicUrlForCastAssetImage(
  imagePath: string,
  opts?: { customUrlResolver?: (localPath: string) => Promise<string> },
): Promise<string> {
  const raw = String(imagePath || '').trim()
  if (!raw) throw new Error('角色资产缺少图片路径')
  if (/^https?:\/\//i.test(raw)) return raw
  if (opts?.customUrlResolver) return opts.customUrlResolver(raw)

  const abs = resolveAbsLocalFile(raw)
  if (!fs.existsSync(abs)) {
    throw new Error(`本地角色图片不存在: ${raw}`)
  }
  const ext = path.extname(abs).toLowerCase()
  if (ext && !ALLOWED_IMAGE_EXTS.has(ext)) {
    throw new Error(`火山方舟素材库暂不支持图片格式 ${ext}（支持 JPG/PNG/WEBP/TIFF/GIF/HEIC）`)
  }
  const stat = fs.statSync(abs)
  if (stat.size > MAX_IMAGE_BYTES) {
    throw new Error(`图片体积 ${(stat.size / 1024 / 1024).toFixed(1)}MB 超过火山方舟 30MB 上限`)
  }

  const publicBase = (process.env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '')
  if (publicBase) {
    const clean = normalizeStaticRelativePath(raw)
    const p = clean.startsWith('/') ? clean : `/${clean}`
    return signPublicStaticUrl(`${publicBase}${p}`)
  }
  if (isMediaRelayReady()) {
    return uploadLocalMediaToRelay(raw)
  }
  throw new Error(
    '火山方舟 CreateAsset 仅支持公网可访问 URL（不支持 Base64）。请先前往「设置 → 存储位置 → 参考媒体云存储临时中转（S3/R2/OSS/COS）」启用云中转，或在 .env 配置 PUBLIC_BASE_URL。',
  )
}

async function ensureDefaultGroup(
  cfg: VolcengineArkAssetConfig,
  explicitGroupId?: string,
  fetchImpl: ArkFetchImpl = fetch,
): Promise<{ groupId: string; groupName: string }> {
  if (explicitGroupId?.trim()) {
    return {
      groupId: explicitGroupId.trim(),
      groupName: explicitGroupId.trim() === cfg.defaultGroupId ? (cfg.defaultGroupName || explicitGroupId.trim()) : explicitGroupId.trim(),
    }
  }
  if (cfg.defaultGroupId) {
    return {
      groupId: cfg.defaultGroupId,
      groupName: cfg.defaultGroupName || cfg.defaultGroupId,
    }
  }
  const existingGroups = await listRemoteAssetGroups(cfg, { fetchImpl })
  if (existingGroups.length > 0) {
    const picked = existingGroups[0]
    saveVolcengineArkAssetConfig({ default_group_id: picked.id, default_group_name: picked.name })
    return { groupId: picked.id, groupName: picked.name }
  }
  const created = await createRemoteAssetGroup(
    {
      name: DEFAULT_GROUP_NAME,
      description: '拓途短剧工作台独立人物资产库自动创建（Seedance 私域素材库）',
      groupType: cfg.groupType || 'AIGC',
      projectName: cfg.projectName || 'default',
    },
    cfg,
    fetchImpl,
  )
  saveVolcengineArkAssetConfig({ default_group_id: created.id, default_group_name: created.name })
  return { groupId: created.id, groupName: created.name }
}

/**
 * 通用本地图片直传火山方舟私域素材库（支持原创短剧角色、角色造型卡、复刻工作室造型照等任意本地定妆照，无需先手工导进全局人物资产库）。
 * 若同一张图（同路径或同 SHA-256）已上传过：
 * - replaceExisting=true：先 DeleteAsset 释放旧额度再上传；
 * - replaceExisting=false 且已 Active/Processing：直接拦截避免重复占额（或允许调用方查看已有资产）。
 */
export async function uploadLocalImageToArk(opts: {
  localImagePath: string
  name: string
  castAssetId?: number | null
  groupId?: string
  replaceExisting?: boolean
  disableAutoPoll?: boolean
  cfg?: VolcengineArkAssetConfig
  fetchImpl?: ArkFetchImpl
  customUrlResolver?: (localPath: string) => Promise<string>
}): Promise<ArkAssetBindingSummary> {
  const cfg = opts.cfg || getVolcengineArkAssetConfig()
  assertConfigured(cfg)
  const fetchImpl = opts.fetchImpl || fetch
  const localPathNorm = normalizeStaticRelativePath(opts.localImagePath)
  if (!localPathNorm) throw new Error('图片路径为空，无法上传至火山方舟')

  backfillMissingArkImageHashes()
  const imageSha256 = computeLocalFileSha256(localPathNorm)

  // 查找同路径、同 SHA-256 或同 castAssetId 的历史映射
  const existingMap = new Map<number, typeof schema.volcengineArkAssets.$inferSelect>()
  if (opts.castAssetId && opts.castAssetId > 0) {
    for (const r of db.select().from(schema.volcengineArkAssets).where(eq(schema.volcengineArkAssets.castAssetId, opts.castAssetId)).all()) {
      existingMap.set(r.id, r)
    }
  }
  for (const r of db.select().from(schema.volcengineArkAssets).where(eq(schema.volcengineArkAssets.localImagePath, localPathNorm)).all()) {
    existingMap.set(r.id, r)
  }
  if (imageSha256) {
    for (const r of db.select().from(schema.volcengineArkAssets).where(eq(schema.volcengineArkAssets.imageSha256, imageSha256)).all()) {
      existingMap.set(r.id, r)
    }
  }
  const existingBindings = Array.from(existingMap.values()).sort((a, b) => b.id - a.id)

  const activeOrPending = existingBindings.filter(r => {
    const st = normalizeArkAssetStatus(r.status)
    return st === 'Active' || st === 'Processing'
  })

  if (activeOrPending.length > 0 && !opts.replaceExisting) {
    const cur = activeOrPending[0]
    throw new Error(
      `「${opts.name}」对应图片已关联字节资产 ${cur.arkAssetId}（当前状态：${cur.status}）。为避免重复占用额度，请使用「重新上传（删旧传新）」或先删除字节资产。`,
    )
  }

  const toDeleteBeforeUpload = opts.replaceExisting
    ? existingBindings
    : existingBindings.filter(r => normalizeArkAssetStatus(r.status) === 'Failed' || normalizeArkAssetStatus(r.status) === 'Deleted')

  for (const oldRow of toDeleteBeforeUpload) {
    stopArkAssetStatusPoll(oldRow.arkAssetId)
    if (normalizeArkAssetStatus(oldRow.status) !== 'Deleted') {
      try {
        await deleteRemoteAsset(oldRow.arkAssetId, cfg, fetchImpl)
      } catch (err) {
        if (!isNotFoundArkError(err)) throw err
      }
    }
    db.delete(schema.volcengineArkAssets)
      .where(eq(schema.volcengineArkAssets.id, oldRow.id))
      .run()
  }

  // 若未显式传 castAssetId，尝试按相同路径或同 SHA-256 自动关联已有的 cast_assets（若有）
  let linkedCastAssetId: number | null = opts.castAssetId && opts.castAssetId > 0 ? opts.castAssetId : null
  if (!linkedCastAssetId) {
    const byPath = db.select({ id: schema.castAssets.id }).from(schema.castAssets)
      .where(eq(schema.castAssets.imagePath, localPathNorm))
      .get()
    if (byPath) linkedCastAssetId = byPath.id
  }

  const { groupId, groupName } = await ensureDefaultGroup(cfg, opts.groupId, fetchImpl)
  const publicUrl = await resolvePublicUrlForCastAssetImage(localPathNorm, {
    customUrlResolver: opts.customUrlResolver,
  })
  const assetName = (String(opts.name || '').trim() || path.basename(localPathNorm)).slice(0, 64)

  const created = await createRemoteAsset(
    {
      groupId,
      url: publicUrl,
      assetType: 'Image',
      name: assetName,
      projectName: cfg.projectName || 'default',
    },
    cfg,
    fetchImpl,
  )

  const ts = now()
  const inserted = db.insert(schema.volcengineArkAssets).values({
    arkAssetId: created.id,
    arkGroupId: groupId,
    arkGroupName: groupName,
    groupType: cfg.groupType || 'AIGC',
    assetType: 'Image',
    name: assetName,
    status: 'Processing',
    sourceUrl: publicUrl,
    remoteUrl: '',
    errorCode: '',
    errorMessage: '',
    castAssetId: linkedCastAssetId,
    localImagePath: localPathNorm,
    imageSha256,
    projectName: cfg.projectName || 'default',
    remoteCreatedAt: ts,
    lastSyncedAt: ts,
    createdAt: ts,
    updatedAt: ts,
  }).returning().get()

  if (!opts.disableAutoPoll) {
    scheduleArkAssetStatusPoll(created.id, 0)
  }

  return formatArkAssetRow(inserted)
}

/**
 * 将本地人物资产库（cast_assets）中的角色定妆照上传至火山方舟私域素材库并建立关联。
 * - 若该角色已有关联的云端资产：
 *   - replaceExisting=true：先调用 DeleteAsset 删除旧资产释放额度，再重新 CreateAsset 上传！
 *   - replaceExisting=false 且已有 Active/Processing：拒绝重复上传，防止浪费字节账号额度！
 *   - 若原资产为 Failed / Deleted：自动清理旧失败记录后再上传。
 */
export async function uploadCastAssetToArk(
  castAssetId: number,
  opts?: {
    groupId?: string
    name?: string
    replaceExisting?: boolean
    disableAutoPoll?: boolean
    cfg?: VolcengineArkAssetConfig
    fetchImpl?: ArkFetchImpl
    customUrlResolver?: (localPath: string) => Promise<string>
  },
): Promise<ArkAssetBindingSummary> {
  const cfg = opts?.cfg || getVolcengineArkAssetConfig()
  assertConfigured(cfg)
  const fetchImpl = opts?.fetchImpl || fetch

  const castAsset = db.select().from(schema.castAssets)
    .where(eq(schema.castAssets.id, castAssetId))
    .get()
  if (!castAsset) {
    throw new Error(`本地人物资产 #${castAssetId} 不存在`)
  }

  const existingBindings = db.select().from(schema.volcengineArkAssets)
    .where(eq(schema.volcengineArkAssets.castAssetId, castAssetId))
    .orderBy(desc(schema.volcengineArkAssets.id))
    .all()

  const activeOrPending = existingBindings.filter(r => {
    const st = normalizeArkAssetStatus(r.status)
    return st === 'Active' || st === 'Processing'
  })

  if (activeOrPending.length > 0 && !opts?.replaceExisting) {
    const cur = activeOrPending[0]
    throw new Error(
      `角色「${castAsset.name}」已关联字节资产 ${cur.arkAssetId}（当前状态：${cur.status}）。为避免重复占用额度，请使用「重新上传（删旧传新）」或先删除字节资产。`,
    )
  }

  // 删旧释放额度：replaceExisting=true 时删掉原有远端资产；若是历史 Failed 资产也顺手清理以释放额度
  const toDeleteBeforeUpload = opts?.replaceExisting
    ? existingBindings
    : existingBindings.filter(r => normalizeArkAssetStatus(r.status) === 'Failed' || normalizeArkAssetStatus(r.status) === 'Deleted')

  for (const oldRow of toDeleteBeforeUpload) {
    stopArkAssetStatusPoll(oldRow.arkAssetId)
    if (normalizeArkAssetStatus(oldRow.status) !== 'Deleted') {
      try {
        await deleteRemoteAsset(oldRow.arkAssetId, cfg, fetchImpl)
      } catch (err) {
        if (!isNotFoundArkError(err)) throw err
      }
    }
    db.delete(schema.volcengineArkAssets)
      .where(eq(schema.volcengineArkAssets.id, oldRow.id))
      .run()
  }

  const { groupId, groupName } = await ensureDefaultGroup(cfg, opts?.groupId, fetchImpl)
  const publicUrl = await resolvePublicUrlForCastAssetImage(castAsset.imagePath, {
    customUrlResolver: opts?.customUrlResolver,
  })
  const defaultAssetName = [castAsset.name, castAsset.enName, castAsset.variantLabel]
    .map(s => String(s || '').trim())
    .filter(Boolean)
    .join('_')
    .slice(0, 64)
  const assetName = (opts?.name?.trim() || defaultAssetName || `cast_${castAsset.id}`).slice(0, 64)

  const created = await createRemoteAsset(
    {
      groupId,
      url: publicUrl,
      assetType: 'Image',
      name: assetName,
      projectName: cfg.projectName || 'default',
    },
    cfg,
    fetchImpl,
  )

  const ts = now()
  const localPathNorm = normalizeStaticRelativePath(castAsset.imagePath)
  const imageSha256 = computeLocalFileSha256(castAsset.imagePath)
  const inserted = db.insert(schema.volcengineArkAssets).values({
    arkAssetId: created.id,
    arkGroupId: groupId,
    arkGroupName: groupName,
    groupType: cfg.groupType || 'AIGC',
    assetType: 'Image',
    name: assetName,
    status: 'Processing',
    sourceUrl: publicUrl,
    remoteUrl: '',
    errorCode: '',
    errorMessage: '',
    castAssetId: castAsset.id,
    localImagePath: localPathNorm,
    imageSha256,
    projectName: cfg.projectName || 'default',
    remoteCreatedAt: ts,
    lastSyncedAt: ts,
    createdAt: ts,
    updatedAt: ts,
  }).returning().get()

  if (!opts?.disableAutoPoll) {
    scheduleArkAssetStatusPoll(created.id, 0)
  }

  return formatArkAssetRow(inserted)
}

/**
 * 同步单个字节资产的状态（调用 GetAsset），Processing -> Active / Failed。
 */
export async function syncArkAssetStatus(
  arkAssetId: string,
  opts?: { cfg?: VolcengineArkAssetConfig; fetchImpl?: ArkFetchImpl; disableAutoPoll?: boolean },
): Promise<ArkAssetBindingSummary> {
  const cleanId = String(arkAssetId || '').trim()
  if (!cleanId) throw new Error('素材 ID 不能为空')
  const cfg = opts?.cfg || getVolcengineArkAssetConfig()
  assertConfigured(cfg)
  const fetchImpl = opts?.fetchImpl || fetch

  const existing = db.select().from(schema.volcengineArkAssets)
    .where(eq(schema.volcengineArkAssets.arkAssetId, cleanId))
    .get()

  const ts = now()
  try {
    const remote = await getRemoteAsset(cleanId, cfg, fetchImpl)
    if (existing) {
      const updated = db.update(schema.volcengineArkAssets)
        .set({
          arkGroupId: remote.group_id || existing.arkGroupId,
          assetType: remote.asset_type || existing.assetType,
          name: remote.name || existing.name,
          status: remote.status,
          remoteUrl: remote.url || existing.remoteUrl,
          errorCode: remote.status === 'Failed' ? remote.error_code : '',
          errorMessage: remote.status === 'Failed' ? remote.error_message : '',
          remoteCreatedAt: remote.create_time || existing.remoteCreatedAt,
          lastSyncedAt: ts,
          updatedAt: ts,
        })
        .where(eq(schema.volcengineArkAssets.id, existing.id))
        .returning()
        .get()
      if (remote.status === 'Processing' && !opts?.disableAutoPoll) {
        scheduleArkAssetStatusPoll(cleanId, 0)
      } else {
        stopArkAssetStatusPoll(cleanId)
      }
      return formatArkAssetRow(updated)
    }

    const inserted = db.insert(schema.volcengineArkAssets).values({
      arkAssetId: remote.id || cleanId,
      arkGroupId: remote.group_id,
      arkGroupName: '',
      groupType: cfg.groupType || 'AIGC',
      assetType: remote.asset_type,
      name: remote.name,
      status: remote.status,
      sourceUrl: '',
      remoteUrl: remote.url,
      errorCode: remote.error_code,
      errorMessage: remote.error_message,
      castAssetId: null,
      localImagePath: '',
      projectName: remote.project_name || cfg.projectName || 'default',
      remoteCreatedAt: remote.create_time,
      lastSyncedAt: ts,
      createdAt: ts,
      updatedAt: ts,
    }).returning().get()

    if (remote.status === 'Processing' && !opts?.disableAutoPoll) {
      scheduleArkAssetStatusPoll(cleanId, 0)
    }
    return formatArkAssetRow(inserted)
  } catch (err) {
    if (isNotFoundArkError(err) && existing) {
      stopArkAssetStatusPoll(cleanId)
      const updated = db.update(schema.volcengineArkAssets)
        .set({
          status: 'Deleted',
          errorCode: 'NotFound',
          errorMessage: '该资产在火山方舟云端已不存在或已被删除',
          lastSyncedAt: ts,
          updatedAt: ts,
        })
        .where(eq(schema.volcengineArkAssets.id, existing.id))
        .returning()
        .get()
      return formatArkAssetRow(updated)
    }
    throw err
  }
}

/**
 * 全量拉取并同步火山方舟素材组与素材状态（ListAssetGroups + ListAssets），
 * 保留本地已有的人物关联（cast_asset_id），将云端已删除的旧映射标记为 Deleted。
 */
export async function syncAllArkAssets(opts?: {
  groupId?: string
  cfg?: VolcengineArkAssetConfig
  fetchImpl?: ArkFetchImpl
  disableAutoPoll?: boolean
}) {
  const cfg = opts?.cfg || getVolcengineArkAssetConfig()
  assertConfigured(cfg)
  const fetchImpl = opts?.fetchImpl || fetch

  const groups = await listRemoteAssetGroups(cfg, { fetchImpl })
  const groupNameMap = new Map(groups.map(g => [g.id, g.name]))
  const remoteAssets = await listRemoteAssets(cfg, { groupId: opts?.groupId, fetchImpl })
  const remoteIdSet = new Set(remoteAssets.map(a => a.id))

  const existingRows = db.select().from(schema.volcengineArkAssets).all()
  const existingMap = new Map(existingRows.map(r => [r.arkAssetId, r]))
  const ts = now()

  for (const remote of remoteAssets) {
    const groupName = groupNameMap.get(remote.group_id) || ''
    const existing = existingMap.get(remote.id)
    if (existing) {
      db.update(schema.volcengineArkAssets)
        .set({
          arkGroupId: remote.group_id || existing.arkGroupId,
          arkGroupName: groupName || existing.arkGroupName,
          assetType: remote.asset_type || existing.assetType,
          name: remote.name || existing.name,
          status: remote.status,
          remoteUrl: remote.url || existing.remoteUrl,
          errorCode: remote.status === 'Failed' ? remote.error_code : '',
          errorMessage: remote.status === 'Failed' ? remote.error_message : '',
          remoteCreatedAt: remote.create_time || existing.remoteCreatedAt,
          lastSyncedAt: ts,
          updatedAt: ts,
        })
        .where(eq(schema.volcengineArkAssets.id, existing.id))
        .run()
    } else {
      db.insert(schema.volcengineArkAssets).values({
        arkAssetId: remote.id,
        arkGroupId: remote.group_id,
        arkGroupName: groupName,
        groupType: cfg.groupType || 'AIGC',
        assetType: remote.asset_type,
        name: remote.name,
        status: remote.status,
        sourceUrl: '',
        remoteUrl: remote.url,
        errorCode: remote.error_code,
        errorMessage: remote.error_message,
        castAssetId: null,
        localImagePath: '',
        projectName: remote.project_name || cfg.projectName || 'default',
        remoteCreatedAt: remote.create_time,
        lastSyncedAt: ts,
        createdAt: ts,
        updatedAt: ts,
      }).run()
    }

    if (remote.status === 'Processing' && !opts?.disableAutoPoll) {
      scheduleArkAssetStatusPoll(remote.id, 0)
    } else {
      stopArkAssetStatusPoll(remote.id)
    }
  }

  // 在同步范围内但云端已不存在的非 Deleted 记录 → 标记为 Deleted
  for (const row of existingRows) {
    if (normalizeArkAssetStatus(row.status) === 'Deleted') continue
    if (opts?.groupId && row.arkGroupId !== opts.groupId) continue
    if (!remoteIdSet.has(row.arkAssetId)) {
      stopArkAssetStatusPoll(row.arkAssetId)
      db.update(schema.volcengineArkAssets)
        .set({
          status: 'Deleted',
          errorCode: 'NotFound',
          errorMessage: '该资产在火山方舟云端已被删除',
          lastSyncedAt: ts,
          updatedAt: ts,
        })
        .where(eq(schema.volcengineArkAssets.id, row.id))
        .run()
    }
  }

  // 若未设默认组且云端已有素材组，顺手记录首组名称便于展示
  if (!cfg.defaultGroupId && groups.length > 0) {
    saveVolcengineArkAssetConfig({ default_group_id: groups[0].id, default_group_name: groups[0].name })
  }

  const mirrored = listLocalMirroredArkAssets()
  return {
    groups,
    synced_count: remoteAssets.length,
    ...mirrored,
  }
}

/**
 * 关联或解绑：将字节方舟云端资产绑定到本地人物资产库（cast_assets）指定角色，或传 null 解绑。
 * 每个 cast_asset 保持单一主绑定（避免 Seedance 推理出现歧义）。
 */
export function bindArkAssetToCastAsset(
  arkAssetId: string,
  castAssetId: number | null,
): ArkAssetBindingSummary {
  const cleanId = String(arkAssetId || '').trim()
  const row = db.select().from(schema.volcengineArkAssets)
    .where(eq(schema.volcengineArkAssets.arkAssetId, cleanId))
    .get()
  if (!row) throw new Error(`未找到字节资产记录: ${cleanId}，请先点击「同步状态」拉取云端列表`)
  if (normalizeArkAssetStatus(row.status) === 'Deleted') {
    throw new Error('该字节资产已在云端删除，无法关联本地角色')
  }

  const ts = now()
  if (castAssetId === null) {
    const updated = db.update(schema.volcengineArkAssets)
      .set({ castAssetId: null, localImagePath: '', imageSha256: '', updatedAt: ts })
      .where(eq(schema.volcengineArkAssets.id, row.id))
      .returning()
      .get()
    return formatArkAssetRow(updated)
  }

  const castAsset = db.select().from(schema.castAssets)
    .where(eq(schema.castAssets.id, castAssetId))
    .get()
  if (!castAsset) throw new Error(`本地人物资产 #${castAssetId} 不存在`)

  // 解绑之前关联到同一 cast_asset_id 的其它远端资产（仅解绑关联，不删除字节云端资产）
  db.update(schema.volcengineArkAssets)
    .set({ castAssetId: null, localImagePath: '', imageSha256: '', updatedAt: ts })
    .where(and(
      eq(schema.volcengineArkAssets.castAssetId, castAssetId),
      ne(schema.volcengineArkAssets.id, row.id),
    ))
    .run()

  const updated = db.update(schema.volcengineArkAssets)
    .set({
      castAssetId: castAsset.id,
      localImagePath: normalizeStaticRelativePath(castAsset.imagePath),
      imageSha256: computeLocalFileSha256(castAsset.imagePath),
      updatedAt: ts,
    })
    .where(eq(schema.volcengineArkAssets.id, row.id))
    .returning()
    .get()

  return formatArkAssetRow(updated)
}

/**
 * 删除火山方舟云端资产以释放额度，并清理本地映射记录（绝不删除本地 cast_assets 角色）。
 */
export async function deleteArkAssetAndFreeQuota(
  arkAssetId: string,
  opts?: { cfg?: VolcengineArkAssetConfig; fetchImpl?: ArkFetchImpl; localOnly?: boolean },
): Promise<{ deleted: boolean; ark_asset_id: string; cast_asset_id: number | null; remote_deleted: boolean }> {
  const cleanId = String(arkAssetId || '').trim()
  if (!cleanId) throw new Error('素材 ID 不能为空')
  stopArkAssetStatusPoll(cleanId)

  const existing = db.select().from(schema.volcengineArkAssets)
    .where(eq(schema.volcengineArkAssets.arkAssetId, cleanId))
    .get()

  let remoteDeleted = false
  if (!opts?.localOnly) {
    const cfg = opts?.cfg || getVolcengineArkAssetConfig()
    assertConfigured(cfg)
    try {
      await deleteRemoteAsset(cleanId, cfg, opts?.fetchImpl || fetch)
      remoteDeleted = true
    } catch (err) {
      if (isNotFoundArkError(err)) {
        remoteDeleted = true
      } else {
        throw err
      }
    }
  }

  if (existing) {
    db.delete(schema.volcengineArkAssets)
      .where(eq(schema.volcengineArkAssets.id, existing.id))
      .run()
  }

  return {
    deleted: true,
    ark_asset_id: cleanId,
    cast_asset_id: existing?.castAssetId ?? null,
    remote_deleted: remoteDeleted,
  }
}

/**
 * 删除本地人物资产时解除其字节关联（不误删云端资产，除非显式要求）。
 */
export function detachCastAssetArkBindings(castAssetId: number) {
  db.update(schema.volcengineArkAssets)
    .set({ castAssetId: null, updatedAt: now() })
    .where(eq(schema.volcengineArkAssets.castAssetId, castAssetId))
    .run()
}

// ─── Seedance 推理门禁：仅 Active 素材返回 asset://<ark_asset_id> ─────────────

export interface ActiveArkUriResolution {
  uri: string | null
  matchedArkAssetId: string | null
  matchedStatus: VolcengineArkAssetStatus | null
  skippedReason: string | null
}

/**
 * 按本地图片路径或 cast_asset_id 查找对应的火山方舟私域资产 URI。
 * 严格遵循：只有当 status === 'Active' 时才返回 `asset://<ark_asset_id>`！
 * 若状态为 Processing / Failed / Deleted，则返回 uri: null 与原因，供调用方安全回退。
 */
export function resolveActiveArkAssetUri(
  imagePathOrUrl: string | null | undefined,
  opts?: { castAssetId?: number; ignoreConfigFlag?: boolean },
): ActiveArkUriResolution {
  const cfg = getVolcengineArkAssetConfig()
  if (!opts?.ignoreConfigFlag && (!cfg.enabled || !cfg.useForSeedance)) {
    return { uri: null, matchedArkAssetId: null, matchedStatus: null, skippedReason: 'disabled' }
  }

  const raw = String(imagePathOrUrl || '').trim()
  if (raw.startsWith('asset://')) {
    const id = raw.slice('asset://'.length).trim()
    const known = db.select().from(schema.volcengineArkAssets)
      .where(eq(schema.volcengineArkAssets.arkAssetId, id))
      .get()
    if (known) {
      const st = normalizeArkAssetStatus(known.status)
      if (st !== 'Active') {
        return {
          uri: null,
          matchedArkAssetId: known.arkAssetId,
          matchedStatus: st,
          skippedReason: `字节资产 ${known.arkAssetId} 当前状态为 ${st}，仅 Active 状态允许用于推理`,
        }
      }
    }
    return { uri: raw, matchedArkAssetId: id, matchedStatus: 'Active', skippedReason: null }
  }

  let candidates: Array<typeof schema.volcengineArkAssets.$inferSelect> = []
  if (opts?.castAssetId && opts.castAssetId > 0) {
    candidates = db.select().from(schema.volcengineArkAssets)
      .where(eq(schema.volcengineArkAssets.castAssetId, opts.castAssetId))
      .orderBy(desc(schema.volcengineArkAssets.id))
      .all()
  }

  if (!candidates.length && raw) {
    const norm = normalizeStaticRelativePath(raw)
    if (norm) {
      candidates = db.select().from(schema.volcengineArkAssets)
        .where(eq(schema.volcengineArkAssets.localImagePath, norm))
        .orderBy(desc(schema.volcengineArkAssets.id))
        .all()
      if (!candidates.length) {
        // 兜底：若 cast_assets 表里有同图记录，通过 castAssetId 关联查找
        const matchingCast = db.select({ id: schema.castAssets.id }).from(schema.castAssets)
          .where(eq(schema.castAssets.imagePath, norm))
          .all()
        if (matchingCast.length) {
          candidates = db.select().from(schema.volcengineArkAssets)
            .where(inArray(schema.volcengineArkAssets.castAssetId, matchingCast.map(c => c.id)))
            .orderBy(desc(schema.volcengineArkAssets.id))
            .all()
        }
      }
      // 跨目录副本匹配（如复刻工作室 static/remake/.../looks/*.jpeg 与资产库 static/cast-assets/*.jpeg 同图不同路径）
      if (!candidates.length) {
        backfillMissingArkImageHashes()
        const fileHash = computeLocalFileSha256(norm)
        if (fileHash) {
          candidates = db.select().from(schema.volcengineArkAssets)
            .where(eq(schema.volcengineArkAssets.imageSha256, fileHash))
            .orderBy(desc(schema.volcengineArkAssets.id))
            .all()
        }
      }
    }
  }

  if (!candidates.length) {
    return { uri: null, matchedArkAssetId: null, matchedStatus: null, skippedReason: null }
  }

  const active = candidates.find(r => normalizeArkAssetStatus(r.status) === 'Active')
  if (active) {
    return {
      uri: `asset://${active.arkAssetId}`,
      matchedArkAssetId: active.arkAssetId,
      matchedStatus: 'Active',
      skippedReason: null,
    }
  }

  const latest = candidates[0]
  const st = normalizeArkAssetStatus(latest.status)
  return {
    uri: null,
    matchedArkAssetId: latest.arkAssetId,
    matchedStatus: st,
    skippedReason: `字节资产 ${latest.arkAssetId} 当前状态为 ${st}（尚未变为 Active），已跳过 asset:// 并安全回退`,
  }
}
