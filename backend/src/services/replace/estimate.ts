/**
 * 替换工作室 HappyWan 费用与时长预估服务（分镜复刻 v2 · 单向输出计费）
 *
 * 新版视觉替换全面采用 HappyWan 全模态参考生成（reference_task_type="reference"，不传 reference_video）：
 * - 仅按「输出生成视频秒数」单向计费（相比视频编辑双向计费直接节省 50%！）；
 * - 支持模式 A（native_voice 原生角色音色克隆 + 物理拟音）与模式 B（external_dub_sync 外部译制音轨对轨）。
 */
import { eq, inArray } from 'drizzle-orm'
import { db, schema } from '../../db/index.js'
import { isOfficialProvider, type AIConfig } from '../ai.js'
import { calculateFiremuxVideoCost, isFiremuxBaseUrl } from '../firemux-pricing.js'
import { isMediaRelayReady } from '../media-relay.js'
import { isHappyWanModel } from '../adapters/aliyun-wan-video.js'
import { parseReplaceSettings } from './types.js'

export interface ReplaceSubmissionEstimate {
  segmentCount: number
  segmentIds: number[]
  billingMode: 'reference_output_only'
  audioOutputMode: 'native_voice' | 'external_dub_sync'
  inputVideoSec: number
  estimatedOutputVideoSec: number
  totalBilledSec: number
  openingAnchorReadyCount: number
  voiceRefBoundCount: number
  resolution: string
  model: string | null
  provider: string | null
  configId: number | null
  configName: string | null
  hasHappyWanConfig: boolean
  hasMediaRelayOrPublicUrl: boolean
  relayWarning: string | null
  estimatedCostUsd: number | null
  estimatedCostCny: number | null
  costBreakdown: string | null
}

/**
 * 解析 ai_service_configs.model 字段（库中通常存为 JSON 字符串数组，如 '["happywan-prime"]'，
 * 也兼容纯字符串），返回清理后的模型名数组。
 */
export function parseConfigModels(raw?: string | null): string[] {
  const s = String(raw || '').trim()
  if (!s) return []
  if (s.startsWith('[')) {
    try {
      const parsed = JSON.parse(s)
      if (Array.isArray(parsed)) {
        return parsed.map(item => String(item || '').trim()).filter(Boolean)
      }
    } catch {
      // ignore invalid JSON and fall back to plain string
    }
  }
  return [s]
}

export function pickHappyWanModelFromRow(raw?: string | null): string | null {
  const models = parseConfigModels(raw)
  if (!models.length) return null
  if (isHappyWanModel(models[0])) return models[0]
  return models.find(m => isHappyWanModel(m)) ?? null
}

/**
 * 解析可用的 HappyWan 视频模型配置：
 * 1. 优先使用项目显式指定的 videoConfigId（其模型列表包含 happywan*）
 * 2. 其次在已启用配置中按 priority 降序选取（与 getActiveConfig 一致）
 * 3. 兜底找任意配置了 apiKey 且包含 happywan* 的视频配置
 */
export async function resolveHappyWanVideoConfig(preferredConfigId?: number | null): Promise<{
  config: AIConfig
  name: string
} | null> {
  const rows = await db.select().from(schema.aiServiceConfigs)
    .where(eq(schema.aiServiceConfigs.serviceType, 'video'))

  const candidates = rows
    .filter(r => isOfficialProvider('video', r.provider) && Boolean(String(r.apiKey || '').trim()))
    .map(r => ({ row: r, model: pickHappyWanModelFromRow(r.model) }))
    .filter((item): item is { row: typeof rows[number]; model: string } => Boolean(item.model))
    .sort((a, b) => (b.row.priority || 0) - (a.row.priority || 0))

  const pick = (preferredConfigId ? candidates.find(c => c.row.id === preferredConfigId) : null)
    || candidates.find(c => c.row.isActive)
    || candidates[0]

  if (!pick) return null
  return {
    config: {
      id: pick.row.id,
      provider: String(pick.row.provider || 'aliyun'),
      baseUrl: pick.row.baseUrl,
      apiKey: pick.row.apiKey,
      model: pick.model,
    },
    name: String(pick.row.name || pick.model || 'HappyWan').trim(),
  }
}

export async function listAvailableHappyWanConfigs() {
  const rows = await db.select().from(schema.aiServiceConfigs)
    .where(eq(schema.aiServiceConfigs.serviceType, 'video'))
  return rows
    .filter(r => isOfficialProvider('video', r.provider))
    .map(r => ({ row: r, model: pickHappyWanModelFromRow(r.model) }))
    .filter((item): item is { row: typeof rows[number]; model: string } => Boolean(item.model))
    .sort((a, b) => (b.row.priority || 0) - (a.row.priority || 0))
    .map(({ row: r, model }) => ({
      id: r.id,
      name: String(r.name || model).trim(),
      provider: r.provider,
      model,
      is_active: Boolean(r.isActive),
      has_api_key: Boolean(String(r.apiKey || '').trim()),
    }))
}

export async function estimateReplaceSubmission(
  projectId: number,
  segmentIds: number[],
): Promise<ReplaceSubmissionEstimate> {
  const [project] = await db.select().from(schema.replaceProjects).where(eq(schema.replaceProjects.id, projectId))
  if (!project) throw new Error('替换项目不存在')
  const settings = parseReplaceSettings(project.settingsJson)

  const uniqueIds = Array.from(new Set(segmentIds.map(Number).filter(n => Number.isInteger(n) && n > 0)))
  const segments = uniqueIds.length
    ? await db.select().from(schema.replaceSegments).where(inArray(schema.replaceSegments.id, uniqueIds))
    : []
  const projectSegments = segments.filter(s => s.projectId === projectId)

  const inputVideoSec = 0 // 纯全模态参考分镜复刻模式：零输入参考视频，节省 50% 视频计费！
  const estimatedOutputVideoSec = Math.round(
    projectSegments.reduce((sum, s) => sum + Math.min(45, Math.max(2, Math.round(s.endSec - s.startSec))), 0) * 100,
  ) / 100
  const totalBilledSec = estimatedOutputVideoSec

  const openingAnchorReadyCount = projectSegments.filter(s => Boolean(s.openingAnchorPath)).length
  const projectChars = await db.select({ voiceAudioPath: schema.replaceCharacters.voiceAudioPath })
    .from(schema.replaceCharacters)
    .where(eq(schema.replaceCharacters.projectId, projectId))
  const voiceRefBoundCount = projectChars.filter(c => Boolean(c.voiceAudioPath)).length

  const resolved = await resolveHappyWanVideoConfig(settings.videoConfigId)
  const hasPublicBase = Boolean((process.env.PUBLIC_BASE_URL || '').trim())
  const hasMediaRelayOrPublicUrl = hasPublicBase || isMediaRelayReady()
  const needsAudioRelay = settings.audioOutputMode === 'native_voice' && voiceRefBoundCount > 0
  const relayWarning = (hasMediaRelayOrPublicUrl || !needsAudioRelay)
    ? null
    : '模式 A（原生音色克隆）需要通过云存储临时中转（R2/OSS/COS/S3）或 PUBLIC_BASE_URL 传递参考音频，请前往「设置 → 存储位置」开启云存储中转。'

  let estimatedCostUsd: number | null = null
  let estimatedCostCny: number | null = null
  let costBreakdown: string | null = null

  let aspectRatio = project.aspectRatio || '9:16'
  const firstEpId = projectSegments.find(s => s.episodeId)?.episodeId
  if (firstEpId) {
    const [ep] = await db.select().from(schema.replaceEpisodes).where(eq(schema.replaceEpisodes.id, firstEpId))
    if (ep?.aspectRatio) aspectRatio = ep.aspectRatio
  }

  if (resolved && totalBilledSec > 0 && isFiremuxBaseUrl(resolved.config.baseUrl)) {
    const cost = await calculateFiremuxVideoCost({
      baseUrl: resolved.config.baseUrl,
      model: resolved.config.model,
      duration: totalBilledSec,
      resolution: settings.resolution,
      aspectRatio,
      hasVideoInput: false,
    })
    if (cost) {
      estimatedCostUsd = cost.cost_usd
      estimatedCostCny = cost.cost_cny
      costBreakdown = `全模态参考单向计费 · 输出约 ${totalBilledSec}s（零视频输入计费 · ${cost.breakdown}）`
    }
  }

  return {
    segmentCount: projectSegments.length,
    segmentIds: projectSegments.map(s => s.id),
    billingMode: 'reference_output_only',
    audioOutputMode: settings.audioOutputMode,
    inputVideoSec,
    estimatedOutputVideoSec,
    totalBilledSec,
    openingAnchorReadyCount,
    voiceRefBoundCount,
    resolution: settings.resolution,
    model: resolved?.config.model ?? null,
    provider: resolved?.config.provider ?? null,
    configId: resolved?.config.id ?? null,
    configName: resolved?.name ?? null,
    hasHappyWanConfig: Boolean(resolved),
    hasMediaRelayOrPublicUrl,
    relayWarning,
    estimatedCostUsd,
    estimatedCostCny,
    costBreakdown,
  }
}
