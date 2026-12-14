/**
 * PDS 全链路短剧导演服务层（与 ./pds CLI 100% 能力对齐）
 *
 * 面向全局导演 Agent（studio_director）与前端快捷卡片操作提供原生进程内能力：
 * - 环境体检与动态模型发现/切换
 * - 页面/剧集全量快照读取
 * - 提示词直接写库 + Before/After 变更对比卡片 + 一键撤销回退 & 一键重抽
 * - 资产提取、两波次生图（含重试熔断）、角色音色设计（严守先音色后分镜）
 * - 分镜拆解、按需故事板/走位骨架、顺序链式视频生成
 * - 三层多模态质检（Contact Sheet + 可选 VLM 视觉审片优雅降级）
 * - 智能精剪、配乐管理与片尾钩子完整性保护铁律
 * - 三模式流水线推进（advisor / co_producer 黄金双卡点 / autopilot 全自动）
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import sharp from 'sharp'
import { and, asc, eq, isNull } from 'drizzle-orm'
import { db, schema } from '../db/index.js'
import { now } from '../utils/response.js'
import { DATA_ROOT, STORAGE_ROOT } from '../utils/paths.js'
import { ffmpeg, checkFfmpegSuite } from '../utils/ffmpeg.js'
import { getDramaStylePrompt } from './style-preset.js'
import { getBlenderEngineStatus } from './clay-render.js'
import { captureScriptSnapshot } from './snapshots.js'
import { resolveVoiceMentions } from './character-voice-references.js'
import { getTextConfig, getTextProviderBaseUrl } from './ai.js'
import { createInternalStudioClient, InternalApiError, type InternalStudioClient } from './pds-client.js'
import {
  cancelEpisodeVideoChain,
  registerEpisodeNextShotHook,
  unregisterEpisodeNextShotHook,
  type NextShotReviewHook,
} from './video-chain.js'
import {
  collectStoryboardAssetContext,
  ensureStoryboardTailFrame,
  injectPrevTailContinuityLine,
  resolveVisionModelCandidates,
  stripPrevTailContinuityLine,
} from './storyboard-pipeline.js'
import { resolveEpisodeVideoCapability } from './video-model-capabilities.js'
import { loadVideoModelPromptSkill } from '../agents/skills.js'
import {
  getStoredDocument,
  ingestDocumentFromLocalPath,
  readDocumentRange,
  sliceNovelForEpisodes,
} from './document-reader.js'

export type AssistantMode = 'advisor' | 'co_producer' | 'autopilot'

export type PromptDiffTargetKind =
  | 'storyboard_video'
  | 'storyboard_image'
  | 'storyboard_blocking'
  | 'character'
  | 'character_styling'
  | 'scene'
  | 'prop'

export interface PromptDiffCard {
  type: 'prompt_diff'
  id: string
  targetKind: PromptDiffTargetKind
  targetId: number
  parentId?: number
  episodeId?: number
  dramaId?: number
  label: string
  field: string
  beforePrompt: string
  afterPrompt: string
  issues?: string[]
  reviewNote?: string
  undone?: boolean
}

export interface SeriesEpisodePlanInput {
  episodeNumber?: number
  title: string
  synopsis?: string
  scriptContent?: string
}

export interface SeriesResumeContext {
  dramaId: number
  targetTotalEpisodes?: number
  startEpisodeNumber?: number
  endEpisodeNumber?: number
  episodeIds?: number[]
  storyPremise?: string
  episodePlans?: SeriesEpisodePlanInput[]
  sourceDocId?: string
}

export interface PersistedSeriesPipelineEntry {
  dramaId: number
  mode: AssistantMode
  status: 'running' | 'stopped' | 'awaiting_confirmation' | 'completed'
  targetTotalEpisodes: number
  startEpisodeNumber: number
  endEpisodeNumber: number
  episodeIds?: number[]
  storyPremise?: string
  episodePlans?: SeriesEpisodePlanInput[]
  sourceDocId?: string
  currentEpisodeId?: number
  currentEpisodeNumber?: number
  completedEpisodeNumbers: number[]
  updatedAt: string
}

export interface CheckpointCard {
  type: 'checkpoint'
  checkpointId: string
  checkpointType: 'asset_lock' | 'storyboard_ready' | 'prompt_review' | 'circuit_breaker' | 'model_switch'
  status: 'pending' | 'approved' | 'modified'
  episodeId: number
  dramaId: number
  title: string
  summary: string
  contactSheetUrl?: string
  contactSheetUrls?: string[]
  voices?: Array<{ id: number; name: string; voiceUrl: string | null; voiceName?: string | null }>
  stats?: Record<string, any>
  endingHook?: string
  resumePhase?: 'to_storyboard_ready' | 'to_final' | 'retry_failed'
  activationUrl?: string
  seriesContext?: SeriesResumeContext
}

export interface NavigationCard {
  type: 'navigation'
  route: string
  stage?: 'script' | 'assets' | 'videos' | 'export'
  storyboardId?: number
  label: string
}

export interface QaReportCard {
  type: 'qa_report'
  scope: 'assets' | 'videos' | 'storyboards'
  episodeId: number
  summary: Record<string, any>
  contactSheetUrls: string[]
  visionNotes?: string
}

export interface FinalCutCard {
  type: 'final_cut'
  episodeId: number
  dramaId: number
  mergeId?: number
  mergedUrl: string
  duration?: number
}

export interface ChoiceOptionItem {
  id: string
  label: string
  summary?: string
  detail: string
  replyText?: string
  needsInput?: boolean
}

export interface ChoicePromptCard {
  type: 'choice_prompt'
  id: string
  question: string
  options: ChoiceOptionItem[]
}

export interface ClayRenderCard {
  type: 'clay_render'
  title: string
  summary: string
  clayVideoUrl: string
  posterUrl?: string | null
  contactSheetUrl?: string | null
  editableProjectUrl?: string | null
  blendUrl?: string | null
  storyboardId?: number
  shotNumber?: number
  durationSec: number
  aspectRatio: string
  rendererTier?: 'blender_eevee' | 'webgl2' | 'software'
  visionQaNote?: string | null
  colorLegend: Array<{ name: string; color: string; archetype: string }>
}

export type AssistantCard =
  | PromptDiffCard
  | CheckpointCard
  | NavigationCard
  | QaReportCard
  | FinalCutCard
  | ChoicePromptCard
  | ClayRenderCard

export interface AssistantDirectorCallbacks {
  onProgress?: (label: string, detail?: Record<string, any>) => void
  onCard?: (card: AssistantCard) => void
  onRefresh?: (scope: { dramaId?: number; episodeId?: number; stage?: string; storyboardId?: number }) => void
  abortSignal?: AbortSignal
}

function sleep(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('任务已中止'))
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(new Error('任务已中止'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function assertNotAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw new Error('任务已中止')
}

function cleanPositiveIds(raw?: Array<number | null | undefined> | null): number[] {
  if (!Array.isArray(raw)) return []
  return [...new Set(raw.map(v => Number(v)).filter(n => Number.isInteger(n) && n > 0))]
}

function toStaticUrl(absOrRel?: string | null): string | undefined {
  const raw = String(absOrRel || '').trim()
  if (!raw) return undefined
  if (/^https?:\/\//i.test(raw)) return raw
  const normalized = raw.replace(/\\/g, '/')
  if (normalized.startsWith('/static/')) return normalized
  if (normalized.startsWith('static/')) return `/${normalized}`
  const rel = path.relative(DATA_ROOT, raw).replace(/\\/g, '/')
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    return `/${rel.replace(/^\/+/, '')}`
  }
  return `/${normalized.replace(/^\/+/, '')}`
}

function isEpisodeTimelineStale(savedTimeline: any, readyStoryboards: any[]): boolean {
  if (!savedTimeline || !Array.isArray(savedTimeline.videoClips) || savedTimeline.videoClips.length === 0) return true
  const clips: any[] = savedTimeline.videoClips
  const sbById = new Map<number, any>()
  for (const sb of readyStoryboards) {
    sbById.set(Number(sb.id), sb)
  }
  const coveredSbIds = new Set<number>()
  for (const clip of clips) {
    const sbId = Number(clip.storyboardId)
    const sb = sbById.get(sbId)
    if (!sb) continue
    coveredSbIds.add(sbId)
    const expectedUrl = String(sb.video_url || sb.composed_video_url || '').trim().replace(/^\/+/, '')
    const clipUrl = String(clip.videoUrl || '').trim().replace(/^\/+/, '')
    if (expectedUrl && clipUrl && expectedUrl !== clipUrl) return true
  }
  // 允许用户/AI 拆镜或 Cold Open（clips.length >= readyStoryboards.length），仅当有新生成分镜完全未入轨时判定过期
  for (const sb of readyStoryboards) {
    if (!coveredSbIds.has(Number(sb.id))) return true
  }
  return false
}

async function waitForTaskIds(
  client: InternalStudioClient,
  taskIds: number[],
  opts: { timeoutMs?: number | null; label?: string; callbacks?: AssistantDirectorCallbacks } = {},
) {
  const pending = new Set(taskIds.filter(id => Number.isInteger(id) && id > 0))
  const total = pending.size
  const completed: any[] = []
  const failed: any[] = []
  const deadline = (typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0)
    ? (Date.now() + opts.timeoutMs)
    : null

  while (pending.size > 0 && (deadline === null || Date.now() < deadline)) {
    assertNotAborted(opts.callbacks?.abortSignal)
    for (const id of [...pending]) {
      let task: any = null
      try {
        task = await client.request<any>('GET', `/tasks/${id}`, undefined, null, opts.callbacks?.abortSignal)
      } catch (err: any) {
        if (err instanceof InternalApiError && err.status === 404) {
          pending.delete(id)
          failed.push({ id, status: 'failed', error_msg: '任务记录不存在' })
          continue
        }
        throw err
      }
      const status = String(task?.status || '').toLowerCase()
      if (status === 'completed' || status === 'succeeded') {
        pending.delete(id)
        completed.push(task)
      } else if (status === 'failed' || status === 'error') {
        pending.delete(id)
        failed.push(task)
      }
    }
    if (opts.label) {
      opts.callbacks?.onProgress?.(`${opts.label} (${completed.length + failed.length}/${total})`, {
        completed: completed.length,
        failed: failed.length,
        total,
      })
    }
    if (pending.size > 0) await sleep(3000, opts.callbacks?.abortSignal)
  }

  return {
    completed,
    failed,
    timed_out_ids: [...pending],
  }
}

function seriesPipelinesFilePath(): string {
  return path.join(DATA_ROOT, '.active-series-pipelines.json')
}

function readSeriesPipelinesMap(): Record<string, PersistedSeriesPipelineEntry> {
  try {
    const file = seriesPipelinesFilePath()
    if (!fs.existsSync(file)) return {}
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8'))
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function writeSeriesPipelinesMap(map: Record<string, PersistedSeriesPipelineEntry>) {
  try {
    const file = seriesPipelinesFilePath()
    fs.mkdirSync(path.dirname(file), { recursive: true })
    if (Object.keys(map).length === 0) {
      if (fs.existsSync(file)) fs.unlinkSync(file)
      return
    }
    fs.writeFileSync(file, JSON.stringify(map, null, 2), 'utf-8')
  } catch { /* ignore persistence errors */ }
}

function saveSeriesPipelineState(entry: PersistedSeriesPipelineEntry) {
  const map = readSeriesPipelinesMap()
  map[String(entry.dramaId)] = entry
  writeSeriesPipelinesMap(map)
}

export function getSeriesPipelineState(dramaId: number): PersistedSeriesPipelineEntry | null {
  if (!dramaId || dramaId <= 0) return null
  const map = readSeriesPipelinesMap()
  return map[String(dramaId)] ?? null
}

export function markSeriesPipelineStoppedByDrama(dramaId?: number | null) {
  if (!dramaId || dramaId <= 0) return
  const map = readSeriesPipelinesMap()
  const entry = map[String(dramaId)]
  if (!entry) return
  if (entry.currentEpisodeId && entry.currentEpisodeId > 0) {
    try { cancelEpisodeVideoChain(entry.currentEpisodeId) } catch { /* ignore */ }
  }
  if (entry.status === 'running') {
    entry.status = 'stopped'
    entry.updatedAt = new Date().toISOString()
    map[String(dramaId)] = entry
    writeSeriesPipelinesMap(map)
  }
}

/**
 * 等待本集所有视频串行链与在途 processing 视频任务完全落盘（无硬编码超时，仅响应用户手动 abortSignal）。
 * 当用户点击助手「中止」按钮时，立即联动调用 cancelEpisodeVideoChain(episodeId) 停掉本集后续未提交的分镜。
 */
async function waitForEpisodeVideosSettled(
  client: InternalStudioClient,
  episodeId: number,
  callbacks?: AssistantDirectorCallbacks,
) {
  const onAbort = () => {
    try { cancelEpisodeVideoChain(episodeId) } catch { /* ignore */ }
  }
  if (callbacks?.abortSignal?.aborted) {
    onAbort()
    assertNotAborted(callbacks.abortSignal)
  }
  callbacks?.abortSignal?.addEventListener('abort', onAbort, { once: true })
  try {
    while (true) {
      assertNotAborted(callbacks?.abortSignal)
      const [st, bundle] = await Promise.all([
        client.request<any>('GET', `/episodes/${episodeId}/video-chain-status`, undefined, null, callbacks?.abortSignal),
        client.request<any>('GET', `/episodes/${episodeId}/generation-tasks`, undefined, null, callbacks?.abortSignal),
      ])
      const chainRunning = st?.status === 'running'
      const tasks: any[] = Array.isArray(bundle?.tasks) ? bundle.tasks : []
      const processingVideoTasks = tasks.filter(
        (t: any) => t.type === 'video' && String(t.status || '').toLowerCase() === 'processing',
      )
      if (!chainRunning && processingVideoTasks.length === 0) {
        return { chainStatus: st, tasks }
      }
      if (chainRunning) {
        const done = Number(st.completed || 0)
        const total = Number(st.total || 0)
        const shotHint = st.current_shot_number ? ` · 当前 #${st.current_shot_number}` : ''
        callbacks?.onProgress?.(`顺序链式生视频 (${done}/${total}${shotHint})`, { episodeId, completed: done, total })
      } else {
        callbacks?.onProgress?.(`等待 ${processingVideoTasks.length} 个在途分镜视频落盘中…`, { episodeId })
      }
      callbacks?.onRefresh?.({ episodeId, stage: 'videos' })
      await sleep(3500, callbacks?.abortSignal)
    }
  } finally {
    callbacks?.abortSignal?.removeEventListener('abort', onAbort)
  }
}

async function getEpisodeDramaPair(episodeId: number) {
  const [ep] = await db.select().from(schema.episodes)
    .where(and(eq(schema.episodes.id, episodeId), isNull(schema.episodes.deletedAt)))
  if (!ep) throw new Error(`未找到剧集 #${episodeId}`)
  const [drama] = await db.select().from(schema.dramas)
    .where(and(eq(schema.dramas.id, ep.dramaId), isNull(schema.dramas.deletedAt)))
  if (!drama) throw new Error(`未找到剧目 #${ep.dramaId}`)
  return { episode: ep, drama }
}

// ─── 1. 环境体检与动态模型发现 ───────────────────────────────────────────────

export async function pdsDoctor(callbacks?: AssistantDirectorCallbacks) {
  const client = createInternalStudioClient()
  callbacks?.onProgress?.('正在体检 5 类 AI 服务与配乐库')
  const [configs, bgmTracks] = await Promise.all([
    client.request<any[]>('GET', '/ai-configs'),
    client.request<any[]>('GET', '/timeline/bgm'),
  ])

  const byType: Record<string, any[]> = { text: [], image: [], video: [], tts: [], music: [] }
  for (const c of configs || []) {
    if (byType[c.service_type]) byType[c.service_type].push(c)
  }

  const probes: Record<string, any> = {}
  for (const stype of ['text', 'image', 'video', 'tts', 'music']) {
    const active = byType[stype]
      .filter(c => c.is_active)
      .sort((a, b) => (b.priority || 0) - (a.priority || 0))[0]
    if (!active) {
      probes[stype] = { configured: false, active: false }
      continue
    }
    const model = Array.isArray(active.model) ? active.model[0] : ''
    try {
      const testRes = await client.request<any>('POST', '/ai-configs/test', {
        id: active.id,
        service_type: active.service_type,
        provider: active.provider,
        base_url: active.base_url,
        model,
        verify_model: true,
      }, 20_000)
      probes[stype] = {
        configured: true,
        config_id: active.id,
        config_name: active.name,
        provider: active.provider,
        model,
        ok: Boolean(testRes?.ok || (testRes?.status === 400 && testRes?.reachable)),
        code: testRes?.code,
        status: testRes?.status,
        message: testRes?.message,
      }
    } catch (err: any) {
      probes[stype] = {
        configured: true,
        config_id: active.id,
        config_name: active.name,
        provider: active.provider,
        model,
        ok: false,
        message: err?.message,
      }
    }
  }

  return {
    status: 'ok',
    blender_clay_engine: getBlenderEngineStatus(),
    bgm_library_count: Array.isArray(bgmTracks) ? bgmTracks.length : 0,
    services: probes,
  }
}

export async function pdsDiscoverModels(params: {
  serviceType?: string
  configId?: number
  verify?: boolean
  deep?: boolean
  onlyAvailable?: boolean
}) {
  const client = createInternalStudioClient()
  const verify = params.verify || params.deep || params.onlyAvailable
  const data = await client.request<any>('POST', '/ai-configs/models', {
    ...(params.configId ? { config_id: params.configId } : {}),
    ...(params.serviceType ? { service_type: params.serviceType } : {}),
    verify: Boolean(verify),
    deep: Boolean(params.deep),
  }, 120_000)
  if (params.onlyAvailable && Array.isArray(data?.models)) {
    data.models = data.models.filter((m: any) => m.available !== false)
  }
  return data
}

export async function pdsSetDefaultModel(params: {
  serviceType: string
  model: string
  configId?: number
}, callbacks?: AssistantDirectorCallbacks) {
  const client = createInternalStudioClient()
  const allConfigs = await client.request<any[]>('GET', `/ai-configs?service_type=${encodeURIComponent(params.serviceType)}`)
  const target = params.configId
    ? allConfigs.find(c => Number(c.id) === params.configId)
    : allConfigs.filter(c => c.is_active).sort((a, b) => (b.priority || 0) - (a.priority || 0))[0]
      || allConfigs.sort((a, b) => (b.priority || 0) - (a.priority || 0))[0]
  if (!target) throw new Error(`未找到 ${params.serviceType} 类型的 AI 服务配置`)

  const existingModels: string[] = Array.isArray(target.model) ? target.model : []
  const nextModels = [params.model.trim(), ...existingModels.filter(m => m !== params.model.trim())]
  const maxPriority = Math.max(0, ...allConfigs.map(c => Number(c.priority || 0)))
  const nextPriority = Number(target.priority || 0) < maxPriority ? maxPriority + 1 : Number(target.priority || 0)

  await client.request('PUT', `/ai-configs/${target.id}`, {
    model: nextModels,
    priority: nextPriority,
    is_active: true,
  })
  callbacks?.onRefresh?.({})
  return {
    service_type: params.serviceType,
    config_id: target.id,
    config_name: target.name,
    default_model: params.model.trim(),
    models: nextModels,
  }
}

// ─── 2. 工作区/剧集/聚焦对象快照读取 ─────────────────────────────────────────

export async function pdsInspectWorkspace(params: {
  dramaId?: number
  episodeId?: number
  storyboardId?: number
  assetType?: 'character' | 'character_styling' | 'scene' | 'prop'
  assetId?: number
}) {
  const client = createInternalStudioClient()

  if (!params.dramaId && !params.episodeId) {
    const list = await client.request<any>('GET', '/dramas')
    const items = Array.isArray(list) ? list : (list?.items || [])
    return {
      scope: 'home',
      drama_count: items.length,
      dramas: items.slice(0, 30).map((d: any) => ({
        id: d.id,
        title: d.title,
        style: d.style,
        aspect_ratio: d.aspect_ratio || d.aspectRatio,
        status: d.status,
        episode_count: d.episode_count ?? d.episodes?.length ?? 0,
      })),
    }
  }

  let dramaId = params.dramaId
  if (!dramaId && params.episodeId) {
    const pair = await getEpisodeDramaPair(params.episodeId)
    dramaId = pair.drama.id
  }

  const drama = await client.request<any>('GET', `/dramas/${dramaId}`)
  const episodes = Array.isArray(drama?.episodes) ? drama.episodes : []

  if (!params.episodeId) {
    return {
      scope: 'drama',
      drama: {
        id: drama.id,
        title: drama.title,
        style: drama.style,
        aspect_ratio: drama.aspect_ratio,
        language: drama.language,
        description: drama.description,
      },
      episodes: episodes.map((e: any) => ({
        id: e.id,
        episode_number: e.episode_number,
        title: e.title,
        status: e.status,
        has_raw: Boolean(e.content),
        has_script: Boolean(e.script_content),
        has_final_video: Boolean(e.video_url),
      })),
      characters: (drama.characters || []).map((c: any) => ({
        id: c.id,
        name: c.name,
        role: c.role,
        has_image: Boolean(c.image_url),
        has_voice: Boolean(c.voice_audio_url),
        final_prompt: c.final_prompt || '',
      })),
      scenes: (drama.scenes || []).map((s: any) => ({
        id: s.id,
        location: s.location,
        time: s.time,
        has_image: Boolean(s.image_url),
        final_prompt: s.final_prompt || '',
      })),
      props: (drama.props || []).map((p: any) => ({
        id: p.id,
        name: p.name,
        has_image: Boolean(p.image_url),
        final_prompt: p.final_prompt || '',
      })),
      series_pipeline: getSeriesPipelineState(drama.id),
    }
  }

  const [chars, scenes, propList, sbs, taskBundle, tlData] = await Promise.all([
    client.request<any[]>('GET', `/episodes/${params.episodeId}/characters`).catch(() => []),
    client.request<any[]>('GET', `/episodes/${params.episodeId}/scenes`).catch(() => []),
    client.request<any[]>('GET', `/episodes/${params.episodeId}/props`).catch(() => []),
    client.request<any[]>('GET', `/episodes/${params.episodeId}/storyboards`).catch(() => []),
    client.request<any>('GET', `/episodes/${params.episodeId}/generation-tasks`).catch(() => ({ tasks: [], merges: [] })),
    client.request<any>('GET', `/timeline/episodes/${params.episodeId}`).catch(() => null),
  ])
  const ep = episodes.find((e: any) => Number(e.id) === Number(params.episodeId))
  const focusedShot = params.storyboardId
    ? sbs.find((s: any) => Number(s.id) === Number(params.storyboardId))
    : null

  return {
    scope: 'episode',
    drama: {
      id: drama.id,
      title: drama.title,
      style: drama.style,
      aspect_ratio: drama.aspect_ratio,
      language: drama.language,
    },
    episode: ep ? {
      id: ep.id,
      episode_number: ep.episode_number,
      title: ep.title,
      status: ep.status,
      resolution: ep.resolution,
      raw_length: (ep.content || '').length,
      script_length: (ep.script_content || '').length,
      script_preview: String(ep.script_content || ep.content || '').slice(0, 1200),
      video_url: ep.video_url || null,
    } : null,
    characters: chars.map((c: any) => ({
      id: c.id,
      name: c.name,
      role: c.role,
      appearance: c.appearance || '',
      styling: c.styling || '',
      final_prompt: c.final_prompt || '',
      has_image: Boolean(c.image_url),
      has_voice: Boolean(c.voice_audio_url),
      voice_audio_url: c.voice_audio_url || null,
      stylings: (c.stylings || []).map((st: any) => ({
        id: st.id,
        name: st.name,
        styling: st.styling || '',
        final_prompt: st.final_prompt || '',
        has_image: Boolean(st.image_url),
      })),
    })),
    scenes: scenes.map((s: any) => ({
      id: s.id,
      location: s.location,
      time: s.time,
      prompt: s.prompt || '',
      lighting: s.lighting || '',
      final_prompt: s.final_prompt || '',
      has_image: Boolean(s.image_url),
    })),
    props: propList.map((p: any) => ({
      id: p.id,
      name: p.name,
      description: p.description || '',
      final_prompt: p.final_prompt || '',
      has_image: Boolean(p.image_url),
    })),
    storyboards: sbs.map((s: any) => ({
      id: s.id,
      storyboard_number: s.storyboard_number,
      title: s.title || '',
      duration: s.duration,
      description: s.description || '',
      video_prompt: s.video_prompt || '',
      image_prompt: s.image_prompt || '',
      blocking_prompt: s.blocking_prompt || '',
      has_storyboard_image: Boolean(s.composed_image),
      has_video: Boolean(s.video_url),
      video_url: s.video_url || null,
    })),
    focused_shot: focusedShot || null,
    active_tasks_count: (taskBundle?.tasks || []).filter((t: any) => t.status === 'processing' || t.status === 'pending').length,
    latest_merge: (taskBundle?.merges || [])[0] || null,
    timeline_summary: (() => {
      const readySbVideos = sbs.filter((s: any) => Boolean(String(s.video_url || '').trim()))
      const tlClips: any[] = Array.isArray(tlData?.timeline?.videoClips) ? tlData.timeline.videoClips : []
      return {
        exists: Boolean(tlData?.timeline),
        clip_count: tlClips.length,
        total_duration_sec: tlData?.timeline?.totalDurationSec ?? 0,
        ready_video_count: readySbVideos.length,
        needs_rebuild: readySbVideos.length > 0 && isEpisodeTimelineStale(tlData?.timeline, readySbVideos),
      }
    })(),
    series_pipeline: getSeriesPipelineState(drama.id),
  }
}

// ─── 3. 创建项目 / 剧集 / 剧本改写 ───────────────────────────────────────────

export async function pdsCreateDrama(params: {
  title: string
  style?: string
  aspectRatio?: string
  language?: string
  description?: string
}, callbacks?: AssistantDirectorCallbacks) {
  const client = createInternalStudioClient()
  const drama = await client.request<any>('POST', '/dramas', {
    title: params.title,
    style: params.style || 'live-urban',
    aspect_ratio: params.aspectRatio || '9:16',
    ...(params.language ? { language: params.language } : {}),
    description: params.description || '',
  })
  callbacks?.onRefresh?.({ dramaId: drama.id })
  callbacks?.onCard?.({
    type: 'navigation',
    route: `/drama/${drama.id}`,
    label: `打开新剧《${drama.title}》`,
  })
  return drama
}

export async function pdsCreateEpisode(params: {
  dramaId: number
  title: string
  rawContent?: string
  scriptContent?: string
}, callbacks?: AssistantDirectorCallbacks) {
  const client = createInternalStudioClient()
  const drama = await client.request<any>('GET', `/dramas/${params.dramaId}`)
  const existingEps = Array.isArray(drama?.episodes) ? drama.episodes : []
  const nextNum = existingEps.reduce((m: number, e: any) => Math.max(m, Number(e.episode_number || 0)), 0) + 1
  const ep = await client.request<any>('POST', '/episodes', {
    drama_id: params.dramaId,
    episode_number: nextNum,
    title: params.title,
    content: params.rawContent || '',
    script_content: params.scriptContent || '',
  }, null, callbacks?.abortSignal)
  // POST /episodes 仅落基础元数据；若附带了原始大纲或格式化剧本，补发 PUT 落库
  if (ep?.id && (params.rawContent || params.scriptContent)) {
    await client.request('PUT', `/episodes/${ep.id}`, {
      ...(params.rawContent ? { content: params.rawContent } : {}),
      ...(params.scriptContent ? { script_content: params.scriptContent } : {}),
    }, null, callbacks?.abortSignal)
  }
  callbacks?.onRefresh?.({ dramaId: params.dramaId, episodeId: ep.id })
  callbacks?.onCard?.({
    type: 'navigation',
    route: `/drama/${params.dramaId}/episode/${ep.episode_number || nextNum}`,
    stage: 'script',
    label: `进入 EP${String(ep.episode_number || nextNum).padStart(2, '0')} 工作台`,
  })
  return ep
}

export async function pdsRewriteScript(params: {
  episodeId: number
  instruction?: string
}, callbacks?: AssistantDirectorCallbacks) {
  const client = createInternalStudioClient()
  const { drama, episode } = await getEpisodeDramaPair(params.episodeId)
  callbacks?.onProgress?.('正在调用剧本编剧 Agent 改写格式化剧本')
  await captureScriptSnapshot(params.episodeId, '全局助手改写前自动备份')
  const msg = params.instruction
    ? `请读取当前剧集内容，按以下要求改写为标准格式化短剧剧本并保存：${params.instruction}`
    : '请读取当前剧集原始内容并改写为强钩子、高张力的标准格式化短剧剧本，然后保存。'
  const res = await client.streamAgent('script_rewriter', {
    drama_id: drama.id,
    episode_id: episode.id,
    message: msg,
  }, { abortSignal: callbacks?.abortSignal })
  callbacks?.onRefresh?.({ dramaId: drama.id, episodeId: episode.id, stage: 'script' })
  return { episode_id: episode.id, drama_id: drama.id, ...res }
}

// ─── 4. 提示词修改（直接写库 + Prompt Diff 对比卡片 + 一键撤销/重抽）──────────

export async function pdsUpdatePromptWithDiff(params: {
  targetKind: PromptDiffTargetKind
  targetId: number
  newPrompt: string
  parentId?: number
  episodeId?: number
  expectedDramaId?: number
  duration?: number
  description?: string
  prependStyle?: boolean
  issues?: string[]
  reviewNote?: string
}, callbacks?: AssistantDirectorCallbacks): Promise<{ saved: true; card: PromptDiffCard }> {
  const cleanPrompt = String(params.newPrompt || '').trim()
  if (!cleanPrompt) throw new Error('新提示词不能为空')

  const assertSameDrama = (actualDramaId: number | undefined) => {
    if (params.expectedDramaId && params.expectedDramaId > 0 && actualDramaId && actualDramaId !== params.expectedDramaId) {
      throw new Error(`安全拦截：目标资产属于剧目 #${actualDramaId}，与当前所在剧目 #${params.expectedDramaId} 不一致，已拒绝跨剧修改。`)
    }
  }

  let beforePrompt = ''
  let afterPrompt = cleanPrompt
  let label = ''
  let field = 'final_prompt'
  let dramaId: number | undefined
  let episodeId: number | undefined = params.episodeId
  let parentId = params.parentId

  if (params.targetKind === 'storyboard_video' || params.targetKind === 'storyboard_image' || params.targetKind === 'storyboard_blocking') {
    const [sb] = await db.select().from(schema.storyboards)
      .where(and(eq(schema.storyboards.id, params.targetId), isNull(schema.storyboards.deletedAt)))
    if (!sb) throw new Error(`分镜 #${params.targetId} 不存在`)
    const pair = await getEpisodeDramaPair(sb.episodeId)
    assertSameDrama(pair.drama.id)
    dramaId = pair.drama.id
    episodeId = pair.episode.id

    if (params.targetKind === 'storyboard_video') {
      field = 'video_prompt'
      beforePrompt = sb.videoPrompt || ''
      label = `分镜 #${sb.storyboardNumber} 视频提示词`
      if (cleanPrompt.includes('#')) {
        const bound = await db.select({ characterId: schema.storyboardCharacters.characterId })
          .from(schema.storyboardCharacters)
          .where(eq(schema.storyboardCharacters.storyboardId, sb.id))
        const chars = await db.select({
          id: schema.characters.id,
          name: schema.characters.name,
          voiceAudioUrl: schema.characters.voiceAudioUrl,
        }).from(schema.characters)
          .where(and(eq(schema.characters.dramaId, dramaId), isNull(schema.characters.deletedAt)))
        const boundIds = bound.map(b => b.characterId)
        resolveVoiceMentions(cleanPrompt, chars.map(c => ({ ...c, bound: boundIds.includes(c.id) })))
      }
      await db.update(schema.storyboards)
        .set({
          videoPrompt: cleanPrompt,
          ...(params.duration ? { duration: Math.round(params.duration) } : {}),
          ...(params.description !== undefined ? { description: params.description } : {}),
          updatedAt: now(),
        })
        .where(eq(schema.storyboards.id, sb.id))
    } else if (params.targetKind === 'storyboard_image') {
      field = 'image_prompt'
      beforePrompt = sb.imagePrompt || ''
      label = `分镜 #${sb.storyboardNumber} 故事板提示词`
      await db.update(schema.storyboards)
        .set({ imagePrompt: cleanPrompt, updatedAt: now() })
        .where(eq(schema.storyboards.id, sb.id))
    } else {
      field = 'blocking_prompt'
      beforePrompt = sb.blockingPrompt || ''
      label = `分镜 #${sb.storyboardNumber} 站位骨架提示词`
      await db.update(schema.storyboards)
        .set({ blockingPrompt: cleanPrompt, updatedAt: now() })
        .where(eq(schema.storyboards.id, sb.id))
    }
  } else if (params.targetKind === 'character') {
    const [ch] = await db.select().from(schema.characters)
      .where(and(eq(schema.characters.id, params.targetId), isNull(schema.characters.deletedAt)))
    if (!ch) throw new Error(`角色 #${params.targetId} 不存在`)
    assertSameDrama(ch.dramaId)
    dramaId = ch.dramaId
    beforePrompt = ch.finalPrompt || ''
    label = `角色「${ch.name}」生图提示词`
    if (params.prependStyle) {
      const stylePrompt = await getDramaStylePrompt(ch.dramaId)
      afterPrompt = stylePrompt && !cleanPrompt.startsWith(stylePrompt.slice(0, 24))
        ? `${stylePrompt}, ${cleanPrompt}`
        : cleanPrompt
    }
    await db.update(schema.characters)
      .set({ finalPrompt: afterPrompt, updatedAt: now() })
      .where(eq(schema.characters.id, ch.id))
  } else if (params.targetKind === 'character_styling') {
    const [st] = await db.select().from(schema.characterStylings)
      .where(and(eq(schema.characterStylings.id, params.targetId), isNull(schema.characterStylings.deletedAt)))
    if (!st) throw new Error(`角色造型卡 #${params.targetId} 不存在`)
    assertSameDrama(st.dramaId)
    const [ch] = await db.select().from(schema.characters).where(eq(schema.characters.id, st.characterId))
    dramaId = st.dramaId
    parentId = st.characterId
    beforePrompt = st.finalPrompt || ''
    label = `角色「${ch?.name || st.characterId} · ${st.name}」造型提示词`
    if (params.prependStyle) {
      const stylePrompt = await getDramaStylePrompt(st.dramaId)
      afterPrompt = stylePrompt && !cleanPrompt.startsWith(stylePrompt.slice(0, 24))
        ? `${stylePrompt}, ${cleanPrompt}`
        : cleanPrompt
    }
    await db.update(schema.characterStylings)
      .set({ finalPrompt: afterPrompt, updatedAt: now() })
      .where(eq(schema.characterStylings.id, st.id))
  } else if (params.targetKind === 'scene') {
    const [sc] = await db.select().from(schema.scenes)
      .where(and(eq(schema.scenes.id, params.targetId), isNull(schema.scenes.deletedAt)))
    if (!sc) throw new Error(`场景 #${params.targetId} 不存在`)
    assertSameDrama(sc.dramaId)
    dramaId = sc.dramaId
    beforePrompt = sc.finalPrompt || ''
    label = `场景「${sc.location}${sc.time ? ` · ${sc.time}` : ''}」空镜提示词`
    if (params.prependStyle) {
      const stylePrompt = await getDramaStylePrompt(sc.dramaId)
      afterPrompt = stylePrompt && !cleanPrompt.startsWith(stylePrompt.slice(0, 24))
        ? `${stylePrompt}, ${cleanPrompt}`
        : cleanPrompt
    }
    await db.update(schema.scenes)
      .set({ finalPrompt: afterPrompt, updatedAt: now() })
      .where(eq(schema.scenes.id, sc.id))
  } else if (params.targetKind === 'prop') {
    const [pr] = await db.select().from(schema.props)
      .where(and(eq(schema.props.id, params.targetId), isNull(schema.props.deletedAt)))
    if (!pr) throw new Error(`道具 #${params.targetId} 不存在`)
    assertSameDrama(pr.dramaId)
    dramaId = pr.dramaId
    beforePrompt = pr.finalPrompt || ''
    label = `道具「${pr.name}」生图提示词`
    if (params.prependStyle) {
      const stylePrompt = await getDramaStylePrompt(pr.dramaId)
      afterPrompt = stylePrompt && !cleanPrompt.startsWith(stylePrompt.slice(0, 24))
        ? `${stylePrompt}, ${cleanPrompt}`
        : cleanPrompt
    }
    await db.update(schema.props)
      .set({ finalPrompt: afterPrompt, updatedAt: now() })
      .where(eq(schema.props.id, pr.id))
  }

  const card: PromptDiffCard = {
    type: 'prompt_diff',
    id: crypto.randomUUID(),
    targetKind: params.targetKind,
    targetId: params.targetId,
    ...(parentId ? { parentId } : {}),
    ...(episodeId ? { episodeId } : {}),
    ...(dramaId ? { dramaId } : {}),
    label,
    field,
    beforePrompt,
    afterPrompt,
    ...(params.issues?.length ? { issues: params.issues } : {}),
    ...(params.reviewNote ? { reviewNote: params.reviewNote } : {}),
  }
  callbacks?.onCard?.(card)
  callbacks?.onRefresh?.({
    dramaId,
    episodeId,
    stage: params.targetKind.startsWith('storyboard_') ? 'videos' : 'assets',
    storyboardId: params.targetKind.startsWith('storyboard_') ? params.targetId : undefined,
  })
  return { saved: true, card }
}

export async function revertPromptDiff(params: {
  targetKind: PromptDiffTargetKind
  targetId: number
  beforePrompt: string
}) {
  const value = params.beforePrompt ?? ''
  if (params.targetKind === 'storyboard_video') {
    await db.update(schema.storyboards).set({ videoPrompt: value, updatedAt: now() }).where(eq(schema.storyboards.id, params.targetId))
  } else if (params.targetKind === 'storyboard_image') {
    await db.update(schema.storyboards).set({ imagePrompt: value, updatedAt: now() }).where(eq(schema.storyboards.id, params.targetId))
  } else if (params.targetKind === 'storyboard_blocking') {
    await db.update(schema.storyboards).set({ blockingPrompt: value, updatedAt: now() }).where(eq(schema.storyboards.id, params.targetId))
  } else if (params.targetKind === 'character') {
    await db.update(schema.characters).set({ finalPrompt: value, updatedAt: now() }).where(eq(schema.characters.id, params.targetId))
  } else if (params.targetKind === 'character_styling') {
    await db.update(schema.characterStylings).set({ finalPrompt: value, updatedAt: now() }).where(eq(schema.characterStylings.id, params.targetId))
  } else if (params.targetKind === 'scene') {
    await db.update(schema.scenes).set({ finalPrompt: value, updatedAt: now() }).where(eq(schema.scenes.id, params.targetId))
  } else if (params.targetKind === 'prop') {
    await db.update(schema.props).set({ finalPrompt: value, updatedAt: now() }).where(eq(schema.props.id, params.targetId))
  } else {
    throw new Error(`不支持的提示词回退类型: ${params.targetKind}`)
  }
  return { reverted: true, targetKind: params.targetKind, targetId: params.targetId }
}

export async function regenerateFromPromptDiff(params: {
  targetKind: PromptDiffTargetKind
  targetId: number
  parentId?: number
  episodeId?: number
}) {
  const client = createInternalStudioClient()
  if (params.targetKind === 'storyboard_video') {
    const [sb] = await db.select().from(schema.storyboards).where(eq(schema.storyboards.id, params.targetId))
    if (!sb) throw new Error('分镜不存在')
    return client.request('POST', `/episodes/${sb.episodeId}/generate-videos`, {
      mode: 'sequential',
      chain_prev_tail: true,
      storyboard_ids: [sb.id],
      force_new: true,
    })
  }
  if (params.targetKind === 'storyboard_image') {
    return client.request('POST', `/storyboards/${params.targetId}/generate-storyboard-image`, {
      include_prev_tail: true,
      auto_rewrite_prompt: false,
    })
  }
  if (params.targetKind === 'storyboard_blocking') {
    return client.request('POST', `/storyboards/${params.targetId}/generate-blocking-image`, {
      include_prev_tail: true,
    })
  }
  if (params.targetKind === 'character') {
    return client.request('POST', `/characters/${params.targetId}/generate-image`, {
      ...(params.episodeId ? { episode_id: params.episodeId } : {}),
    })
  }
  if (params.targetKind === 'character_styling') {
    const [st] = await db.select().from(schema.characterStylings).where(eq(schema.characterStylings.id, params.targetId))
    const charId = params.parentId || st?.characterId
    if (!charId) throw new Error('未找到造型卡所属角色')
    return client.request('POST', `/characters/${charId}/stylings/${params.targetId}/generate-image`, {
      ...(params.episodeId ? { episode_id: params.episodeId } : {}),
    })
  }
  if (params.targetKind === 'scene') {
    return client.request('POST', `/scenes/${params.targetId}/generate-image`, {
      ...(params.episodeId ? { episode_id: params.episodeId } : {}),
    })
  }
  if (params.targetKind === 'prop') {
    return client.request('POST', `/props/${params.targetId}/generate-image`, {
      ...(params.episodeId ? { episode_id: params.episodeId } : {}),
    })
  }
  throw new Error(`不支持的重抽类型: ${params.targetKind}`)
}

// ─── 5. 资产提取 / 生图 / 角色音色 ───────────────────────────────────────────

export async function pdsExtractAssets(params: {
  episodeId: number
  targets?: Array<'characters' | 'scenes' | 'props'>
  wait?: boolean
}, callbacks?: AssistantDirectorCallbacks) {
  const client = createInternalStudioClient()
  const targets = params.targets?.length ? params.targets : ['characters', 'scenes', 'props']
  callbacks?.onProgress?.(`正在提取本集资产（${targets.join(' / ')}）`)
  for (const target of targets) {
    await client.request('POST', `/episodes/${params.episodeId}/extract`, { target })
  }
  if (params.wait !== false) {
    while (true) {
      assertNotAborted(callbacks?.abortSignal)
      await sleep(2500, callbacks?.abortSignal)
      const st = await client.request<any>('GET', `/episodes/${params.episodeId}/extract-status`, undefined, null, callbacks?.abortSignal)
      const anyRunning = Object.values(st || {}).some((v: any) => v?.status === 'running')
      if (!anyRunning) break
    }
  }
  const [chars, scenes, props] = await Promise.all([
    client.request<any[]>('GET', `/episodes/${params.episodeId}/characters`),
    client.request<any[]>('GET', `/episodes/${params.episodeId}/scenes`),
    client.request<any[]>('GET', `/episodes/${params.episodeId}/props`),
  ])
  callbacks?.onRefresh?.({ episodeId: params.episodeId, stage: 'assets' })
  return {
    episode_id: params.episodeId,
    character_count: chars.length,
    scene_count: scenes.length,
    prop_count: props.length,
  }
}

export async function pdsRegenerateSingleAsset(params: {
  targetKind: 'character' | 'character_styling' | 'scene' | 'prop'
  targetId: number
  parentId?: number
  episodeId?: number
  expectedDramaId?: number
  wait?: boolean
}, callbacks?: AssistantDirectorCallbacks) {
  const client = createInternalStudioClient()
  const targetId = Number(params.targetId)
  if (!Number.isInteger(targetId) || targetId <= 0) {
    throw new Error('请指定有效的正整数 target_id')
  }

  let dramaId: number | undefined
  let endpoint = ''
  let label = ''

  if (params.targetKind === 'character') {
    const [ch] = await db.select().from(schema.characters)
      .where(and(eq(schema.characters.id, targetId), isNull(schema.characters.deletedAt)))
    if (!ch) throw new Error(`角色 #${targetId} 不存在`)
    dramaId = ch.dramaId
    endpoint = `/characters/${targetId}/generate-image`
    label = `角色「${ch.name}」`
  } else if (params.targetKind === 'character_styling') {
    const [st] = await db.select().from(schema.characterStylings)
      .where(and(eq(schema.characterStylings.id, targetId), isNull(schema.characterStylings.deletedAt)))
    if (!st) throw new Error(`角色造型卡 #${targetId} 不存在`)
    dramaId = st.dramaId
    const charId = params.parentId || st.characterId
    endpoint = `/characters/${charId}/stylings/${targetId}/generate-image`
    label = `造型卡「${st.name}」`
  } else if (params.targetKind === 'scene') {
    const [sc] = await db.select().from(schema.scenes)
      .where(and(eq(schema.scenes.id, targetId), isNull(schema.scenes.deletedAt)))
    if (!sc) throw new Error(`场景 #${targetId} 不存在`)
    dramaId = sc.dramaId
    endpoint = `/scenes/${targetId}/generate-image`
    label = `场景「${sc.location}」`
  } else if (params.targetKind === 'prop') {
    const [pr] = await db.select().from(schema.props)
      .where(and(eq(schema.props.id, targetId), isNull(schema.props.deletedAt)))
    if (!pr) throw new Error(`道具 #${targetId} 不存在`)
    dramaId = pr.dramaId
    endpoint = `/props/${targetId}/generate-image`
    label = `道具「${pr.name}」`
  } else {
    throw new Error(`不支持的单资产重抽类型: ${params.targetKind}`)
  }

  if (params.expectedDramaId && params.expectedDramaId > 0 && dramaId && dramaId !== params.expectedDramaId) {
    throw new Error(`安全拦截：${label} 属于剧目 #${dramaId}，与当前剧目 #${params.expectedDramaId} 不一致，已拒绝跨剧重抽。`)
  }

  callbacks?.onProgress?.(`正在单点重抽 ${label} 图片`)
  const res = await client.request<any>('POST', endpoint, {
    ...(params.episodeId ? { episode_id: params.episodeId } : {}),
  })
  const tid = Number(res?.image_generation_id || res?.task_id || res?.id || 0)
  const waitResult = params.wait !== false && tid > 0
    ? await waitForTaskIds(client, [tid], { label: `${label} 重抽中`, callbacks })
    : null

  callbacks?.onRefresh?.({ dramaId, episodeId: params.episodeId, stage: 'assets' })
  return {
    target_kind: params.targetKind,
    target_id: targetId,
    label,
    submitted_count: tid > 0 ? 1 : 0,
    task_id: tid || null,
    wait_result: waitResult,
  }
}

export async function pdsGenerateAssets(params: {
  episodeId: number
  onlyMissing?: boolean
  characterIds?: Array<number | null | undefined> | null
  stylingIds?: Array<number | null | undefined> | null
  sceneIds?: Array<number | null | undefined> | null
  propIds?: Array<number | null | undefined> | null
  retryMax?: number
  force?: boolean
  wait?: boolean
}, callbacks?: AssistantDirectorCallbacks) {
  const client = createInternalStudioClient()
  const charIds = cleanPositiveIds(params.characterIds)
  const stylingIds = cleanPositiveIds(params.stylingIds)
  const sceneIds = cleanPositiveIds(params.sceneIds)
  const propIds = cleanPositiveIds(params.propIds)

  const passedAnyEmptyArray =
    (Array.isArray(params.characterIds) && params.characterIds.length === 0)
    || (Array.isArray(params.stylingIds) && params.stylingIds.length === 0)
    || (Array.isArray(params.sceneIds) && params.sceneIds.length === 0)
    || (Array.isArray(params.propIds) && params.propIds.length === 0)

  const hasExplicitScope = charIds.length > 0 || stylingIds.length > 0 || sceneIds.length > 0 || propIds.length > 0

  if (passedAnyEmptyArray && !hasExplicitScope) {
    throw new Error('安全拦截：传入了空的资产 ID 列表，已拒绝执行以避免误重抽整集全部资产。')
  }

  // 安全铁律：不指定具体 ID 的批量生图仅允许补齐缺失图，严禁 force/onlyMissing=false 覆盖全集已有定妆图！
  if (!hasExplicitScope && (params.force === true || params.onlyMissing === false)) {
    throw new Error('安全拦截：批量生图仅允许补齐缺失图片（only_missing: true）。如需覆盖重画已有角色/造型卡/场景/道具图，请改用 pds_regenerate_single_asset 或显式传入具体的 character_ids / styling_ids / scene_ids / prop_ids。')
  }

  const onlyMissing = hasExplicitScope ? (params.onlyMissing === true) : true
  const retryMax = params.retryMax ?? 3
  const force = Boolean(params.force)

  const { drama } = await getEpisodeDramaPair(params.episodeId)
  const [chars, scenes, props, taskBundle] = await Promise.all([
    client.request<any[]>('GET', `/episodes/${params.episodeId}/characters`),
    client.request<any[]>('GET', `/episodes/${params.episodeId}/scenes`),
    client.request<any[]>('GET', `/episodes/${params.episodeId}/props`),
    client.request<any>('GET', `/episodes/${params.episodeId}/generation-tasks`),
  ])
  const allTasks: any[] = taskBundle?.tasks || []
  const submittedTaskIds: number[] = []
  const circuitBroken: any[] = []
  const countAttempts = (field: 'character_id' | 'scene_id' | 'prop_id', id: number) =>
    allTasks.filter(t => t.type === 'image' && Number(t[field]) === id).length

  // 当显式指定了任意资产 ID 时，未指定的类别严格为空数组 []，绝不波及同集其他资产！
  let targetChars = hasExplicitScope
    ? chars.filter(c => charIds.includes(Number(c.id)))
    : chars
  let targetScenes = hasExplicitScope
    ? scenes.filter(s => sceneIds.includes(Number(s.id)))
    : scenes
  let targetProps = hasExplicitScope
    ? props.filter(p => propIds.includes(Number(p.id)))
    : props

  // 若显式指定的 ID 属于当前剧目资产库但尚未绑定进本集关联表，从剧目库精准补查（仍严控同剧目归属）
  if (hasExplicitScope) {
    const missingCharIds = charIds.filter(id => !targetChars.some(c => Number(c.id) === id))
    const missingSceneIds = sceneIds.filter(id => !targetScenes.some(s => Number(s.id) === id))
    const missingPropIds = propIds.filter(id => !targetProps.some(p => Number(p.id) === id))
    if (missingCharIds.length || missingSceneIds.length || missingPropIds.length) {
      const dramaDetail = await client.request<any>('GET', `/dramas/${drama.id}`)
      if (missingCharIds.length) {
        targetChars = [...targetChars, ...(dramaDetail?.characters || []).filter((c: any) => missingCharIds.includes(Number(c.id)))]
      }
      if (missingSceneIds.length) {
        targetScenes = [...targetScenes, ...(dramaDetail?.scenes || []).filter((s: any) => missingSceneIds.includes(Number(s.id)))]
      }
      if (missingPropIds.length) {
        targetProps = [...targetProps, ...(dramaDetail?.props || []).filter((p: any) => missingPropIds.includes(Number(p.id)))]
      }
    }
  }

  callbacks?.onProgress?.(hasExplicitScope ? '正在提交指定资产定妆生图任务' : '正在提交本集缺失资产定妆生图任务')

  for (const ch of targetChars) {
    if (onlyMissing && ch.image_url) continue
    const attempts = countAttempts('character_id', ch.id)
    if (!force && attempts >= retryMax) {
      circuitBroken.push({ kind: 'character', id: ch.id, name: ch.name, attempts, retry_max: retryMax })
      continue
    }
    const res = await client.request<any>('POST', `/characters/${ch.id}/generate-image`, { episode_id: params.episodeId })
    const tid = Number(res?.image_generation_id || res?.task_id || res?.id || 0)
    if (tid > 0) submittedTaskIds.push(tid)
  }

  for (const sc of targetScenes) {
    if (onlyMissing && sc.image_url) continue
    const attempts = countAttempts('scene_id', sc.id)
    if (!force && attempts >= retryMax) {
      circuitBroken.push({ kind: 'scene', id: sc.id, location: sc.location, attempts, retry_max: retryMax })
      continue
    }
    const res = await client.request<any>('POST', `/scenes/${sc.id}/generate-image`, { episode_id: params.episodeId })
    const tid = Number(res?.image_generation_id || res?.task_id || res?.id || 0)
    if (tid > 0) submittedTaskIds.push(tid)
  }

  for (const pr of targetProps) {
    if (onlyMissing && pr.image_url) continue
    const attempts = countAttempts('prop_id', pr.id)
    if (!force && attempts >= retryMax) {
      circuitBroken.push({ kind: 'prop', id: pr.id, name: pr.name, attempts, retry_max: retryMax })
      continue
    }
    const res = await client.request<any>('POST', `/props/${pr.id}/generate-image`, { episode_id: params.episodeId })
    const tid = Number(res?.image_generation_id || res?.task_id || res?.id || 0)
    if (tid > 0) submittedTaskIds.push(tid)
  }

  const waitResult = params.wait !== false && submittedTaskIds.length
    ? await waitForTaskIds(client, submittedTaskIds, { label: '资产定妆生图进行中', callbacks })
    : null

  // 第二波：角色造型卡图（仅在批量模式补缺失，或显式指定了 stylingIds 时执行；单点重抽道具/场景/角色主图时绝不连带重画造型卡）
  const stylingTaskIds: number[] = []
  const shouldRunStylings = !hasExplicitScope || stylingIds.length > 0
  if (shouldRunStylings) {
    const refreshedChars = params.wait !== false && submittedTaskIds.length
      ? await client.request<any[]>('GET', `/episodes/${params.episodeId}/characters`)
      : chars
    for (const ch of refreshedChars) {
      for (const st of ch.stylings || []) {
        if (hasExplicitScope && !stylingIds.includes(Number(st.id))) continue
        if (onlyMissing && st.image_url) continue
        const stAttempts = allTasks.filter(t => t.type === 'image' && Number(t.styling_id) === Number(st.id)).length
        if (!force && stAttempts >= retryMax) {
          circuitBroken.push({ kind: 'character_styling', id: st.id, character_id: ch.id, name: `${ch.name}-${st.name}`, attempts: stAttempts, retry_max: retryMax })
          continue
        }
        const res = await client.request<any>('POST', `/characters/${ch.id}/stylings/${st.id}/generate-image`, { episode_id: params.episodeId })
        const tid = Number(res?.image_generation_id || res?.task_id || res?.id || 0)
        if (tid > 0) stylingTaskIds.push(tid)
      }
    }
  }
  const stylingWaitResult = params.wait !== false && stylingTaskIds.length
    ? await waitForTaskIds(client, stylingTaskIds, { label: '角色造型卡生图进行中', callbacks })
    : null

  callbacks?.onRefresh?.({ dramaId: drama.id, episodeId: params.episodeId, stage: 'assets' })
  return {
    episode_id: params.episodeId,
    explicit_scope: hasExplicitScope,
    submitted_count: submittedTaskIds.length + stylingTaskIds.length,
    circuit_broken: circuitBroken,
    wait_result: waitResult,
    styling_wait_result: stylingWaitResult,
  }
}

export async function pdsDesignVoices(params: {
  dramaId?: number
  episodeId?: number
  characterId?: number
  onlyMissing?: boolean
  voicePrompt?: string
  sampleText?: string
  configId?: number
}, callbacks?: AssistantDirectorCallbacks) {
  const client = createInternalStudioClient()
  if (params.characterId) {
    callbacks?.onProgress?.(`正在为角色 #${params.characterId} 设计专属音色`)
    const r = await client.request<any>('POST', `/characters/${params.characterId}/design-voice`, {
      ...(params.voicePrompt ? { voice_prompt: params.voicePrompt } : {}),
      ...(params.sampleText ? { sample_text: params.sampleText } : {}),
      ...(params.configId ? { config_id: params.configId } : {}),
    }, null, callbacks?.abortSignal)
    callbacks?.onRefresh?.({ dramaId: params.dramaId, episodeId: params.episodeId, stage: 'assets' })
    return r
  }

  let chars: any[] = []
  if (params.episodeId) {
    chars = await client.request<any[]>('GET', `/episodes/${params.episodeId}/characters`)
  } else if (params.dramaId) {
    const detail = await client.request<any>('GET', `/dramas/${params.dramaId}`)
    chars = Array.isArray(detail?.characters) ? detail.characters : []
  } else {
    throw new Error('请指定 characterId、episodeId 或 dramaId')
  }

  // 批量设计音色时强制仅补缺失，严禁无意覆盖已有角色绑定音色（覆写单一音色需显式传 characterId）
  const onlyMissing = true
  const results: any[] = []
  const errors: any[] = []
  for (const ch of chars) {
    if (onlyMissing && ch.voice_audio_url) continue
    assertNotAborted(callbacks?.abortSignal)
    callbacks?.onProgress?.(`正在设计角色「${ch.name}」参考音色`)
    try {
      const r = await client.request<any>('POST', `/characters/${ch.id}/design-voice`, {
        ...(params.voicePrompt ? { voice_prompt: params.voicePrompt } : {}),
        ...(params.sampleText ? { sample_text: params.sampleText } : {}),
        ...(params.configId ? { config_id: params.configId } : {}),
      }, null, callbacks?.abortSignal)
      results.push(r)
    } catch (err: any) {
      errors.push({
        character_id: ch.id,
        name: ch.name,
        error: err?.message,
        error_code: err instanceof InternalApiError ? err.errorCode : undefined,
        activation_url: err instanceof InternalApiError ? err.activationUrl : undefined,
      })
      if (err instanceof InternalApiError && err.errorCode === 'ModelNotOpen') break
    }
  }
  callbacks?.onRefresh?.({ dramaId: params.dramaId, episodeId: params.episodeId, stage: 'assets' })
  return {
    designed_count: results.length,
    error_count: errors.length,
    results,
    errors,
  }
}

// ─── 6. 分镜拆解 / 故事板 / 顺序链式视频生成 ──────────────────────────────────

export async function pdsDecomposeStoryboards(params: {
  episodeId: number
  instruction?: string
  videoModel?: string
  forceReplace?: boolean
}, callbacks?: AssistantDirectorCallbacks) {
  const client = createInternalStudioClient()
  const { drama, episode } = await getEpisodeDramaPair(params.episodeId)
  const existingSbs = await client.request<any[]>('GET', `/episodes/${episode.id}/storyboards`)
  const generatedVideoCount = existingSbs.filter((s: any) => Boolean(s.video_url)).length
  if (generatedVideoCount > 0 && !params.forceReplace) {
    throw new Error(`安全拦截：当前剧集已有 ${generatedVideoCount} 条已生成的分镜视频，整集重拆会覆盖现有分镜。若需微调单镜请用 pds_update_prompt；如确需推翻重拆整集请先向用户确认并传 force_replace: true。`)
  }
  callbacks?.onProgress?.('正在拆解高密度分镜与动态视频提示词')
  const msg = params.instruction
    ? `请按以下要求拆解当前集分镜并保存（动态定秒、精准绑定资产、默认不生成故事板图提示词）：${params.instruction}`
    : '请将当前剧集剧本拆解为完整分镜列表（按视频模型能力与镜头信息量动态设定合理时长，精准绑定角色/场景/道具资产并产出高密度 video_prompt，含已绑音色角色的 #角色名 标签；默认无需生成叙事故事板 image_prompt 或站位骨架 blocking_prompt）并保存。'
  const res = await client.streamAgent('storyboard_breaker', {
    drama_id: drama.id,
    episode_id: episode.id,
    ...(params.videoModel ? { video_model: params.videoModel } : {}),
    message: msg,
  }, { abortSignal: callbacks?.abortSignal })
  const sbs = await client.request<any[]>('GET', `/episodes/${episode.id}/storyboards`)
  callbacks?.onRefresh?.({ dramaId: drama.id, episodeId: episode.id, stage: 'videos' })
  return {
    episode_id: episode.id,
    shot_count: sbs.length,
    total_duration_sec: sbs.reduce((sum: number, s: any) => sum + (Number(s.duration) || 0), 0),
    text: res.text,
  }
}

export async function pdsRefreshVideoPrompts(params: {
  episodeId: number
  storyboardIds?: number[]
  wait?: boolean
}, callbacks?: AssistantDirectorCallbacks) {
  const client = createInternalStudioClient()
  callbacks?.onProgress?.('正在刷新分镜视频提示词')
  const res = await client.request<any>('POST', `/episodes/${params.episodeId}/generate-video-prompts`, {
    ...(params.storyboardIds?.length ? { storyboard_ids: params.storyboardIds } : {}),
  })
  if (params.wait !== false && (res?.started || res?.status === 'running')) {
    while (true) {
      assertNotAborted(callbacks?.abortSignal)
      await sleep(2500, callbacks?.abortSignal)
      const st = await client.request<any>('GET', `/episodes/${params.episodeId}/video-prompts-status`, undefined, null, callbacks?.abortSignal)
      if (st?.status !== 'running') break
      callbacks?.onProgress?.(`正在刷新视频提示词 (${st.completed || 0}/${st.total || 0})`)
    }
  }
  callbacks?.onRefresh?.({ episodeId: params.episodeId, stage: 'videos' })
  return res
}

export async function pdsGenerateStoryboardsOrBlocking(params: {
  episodeId: number
  storyboardIds: number[]
  kind: 'storyboard' | 'blocking'
  rewritePrompt?: boolean
  wait?: boolean
}, callbacks?: AssistantDirectorCallbacks) {
  const client = createInternalStudioClient()
  const taskIds: number[] = []
  callbacks?.onProgress?.(`正在生成${params.kind === 'blocking' ? '站位骨架图' : '多格叙事故事板'}`)
  for (const sbId of params.storyboardIds) {
    const endpoint = params.kind === 'blocking'
      ? `/storyboards/${sbId}/generate-blocking-image`
      : `/storyboards/${sbId}/generate-storyboard-image`
    const res = await client.request<any>('POST', endpoint, {
      include_prev_tail: true,
      auto_rewrite_prompt: Boolean(params.rewritePrompt),
    })
    const tid = Number(res?.task_id || res?.image_generation_id || res?.id || 0)
    if (tid > 0) taskIds.push(tid)
  }
  const waitResult = params.wait !== false && taskIds.length
    ? await waitForTaskIds(client, taskIds, { label: '故事板图生成中', callbacks })
    : null
  callbacks?.onRefresh?.({ episodeId: params.episodeId, stage: 'videos' })
  return { submitted_task_ids: taskIds, wait_result: waitResult }
}

// ─── 6b. 前镜成片后 → 下一镜提示词上下文审查与修复引擎 ──────────────────────────

const reviewedShotPromptSignatures = new Map<number, Set<string>>()

function hashPromptSignature(text: string): string {
  return crypto.createHash('sha1').update(String(text || '').trim()).digest('hex')
}

function markShotPromptReviewed(storyboardId: number, ...prompts: string[]) {
  let set = reviewedShotPromptSignatures.get(storyboardId)
  if (!set) {
    set = new Set<string>()
    reviewedShotPromptSignatures.set(storyboardId, set)
  }
  for (const p of prompts) {
    if (String(p || '').trim()) set.add(hashPromptSignature(p))
  }
}

function isShotPromptAlreadyReviewed(storyboardId: number, prompt: string): boolean {
  const set = reviewedShotPromptSignatures.get(storyboardId)
  return Boolean(set && set.has(hashPromptSignature(prompt)))
}

export function clearReviewedShotPromptsForTest() {
  reviewedShotPromptSignatures.clear()
}

interface DeterministicPromptAuditResult {
  issues: string[]
  missingTimecodes: boolean
  durationMismatch: boolean
  missingVoiceSpeakers: string[]
  invalidHashError: string | null
  tailMismatchRemove: boolean
  tailMissingAdd: boolean
  duplicateContinuity: boolean
  pollutedRefNames: string[]
  promptBloat: boolean
}

function parseTimecodeSpans(prompt: string): Array<{ raw: string; start: number; end: number; index: number }> {
  const spans: Array<{ raw: string; start: number; end: number; index: number }> = []
  const re = /\[(\d+(?:\.\d+)?)s?\s*[-–—~～至]\s*(\d+(?:\.\d+)?)s\]/gi
  let m: RegExpExecArray | null
  while ((m = re.exec(prompt)) !== null) {
    const start = Number(m[1])
    const end = Number(m[2])
    if (Number.isFinite(start) && Number.isFinite(end)) {
      spans.push({ raw: m[0], start, end, index: m.index })
    }
  }
  return spans
}

function escapeRegExpLiteral(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function detectDeterministicShotPromptIssues(
  ctx: Awaited<ReturnType<typeof collectStoryboardAssetContext>>,
  promptText: string,
): DeterministicPromptAuditResult {
  const prompt = String(promptText || '').trim()
  const desc = String(ctx.storyboard.description || '').trim()
  const duration = Math.max(1, Number(ctx.storyboard.duration || 8))
  const issues: string[] = []

  // 1. 时间轴完整性与时长闭合校验（绑定白模预演的分镜采用极简映射格式，白模视频已承载完整时序动作与切镜，不强制要求 [0s-...] 时间轴）
  const isClayRefShot = Boolean(ctx.storyboard.clayVideoUrl?.trim())
    || /(?:@(?:白模预演|白模参考|视频1)|@(?:ClayRender|Video1)\b)|白模视频/i.test(prompt)
  const spans = parseTimecodeSpans(prompt)
  let missingTimecodes = false
  let durationMismatch = false
  if (desc && spans.length === 0 && !isClayRefShot) {
    missingTimecodes = true
    issues.push(`【缺失动态时间轴】本镜设定时长 ${duration}s 且剧本包含具体子镜头/动作，但当前 video_prompt 缺少 [0s-${duration}s] 动态时间轴段落`)
  } else if (spans.length > 0) {
    const first = spans[0]
    const last = spans[spans.length - 1]
    const hasBackward = spans.some((s, idx) => s.end <= s.start || (idx > 0 && s.start < spans[idx - 1].end - 0.15))
    if (first.start > 0.25) {
      durationMismatch = true
      issues.push(`【时间轴起点断层】首段从 ${first.start}s 起而非 0s，开篇画面缺少起幅指令`)
    }
    if (Math.abs(last.end - duration) >= 0.5) {
      durationMismatch = true
      issues.push(`【时间轴未闭合】本镜设定时长 ${duration}s，但当前提示词末段停在 ${last.end}s（差值 ${Math.abs(last.end - duration).toFixed(1)}s），片尾易失控自由发挥`)
    }
    if (hasBackward) {
      durationMismatch = true
      issues.push('【时间轴顺序异常】存在起止秒数倒挂或重叠的时间段')
    }
  }

  // 2. 角色 #音色 标签完整性与合法性校验
  const missingVoiceSpeakers: string[] = []
  const voicedBoundChars = ctx.validVoiceCharacters.filter(c => c.bound && c.voiceAudioUrl)
  for (const vc of voicedBoundChars) {
    const esc = escapeRegExpLiteral(vc.name)
    const speaksInDesc = new RegExp(`${esc}(?:（[^）]{1,20}）|\\([^)]{1,20}\\))?\\s*(?:说|喊|低声|压低声音|轻声|道|问|回|冷笑|咬牙|补一句|开口|插入|旁白)?\\s*[：:「“]`).test(desc)
    if (speaksInDesc && !prompt.includes(`#${vc.name}`)) {
      missingVoiceSpeakers.push(vc.name)
    }
  }
  if (missingVoiceSpeakers.length > 0) {
    issues.push(`【漏标角色音色标签】剧本中 ${missingVoiceSpeakers.map(n => `「${n}」`).join('、')} 有明确台词且已绑定参考音色，但当前提示词漏写了 ${missingVoiceSpeakers.map(n => `#${n}`).join(' / ')} 标签`)
  }

  let invalidHashError: string | null = null
  if (prompt.includes('#')) {
    try {
      resolveVoiceMentions(prompt, ctx.validVoiceCharacters)
    } catch (err: any) {
      invalidHashError = err?.message || '存在无效的 # 音色标签'
      issues.push(`【非法 # 音色引用】${invalidHashError}`)
    }
  }

  // 3. 前镜尾帧门控与文字衔接一致性 / 残句 / 重复检查
  const hasPrevTailMention = /@上一镜尾帧|@PrevTail|承接上一镜落幅/i.test(prompt)
  const tailMismatchRemove = !ctx.prevTailGate.allowed && hasPrevTailMention
  if (tailMismatchRemove) {
    issues.push(`【前镜尾帧图文脱节】本镜因「${ctx.prevTailGate.reason}」未传入上一镜尾帧参考图，但提示词正文仍写了“承接上一镜/上一镜尾帧”`)
  }
  const tailMissingAdd = Boolean(ctx.prevStoryboard && ctx.prevTailGate.allowed && ctx.prevTailFrameUrl && !/@上一镜尾帧|@PrevTail/i.test(prompt))
  if (tailMissingAdd) {
    issues.push(`【缺少前镜尾帧锚点】本镜与分镜 #${ctx.prevStoryboard!.storyboardNumber} 为同场连续衔接且已生成尾帧，但提示词未显式引用 @上一镜尾帧`)
  }
  const firstLine = prompt.split('\n')[0] || ''
  const secondLine = prompt.split('\n')[1] || ''
  const corruptedFirstLine = firstLine.startsWith('【前镜衔接】') && /【镜头\d+】/.test(firstLine)
  const duplicateContinuity = firstLine.startsWith('【前镜衔接】') && /承接(?:上一镜落幅|@上一镜尾帧)/.test(secondLine)
  if (corruptedFirstLine) {
    issues.push('【前镜衔接行残缺】首行【前镜衔接】混入了上一镜的「【镜头N】」原始切片标记')
  }
  if (duplicateContinuity) {
    issues.push('【前镜衔接重复】首行与第 2 行重复写了两次“承接上一镜”说明，冗余占字数且易产生冲突')
  }

  // 4. 参考图 @引用 跨镜污染检查（例如严禁再出现某道具/角色，却写了 @该道具/@该角色 触发传图）
  const pollutedRefNames: string[] = []
  const boundNames = ctx.refs.filter(r => r.kind === 'prop' || r.kind === 'character').map(r => r.name)
  for (const name of boundNames) {
    const esc = escapeRegExpLiteral(name)
    const forbidPropRe = new RegExp(`(?:严禁|禁止)(?:再)?(?:出现|复制|生成)[^。；\\n]{0,16}${esc}`)
    const forbidVoCharRe = new RegExp(`${esc}[^。；\\n]{0,16}(?:仅以|只以)[^。；\\n]{0,16}(?:语音|声音|电话|画外音)[^。；\\n]{0,20}(?:严禁|禁止)出现`)
    if ((forbidPropRe.test(prompt) || forbidVoCharRe.test(prompt)) && new RegExp(`@${esc}`).test(prompt)) {
      pollutedRefNames.push(name)
    }
  }
  if (pollutedRefNames.length > 0) {
    issues.push(`【参考图 @引用 污染】正文已声明严禁出现 ${pollutedRefNames.map(n => `「${n}」`).join('、')}，却仍使用 ${pollutedRefNames.map(n => `@${n}`).join(' / ')} 触发将该资产原图塞入参考图槽位`)
  }

  // 5. 提示词过度膨胀与反向词堆砌
  const negativeCount = (prompt.match(/严禁|禁止/g) || []).length
  const promptBloat = prompt.length > 980 && negativeCount >= 4
  if (promptBloat) {
    issues.push(`【提示词膨胀与反向词过载】当前提示词长达 ${prompt.length} 字且含 ${negativeCount} 处“严禁/禁止”否定词，会稀释视频模型对核心动作的注意力权重`)
  }

  return {
    issues,
    missingTimecodes,
    durationMismatch,
    missingVoiceSpeakers,
    invalidHashError,
    tailMismatchRemove,
    tailMissingAdd,
    duplicateContinuity: duplicateContinuity || corruptedFirstLine,
    pollutedRefNames,
    promptBloat,
  }
}

function buildDeterministicRepairedPrompt(
  ctx: Awaited<ReturnType<typeof collectStoryboardAssetContext>>,
  basePrompt: string,
  det: DeterministicPromptAuditResult,
): string {
  let text = String(basePrompt || '').trim()
  const duration = Math.max(1, Number(ctx.storyboard.duration || 8))
  const desc = String(ctx.storyboard.description || '').trim()

  // 1. 处理前镜尾帧衔接一致性与去重
  if (det.tailMismatchRemove) {
    text = stripPrevTailContinuityLine(text)
    text = text.replace(/承接(?:上一镜落幅|@上一镜尾帧)[^；。\n]{0,140}[；。]\s*/g, '')
    text = text.replace(/@上一镜尾帧|@PrevTail/gi, '')
  } else if (det.duplicateContinuity && text.startsWith('【前镜衔接】')) {
    const lines = text.split('\n')
    const cleanFirst = lines[0].replace(/【镜头\d+】/g, '').replace(/#/g, '').trim()
    text = injectPrevTailContinuityLine(lines.slice(1).join('\n'), cleanFirst)
  } else if (det.tailMissingAdd && ctx.prevStoryboard) {
    const bridge = `【前镜衔接】承接 @上一镜尾帧 的结尾落幅姿态、人物屏幕左右站位、视线朝向与同场景光影氛围，严守 180° 轴线无缝顺接本镜起幅。`
    text = injectPrevTailContinuityLine(text, bridge)
  }

  // 2. 解除被禁资产的 @引用 污染（保留自然语言说明，去掉触发传图的 @ 前缀）
  for (const name of det.pollutedRefNames) {
    const esc = escapeRegExpLiteral(name)
    text = text.replace(new RegExp(`@${esc}`, 'g'), name)
  }

  // 3. 若缺失时间轴段落，按 description 中的【镜头1..N】自动补全闭合时间轴
  if (det.missingTimecodes && desc) {
    const rawBeats = desc
      .split(/(?=【镜头\d+】)/)
      .map(s => s.replace(/^【镜头\d+】\s*/, '').replace(/\s+/g, ' ').trim())
      .filter(Boolean)
    const beats = rawBeats.length ? rawBeats : [desc.replace(/\s+/g, ' ').trim()]
    const weights = beats.map(b => Math.max(12, b.length))
    const totalW = weights.reduce((a, b) => a + b, 0)
    let cursor = 0
    const lines = beats.map((beat, idx) => {
      const start = Number(cursor.toFixed(1))
      const end = idx === beats.length - 1
        ? duration
        : Number(Math.min(duration - 0.5, cursor + (duration * weights[idx]) / totalW).toFixed(1))
      cursor = end
      return `[${start}s-${end}s] ${beat}`
    })
    text = `${text}\n${lines.join('\n')}`
  } else if (det.durationMismatch) {
    const spans = parseTimecodeSpans(text)
    if (spans.length > 0) {
      const last = spans[spans.length - 1]
      if (Math.abs(last.end - duration) >= 0.5) {
        const fixedLast = `[${last.start}s-${duration}s]`
        text = `${text.slice(0, last.index)}${fixedLast}${text.slice(last.index + last.raw.length)}`
      }
    }
  }

  // 4. 补齐漏标的已绑定角色 #音色 标签
  const voicedBoundChars = ctx.validVoiceCharacters.filter(c => c.bound && c.voiceAudioUrl)
  for (const name of det.missingVoiceSpeakers) {
    if (text.includes(`#${name}`)) continue
    const esc = escapeRegExpLiteral(name)
    let replaced = false
    // 优先替换「@角色名 ... 语气...男声/女声：“...”」或「角色名说：「...”」
    const directSpeakRe = new RegExp(`(?<!#)(?:@)?${esc}([^\\n「“]{0,24})(说|喊|低声|压低声音|轻声|道|问|回|开口|插入)?\\s*([：:]\\s*[「“])`)
    if (directSpeakRe.test(text)) {
      text = text.replace(directSpeakRe, (_m, mid, verb, quote) => {
        replaced = true
        return `#${name}${mid}${verb || ''}${quote}`
      })
    }
    if (!replaced) {
      // 回退：在包含该角色名字的同一行里，若存在「男声/女声：“...”」则替换成「#角色名 ...：“...”」
      const lines = text.split('\n')
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].includes(name) && /[「“][^」”]+[」”]/.test(lines[i])) {
          if (/(?:男声|女声)\s*[：:]\s*[「“]/.test(lines[i])) {
            lines[i] = lines[i].replace(/(?:男声|女声)(\s*[：:]\s*[「“])/, `#${name}$1`)
          } else {
            lines[i] = lines[i].replace(/([：:]\s*[「“])/, ` #${name}$1`)
          }
          replaced = true
          break
        }
      }
      text = lines.join('\n')
    }
  }

  // 5. 兜底清理非法 # 符号，确保 resolveVoiceMentions 100% 通过
  if (text.includes('#')) {
    try {
      resolveVoiceMentions(text, ctx.validVoiceCharacters)
    } catch {
      const validSet = new Set(voicedBoundChars.map(c => c.name))
      text = text.replace(/#([^\s#@，。！？；、：,.!?;:「」“”"'（）()[\]{}<>]{1,40})/gu, (full, tok) => {
        if (/^\d+$/.test(tok) || validSet.has(tok)) return full
        return tok
      })
    }
  }

  return text.trim()
}

async function callTextContinuityAuditModel(promptText: string, abortSignal?: AbortSignal): Promise<string | null> {
  try {
    const cfg = await getTextConfig()
    if (!cfg?.apiKey || !cfg?.baseUrl || !cfg?.model) return null
    const provider = String(cfg.provider || '').toLowerCase()
    const baseUrl = getTextProviderBaseUrl(cfg).replace(/\/+$/, '')
    const signal = abortSignal
      ? AbortSignal.any([abortSignal, AbortSignal.timeout(45_000)])
      : AbortSignal.timeout(45_000)

    if (provider === 'gemini') {
      const resp = await fetch(`${baseUrl}/models/${cfg.model}:generateContent`, {
        method: 'POST',
        headers: { 'x-goog-api-key': cfg.apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ contents: [{ parts: [{ text: promptText }] }] }),
        signal,
      })
      if (!resp.ok) return null
      const json: any = await resp.json()
      return String(json?.candidates?.[0]?.content?.parts?.[0]?.text || '').trim() || null
    }

    if (provider === 'anthropic') {
      const resp = await fetch(`${baseUrl}/messages`, {
        method: 'POST',
        headers: {
          'x-api-key': cfg.apiKey,
          'anthropic-version': '2023-06-01',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: cfg.model,
          max_tokens: 1800,
          messages: [{ role: 'user', content: promptText }],
        }),
        signal,
      })
      if (!resp.ok) return null
      const json: any = await resp.json()
      return (json?.content || []).map((c: any) => c?.text || '').join('').trim() || null
    }

    const resp = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfg.apiKey}`,
      },
      body: JSON.stringify({
        model: cfg.model,
        max_tokens: 1800,
        temperature: 0.2,
        messages: [{ role: 'user', content: promptText }],
      }),
      signal,
    })
    if (!resp.ok) return null
    const json: any = await resp.json()
    const rawContent = json?.choices?.[0]?.message?.content
    return typeof rawContent === 'string' ? rawContent.trim() : null
  } catch {
    return null
  }
}

/**
 * 上一镜视频完成后，结合真实结尾帧画面与全量剧本上下文审查并修复下一镜的 video_prompt。
 */
export async function auditAndRepairNextShotPrompt(params: {
  episodeId: number
  nextStoryboardId: number
  prevStoryboardId?: number
  autoApply?: boolean
}, callbacks?: AssistantDirectorCallbacks): Promise<{
  hasIssues: boolean
  issues: string[]
  beforePrompt: string
  afterPrompt: string
  applied: boolean
  prevShotNumber: number | null
  nextShotNumber: number
  prevTailFrameUrl: string | null
  usedVision: boolean
}> {
  const ctx = await collectStoryboardAssetContext(params.nextStoryboardId)
  const prevSb = ctx.prevStoryboard
  if (prevSb && (prevSb.videoUrl || prevSb.composedVideoUrl) && !prevSb.lastFrameImage) {
    await ensureStoryboardTailFrame(prevSb.id).catch(() => null)
  }
  const freshCtx = await collectStoryboardAssetContext(params.nextStoryboardId)
  const beforePrompt = String(freshCtx.storyboard.videoPrompt || '').trim()
  const det = detectDeterministicShotPromptIssues(freshCtx, beforePrompt)
  const videoCap = await resolveEpisodeVideoCapability(params.episodeId).catch(() => null)
  const activeModelSkill = videoCap ? loadVideoModelPromptSkill(videoCap, freshCtx.language) : null

  const duration = Math.max(1, Number(freshCtx.storyboard.duration || 8))
  const boundCharsSummary = freshCtx.refs
    .filter(r => r.kind === 'character')
    .map(r => {
      const hasVoice = freshCtx.validVoiceNames.has(r.name)
      return `- @${r.name}（${hasVoice ? `已绑音色，开口必用 #${r.name}` : '无绑定音色，禁用 # 标签'}）：${r.description.slice(0, 90)}`
    })
    .join('\n')
  const boundPropsSummary = freshCtx.refs
    .filter(r => r.kind === 'prop')
    .map(r => `- @${r.name}：${r.description.slice(0, 80)}`)
    .join('\n')

  const auditInstruction = [
    '你是短剧现场连续性场记与视频提示词执行导演。上一镜视频刚刚生成完成，现在请你结合【上一镜真实落幅画面（若附图）+ 上一镜剧本 + 本镜剧本与资产设定】，严格审查本镜（下一镜）当前待拍的 `video_prompt` 是否存在不合理之处。',
    '',
    `【上一镜（#${freshCtx.prevStoryboard?.storyboardNumber ?? '无'}）信息】`,
    freshCtx.prevStoryboard
      ? `场景：${freshCtx.prevStoryboard.location || '未知'} | 时长：${freshCtx.prevStoryboard.duration || 0}s\n剧本：${String(freshCtx.prevStoryboard.description || '').slice(0, 320)}\n尾段提示词：${String(freshCtx.prevStoryboard.videoPrompt || '').slice(-260)}`
      : '（无上一镜）',
    '',
    `【当前待拍分镜（#${freshCtx.storyboard.storyboardNumber}）权威上下文】`,
    videoCap ? `目标视频模型：${videoCap.label}（模型族=${videoCap.family}，时长区间 ${videoCap.minDurationSec}-${videoCap.maxDurationSec}s${activeModelSkill ? `，专属提示词指南=${activeModelSkill.name}` : ''}）` : '',
    activeModelSkill ? `【当前视频模型专属指南要点】：\n${activeModelSkill.instructions.slice(0, 1400)}` : '',
    `场景：${freshCtx.scene ? `@${freshCtx.scene.location}` : (freshCtx.storyboard.location || '未知')} | 设定时长：${duration}s | 尾帧门控：${freshCtx.prevTailGate.allowed ? '已放行（已传入 @上一镜尾帧 图）' : `已拦截（${freshCtx.prevTailGate.reason}，未传入尾帧图，正文严禁写 @上一镜尾帧 或 承接上一镜落幅）`}`,
    freshCtx.storyboard.clayVideoUrl?.trim()
      ? '白模预演参考：已绑定（@白模预演 / 参考视频1）。本镜采用极简白模映射提示词规则（白模视频已承载动作、运动轨迹、运镜、切镜与空间关系），严禁将其扩写为冗长的 [0s-...] 时间轴长文，仅核查主体颜色形态映射、资产引用、前镜衔接与 #音色 合法性。'
      : '',
    boundCharsSummary ? `绑定角色：\n${boundCharsSummary}` : '绑定角色：无',
    boundPropsSummary ? `绑定道具：\n${boundPropsSummary}` : '绑定道具：无',
    `本镜原剧本（description）：\n${String(freshCtx.storyboard.description || '（空）').slice(0, 520)}`,
    '',
    `【当前待审 video_prompt】：\n${beforePrompt || '（空）'}`,
    '',
    det.issues.length
      ? `【系统规则初筛已发现的问题（必须在修复稿中彻底解决）】：\n${det.issues.map((x, i) => `${i + 1}. ${x}`).join('\n')}`
      : '【系统规则初筛】：格式与时长初筛无明显硬伤，请重点核查与上一镜结尾帧的语义/站位/坐站姿态/道具状态/台词连贯性。',
    '',
    '【审查判断铁律】：',
    '1. 若初筛无问题且当前 video_prompt 与上一镜结尾帧在人物坐站姿态、屏幕左右站位、道具物理状态、台词完整性上衔接自然无冲突，请直接返回 `{"pass": true, "issues": [], "repaired_video_prompt": ""}`，绝不要为了改词而做同义词润色！',
    '2. 若存在任何不合理之处（含上述初筛问题、姿态/左右跳轴矛盾、道具凭空复活或消失、漏子镜头/漏台词/漏 #音色、参考图 @引用 污染，或非台词画面调度误写成英文/外文等），必须返回 `pass: false`，在 `issues` 数组中用简明中文逐条指出问题原因，并在 `repaired_video_prompt` 中给出可直接落库的完整修复稿（**除引号内目标市场原语种台词及 `@资产名` / `#角色名` 外，全部景别/运镜/光影/动作描写必须使用简体中文**，时间轴严格从 0s 闭合到本镜设定时长，紧凑高密度控制在 400~750 字内）。',
    '3. 只输出严格合法的 JSON 对象，不要 markdown 代码块或其他废话。',
  ].join('\n')

  let usedVision = false
  let rawModelOutput: string | null = null
  const tailAbsPath = resolveLocalMediaAbsPath(freshCtx.prevTailFrameUrl)
  if (tailAbsPath && fs.existsSync(tailAbsPath)) {
    const vRes = await inspectImagesWithVision(
      [{ absPath: tailAbsPath, label: `上一镜 #${freshCtx.prevStoryboard?.storyboardNumber ?? ''} 视频真实结尾帧` }],
      auditInstruction,
      { abortSignal: callbacks?.abortSignal, maxWidth: 1024, maxTokens: 1800 },
    )
    if (vRes?.text) {
      usedVision = true
      rawModelOutput = vRes.text
    }
  }
  if (!rawModelOutput) {
    rawModelOutput = await callTextContinuityAuditModel(auditInstruction, callbacks?.abortSignal)
  }

  let semanticIssues: string[] = []
  let candidatePrompt = ''
  if (rawModelOutput) {
    const cleanedJson = rawModelOutput.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim()
    const match = cleanedJson.match(/\{[\s\S]*\}/)
    if (match) {
      try {
        const parsed = JSON.parse(match[0])
        if (parsed && parsed.pass === false && Array.isArray(parsed.issues)) {
          semanticIssues = parsed.issues.map((x: any) => String(x || '').trim()).filter(Boolean)
          if (typeof parsed.repaired_video_prompt === 'string' && parsed.repaired_video_prompt.trim().length >= 30) {
            candidatePrompt = parsed.repaired_video_prompt.trim()
          }
        }
      } catch { /* ignore malformed json */ }
    }
  }

  // 合并确定性问题与语义审查问题（去重）
  const mergedIssues: string[] = [...det.issues]
  for (const si of semanticIssues) {
    const dup = mergedIssues.some(existing => existing.slice(0, 12) === si.slice(0, 12) || existing.includes(si) || si.includes(existing))
    if (!dup) mergedIssues.push(si)
  }

  const hasIssues = mergedIssues.length > 0
  let afterPrompt = beforePrompt
  if (hasIssues) {
    if (candidatePrompt) {
      // 对模型给出的修复稿再跑一次确定性收口，确保时间轴、#音色、尾帧门控与防污染 100% 合法
      const postDet = detectDeterministicShotPromptIssues(freshCtx, candidatePrompt)
      afterPrompt = buildDeterministicRepairedPrompt(freshCtx, candidatePrompt, postDet)
    } else {
      afterPrompt = buildDeterministicRepairedPrompt(freshCtx, beforePrompt, det)
    }
  }

  let applied = false
  if (hasIssues && afterPrompt && afterPrompt !== beforePrompt && params.autoApply !== false) {
    const prevNumLabel = freshCtx.prevStoryboard ? `#${freshCtx.prevStoryboard.storyboardNumber}` : '上一镜'
    await pdsUpdatePromptWithDiff({
      targetKind: 'storyboard_video',
      targetId: freshCtx.storyboard.id,
      episodeId: freshCtx.episode.id,
      expectedDramaId: freshCtx.drama.id,
      newPrompt: afterPrompt,
      issues: mergedIssues,
      reviewNote: `承接分镜 ${prevNumLabel} 成片画面与剧本上下文审查，发现 ${mergedIssues.length} 处不合理问题并已修复`,
    }, callbacks)
    applied = true
  }

  return {
    hasIssues,
    issues: mergedIssues,
    beforePrompt,
    afterPrompt,
    applied,
    prevShotNumber: freshCtx.prevStoryboard?.storyboardNumber ?? null,
    nextShotNumber: freshCtx.storyboard.storyboardNumber,
    prevTailFrameUrl: freshCtx.prevTailFrameUrl ?? null,
    usedVision,
  }
}

export async function pdsGenerateVideos(params: {
  episodeId: number
  storyboardIds?: Array<number | null | undefined> | null
  shotNumbers?: Array<number | null | undefined> | null
  assistantMode?: AssistantMode
  mode?: 'sequential' | 'concurrent'
  chainPrevTail?: boolean
  onlyMissing?: boolean
  retryMax?: number
  force?: boolean
  model?: string
  wait?: boolean
}, callbacks?: AssistantDirectorCallbacks) {
  const client = createInternalStudioClient()
  const sbIds = cleanPositiveIds(params.storyboardIds)
  const shotNums = cleanPositiveIds(params.shotNumbers)
  const passedEmptyList =
    (Array.isArray(params.storyboardIds) && params.storyboardIds.length === 0)
    || (Array.isArray(params.shotNumbers) && params.shotNumbers.length === 0)
  const hasExplicitShots = sbIds.length > 0 || shotNums.length > 0

  if (passedEmptyList && !hasExplicitShots) {
    throw new Error('安全拦截：storyboard_ids / shot_numbers 不能为空数组，已拒绝整集视频提交。')
  }
  if (!hasExplicitShots && params.assistantMode === 'advisor') {
    throw new Error('安全拦截：「精修顾问」模式下禁止不指定镜号直接整集批量生视频。请传入具体的 storyboard_ids 或 shot_numbers，或请用户切至「监制共创 / 全自动导演」模式。')
  }
  if (!hasExplicitShots && (params.force === true || params.onlyMissing === false)) {
    throw new Error('安全拦截：批量生视频仅允许补齐缺失镜头（only_missing: true）。如需重抽已有视频，必须显式指定 storyboard_ids 或 shot_numbers。')
  }

  const mode = params.mode || 'sequential'
  const chainPrevTail = params.chainPrevTail !== false
  const retryMax = params.retryMax ?? 2
  const force = Boolean(params.force)
  const onlyMissing = hasExplicitShots ? (params.onlyMissing === true) : true

  const [sbs, taskBundle] = await Promise.all([
    client.request<any[]>('GET', `/episodes/${params.episodeId}/storyboards`),
    client.request<any>('GET', `/episodes/${params.episodeId}/generation-tasks`),
  ])
  const allTasks: any[] = taskBundle?.tasks || []

  let targets = [...sbs]
  if (sbIds.length) {
    targets = targets.filter(s => sbIds.includes(Number(s.id)))
  } else if (shotNums.length) {
    targets = targets.filter(s => shotNums.includes(Number(s.storyboard_number)))
  }
  if (hasExplicitShots && !targets.length) {
    throw new Error(`在剧集 #${params.episodeId} 中未找到指定的分镜（storyboard_ids=${sbIds.join(',') || '无'} shot_numbers=${shotNums.join(',') || '无'}）`)
  }
  if (onlyMissing) {
    targets = targets.filter(s => !s.video_url)
  }

  const circuitBroken: any[] = []
  const eligibleIds: number[] = []
  for (const sb of targets) {
    const attempts = allTasks.filter(t => t.type === 'video' && Number(t.storyboard_id) === Number(sb.id)).length
    if (!force && attempts >= retryMax) {
      circuitBroken.push({ storyboard_id: sb.id, shot_number: sb.storyboard_number, attempts, retry_max: retryMax })
      continue
    }
    eligibleIds.push(Number(sb.id))
  }

  if (!eligibleIds.length) {
    return {
      episode_id: params.episodeId,
      submitted_count: 0,
      circuit_broken: circuitBroken,
    }
  }

  callbacks?.onProgress?.(`正在启动${mode === 'sequential' ? '顺序链式' : '并发'}视频生成（共 ${eligibleIds.length} 镜）`)
  const pauseState: { checkpoint: CheckpointCard | null } = { checkpoint: null }
  const reviewReports: Array<{ shot_number: number; issues: string[]; applied: boolean }> = []
  let reviewHook: NextShotReviewHook | undefined

  if (mode === 'sequential' && chainPrevTail && params.wait !== false) {
    const { drama, episode } = await getEpisodeDramaPair(params.episodeId)
    const route = `/drama/${drama.id}/episode/${episode.episodeNumber}`
    reviewHook = async (hookCtx) => {
      assertNotAborted(callbacks?.abortSignal)
      const [sbRow] = await db.select({ videoPrompt: schema.storyboards.videoPrompt })
        .from(schema.storyboards)
        .where(eq(schema.storyboards.id, hookCtx.nextStoryboardId))
      const currPrompt = String(sbRow?.videoPrompt || '').trim()
      if (currPrompt && isShotPromptAlreadyReviewed(hookCtx.nextStoryboardId, currPrompt)) {
        return { action: 'continue' }
      }

      callbacks?.onProgress?.(
        `分镜 #${hookCtx.prevShotNumber} 视频已完成，正在结合上镜画面与上下文审查分镜 #${hookCtx.nextShotNumber} 提示词…`,
        { episodeId: params.episodeId, dramaId: drama.id },
      )
      const audit = await auditAndRepairNextShotPrompt({
        episodeId: params.episodeId,
        prevStoryboardId: hookCtx.prevStoryboardId,
        nextStoryboardId: hookCtx.nextStoryboardId,
        autoApply: true,
      }, callbacks)

      markShotPromptReviewed(hookCtx.nextStoryboardId, audit.beforePrompt, audit.afterPrompt)
      if (!audit.hasIssues) {
        callbacks?.onProgress?.(
          `分镜 #${hookCtx.nextShotNumber} 提示词上下文衔接审查通过，继续生成视频…`,
          { episodeId: params.episodeId, dramaId: drama.id },
        )
        return { action: 'continue' }
      }

      reviewReports.push({
        shot_number: hookCtx.nextShotNumber,
        issues: audit.issues,
        applied: audit.applied,
      })

      if (params.assistantMode === 'co_producer') {
        const issueListMd = audit.issues.map((item, idx) => `${idx + 1}. ${item}`).join('\n')
        const cp: CheckpointCard = {
          type: 'checkpoint',
          checkpointId: crypto.randomUUID(),
          checkpointType: 'prompt_review',
          status: 'pending',
          episodeId: params.episodeId,
          dramaId: drama.id,
          title: `分镜 #${hookCtx.nextShotNumber} 提示词衔接审查提醒（#${hookCtx.prevShotNumber} 视频已完成）`,
          summary: `分镜 #${hookCtx.prevShotNumber} 视频已生成完毕。结合上一镜成片画面与剧本上下文审查分镜 #${hookCtx.nextShotNumber} 提示词时，发现以下 **${audit.issues.length} 处不合理问题**：\n\n${issueListMd}\n\n已为您自动拟好并填入修复版提示词（见上方修改前后对比卡片；如偏好原词可点「撤销恢复旧词」）。请确认无误后点击下方继续推进，或点击「我要调整…」补充修改意见。`,
          ...(hookCtx.prevTailFrameUrl ? { contactSheetUrl: toStaticUrl(hookCtx.prevTailFrameUrl) || undefined } : {}),
          stats: {
            prev_shot_number: hookCtx.prevShotNumber,
            reviewed_shot_number: hookCtx.nextShotNumber,
            issues: audit.issues,
            used_vision: audit.usedVision,
          },
          resumePhase: 'to_final',
        }
        pauseState.checkpoint = cp
        callbacks?.onCard?.(cp)
        callbacks?.onCard?.({
          type: 'navigation',
          route,
          stage: 'videos',
          storyboardId: hookCtx.nextStoryboardId,
          label: `定位查看分镜 #${hookCtx.nextShotNumber} 提示词`,
        })
        callbacks?.onProgress?.(
          `共创模式已暂停：分镜 #${hookCtx.nextShotNumber} 发现 ${audit.issues.length} 处提示词衔接问题，等待你确认后继续`,
          { episodeId: params.episodeId, dramaId: drama.id },
        )
        return { action: 'pause_for_user' }
      }

      callbacks?.onProgress?.(
        `已指出并自动修复分镜 #${hookCtx.nextShotNumber} 的 ${audit.issues.length} 处提示词不合理问题，继续生成视频…`,
        { episodeId: params.episodeId, dramaId: drama.id },
      )
      return { action: 'continue' }
    }
    registerEpisodeNextShotHook(params.episodeId, reviewHook)
  }

  let res: any
  let finalChainStatus: any = null
  try {
    res = await client.request<any>('POST', `/episodes/${params.episodeId}/generate-videos`, {
      mode,
      chain_prev_tail: chainPrevTail,
      storyboard_ids: eligibleIds,
      ...(params.model ? { model: params.model } : {}),
      force_new: force || Boolean(params.storyboardIds?.length || params.shotNumbers?.length),
    }, null, callbacks?.abortSignal)
    if (callbacks?.abortSignal?.aborted) {
      try { cancelEpisodeVideoChain(params.episodeId) } catch { /* ignore */ }
      assertNotAborted(callbacks.abortSignal)
    }

    finalChainStatus = res?.status || null
    if (params.wait !== false) {
      if (mode === 'sequential') {
        const settled = await waitForEpisodeVideosSettled(client, params.episodeId, callbacks)
        finalChainStatus = settled.chainStatus
        // 若调用时已有上一批串行链在跑（already_running），等上一批彻底结束后检查目标分镜是否仍有缺失并补跑
        if (!pauseState.checkpoint && res?.already_running && onlyMissing) {
          const sbsMid = await client.request<any[]>('GET', `/episodes/${params.episodeId}/storyboards`, undefined, null, callbacks?.abortSignal)
          const remainingIds = eligibleIds.filter(id => {
            const found = sbsMid.find(s => Number(s.id) === id)
            return found && !String(found.video_url || '').trim()
          })
          if (remainingIds.length) {
            callbacks?.onProgress?.(`上一批链式队列已结束，继续生成剩余 ${remainingIds.length} 镜视频`)
            await client.request<any>('POST', `/episodes/${params.episodeId}/generate-videos`, {
              mode: 'sequential',
              chain_prev_tail: chainPrevTail,
              storyboard_ids: remainingIds,
              ...(params.model ? { model: params.model } : {}),
              force_new: false,
            }, null, callbacks?.abortSignal)
            const settled2 = await waitForEpisodeVideosSettled(client, params.episodeId, callbacks)
            finalChainStatus = settled2.chainStatus
          }
        }
      } else {
        const ids = Array.isArray(res?.task_ids) ? res.task_ids : []
        if (ids.length) {
          await waitForTaskIds(client, ids, { label: '并发视频生成中', callbacks })
        }
        const settled = await waitForEpisodeVideosSettled(client, params.episodeId, callbacks)
        finalChainStatus = settled.chainStatus
      }
    }
  } finally {
    if (reviewHook) unregisterEpisodeNextShotHook(params.episodeId, reviewHook)
  }

  const sbsAfter = await client.request<any[]>('GET', `/episodes/${params.episodeId}/storyboards`, undefined, null, callbacks?.abortSignal)
  const readyVideoShots = sbsAfter.filter(s => Boolean(String(s.video_url || '').trim())).length
  const missingShotNumbers = sbsAfter
    .filter(s => !String(s.video_url || '').trim())
    .map(s => Number(s.storyboard_number))

  callbacks?.onRefresh?.({ episodeId: params.episodeId, stage: 'videos' })
  return {
    episode_id: params.episodeId,
    mode,
    submitted_count: eligibleIds.length,
    total_shots: sbsAfter.length,
    ready_video_shots: readyVideoShots,
    missing_shot_numbers: missingShotNumbers,
    circuit_broken: circuitBroken,
    prompt_reviews: reviewReports,
    ...(pauseState.checkpoint
      ? {
          paused_for_prompt_review: true as const,
          checkpoint: pauseState.checkpoint,
          agent_instruction: '当前为监制共创模式：上一镜视频完成后审查下一镜提示词发现不合理之处，已自动修复并弹出监制确认卡点提醒用户。请向用户简明汇报指出的问题与修复内容，立即停止继续调用生视频或渲染工具，等待用户确认卡点。',
        }
      : {
          paused_for_prompt_review: false as const,
          checkpoint: null as CheckpointCard | null,
        }),
    chain_status: finalChainStatus,
    response: res,
  }
}

// ─── 7. 三层多模态质检（Contact Sheet + 优雅降级 VLM 视觉审片）─────────────────

function resolveLocalMediaAbsPath(rawPath?: string | null): string | null {
  const raw = String(rawPath || '').trim()
  if (!raw || /^https?:\/\//i.test(raw)) return null
  if (path.isAbsolute(raw)) {
    if (fs.existsSync(raw)) return raw
    const stripped = raw.replace(/^\/+/, '')
    const underData = path.join(DATA_ROOT, stripped)
    if (fs.existsSync(underData)) return underData
    return null
  }
  const cleaned = raw.replace(/^\/+/, '')
  const candidates = cleaned.startsWith('static/')
    ? [path.join(DATA_ROOT, cleaned)]
    : [path.join(DATA_ROOT, cleaned), path.join(STORAGE_ROOT, cleaned)]
  for (const c of candidates) {
    if (fs.existsSync(c)) return c
  }
  return null
}

/**
 * 统一多图、多候选模型、多协议视觉审片引擎：
 * 自动从已启用的 AI 服务配置中挑选原生多模态视觉模型（如 qwen3.8-omni-flash / qwen3.5-omni-plus / gpt-4o / gemini），
 * 即使主对话文本模型是 DeepSeek 等纯文本推理模型，也能直接看像素并支持候选失败自动降级。
 */
async function inspectImagesWithVision(
  images: Array<{ absPath: string; label?: string }>,
  promptText: string,
  opts: { abortSignal?: AbortSignal; maxWidth?: number; maxTokens?: number } = {},
): Promise<{ text: string; modelUsed: string } | undefined> {
  const validImages = images.filter(img => img.absPath && fs.existsSync(img.absPath)).slice(0, 6)
  if (!validImages.length) return undefined

  try {
    const candidates = await resolveVisionModelCandidates()
    if (!candidates.length) return undefined

    const maxWidth = opts.maxWidth ?? 1600
    const encoded: Array<{ label?: string; b64: string; dataUrl: string }> = []
    for (const img of validImages) {
      const jpegBuf = await sharp(img.absPath)
        .resize({ width: maxWidth, withoutEnlargement: true })
        .jpeg({ quality: 82 })
        .toBuffer()
      const b64 = jpegBuf.toString('base64')
      encoded.push({ label: img.label, b64, dataUrl: `data:image/jpeg;base64,${b64}` })
    }

    const labelHeader = encoded.some(e => e.label)
      ? `附图说明：${encoded.map((e, i) => `图${i + 1}=${e.label || `图片${i + 1}`}`).join('；')}\n\n`
      : ''
    const fullPrompt = `${labelHeader}${promptText}`
    const maxTokens = opts.maxTokens ?? 1800

    for (const cand of candidates.slice(0, 3)) {
      assertNotAborted(opts.abortSignal)
      const cfg = cand.config
      const model = cand.model
      if (!cfg.apiKey) continue
      const provider = String(cfg.provider || '').toLowerCase()
      const baseUrl = getTextProviderBaseUrl(cfg).replace(/\/+$/, '')
      const signal = opts.abortSignal
        ? AbortSignal.any([opts.abortSignal, AbortSignal.timeout(90_000)])
        : AbortSignal.timeout(90_000)

      try {
        if (provider === 'gemini') {
          const resp = await fetch(`${baseUrl}/models/${model}:generateContent`, {
            method: 'POST',
            headers: { 'x-goog-api-key': cfg.apiKey, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              contents: [{
                parts: [
                  { text: fullPrompt },
                  ...encoded.map(e => ({ inlineData: { mimeType: 'image/jpeg', data: e.b64 } })),
                ],
              }],
            }),
            signal,
          })
          if (!resp.ok) continue
          const json: any = await resp.json()
          const text = String(json?.candidates?.[0]?.content?.parts?.[0]?.text || '').trim()
          if (text) return { text, modelUsed: model }
          continue
        }

        if (provider === 'anthropic') {
          const resp = await fetch(`${baseUrl}/messages`, {
            method: 'POST',
            headers: {
              'x-api-key': cfg.apiKey,
              'anthropic-version': '2023-06-01',
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              model,
              max_tokens: maxTokens,
              messages: [{
                role: 'user',
                content: [
                  ...encoded.map(e => ({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: e.b64 } })),
                  { type: 'text', text: fullPrompt },
                ],
              }],
            }),
            signal,
          })
          if (!resp.ok) continue
          const json: any = await resp.json()
          const text = (json?.content || []).map((c: any) => c?.text || '').join('').trim()
          if (text) return { text, modelUsed: model }
          continue
        }

        const buildOpenAIBody = (withThinkingOff: boolean) => ({
          model,
          max_tokens: maxTokens,
          ...(withThinkingOff && /qwen/i.test(model) ? { enable_thinking: false } : {}),
          messages: [{
            role: 'user',
            content: [
              { type: 'text', text: fullPrompt },
              ...encoded.map(e => ({ type: 'image_url', image_url: { url: e.dataUrl } })),
            ],
          }],
        })
        let resp = await fetch(`${baseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${cfg.apiKey}`,
          },
          body: JSON.stringify(buildOpenAIBody(true)),
          signal,
        })
        if (resp.status === 400) {
          const errTxt = await resp.clone().text().catch(() => '')
          if (/enable_thinking|thinking/i.test(errTxt)) {
            resp = await fetch(`${baseUrl}/chat/completions`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${cfg.apiKey}`,
              },
              body: JSON.stringify(buildOpenAIBody(false)),
              signal,
            })
          }
        }
        if (!resp.ok) continue
        const json: any = await resp.json()
        const rawContent = json?.choices?.[0]?.message?.content
        const text = typeof rawContent === 'string'
          ? rawContent.trim()
          : (Array.isArray(rawContent) ? rawContent.map((p: any) => p?.text || '').join('').trim() : '')
        if (text) return { text, modelUsed: model }
      } catch (err: any) {
        if (opts.abortSignal?.aborted) throw new Error('任务已中止')
        continue
      }
    }
  } catch (err: any) {
    if (opts.abortSignal?.aborted) throw new Error('任务已中止')
  }
  return undefined
}

export async function pdsQaAssets(params: {
  episodeId: number
  useVision?: boolean
}, callbacks?: AssistantDirectorCallbacks) {
  const client = createInternalStudioClient()
  callbacks?.onProgress?.('正在生成资产质检硬指标报告与定妆联排图')
  const report = await client.request<any>('POST', `/qa/episodes/${params.episodeId}/assets`, {}, null, callbacks?.abortSignal)
  const sheetUrl = toStaticUrl(report?.contact_sheet_url) || toStaticUrl(report?.contact_sheet_path)
  let visionRes: { text: string; modelUsed: string } | undefined
  if (params.useVision !== false && report?.contact_sheet_path) {
    callbacks?.onProgress?.('正在调用多模态视觉模型审阅资产定妆联排图')
    visionRes = await inspectImagesWithVision(
      [{ absPath: report.contact_sheet_path, label: '资产定妆总览联排图' }],
      '请作为资深短剧美术监制审阅这张资产定妆联排图（包含角色三视图、场景空镜与道具图）：1) 核查角色五官/比例/手指有无明显畸形；2) 重点排查场景空镜中是否误画入人物/路人/背影；3) 核对道具外观是否清晰干净无乱码；4) 用简洁要点给出通过项与需要重抽的缺陷项。',
      { abortSignal: callbacks?.abortSignal },
    )
  }
  const visionNotes = visionRes?.text
  if (sheetUrl) {
    callbacks?.onCard?.({
      type: 'qa_report',
      scope: 'assets',
      episodeId: params.episodeId,
      summary: { all_passed: report?.all_passed, issues: report?.issues || [] },
      contactSheetUrls: [sheetUrl],
      ...(visionNotes ? { visionNotes } : {}),
    })
  }
  return {
    ...report,
    contact_sheet_url: sheetUrl,
    vision_available: Boolean(visionRes),
    vision_model_used: visionRes?.modelUsed || null,
    ...(visionNotes ? { vision_notes: visionNotes } : {}),
  }
}

export async function pdsQaVideos(params: {
  episodeId: number
  storyboardIds?: number[]
  pages?: number[]
  useVision?: boolean
}, callbacks?: AssistantDirectorCallbacks) {
  const client = createInternalStudioClient()
  callbacks?.onProgress?.('正在运行分镜视频探针与对比联排图质检')
  const report = await client.request<any>('POST', `/qa/episodes/${params.episodeId}/videos`, {
    ...(params.storyboardIds?.length ? { storyboard_ids: params.storyboardIds } : {}),
    shots_per_sheet: 5,
  }, null, callbacks?.abortSignal)
  const sheets: Array<{ page: number; path?: string; url?: string; shot_numbers?: number[] }> = report?.contact_sheets || []
  const urls = sheets.map(s => toStaticUrl(s.url) || toStaticUrl(s.path)).filter(Boolean) as string[]

  const pageReviews: Array<{ page: number; shot_numbers: number[]; model: string; review: string }> = []
  if (params.useVision !== false && sheets.length > 0) {
    const reqPages = cleanPositiveIds(params.pages)
    const targetSheets = reqPages.length
      ? sheets.filter(s => reqPages.includes(Number(s.page)))
      : sheets
    const shotsByNum = new Map<number, any>()
    for (const sh of (report?.shots || [])) {
      shotsByNum.set(Number(sh.storyboard_number), sh)
    }
    const maxShotNum = Math.max(0, ...(report?.shots || []).map((s: any) => Number(s.storyboard_number) || 0))

    // 每批并发 2 页逐页审阅整集全部联排图（不再只看最后一页）
    for (let i = 0; i < targetSheets.length; i += 2) {
      assertNotAborted(callbacks?.abortSignal)
      const batch = targetSheets.slice(i, i + 2)
      callbacks?.onProgress?.(
        `正在视觉审阅分镜对比联排图（第 ${batch.map(b => b.page).join('&')}/${sheets.length} 页）`,
      )
      const batchResults = await Promise.all(batch.map(async (sheet) => {
        if (!sheet.path) return null
        const nums = Array.isArray(sheet.shot_numbers) ? sheet.shot_numbers.map(Number) : []
        const pageShots = nums.map(n => shotsByNum.get(n)).filter(Boolean)

        // 汇总本页涉及的全部角色外观服装表（按角色名+造型去重）
        const castMap = new Map<string, string>()
        const propMap = new Map<string, string>()
        for (const s of pageShots) {
          if (Array.isArray(s?.characters_detail)) {
            for (const cd of s.characters_detail) {
              if (!cd?.name) continue
              const key = `${cd.name}__${cd.styling_name || ''}`
              if (!castMap.has(key)) {
                const title = cd.styling_name ? `${cd.name}（造型：${cd.styling_name}）` : cd.name
                castMap.set(key, `- ${title}：${cd.look || '见左列金框对应姓名肖像'}`)
              }
            }
          }
          if (Array.isArray(s?.props_detail)) {
            for (const pd of s.props_detail) {
              if (!pd?.name || propMap.has(pd.name)) continue
              propMap.set(pd.name, `- ${pd.name}：${pd.look || '本镜绑定关键道具'}`)
            }
          }
        }
        const castBible = castMap.size ? `【本页登场角色外观与服装设定表】\n${[...castMap.values()].join('\n')}` : ''
        const propBible = propMap.size ? `【本页登场关键道具设定表】\n${[...propMap.values()].join('\n')}` : ''

        const shotContext = nums.map(n => {
          const s = shotsByNum.get(n)
          const durSec = Number(s?.duration_sec || 0)
          const dur = durSec > 0 ? `${durSec}s` : ''
          const frameTimes = durSec > 0
            ? [0, 0.2, 0.4, 0.6, 0.8, 1].map(r => `${Math.round(r * 100)}%(${(r === 1 ? Math.max(0, durSec - 0.12) : durSec * r).toFixed(1)}s)`).join(' / ')
            : ''
          const refInfo = s?.ref_label ? `左列金框=${s.ref_label}` : ''
          const charsInfo = Array.isArray(s?.characters) && s.characters.length ? `同场角色=${s.characters.join('、')}` : ''
          const propsInfo = Array.isArray(s?.props) && s.props.length ? `关键道具=${s.props.join('、')}` : ''
          const sceneInfo = s?.scene_summary ? `场景=${s.scene_summary}` : (s?.location ? `场景=${s.location}` : '')
          const cutsInfo = Array.isArray(s?.internal_scene_cuts) && s.internal_scene_cuts.length
            ? `探针切点=${s.internal_scene_cuts.map((t: number) => `${t}s`).join(',')}`
            : ''
          const metaTag = [sceneInfo, refInfo, charsInfo, propsInfo, cutsInfo].filter(Boolean).join(' | ')
          const fullDesc = String(s?.description || '').replace(/\s+/g, ' ').trim()
          const fullVp = String(s?.video_prompt || s?.video_prompt_excerpt || '').replace(/\s+/g, ' ').trim()
          const lines = [
            `- **分镜 #${n}**${dur ? ` (${dur})` : ''}${metaTag ? ` [${metaTag}]` : ''}${n === maxShotNum && maxShotNum > 0 ? ' [压轴结尾钩子镜]' : ''}`,
          ]
          if (frameTimes) lines.push(`  · 6格抽帧对应秒数：${frameTimes}`)
          if (fullDesc) lines.push(`  · 分镜剧本：${fullDesc.slice(0, 420)}`)
          if (fullVp) lines.push(`  · 时间轴机位提示词：${fullVp.slice(0, 520)}`)
          else if (!fullDesc && s?.dialogue) lines.push(`  · 台词：${String(s.dialogue).slice(0, 200)}`)
          return lines.join('\n')
        }).join('\n')

        const contextSections = [castBible, propBible, `【本页逐镜时间轴与分镜剧本】\n${shotContext || '(见图内标签)'}`]
          .filter(Boolean)
          .join('\n\n')

        const vRes = await inspectImagesWithVision(
          [{ absPath: sheet.path, label: `第 ${sheet.page}/${sheets.length} 页对比联排图（镜头 ${nums.map(n => `#${n}`).join('、')}）` }],
          `请作为资深短剧导演，严格结合下方剧本上下文与人物/道具设定，逐行审阅这张分镜视频对比联排图（每行对应一个分镜：左列金框为该镜同场全员基准参考图——多角色镜头已拼合全员头像并在底部标注姓名，右侧 6 格为视频 0%~100% 抽帧）：\n\n${contextSections}\n\n【硬性上下文审片铁律（必须严格遵守，防止误判）】：\n1) **严禁把「多角色正常正反打切镜」误判为换脸/换装/串角**：同一分镜的 6 格经常按时间轴在不同同场角色之间切换机位（例如 0%-20% 拍配角/面试官，40%-60% 切主角，80%-100% 推近对方特写）。审片时务必先对照上方【时间轴机位提示词】【6格抽帧对应秒数】与【左列金框全员头像/角色外观表】确认该格拍的是哪位绑定角色——按剧本切到另一位绑定角色（不同年龄、性别或服装）完全正确，绝不是换脸或换装！只有当**同一名角色**与自己的基准头像/服装设定明显不符，或剧本明确写该时段拍 A 角色却拍成无关陌生人时，才判换脸/错角。\n2) **严禁把「纸质道具固有细密排版字」误判为 AI 乱码伪字幕**：若分镜绑定了简历/文件/工牌/屏幕等道具，纸面或证件上的极小比例排版字迹属于正常道具纹理；只有画面凭空出现醒目大号乱码伪字幕条，或特写大字严重扭曲崩坏时，才报告乱码缺陷。\n3) 核查真实硬伤：肢体/手指明显畸形、严重穿模融化、画面黑屏崩坏、剧情关键动作完全缺失（若含压轴结尾钩子镜，核查结尾落幅完整性）。\n4) 严格按「- **#镜号**：通过 / 轻微瑕疵 / 建议重抽 — 具体画面观察（点明某%帧出现的角色名与依据）」逐镜列出结论，严禁脱离上下文瞎猜。`,
          { abortSignal: callbacks?.abortSignal, maxWidth: 1600, maxTokens: 1800 },
        )
        if (!vRes) return null
        return {
          page: Number(sheet.page),
          shot_numbers: nums,
          model: vRes.modelUsed,
          review: vRes.text,
        }
      }))
      for (const r of batchResults) {
        if (r) pageReviews.push(r)
      }
    }
    pageReviews.sort((a, b) => a.page - b.page)
  }

  const visionNotes = pageReviews.length
    ? pageReviews.map(p => `### 第 ${p.page} 页（镜头 ${p.shot_numbers.map(n => `#${n}`).join('、')}）\n${p.review}`).join('\n\n')
    : undefined

  if (urls.length) {
    callbacks?.onCard?.({
      type: 'qa_report',
      scope: 'videos',
      episodeId: params.episodeId,
      summary: report?.summary || {},
      contactSheetUrls: urls,
      ...(visionNotes ? { visionNotes } : {}),
    })
  }
  return {
    ...report,
    contact_sheet_urls: urls,
    vision_available: pageReviews.length > 0,
    vision_model_used: pageReviews[0]?.model || null,
    vision_page_reviews: pageReviews,
    ...(visionNotes ? { vision_notes: visionNotes } : {}),
  }
}

/**
 * 按需视觉检视工具（给全局导演 Agent 的「真实眼睛」）：
 * 支持直接查看/对比角色图、造型卡、场景空镜、道具图、任意分镜视频（自动抽 6 帧网格）或指定联排图路径。
 */
export async function pdsInspectVisual(params: {
  question: string
  episodeId?: number
  storyboardIds?: Array<number | null | undefined> | null
  shotNumbers?: Array<number | null | undefined> | null
  characterIds?: Array<number | null | undefined> | null
  stylingIds?: Array<number | null | undefined> | null
  sceneIds?: Array<number | null | undefined> | null
  propIds?: Array<number | null | undefined> | null
  imagePaths?: Array<string | null | undefined> | null
}, callbacks?: AssistantDirectorCallbacks) {
  const items: Array<{ absPath: string; label: string; temp?: boolean }> = []
  const tempFiles: string[] = []

  try {
    // 1. 直接指定的图片路径（如联排图 static/qa/episode_22_videos_sheet_1.jpg）
    for (const raw of (params.imagePaths || [])) {
      const abs = resolveLocalMediaAbsPath(raw)
      if (abs) items.push({ absPath: abs, label: path.basename(abs) })
    }

    // 2. 角色定妆图
    for (const id of cleanPositiveIds(params.characterIds)) {
      const [ch] = await db.select().from(schema.characters).where(eq(schema.characters.id, id))
      const abs = resolveLocalMediaAbsPath(ch?.imageUrl)
      if (ch && abs) items.push({ absPath: abs, label: `角色「${ch.name}」定妆图` })
    }

    // 3. 角色造型卡
    for (const id of cleanPositiveIds(params.stylingIds)) {
      const [st] = await db.select().from(schema.characterStylings).where(eq(schema.characterStylings.id, id))
      const abs = resolveLocalMediaAbsPath(st?.imageUrl)
      if (st && abs) items.push({ absPath: abs, label: `造型卡「${st.name}」` })
    }

    // 4. 场景空镜
    for (const id of cleanPositiveIds(params.sceneIds)) {
      const [sc] = await db.select().from(schema.scenes).where(eq(schema.scenes.id, id))
      const abs = resolveLocalMediaAbsPath(sc?.imageUrl)
      if (sc && abs) items.push({ absPath: abs, label: `场景「${sc.location}」空镜` })
    }

    // 5. 道具图
    for (const id of cleanPositiveIds(params.propIds)) {
      const [pr] = await db.select().from(schema.props).where(eq(schema.props.id, id))
      const abs = resolveLocalMediaAbsPath(pr?.imageUrl)
      if (pr && abs) items.push({ absPath: abs, label: `道具「${pr.name}」图` })
    }

    // 6. 指定分镜视频/尾帧/故事板（若已有视频且 ffmpeg 可用，实时抽取 3x2 6帧网格图）
    const sbIds = cleanPositiveIds(params.storyboardIds)
    const shotNums = cleanPositiveIds(params.shotNumbers)
    let matchedSbs: Array<typeof schema.storyboards.$inferSelect> = []
    if (sbIds.length) {
      for (const id of sbIds) {
        const [sb] = await db.select().from(schema.storyboards).where(eq(schema.storyboards.id, id))
        if (sb) matchedSbs.push(sb)
      }
    } else if (shotNums.length && params.episodeId) {
      const epSbs = await db.select().from(schema.storyboards)
        .where(and(eq(schema.storyboards.episodeId, params.episodeId), isNull(schema.storyboards.deletedAt)))
      matchedSbs = epSbs.filter(s => shotNums.includes(s.storyboardNumber))
    }

    const shotContextBlocks: string[] = []
    if (matchedSbs.length) {
      const suite = await checkFfmpegSuite().catch(() => ({ ffmpeg: false, ffprobe: false }))
      const explicitCharProvided = cleanPositiveIds(params.characterIds).length > 0 || cleanPositiveIds(params.stylingIds).length > 0
      const addedAutoRefPaths = new Set<string>(items.map(i => i.absPath))

      for (const sb of matchedSbs.slice(0, 4)) {
        // 自动读取该分镜绑定的全部角色（含当前造型）与道具上下文，避免单镜视觉复核时把同场多角色认混
        const charLinks = await db.select().from(schema.storyboardCharacters).where(eq(schema.storyboardCharacters.storyboardId, sb.id))
        const propLinks = await db.select().from(schema.storyboardProps).where(eq(schema.storyboardProps.storyboardId, sb.id))
        const boundCharNotes: string[] = []
        for (const link of charLinks) {
          const [ch] = await db.select().from(schema.characters).where(eq(schema.characters.id, link.characterId))
          if (!ch) continue
          const [st] = link.stylingId
            ? await db.select().from(schema.characterStylings).where(eq(schema.characterStylings.id, link.stylingId))
            : [null]
          const look = [
            String(ch.appearance || ch.description || '').replace(/\s+/g, ' ').trim().slice(0, 65),
            String(st?.styling || ch.styling || '').replace(/\s+/g, ' ').trim().slice(0, 65),
          ].filter(Boolean).join('；着装：')
          boundCharNotes.push(`${ch.name}${st?.name ? `（${st.name}）` : ''}${look ? `：${look}` : ''}`)
          if (!explicitCharProvided) {
            const refAbs = resolveLocalMediaAbsPath(st?.localPath || st?.imageUrl || ch.localPath || ch.imageUrl)
            if (refAbs && !addedAutoRefPaths.has(refAbs) && items.length < 7) {
              addedAutoRefPaths.add(refAbs)
              items.push({ absPath: refAbs, label: `同场角色基准「${ch.name}${st?.name ? `·${st.name}` : ''}」` })
            }
          }
        }
        const boundPropNotes: string[] = []
        for (const link of propLinks) {
          const [pr] = await db.select().from(schema.props).where(eq(schema.props.id, link.propId))
          if (!pr) continue
          const pDesc = String(pr.description || pr.prompt || '').replace(/\s+/g, ' ').trim().slice(0, 80)
          boundPropNotes.push(`${pr.name}${pDesc ? `（${pDesc}）` : ''}`)
        }
        const ctxLines = [`分镜 #${sb.storyboardNumber}（时长 ${sb.duration || 0}s）`]
        if (boundCharNotes.length) ctxLines.push(`同场角色设定：${boundCharNotes.join(' | ')}`)
        if (boundPropNotes.length) ctxLines.push(`绑定道具设定：${boundPropNotes.join(' | ')}`)
        if (sb.description) ctxLines.push(`分镜剧本：${String(sb.description).replace(/\s+/g, ' ').trim().slice(0, 420)}`)
        if (sb.videoPrompt) ctxLines.push(`时间轴机位提示词：${String(sb.videoPrompt).replace(/\s+/g, ' ').trim().slice(0, 520)}`)
        shotContextBlocks.push(ctxLines.join('\n'))

        const videoAbs = resolveLocalMediaAbsPath(sb.videoUrl)
        if (videoAbs && suite.ffmpeg) {
          const gridPath = path.join(os.tmpdir(), `huobao-vis-${sb.id}-${crypto.randomUUID().slice(0, 8)}.jpg`)
          const dur = Math.max(1, Number(sb.duration) || 6)
          const fpsVal = Math.max(0.25, 6 / dur).toFixed(4)
          try {
            await new Promise<void>((resolve, reject) => {
              ffmpeg(videoAbs)
                .outputOptions(['-vf', `fps=${fpsVal},scale=360:-1,tile=3x2`, '-frames:v', '1', '-q:v', '4'])
                .output(gridPath)
                .on('end', () => resolve())
                .on('error', reject)
                .run()
            })
            if (fs.existsSync(gridPath)) {
              tempFiles.push(gridPath)
              items.push({ absPath: gridPath, label: `分镜 #${sb.storyboardNumber} 视频6帧抽帧网格（从左到右、从上到下为 0%→100%）`, temp: true })
              continue
            }
          } catch { /* fallback to tail/composed image */ }
        }
        const fallbackAbs = resolveLocalMediaAbsPath(sb.lastFrameImage || sb.composedImage || sb.blockingImage)
        if (fallbackAbs) {
          items.push({ absPath: fallbackAbs, label: `分镜 #${sb.storyboardNumber} 静态帧` })
        }
      }
    }

    if (!items.length) {
      throw new Error('未找到可查看的本地图片或视频画面（请确认目标角色/场景/道具/分镜已生成，或传入有效的 image_paths）。')
    }

    const selected = items.slice(0, 8)
    const enrichedQuestion = shotContextBlocks.length
      ? `${params.question}\n\n【自动附带的分镜上下文与角色/道具设定（审片时请先按时间轴区分同场不同角色，切镜到另一绑定角色绝非换脸）】：\n${shotContextBlocks.join('\n---\n')}`
      : params.question
    callbacks?.onProgress?.(`正在调用多模态视觉模型审阅 ${selected.length} 张画面…`)
    const res = await inspectImagesWithVision(
      selected.map(i => ({ absPath: i.absPath, label: i.label })),
      enrichedQuestion,
      { abortSignal: callbacks?.abortSignal, maxWidth: 1600, maxTokens: 1800 },
    )
    if (!res) {
      return {
        vision_available: false,
        inspected_items: selected.map(i => i.label),
        reason: '当前已启用的 AI 配置中未找到可用的多模态视觉模型（如 qwen3.8-omni-flash / qwen3.5-omni-plus / gpt-4o / gemini），请在「设置」中启用支持视觉的多模态模型。',
      }
    }
    return {
      vision_available: true,
      vision_model_used: res.modelUsed,
      inspected_items: selected.map(i => i.label),
      visual_analysis: res.text,
    }
  } finally {
    for (const f of tempFiles) {
      try { if (fs.existsSync(f)) fs.unlinkSync(f) } catch { /* ignore */ }
    }
  }
}

// ─── 8. 配乐 / 智能剪辑 / 结尾钩子保护 / 渲染成片 ─────────────────────────────

export async function pdsManageBgm(params: {
  action: 'list' | 'sync_curated' | 'generate'
  mood?: string
  prompt?: string
  title?: string
  durationSec?: number
}) {
  const client = createInternalStudioClient()
  if (params.action === 'list') {
    const tracks = await client.request<any[]>('GET', '/timeline/bgm')
    return params.mood ? tracks.filter(t => t.mood === params.mood) : tracks
  }
  if (params.action === 'sync_curated') {
    return client.request('POST', '/timeline/bgm/sync-curated', { only_missing: true }, null)
  }
  return client.request('POST', '/timeline/bgm/generate', {
    title: params.title,
    mood: params.mood || 'dark_suspense',
    prompt: params.prompt,
    duration_sec: params.durationSec || 35,
  }, null)
}

export async function pdsPatchClip(params: {
  episodeId: number
  shotNumber: number
  trimIn?: number
  trimOut?: number
  speed?: number
  allowTrimEndingHook?: boolean
}, callbacks?: AssistantDirectorCallbacks) {
  const client = createInternalStudioClient()
  let [data, sbs] = await Promise.all([
    client.request<any>('GET', `/timeline/episodes/${params.episodeId}`),
    client.request<any[]>('GET', `/episodes/${params.episodeId}/storyboards`).catch(() => []),
  ])
  const readyVideos = (sbs || []).filter((s: any) => Boolean(String(s.video_url || '').trim()))
  if (!data?.timeline || (readyVideos.length > 0 && isEpisodeTimelineStale(data.timeline, readyVideos))) {
    data = await client.request<any>('POST', `/timeline/episodes/${params.episodeId}/analyze`, { enable_cloud_probe: false })
  }
  const timeline = data.timeline
  const clips: any[] = timeline.videoClips || []
  const maxShotNum = Math.max(0, ...clips.map(c => Number(c.storyboardNumber) || 0))
  const clip = clips.find((c: any) => Number(c.storyboardNumber) === params.shotNumber)
  if (!clip) throw new Error(`时间线中未找到分镜 #${params.shotNumber}`)

  if (params.shotNumber === maxShotNum && maxShotNum > 0 && !params.allowTrimEndingHook) {
    if (params.speed !== undefined && params.speed > 1.02) {
      throw new Error('压轴结尾钩子保护铁律：最后一镜必须保持 1.0x 原速，禁止加速。')
    }
    const curOut = Number(clip.outSec || clip.durationSec || 0)
    if (params.trimOut !== undefined && curOut > 0 && curOut - params.trimOut > 0.4) {
      throw new Error('压轴结尾钩子保护铁律：禁止大幅裁切最后一镜片尾钩子；如素材结尾崩坏请补强提示词重抽，勿一裁了之。')
    }
  }

  if (params.trimIn !== undefined) clip.inSec = params.trimIn
  if (params.trimOut !== undefined) clip.outSec = params.trimOut
  if (params.speed !== undefined) clip.speed = params.speed

  const saved = await client.request<any>('PUT', `/timeline/episodes/${params.episodeId}`, { timeline })
  callbacks?.onRefresh?.({ episodeId: params.episodeId, stage: 'export' })
  return {
    episode_id: params.episodeId,
    patched_shot: params.shotNumber,
    total_duration_sec: saved?.timeline?.totalDurationSec,
  }
}

export async function pdsGetTimeline(params: {
  episodeId: number
  reanalyze?: boolean
  subtitlePreset?: 'comic_cinema' | 'drama_karaoke' | 'clean_minimal'
}, callbacks?: AssistantDirectorCallbacks) {
  const client = createInternalStudioClient()
  let data: any
  if (params.reanalyze) {
    callbacks?.onProgress?.('正在运行三层探针重新分析全集时间线…')
    data = await client.request<any>('POST', `/timeline/episodes/${params.episodeId}/analyze`, {
      enable_cloud_probe: false,
      ...(params.subtitlePreset ? { subtitle_preset: params.subtitlePreset } : {}),
    }, null, callbacks?.abortSignal)
  } else {
    data = await client.request<any>('GET', `/timeline/episodes/${params.episodeId}`, undefined, null, callbacks?.abortSignal)
    if (!data?.timeline) {
      callbacks?.onProgress?.('当前集尚未生成精剪时间线，正在自动初始化探针分析…')
      data = await client.request<any>('POST', `/timeline/episodes/${params.episodeId}/analyze`, {
        enable_cloud_probe: false,
        ...(params.subtitlePreset ? { subtitle_preset: params.subtitlePreset } : {}),
      }, null, callbacks?.abortSignal)
    }
  }

  const timeline = data?.timeline || null
  const qaReport: any[] = Array.isArray(data?.qa_report) ? data.qa_report : []
  const bgmTracks: any[] = Array.isArray(data?.bgm_tracks) ? data.bgm_tracks : []
  const sfxTracks: any[] = Array.isArray(data?.sfx_tracks) ? data.sfx_tracks : []

  return {
    episode_id: params.episodeId,
    raw_duration_sec: timeline?.rawDurationSec ?? 0,
    total_duration_sec: timeline?.totalDurationSec ?? 0,
    subtitle_preset: timeline?.subtitlePreset ?? 'comic_cinema',
    burn_subtitles: timeline?.burnSubtitles ?? true,
    ducking: timeline?.ducking ?? { enabled: true },
    video_clips: (timeline?.videoClips || []).map((c: any) => {
      const qr = qaReport.find((r: any) => Number(r.storyboardId) === Number(c.storyboardId))
      return {
        id: c.id,
        storyboard_id: c.storyboardId,
        shot_number: c.storyboardNumber,
        title: c.title || '',
        location: c.location || '',
        source_duration_sec: c.sourceDurationSec,
        in_sec: c.inSec,
        out_sec: c.outSec,
        speed: c.speed,
        volume: c.volume,
        audio_lead_in_sec: c.audioLeadInSec || 0,
        audio_tail_out_sec: c.audioTailOutSec || 0,
        transition_in: c.transitionIn,
        transition_sec: c.transitionSec,
        video_effect: c.videoEffect || 'none',
        effect_intensity: c.effectIntensity ?? 1.0,
        timeline_start_sec: c.timelineStartSec,
        timeline_end_sec: c.timelineEndSec,
        qa_verdict: c.qaVerdict,
        qa_note: c.qaNote,
        vocal_bursts: qr?.vocalBursts || [],
        freeze_windows: qr?.freezeWindows || [],
        internal_scene_cuts: qr?.internalSceneCuts || [],
        orphan_tail_cut_sec: qr?.orphanTailCutSec ?? null,
        available_takes: (qr?.availableTakes || []).map((t: any) => ({
          task_id: t.taskId,
          created_at: t.createdAt,
          is_current: t.isCurrent,
        })),
      }
    }),
    bgm_clips: (timeline?.bgmClips || []).map((b: any) => ({
      id: b.id,
      bgm_id: b.bgmId,
      title: b.title,
      mood: b.mood,
      start_sec: b.timelineStartSec,
      end_sec: b.timelineEndSec,
      source_offset_sec: b.sourceOffsetSec || 0,
      volume: b.volume,
      fade_in_sec: b.fadeInSec,
      fade_out_sec: b.fadeOutSec,
    })),
    sfx_clips: (timeline?.sfxClips || []).map((s: any) => ({
      id: s.id,
      sfx_id: s.sfxId,
      title: s.title,
      category: s.category,
      start_sec: s.timelineStartSec,
      end_sec: s.timelineEndSec,
      source_offset_sec: s.sourceOffsetSec || 0,
      volume: s.volume,
      fade_in_sec: s.fadeInSec,
      fade_out_sec: s.fadeOutSec,
    })),
    subtitles: (timeline?.subtitles || []).map((sub: any) => ({
      id: sub.id,
      storyboard_id: sub.storyboardId,
      speaker: sub.speaker,
      track: sub.track || 'dialogue',
      text: sub.text,
      start_sec: sub.startSec,
      end_sec: sub.endSec,
      detached: Boolean(sub.detached),
    })),
    available_bgm_library: bgmTracks.map((b: any) => ({
      id: b.id,
      title: b.title,
      mood: b.mood,
      tags: b.tags,
      bpm: b.bpm,
      duration_sec: b.durationSec ?? b.duration_sec,
    })),
    available_sfx_library: sfxTracks.map((s: any) => ({
      id: s.id,
      title: s.title,
      category: s.category,
      tags: s.tags,
      duration_sec: s.durationSec ?? s.duration_sec,
    })),
  }
}

export async function pdsEditTimeline(params: {
  episodeId: number
  subtitlePreset?: 'comic_cinema' | 'drama_karaoke' | 'clean_minimal'
  burnSubtitles?: boolean
  enableDucking?: boolean
  loudnorm?: boolean
  sharpen?: number
  ducking?: { threshold?: number; ratio?: number; attack_ms?: number; release_ms?: number }
  clipOverrides?: Array<{
    clip_id?: string
    storyboard_id?: number
    shot_number?: number
    in_sec?: number
    out_sec?: number
    speed?: number
    volume?: number
    reverse?: boolean
    mirror?: boolean
    freeze_tail_sec?: number
    keyframes?: Array<{ offset: number; scale: number; x?: number; y?: number; opacity?: number }>
    brightness?: number
    contrast?: number
    saturation?: number
    temperature?: number
    deflicker?: boolean
    audio_lead_in_sec?: number
    audio_tail_out_sec?: number
    transition_in?: 'cut' | 'fade_black' | 'flash_white' | 'blur_in' | 'zoom_in' | 'dissolve' | 'wipe_left' | 'wipe_right' | 'slide_left' | 'slide_right' | 'circle_open'
    transition_sec?: number
    video_effect?: 'none' | 'shake' | 'pulse_zoom' | 'slow_push' | 'vignette_dark'
    effect_intensity?: number
    qa_note?: string
  }>
  clipSequence?: Array<{
    storyboard_id?: number
    shot_number?: number
    in_sec?: number
    out_sec?: number
    speed?: number
    volume?: number
    reverse?: boolean
    mirror?: boolean
    freeze_tail_sec?: number
    keyframes?: Array<{ offset: number; scale: number; x?: number; y?: number; opacity?: number }>
    brightness?: number
    contrast?: number
    saturation?: number
    temperature?: number
    deflicker?: boolean
    audio_lead_in_sec?: number
    audio_tail_out_sec?: number
    transition_in?: 'cut' | 'fade_black' | 'flash_white' | 'blur_in' | 'zoom_in' | 'dissolve' | 'wipe_left' | 'wipe_right' | 'slide_left' | 'slide_right' | 'circle_open'
    transition_sec?: number
    video_effect?: 'none' | 'shake' | 'pulse_zoom' | 'slow_push' | 'vignette_dark'
    effect_intensity?: number
    qa_note?: string
  }>
  bgmSegments?: Array<{
    bgm_id: number
    start_sec: number
    end_sec: number
    source_offset_sec?: number
    volume?: number
    fade_in_sec?: number
    fade_out_sec?: number
  }>
  sfxSegments?: Array<{
    sfx_id: number
    start_sec: number
    end_sec?: number
    source_offset_sec?: number
    volume?: number
    fade_in_sec?: number
    fade_out_sec?: number
  }>
  subtitles?: Array<{
    id?: string
    storyboard_id?: number
    speaker?: string
    track?: 'dialogue' | 'narration'
    text: string
    start_sec: number
    end_sec: number
    detached?: boolean
  }>
}, callbacks?: AssistantDirectorCallbacks) {
  const client = createInternalStudioClient()
  const { drama } = await getEpisodeDramaPair(params.episodeId)

  let data = await client.request<any>('GET', `/timeline/episodes/${params.episodeId}`, undefined, null, callbacks?.abortSignal)
  if (!data?.timeline) {
    data = await client.request<any>('POST', `/timeline/episodes/${params.episodeId}/analyze`, {
      enable_cloud_probe: false,
    }, null, callbacks?.abortSignal)
  }

  const timeline = structuredClone(data.timeline)
  const bgmTracks: any[] = Array.isArray(data?.bgm_tracks) ? data.bgm_tracks : []
  const sfxTracks: any[] = Array.isArray(data?.sfx_tracks) ? data.sfx_tracks : []

  if (params.subtitlePreset) timeline.subtitlePreset = params.subtitlePreset
  if (typeof params.burnSubtitles === 'boolean') timeline.burnSubtitles = params.burnSubtitles
  if (typeof params.loudnorm === 'boolean') timeline.loudnorm = params.loudnorm
  if (typeof params.sharpen === 'number') timeline.sharpen = params.sharpen
  if (typeof params.enableDucking === 'boolean' || params.ducking) {
    timeline.ducking = {
      ...(timeline.ducking || { enabled: true, threshold: 0.035, ratio: 6, attackMs: 60, releaseMs: 500 }),
      ...(typeof params.enableDucking === 'boolean' ? { enabled: params.enableDucking } : {}),
      ...(typeof params.ducking?.threshold === 'number' ? { threshold: params.ducking.threshold } : {}),
      ...(typeof params.ducking?.ratio === 'number' ? { ratio: params.ducking.ratio } : {}),
      ...(typeof params.ducking?.attack_ms === 'number' ? { attackMs: params.ducking.attack_ms } : {}),
      ...(typeof params.ducking?.release_ms === 'number' ? { releaseMs: params.ducking.release_ms } : {}),
    }
  }

  const patchClip = (base: any, ov: any, idx?: number) => ({
    ...base,
    ...(typeof idx === 'number' ? { id: `clip-sb-${base.storyboardId}-${idx}` } : {}),
    ...(typeof ov.in_sec === 'number' ? { inSec: ov.in_sec } : {}),
    ...(typeof ov.out_sec === 'number' ? { outSec: ov.out_sec } : {}),
    ...(typeof ov.speed === 'number' ? { speed: ov.speed } : {}),
    ...(typeof ov.volume === 'number' ? { volume: ov.volume } : {}),
    ...(typeof ov.reverse === 'boolean' ? { reverse: ov.reverse } : {}),
    ...(typeof ov.mirror === 'boolean' ? { mirror: ov.mirror } : {}),
    ...(typeof ov.freeze_tail_sec === 'number' ? { freezeTailSec: ov.freeze_tail_sec } : {}),
    ...(Array.isArray(ov.keyframes) ? { keyframes: ov.keyframes } : {}),
    ...(typeof ov.brightness === 'number' ? { brightness: ov.brightness } : {}),
    ...(typeof ov.contrast === 'number' ? { contrast: ov.contrast } : {}),
    ...(typeof ov.saturation === 'number' ? { saturation: ov.saturation } : {}),
    ...(typeof ov.temperature === 'number' ? { temperature: ov.temperature } : {}),
    ...(typeof ov.deflicker === 'boolean' ? { deflicker: ov.deflicker } : {}),
    ...(typeof ov.audio_lead_in_sec === 'number' ? { audioLeadInSec: ov.audio_lead_in_sec } : {}),
    ...(typeof ov.audio_tail_out_sec === 'number' ? { audioTailOutSec: ov.audio_tail_out_sec } : {}),
    ...(ov.transition_in
      ? {
          transitionIn: ov.transition_in,
          transitionSec: ov.transition_in === 'cut' ? 0 : (typeof ov.transition_sec === 'number' ? ov.transition_sec : 0.28),
        }
      : typeof ov.transition_sec === 'number'
        ? { transitionSec: ov.transition_sec }
        : {}),
    ...(ov.video_effect ? { videoEffect: ov.video_effect } : {}),
    ...(typeof ov.effect_intensity === 'number' ? { effectIntensity: ov.effect_intensity } : {}),
    ...(ov.qa_note ? { qaNote: ov.qa_note } : {}),
  })

  if (params.clipSequence?.length) {
    const bySbId = new Map<number, any>()
    const byShotNo = new Map<number, any>()
    for (const c of timeline.videoClips || []) {
      if (!bySbId.has(Number(c.storyboardId))) bySbId.set(Number(c.storyboardId), c)
      if (!byShotNo.has(Number(c.storyboardNumber))) byShotNo.set(Number(c.storyboardNumber), c)
    }
    const rebuilt = params.clipSequence
      .map((item, idx) => {
        const base = (item.storyboard_id != null ? bySbId.get(Number(item.storyboard_id)) : undefined)
          || (item.shot_number != null ? byShotNo.get(Number(item.shot_number)) : undefined)
        return base ? patchClip(base, item, idx) : null
      })
      .filter(Boolean)
    if (rebuilt.length > 0) timeline.videoClips = rebuilt
  } else if (params.clipOverrides?.length) {
    timeline.videoClips = (timeline.videoClips || []).map((clip: any) => {
      const ov = params.clipOverrides!.find(o =>
        (o.clip_id && o.clip_id === clip.id)
        || (o.storyboard_id != null && Number(o.storyboard_id) === Number(clip.storyboardId))
        || (o.shot_number != null && Number(o.shot_number) === Number(clip.storyboardNumber)),
      )
      return ov ? patchClip(clip, ov) : clip
    })
  }

  if (params.bgmSegments !== undefined) {
    const bgmById = new Map(bgmTracks.map((b: any) => [Number(b.id), b]))
    const missingBgmIds = params.bgmSegments
      .map(s => Number(s.bgm_id))
      .filter(id => !bgmById.has(id))
    if (missingBgmIds.length > 0) {
      throw new Error(`配乐库中未找到 bgm_id: ${missingBgmIds.join(', ')}，请先调用 pds_get_timeline 查看可用 available_bgm_library。`)
    }
    timeline.bgmClips = params.bgmSegments.map((seg, idx) => {
      const track = bgmById.get(Number(seg.bgm_id))!
      return {
        id: `bgm-${idx + 1}`,
        bgmId: track.id,
        title: track.title,
        mood: track.mood,
        audioUrl: track.audioUrl ?? track.audio_url,
        timelineStartSec: seg.start_sec,
        timelineEndSec: seg.end_sec,
        sourceOffsetSec: seg.source_offset_sec ?? 0,
        volume: seg.volume ?? 0.30,
        fadeInSec: seg.fade_in_sec ?? 1.2,
        fadeOutSec: seg.fade_out_sec ?? 1.6,
      }
    })
  }

  if (params.sfxSegments !== undefined) {
    const sfxById = new Map(sfxTracks.map((s: any) => [Number(s.id), s]))
    const missingSfxIds = params.sfxSegments
      .map(s => Number(s.sfx_id))
      .filter(id => !sfxById.has(id))
    if (missingSfxIds.length > 0) {
      throw new Error(`音效库中未找到 sfx_id: ${missingSfxIds.join(', ')}，请先调用 pds_get_timeline 查看可用 available_sfx_library。`)
    }
    timeline.sfxClips = params.sfxSegments.map((seg, idx) => {
      const track = sfxById.get(Number(seg.sfx_id))!
      const dur = Math.max(0.35, Number(track.durationSec ?? track.duration_sec) || 2.0)
      return {
        id: `sfx-${idx + 1}`,
        sfxId: track.id,
        title: track.title,
        category: track.category,
        audioUrl: track.audioUrl ?? track.audio_url,
        timelineStartSec: seg.start_sec,
        timelineEndSec: seg.end_sec ?? (seg.start_sec + dur),
        sourceOffsetSec: seg.source_offset_sec ?? 0,
        volume: seg.volume ?? 0.38,
        fadeInSec: seg.fade_in_sec ?? 0.04,
        fadeOutSec: seg.fade_out_sec ?? 0.22,
      }
    })
  }

  if (params.subtitles !== undefined) {
    timeline.subtitles = params.subtitles.map((sub, idx) => ({
      id: sub.id || `sub-edit-${idx + 1}`,
      storyboardId: sub.storyboard_id,
      speaker: sub.speaker,
      track: sub.track || 'dialogue',
      text: sub.text,
      startSec: sub.start_sec,
      endSec: sub.end_sec,
      detached: sub.detached ?? true,
    }))
  }

  const saved = await client.request<any>('PUT', `/timeline/episodes/${params.episodeId}`, { timeline }, null, callbacks?.abortSignal)
  callbacks?.onRefresh?.({ dramaId: drama.id, episodeId: params.episodeId, stage: 'export' })

  const tl = saved?.timeline || timeline
  return {
    ok: true,
    episode_id: params.episodeId,
    raw_duration_sec: tl.rawDurationSec,
    total_duration_sec: tl.totalDurationSec,
    video_clip_count: (tl.videoClips || []).length,
    bgm_clips: (tl.bgmClips || []).map((b: any) => ({
      id: b.id,
      bgm_id: b.bgmId,
      title: b.title,
      start_sec: b.timelineStartSec,
      end_sec: b.timelineEndSec,
      volume: b.volume,
      fade_in_sec: b.fadeInSec,
      fade_out_sec: b.fadeOutSec,
    })),
    sfx_clips: (tl.sfxClips || []).map((s: any) => ({
      id: s.id,
      sfx_id: s.sfxId,
      title: s.title,
      start_sec: s.timelineStartSec,
      end_sec: s.timelineEndSec,
      volume: s.volume,
    })),
    subtitle_count: (tl.subtitles || []).length,
    subtitle_preset: tl.subtitlePreset,
    burn_subtitles: tl.burnSubtitles,
    enable_ducking: tl.ducking?.enabled ?? true,
  }
}

export async function pdsSwitchTake(params: {
  episodeId: number
  storyboardId: number
  taskId: number
}, callbacks?: AssistantDirectorCallbacks) {
  const { drama } = await getEpisodeDramaPair(params.episodeId)
  const [task] = await db.select().from(schema.sysTask)
    .where(and(eq(schema.sysTask.id, params.taskId), eq(schema.sysTask.storyboardId, params.storyboardId)))
  if (!task || !task.localPath) {
    throw new Error(`未找到分镜 #${params.storyboardId} 对应的历史 Take #${params.taskId}`)
  }
  await db.update(schema.storyboards)
    .set({ videoUrl: task.localPath, updatedAt: now() })
    .where(eq(schema.storyboards.id, params.storyboardId))
  callbacks?.onRefresh?.({ dramaId: drama.id, episodeId: params.episodeId, stage: 'video' })
  return {
    ok: true,
    episode_id: params.episodeId,
    storyboard_id: params.storyboardId,
    task_id: params.taskId,
    switched_video_url: task.localPath,
  }
}

export async function pdsRenderFinalCut(params: {
  episodeId: number
  rebuildTimeline?: boolean
  wait?: boolean
}, callbacks?: AssistantDirectorCallbacks) {
  const client = createInternalStudioClient()
  const { drama } = await getEpisodeDramaPair(params.episodeId)

  // 安全前置门禁：严禁在分镜视频链或任何视频任务仍在运行/处理中时抢跑渲染精剪成片
  const [chainSt, preBundle, sbsCheck, savedTlData] = await Promise.all([
    client.request<any>('GET', `/episodes/${params.episodeId}/video-chain-status`, undefined, null, callbacks?.abortSignal),
    client.request<any>('GET', `/episodes/${params.episodeId}/generation-tasks`, undefined, null, callbacks?.abortSignal),
    client.request<any[]>('GET', `/episodes/${params.episodeId}/storyboards`, undefined, null, callbacks?.abortSignal),
    client.request<any>('GET', `/timeline/episodes/${params.episodeId}`, undefined, null, callbacks?.abortSignal).catch(() => null),
  ])
  const inFlightVideos = (preBundle?.tasks || []).filter(
    (t: any) => t.type === 'video' && String(t.status || '').toLowerCase() === 'processing',
  )
  if (chainSt?.status === 'running' || inFlightVideos.length > 0) {
    throw new Error('安全拦截：当前剧集仍有分镜视频正在后台生成中，必须等全部视频落盘后再渲染精剪成片。')
  }
  const readyVideos = (sbsCheck || []).filter((s: any) => Boolean(String(s.video_url || '').trim()))
  if (!readyVideos.length) {
    throw new Error('当前剧集尚无已生成的分镜视频，无法渲染成片。')
  }

  // 自动同步过期时间线：
  // - rebuildTimeline === false 且已有时间线：严格尊重已保存的精剪时间线（绝不冲掉用户或 AI 刚改好的 BGM/SFX/拆镜）
  // - rebuildTimeline === true 或（未显式禁止且时间线缺失/存在新分镜未入轨/分镜重抽换了新视频）：自动重建时间线
  const prevClipCount = Array.isArray(savedTlData?.timeline?.videoClips) ? savedTlData.timeline.videoClips.length : 0
  const shouldRebuild = params.rebuildTimeline === true
    || (params.rebuildTimeline !== false && (prevClipCount === 0 || isEpisodeTimelineStale(savedTlData?.timeline, readyVideos)))
    || prevClipCount === 0
  if (shouldRebuild) {
    callbacks?.onProgress?.(`正在同步重建全集精剪时间线（原 ${prevClipCount} 镜 → 当前已就绪 ${readyVideos.length} 镜）`)
    await client.request<any>('POST', `/timeline/episodes/${params.episodeId}/analyze`, {
      enable_cloud_probe: false,
    }, null, callbacks?.abortSignal)
  }

  callbacks?.onProgress?.(`正在渲染精剪成片 MP4（共 ${readyVideos.length} 镜）`)
  const res = await client.request<any>('POST', `/timeline/episodes/${params.episodeId}/render`, {}, null, callbacks?.abortSignal)
  const mergeId = Number(res?.merge_id)
  if (params.wait === false || !mergeId) {
    callbacks?.onRefresh?.({ dramaId: drama.id, episodeId: params.episodeId, stage: 'export' })
    return res
  }

  while (true) {
    assertNotAborted(callbacks?.abortSignal)
    await sleep(2500, callbacks?.abortSignal)
    const bundle = await client.request<any>('GET', `/episodes/${params.episodeId}/generation-tasks`, undefined, null, callbacks?.abortSignal)
    const merge = (bundle?.merges || []).find((m: any) => Number(m.id) === mergeId)
    if (!merge) continue
    if (merge.status === 'completed') {
      const mergedStaticUrl = toStaticUrl(merge.merged_url) || merge.merged_url
      callbacks?.onRefresh?.({ dramaId: drama.id, episodeId: params.episodeId, stage: 'export' })
      if (mergedStaticUrl) {
        callbacks?.onCard?.({
          type: 'final_cut',
          episodeId: params.episodeId,
          dramaId: drama.id,
          mergeId,
          mergedUrl: mergedStaticUrl,
          duration: merge.duration,
        })
      }
      return {
        merge_id: mergeId,
        status: 'completed',
        clip_count: readyVideos.length,
        merged_url: mergedStaticUrl,
        duration: merge.duration,
      }
    }
    if (merge.status === 'failed') {
      throw new Error(`精剪成片渲染失败 (#${mergeId}): ${merge.error_msg || 'unknown'}`)
    }
  }
}

export async function pdsManageSkills(params: {
  action: 'list' | 'read' | 'enable' | 'disable'
  skillId?: string
  refPath?: string
  onlyEnabled?: boolean
}) {
  const client = createInternalStudioClient()
  if (params.action === 'list') {
    const q = params.onlyEnabled ? '?only_enabled=1' : ''
    return client.request('GET', `/skills${q}`)
  }
  if (!params.skillId) throw new Error('请指定 skillId')
  if (params.action === 'enable' || params.action === 'disable') {
    return client.request('POST', '/skills/toggle', { id: params.skillId, enabled: params.action === 'enable' })
  }
  if (params.refPath) {
    return client.request('GET', `/skills/reference?id=${encodeURIComponent(params.skillId)}&path=${encodeURIComponent(params.refPath)}`)
  }
  return client.request('GET', `/skills/${params.skillId}`)
}

// ─── 9. 模式感知全链路流水线引擎（监制共创双卡点 + 全自动导演）──────────────────

export async function pdsAdvancePipeline(params: {
  episodeId: number
  mode: AssistantMode
  phase?: 'auto' | 'to_asset_lock' | 'to_storyboard_ready' | 'to_final'
}, callbacks?: AssistantDirectorCallbacks) {
  if (params.mode === 'advisor') {
    throw new Error('当前处于「精修顾问」模式，不允许自动推进批量流水线。如需托管制作，请先切换为「监制共创」或「全自动导演」模式。')
  }

  const client = createInternalStudioClient()
  const { drama, episode } = await getEpisodeDramaPair(params.episodeId)
  const route = `/drama/${drama.id}/episode/${episode.episodeNumber}`
  const isAutopilot = params.mode === 'autopilot'
  let phase = params.phase || 'auto'

  // 智能推导起始阶段（当 phase === 'auto' 且处于监制共创模式）
  if (phase === 'auto') {
    if (isAutopilot) {
      phase = 'to_final'
    } else {
      const [chars0, scenes0, sbs0] = await Promise.all([
        client.request<any[]>('GET', `/episodes/${episode.id}/characters`),
        client.request<any[]>('GET', `/episodes/${episode.id}/scenes`),
        client.request<any[]>('GET', `/episodes/${episode.id}/storyboards`),
      ])
      const assetsReady = chars0.length > 0 && scenes0.length > 0
        && chars0.every((c: any) => Boolean(c.image_url) && Boolean(c.voice_audio_url))
        && scenes0.every((s: any) => Boolean(s.image_url))
      if (!assetsReady) phase = 'to_asset_lock'
      else if (!sbs0.length) phase = 'to_storyboard_ready'
      else phase = 'to_final'
    }
  }

  // ── 阶段 1：剧本 → 资产提取 → 定妆生图 → 角色参考音色 → 资产质检 ──
  const needAssetPhase = phase === 'to_asset_lock' || isAutopilot
  if (needAssetPhase) {
    // 1.1 若仅有原始小说内容而无格式化剧本，先自动改写剧本
    const freshEp = (await db.select().from(schema.episodes).where(eq(schema.episodes.id, episode.id)))[0]
    if (!(freshEp?.scriptContent || '').trim() && (freshEp?.content || '').trim()) {
      await pdsRewriteScript({ episodeId: episode.id }, callbacks)
    }

    // 1.2 资产提取
    const [chars0, scenes0] = await Promise.all([
      client.request<any[]>('GET', `/episodes/${episode.id}/characters`),
      client.request<any[]>('GET', `/episodes/${episode.id}/scenes`),
    ])
    if (!chars0.length || !scenes0.length) {
      await pdsExtractAssets({ episodeId: episode.id, wait: true }, callbacks)
    }

    // 1.3 缺失资产定妆图生成
    const assetGen = await pdsGenerateAssets({ episodeId: episode.id, onlyMissing: true, retryMax: 3, wait: true }, callbacks)
    if (assetGen.circuit_broken.length > 0 && !isAutopilot) {
      const cp: CheckpointCard = {
        type: 'checkpoint',
        checkpointId: crypto.randomUUID(),
        checkpointType: 'circuit_breaker',
        status: 'pending',
        episodeId: episode.id,
        dramaId: drama.id,
        title: '资产图片触发重试上限熔断',
        summary: `以下资产已达 3 次生图重试上限：${assetGen.circuit_broken.map((x: any) => x.name || x.location).join('、')}。请确认是否更换生图模型或手动调整提示词后继续。`,
        stats: { circuit_broken: assetGen.circuit_broken },
        resumePhase: 'to_storyboard_ready',
      }
      callbacks?.onCard?.(cp)
      return { status: 'awaiting_confirmation', checkpoint: cp }
    }

    // 1.4 角色参考音色设计（严守先绑音色再拆分镜铁律）
    const voiceGen = await pdsDesignVoices({ episodeId: episode.id, onlyMissing: true }, callbacks)
    const charsAfterVoice = await client.request<any[]>('GET', `/episodes/${episode.id}/characters`)
    const unboundVoices = charsAfterVoice.filter((c: any) => !c.voice_audio_url)
    if (voiceGen.error_count > 0 || unboundVoices.length > 0) {
      const firstErr = voiceGen.errors[0]
      const cp: CheckpointCard = {
        type: 'checkpoint',
        checkpointId: crypto.randomUUID(),
        checkpointType: 'circuit_breaker',
        status: 'pending',
        episodeId: episode.id,
        dramaId: drama.id,
        title: '角色参考音色绑定受阻',
        summary: `仍有 ${unboundVoices.length} 个角色未绑定参考音色（${unboundVoices.map((c: any) => c.name).join('、')}）。严禁跳过音色直接拆解无声分镜。${firstErr?.error ? `失败原因：${firstErr.error}` : ''}`,
        activationUrl: firstErr?.activation_url,
        voices: charsAfterVoice.map((c: any) => ({
          id: c.id,
          name: c.name,
          voiceUrl: c.voice_audio_url || null,
          voiceName: c.voice_audio_name || null,
        })),
        resumePhase: 'to_storyboard_ready',
      }
      callbacks?.onCard?.(cp)
      return { status: 'awaiting_confirmation', checkpoint: cp }
    }

    // 1.5 资产三层质检拼图
    const assetQa = await pdsQaAssets({ episodeId: episode.id, useVision: true }, callbacks)

    if (!isAutopilot && phase === 'to_asset_lock') {
      const cp: CheckpointCard = {
        type: 'checkpoint',
        checkpointId: crypto.randomUUID(),
        checkpointType: 'asset_lock',
        status: 'pending',
        episodeId: episode.id,
        dramaId: drama.id,
        title: '卡点 1/2 · 资产定妆与音色确认',
        summary: assetQa.vision_notes
          ? `角色图、场景空镜、道具图与角色参考音色已全部就绪。\n\n视觉初审摘要：${assetQa.vision_notes}`
          : '本集角色定妆图、无人物场景空镜、道具图与角色参考音色已全部生成并完成硬指标检测。请确认主角长相、画风与声线满意后进入分镜拆解。',
        contactSheetUrl: assetQa.contact_sheet_url,
        voices: charsAfterVoice.map((c: any) => ({
          id: c.id,
          name: c.name,
          voiceUrl: c.voice_audio_url || null,
          voiceName: c.voice_audio_name || null,
        })),
        stats: {
          all_passed: assetQa.all_passed,
          character_count: charsAfterVoice.length,
        },
        resumePhase: 'to_storyboard_ready',
      }
      callbacks?.onCard?.(cp)
      callbacks?.onCard?.({
        type: 'navigation',
        route,
        stage: 'assets',
        label: '定位到资产定妆页',
      })
      return { status: 'awaiting_confirmation', checkpoint: cp }
    }
  }

  // ── 阶段 2：分镜拆解 + 高密度 video_prompt → 监制卡点 2（开拍前摘要确认）──
  const needStoryboardPhase = phase === 'to_storyboard_ready' || isAutopilot
  if (needStoryboardPhase) {
    let sbs = await client.request<any[]>('GET', `/episodes/${episode.id}/storyboards`)
    if (!sbs.length) {
      await pdsDecomposeStoryboards({ episodeId: episode.id }, callbacks)
      sbs = await client.request<any[]>('GET', `/episodes/${episode.id}/storyboards`)
    }
    const missingPrompts = sbs.filter((s: any) => !(s.video_prompt || '').trim())
    if (missingPrompts.length) {
      await pdsRefreshVideoPrompts({
        episodeId: episode.id,
        storyboardIds: missingPrompts.map((s: any) => Number(s.id)),
        wait: true,
      }, callbacks)
      sbs = await client.request<any[]>('GET', `/episodes/${episode.id}/storyboards`)
    }

    if (!isAutopilot && phase === 'to_storyboard_ready') {
      const totalSec = sbs.reduce((sum: number, s: any) => sum + (Number(s.duration) || 0), 0)
      const durations = sbs.map((s: any) => `${s.duration || 0}s`).join(' → ')
      const tailShots = sbs.slice(-2)
      const endingHook = tailShots
        .map((s: any) => `#${s.storyboard_number}(${s.duration}s) ${String(s.description || s.title || '').slice(0, 90)}`)
        .join('\n')
      const cp: CheckpointCard = {
        type: 'checkpoint',
        checkpointId: crypto.randomUUID(),
        checkpointType: 'storyboard_ready',
        status: 'pending',
        episodeId: episode.id,
        dramaId: drama.id,
        title: '卡点 2/2 · 分镜开拍前摘要确认',
        summary: `已完成全集分镜拆解与高密度视频提示词：共 ${sbs.length} 镜，预计总时长 ${totalSec} 秒。\n动态节奏：${durations}\n\n确认无误后将启动顺序链式视频生成、多模态质检与精剪成片渲染。`,
        stats: {
          shot_count: sbs.length,
          total_duration_sec: totalSec,
        },
        endingHook,
        resumePhase: 'to_final',
      }
      callbacks?.onCard?.(cp)
      callbacks?.onCard?.({
        type: 'navigation',
        route,
        stage: 'videos',
        label: '定位到分镜与视频页',
      })
      return { status: 'awaiting_confirmation', checkpoint: cp }
    }
  }

  // ── 阶段 3：顺序链式视频生成 → 视频完整性门禁 → 视频质检 → 零成本剪辑抢救（保护结尾钩子）→ 精剪渲染 ──
  // 3.1 若本集已有在途串行链或视频任务，先等到完全落盘，避免重复发起或抢跑剪辑
  await waitForEpisodeVideosSettled(client, episode.id, callbacks)

  let vidGen = await pdsGenerateVideos({
    episodeId: episode.id,
    assistantMode: params.mode,
    mode: 'sequential',
    chainPrevTail: true,
    onlyMissing: true,
    retryMax: isAutopilot ? 3 : 2,
    wait: true,
  }, callbacks)
  if ('paused_for_prompt_review' in vidGen && vidGen.paused_for_prompt_review && vidGen.checkpoint) {
    return { status: 'awaiting_confirmation', checkpoint: vidGen.checkpoint }
  }
  await waitForEpisodeVideosSettled(client, episode.id, callbacks)

  // 3.2 全自动导演模式下，若首轮偶发单镜失败且仍有重试额度，自动串行补抽一次
  if (isAutopilot) {
    const [sbsCheck, taskBundleCheck] = await Promise.all([
      client.request<any[]>('GET', `/episodes/${episode.id}/storyboards`, undefined, null, callbacks?.abortSignal),
      client.request<any>('GET', `/episodes/${episode.id}/generation-tasks`, undefined, null, callbacks?.abortSignal),
    ])
    const allTasksCheck: any[] = taskBundleCheck?.tasks || []
    const retryableMissing = (sbsCheck || []).filter((s: any) => {
      if (String(s.video_url || '').trim()) return false
      const attempts = allTasksCheck.filter(t => t.type === 'video' && Number(t.storyboard_id) === Number(s.id)).length
      return attempts < 3
    })
    if (retryableMissing.length > 0) {
      callbacks?.onProgress?.(`检测到 ${retryableMissing.length} 镜未落盘，全自动导演正在串行补抽`)
      vidGen = await pdsGenerateVideos({
        episodeId: episode.id,
        assistantMode: params.mode,
        mode: 'sequential',
        chainPrevTail: true,
        onlyMissing: true,
        retryMax: 3,
        wait: true,
      }, callbacks)
      if ('paused_for_prompt_review' in vidGen && vidGen.paused_for_prompt_review && vidGen.checkpoint) {
        return { status: 'awaiting_confirmation', checkpoint: vidGen.checkpoint }
      }
      await waitForEpisodeVideosSettled(client, episode.id, callbacks)
    }
  }

  // 3.3 剪辑前硬完整性门禁：只要仍有分镜缺失视频（哪怕在全自动模式），绝不合成残缺成片
  const sbsAfterVideos = await client.request<any[]>('GET', `/episodes/${episode.id}/storyboards`, undefined, null, callbacks?.abortSignal)
  const missingVideoShots = (sbsAfterVideos || []).filter((s: any) => !String(s.video_url || '').trim())
  if (missingVideoShots.length > 0) {
    const readyCount = (sbsAfterVideos || []).length - missingVideoShots.length
    const missingNums = missingVideoShots.map((s: any) => `#${s.storyboard_number}`).join('、')
    const cp: CheckpointCard = {
      type: 'checkpoint',
      checkpointId: crypto.randomUUID(),
      checkpointType: 'circuit_breaker',
      status: 'pending',
      episodeId: episode.id,
      dramaId: drama.id,
      title: '部分分镜视频未完成，已暂停合成残缺成片',
      summary: `当前仅完成 ${readyCount}/${(sbsAfterVideos || []).length} 镜视频，仍有 ${missingVideoShots.length} 镜未生成（${missingNums}）。为避免产出残缺成片，已拦截进入剪辑与成片渲染。请排查失败原因或补充重抽后再继续。`,
      stats: {
        ready_shots: readyCount,
        total_shots: (sbsAfterVideos || []).length,
        missing_shot_numbers: missingVideoShots.map((s: any) => Number(s.storyboard_number)),
        circuit_broken: vidGen.circuit_broken,
      },
      resumePhase: 'to_final',
    }
    callbacks?.onCard?.(cp)
    callbacks?.onCard?.({
      type: 'navigation',
      route,
      stage: 'videos',
      label: '定位到分镜与视频页',
    })
    return { status: 'awaiting_confirmation', checkpoint: cp }
  }

  const videoQa = await pdsQaVideos({ episodeId: episode.id, useVision: true }, callbacks)
  const shots: any[] = videoQa?.shots || []
  const maxShotNum = Math.max(0, ...shots.map(s => Number(s.storyboard_number) || 0))

  // 检查压轴结尾钩子镜是否硬崩坏或触发熔断
  const endingShot = shots.find(s => Number(s.storyboard_number) === maxShotNum && maxShotNum > 0)
  const hardFails = shots.filter(s => s.verdict === 'hard_fail_regenerate')
  if ((vidGen.circuit_broken.length > 0 || (endingShot && endingShot.verdict === 'hard_fail_regenerate')) && !isAutopilot) {
    const cp: CheckpointCard = {
      type: 'checkpoint',
      checkpointId: crypto.randomUUID(),
      checkpointType: 'circuit_breaker',
      status: 'pending',
      episodeId: episode.id,
      dramaId: drama.id,
      title: endingShot?.verdict === 'hard_fail_regenerate'
        ? '压轴结尾钩子镜质检未通过（需补抽）'
        : '部分分镜视频达到重试上限熔断',
      summary: `质检发现 ${hardFails.length} 镜需重抽，${vidGen.circuit_broken.length} 镜触达重试上限。按「结尾钩子完整性铁律」，绝不残缺裁尾交片，请确认是否强化提示词补抽或直接进入精剪。`,
      contactSheetUrls: videoQa.contact_sheet_urls,
      stats: { hard_fail_shots: hardFails.map(s => s.storyboard_number), circuit_broken: vidGen.circuit_broken },
      resumePhase: 'to_final',
    }
    callbacks?.onCard?.(cp)
    return { status: 'awaiting_confirmation', checkpoint: cp }
  }

  // 智能时间线分析 + 零成本裁切抢救（严守结尾钩子保护铁律：最后一镜严禁自动裁尾或加速）
  callbacks?.onProgress?.('正在分析精剪时间线并保护压轴结尾钩子')
  await client.request('POST', `/timeline/episodes/${episode.id}/analyze`, { enable_cloud_probe: false })
  for (const shot of shots) {
    if (shot.verdict === 'salvageable_by_trim' && shot.recommended_trim) {
      const isEndingHook = Number(shot.storyboard_number) === maxShotNum && maxShotNum > 0
      if (isEndingHook) {
        if (Number(shot.recommended_trim.trim_in_sec) > 0.2) {
          await pdsPatchClip({
            episodeId: episode.id,
            shotNumber: Number(shot.storyboard_number),
            trimIn: Number(shot.recommended_trim.trim_in_sec),
            speed: 1.0,
          }, callbacks)
        }
        continue
      }
      await pdsPatchClip({
        episodeId: episode.id,
        shotNumber: Number(shot.storyboard_number),
        trimIn: Number(shot.recommended_trim.trim_in_sec),
        trimOut: Number(shot.recommended_trim.trim_out_sec),
      }, callbacks)
    }
  }

  // 渲染最终精剪成片 MP4
  const rendered = await pdsRenderFinalCut({ episodeId: episode.id, wait: true }, callbacks)
  callbacks?.onCard?.({
    type: 'navigation',
    route,
    stage: 'export',
    label: '前往精剪导出页',
  })

  return {
    status: 'completed',
    episode_id: episode.id,
    drama_id: drama.id,
    video_qa_summary: videoQa.summary,
    final_cut: rendered,
  }
}

// ─── 10. 单会话多集串行连载托管引擎（确定性 EP1 → EP2 → … → EPN 循环）─────────

async function generateNextEpisodeOutlineWithRetry(params: {
  drama: any
  characters: any[]
  prevEpisodes: any[]
  prevScriptTail: string
  episodeNumber: number
  totalEpisodes: number
  storyPremise?: string
  hintTitle?: string
}, callbacks?: AssistantDirectorCallbacks): Promise<{ title: string; synopsis: string }> {
  const textCfg = await getTextConfig()
  const baseUrl = getTextProviderBaseUrl(textCfg)
  if (!baseUrl || !textCfg.apiKey || !textCfg.model) {
    throw new Error(`无法自动续写第 ${params.episodeNumber} 集大纲：当前未配置可用的文本模型`)
  }

  const charRoster = (params.characters || [])
    .slice(0, 12)
    .map((c: any) => `- ${c.name}${c.role ? `（${c.role}）` : ''}${c.appearance ? `：${String(c.appearance).slice(0, 80)}` : ''}`)
    .join('\n') || '（暂无已有角色，可按剧情自然引入核心主角）'

  const prevTitles = (params.prevEpisodes || [])
    .map((e: any) => `第${e.episode_number}集《${e.title || ''}》`)
    .join(' → ') || '（本集为全剧开篇第 1 集）'

  const isFinale = params.episodeNumber === params.totalEpisodes && params.totalEpisodes > 1
  const systemPrompt = [
    '你是资深竖屏精品短剧总编剧。请严格输出一个合法 JSON 对象（不要用 markdown 代码块，不要输出额外解释）：',
    '{"title":"本集简短标题（不含第X集前缀，4-14字）","synopsis":"450-750字四场完整短剧分场剧情梗概（含场次地点、核心台词冲突、情绪反转与压轴结尾强钩子）"}',
  ].join('\n')

  const userPrompt = [
    `剧名：《${params.drama?.title || '未命名短剧'}》`,
    `画风与题材：${params.drama?.style || ''} | ${params.drama?.description || ''}`,
    params.storyPremise ? `整季故事主线与用户要求：${params.storyPremise}` : '',
    `已有角色表（必须严格保持称呼与人设一致）：\n${charRoster}`,
    `前序剧集脉络：${prevTitles}`,
    params.prevScriptTail ? `上一集结尾片段（本集开场必须无缝承接此悬念/动作）：\n${params.prevScriptTail}` : '',
    `当前任务：创作【第 ${params.episodeNumber} 集 / 共 ${params.totalEpisodes} 集】${params.hintTitle ? `（参考标题：${params.hintTitle}）` : ''}${isFinale ? '。本集为本轮连载压轴大结局，需收束核心主线并给出高燃反转收尾。' : '。本集需推进核心冲突并在片尾留下强悬念钩子引出下一集。'}`,
  ].filter(Boolean).join('\n\n')

  let lastErr: Error | null = null
  const backoffMs = [2000, 5000]
  for (let attempt = 0; attempt < 3; attempt++) {
    assertNotAborted(callbacks?.abortSignal)
    try {
      const url = `${baseUrl.replace(/\/+$/, '')}/chat/completions`
      const resp = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${textCfg.apiKey}`,
        },
        body: JSON.stringify({
          model: textCfg.model,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
        }),
        ...(callbacks?.abortSignal ? { signal: callbacks.abortSignal } : {}),
      })
      if (!resp.ok) {
        const errText = await resp.text().catch(() => '')
        throw new Error(`HTTP ${resp.status}: ${errText.slice(0, 200)}`)
      }
      const json: any = await resp.json()
      const raw = String(json?.choices?.[0]?.message?.content || '').trim()
      const stripped = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim()
      const jsonMatch = stripped.match(/\{[\s\S]*\}/)
      if (jsonMatch) {
        try {
          const parsed = JSON.parse(jsonMatch[0])
          const title = String(parsed?.title || params.hintTitle || `第${params.episodeNumber}集`).trim()
          const synopsis = String(parsed?.synopsis || '').trim()
          if (synopsis) return { title, synopsis }
        } catch { /* fallback to raw text */ }
      }
      if (stripped.length >= 40) {
        return {
          title: params.hintTitle || `第${params.episodeNumber}集`,
          synopsis: stripped,
        }
      }
      throw new Error('模型返回的剧集大纲内容为空')
    } catch (err: any) {
      if (callbacks?.abortSignal?.aborted) throw new Error('任务已中止')
      lastErr = err instanceof Error ? err : new Error(String(err))
      if (attempt < 2) {
        callbacks?.onProgress?.(`续写第 ${params.episodeNumber} 集大纲遇到网络波动，正在第 ${attempt + 2} 次重试…`)
        await sleep(backoffMs[attempt], callbacks?.abortSignal)
      }
    }
  }
  throw new Error(`自动生成第 ${params.episodeNumber} 集剧情大纲失败：${lastErr?.message || 'unknown'}`)
}

export function pdsReadDocument(params: {
  docId?: string
  filePath?: string
  chapterIndex?: number
  startChar?: number
  maxChars?: number
  sliceForEpisodes?: number
}) {
  return readDocumentRange(params)
}

export async function pdsRunSeriesPipeline(params: {
  dramaId?: number
  episodeId?: number
  mode: AssistantMode
  targetTotalEpisodes?: number
  startEpisodeNumber?: number
  endEpisodeNumber?: number
  episodeIds?: number[]
  storyPremise?: string
  episodePlans?: SeriesEpisodePlanInput[]
  sourceDocId?: string
  sourceFilePath?: string
  dramaTitle?: string
  dramaStyle?: string
}, callbacks?: AssistantDirectorCallbacks) {
  if (params.mode === 'advisor') {
    throw new Error('当前处于「精修顾问」模式，不允许自动推进多集连载流水线。请先切换为「监制共创」或「全自动导演」模式。')
  }

  const client = createInternalStudioClient()

  // 解析用户附带或本地路径指定的小说/剧本文档
  let effectiveDocId = (params.sourceDocId || '').trim() || undefined
  if (!effectiveDocId && params.sourceFilePath) {
    callbacks?.onProgress?.('正在解析本地小说/剧本文档')
    const ingested = ingestDocumentFromLocalPath(params.sourceFilePath)
    effectiveDocId = ingested.docId
  }

  let dramaId = Number(params.dramaId || 0)
  if (!dramaId && params.episodeId) {
    const pair = await getEpisodeDramaPair(params.episodeId)
    dramaId = pair.drama.id
  }

  const prevSaved = dramaId > 0 ? getSeriesPipelineState(dramaId) : null
  if (!effectiveDocId && prevSaved?.sourceDocId) {
    effectiveDocId = prevSaved.sourceDocId
  }
  const sourceDoc = effectiveDocId ? getStoredDocument(effectiveDocId) : null

  // 若用户从项目首页直接扔进小说要求做 N 集，自动为其新建短剧项目
  if (!dramaId && sourceDoc) {
    callbacks?.onProgress?.(`正在根据小说《${params.dramaTitle || sourceDoc.meta.titleGuess}》自动创建短剧项目`)
    const createdDrama = await pdsCreateDrama({
      title: (params.dramaTitle || sourceDoc.meta.titleGuess || '小说改编短剧').trim(),
      style: params.dramaStyle || 'live-urban',
      aspectRatio: '9:16',
      description: sourceDoc.meta.preview.slice(0, 260),
    }, callbacks)
    dramaId = Number(createdDrama.id)
  }

  if (!dramaId) {
    throw new Error('请指定要连载制作的短剧 ID（drama_id），或提供小说文档（source_doc_id / source_file_path）以自动建剧')
  }

  const dramaInit = await client.request<any>('GET', `/dramas/${dramaId}`, undefined, null, callbacks?.abortSignal)
  const existingInit: any[] = (Array.isArray(dramaInit?.episodes) ? dramaInit.episodes : [])
    .slice()
    .sort((a: any, b: any) => Number(a.episode_number || 0) - Number(b.episode_number || 0))
  const existingNums = existingInit.map(e => Number(e.episode_number || 0)).filter(n => n > 0)

  const incomingPlans = Array.isArray(params.episodePlans) ? params.episodePlans : []
  const mergedPlans: SeriesEpisodePlanInput[] = incomingPlans.length
    ? incomingPlans
    : (prevSaved?.episodePlans || [])
  const storyPremise = (params.storyPremise || prevSaved?.storyPremise || '').trim() || undefined
  const explicitIds = cleanPositiveIds(params.episodeIds)

  let targetSequence: Array<{ episodeNumber: number; explicitEpisodeId?: number }> = []
  let startEpNum = 1
  let endEpNum = 1

  if (explicitIds.length > 0) {
    const matched = existingInit.filter(e => explicitIds.includes(Number(e.id)))
    if (!matched.length) {
      throw new Error(`在剧目 #${dramaId} 中未找到指定的剧集 ID（${explicitIds.join(',')}）`)
    }
    targetSequence = matched.map(e => ({ episodeNumber: Number(e.episode_number), explicitEpisodeId: Number(e.id) }))
    startEpNum = targetSequence[0].episodeNumber
    endEpNum = targetSequence[targetSequence.length - 1].episodeNumber
  } else {
    const fallbackEnd = prevSaved?.endEpisodeNumber || prevSaved?.targetTotalEpisodes || Math.max(1, ...existingNums, mergedPlans.length)
    endEpNum = Math.round(Number(params.endEpisodeNumber || params.targetTotalEpisodes || fallbackEnd))
    if (!Number.isInteger(endEpNum) || endEpNum < 1) {
      throw new Error('请指定有效的目标集数（例如 target_total_episodes: 3）')
    }
    if (endEpNum > 60) {
      throw new Error('单次连载目标最多支持 60 集，请分季执行')
    }
    startEpNum = Math.max(1, Math.round(Number(params.startEpisodeNumber || prevSaved?.startEpisodeNumber || 1)))
    if (startEpNum > endEpNum) startEpNum = 1
    for (let n = startEpNum; n <= endEpNum; n++) {
      targetSequence.push({ episodeNumber: n })
    }
  }

  // 若绑定了原著小说文档，提前智能切分 1..endEpNum 集的原著片段
  const novelSlices = sourceDoc ? sliceNovelForEpisodes(sourceDoc.meta, sourceDoc.text, endEpNum) : []

  const seriesResumeCtx: SeriesResumeContext = {
    dramaId,
    targetTotalEpisodes: endEpNum,
    startEpisodeNumber: startEpNum,
    endEpisodeNumber: endEpNum,
    ...(explicitIds.length ? { episodeIds: explicitIds } : {}),
    ...(storyPremise ? { storyPremise } : {}),
    ...(mergedPlans.length ? { episodePlans: mergedPlans } : {}),
    ...(effectiveDocId ? { sourceDocId: effectiveDocId } : {}),
  }

  const completedEpisodeNumbers = new Set<number>(
    (prevSaved?.completedEpisodeNumbers || []).filter(n => Number.isInteger(n) && n > 0),
  )
  const persistState = (
    status: PersistedSeriesPipelineEntry['status'],
    currentEpisodeId?: number,
    currentEpisodeNumber?: number,
  ) => {
    saveSeriesPipelineState({
      dramaId,
      mode: params.mode,
      status,
      targetTotalEpisodes: endEpNum,
      startEpisodeNumber: startEpNum,
      endEpisodeNumber: endEpNum,
      ...(explicitIds.length ? { episodeIds: explicitIds } : {}),
      ...(storyPremise ? { storyPremise } : {}),
      ...(mergedPlans.length ? { episodePlans: mergedPlans } : {}),
      ...(effectiveDocId ? { sourceDocId: effectiveDocId } : {}),
      ...(currentEpisodeId ? { currentEpisodeId } : {}),
      ...(currentEpisodeNumber ? { currentEpisodeNumber } : {}),
      completedEpisodeNumbers: [...completedEpisodeNumbers].sort((a, b) => a - b),
      updatedAt: new Date().toISOString(),
    })
  }

  const onSeriesAbort = () => {
    markSeriesPipelineStoppedByDrama(dramaId)
  }
  if (callbacks?.abortSignal?.aborted) {
    onSeriesAbort()
    assertNotAborted(callbacks.abortSignal)
  }
  callbacks?.abortSignal?.addEventListener('abort', onSeriesAbort, { once: true })

  const episodeResults: Array<{ episode_id: number; episode_number: number; skipped?: boolean; final_cut?: any }> = []
  persistState('running')

  try {
    for (let i = 0; i < targetSequence.length; i++) {
      assertNotAborted(callbacks?.abortSignal)
      const stepTarget = targetSequence[i]
      const epNum = stepTarget.episodeNumber
      const totalLabel = explicitIds.length > 0 ? targetSequence.length : endEpNum
      const displayPos = explicitIds.length > 0 ? `${i + 1}/${totalLabel}（第${epNum}集）` : `第 ${epNum}/${totalLabel} 集`

      const dramaNow = await client.request<any>('GET', `/dramas/${dramaId}`, undefined, null, callbacks?.abortSignal)
      const epsNow: any[] = (Array.isArray(dramaNow?.episodes) ? dramaNow.episodes : [])
        .slice()
        .sort((a: any, b: any) => Number(a.episode_number || 0) - Number(b.episode_number || 0))
      let epObj = stepTarget.explicitEpisodeId
        ? epsNow.find(e => Number(e.id) === stepTarget.explicitEpisodeId)
        : epsNow.find(e => Number(e.episode_number) === epNum)

      // 已完成成片渲染的剧集自动跳过（断点续跑绝不重复花钱）
      if (epObj && String(epObj.video_url || '').trim()) {
        completedEpisodeNumbers.add(epNum)
        episodeResults.push({ episode_id: Number(epObj.id), episode_number: epNum, skipped: true })
        persistState('running', Number(epObj.id), epNum)
        callbacks?.onProgress?.(`【${displayPos}】已有成片，自动跳过`, { dramaId, episodeId: Number(epObj.id), episodeNumber: epNum })
        continue
      }

      let currentEpId = epObj ? Number(epObj.id) : 0
      const scopedCallbacks: AssistantDirectorCallbacks = {
        abortSignal: callbacks?.abortSignal,
        onProgress: (label, detail) => {
          callbacks?.onProgress?.(`【${displayPos}】${label}`, {
            ...(detail || {}),
            dramaId,
            ...(currentEpId ? { episodeId: currentEpId } : {}),
            episodeNumber: epNum,
          })
        },
        onRefresh: (scope) => {
          callbacks?.onRefresh?.({
            dramaId,
            ...(currentEpId ? { episodeId: currentEpId } : {}),
            ...scope,
          })
        },
        onCard: (card) => {
          if (card.type === 'checkpoint') {
            card.seriesContext = seriesResumeCtx
          }
          callbacks?.onCard?.(card)
        },
      }

      // 获取上一集结尾片段，供自动续写大纲与格式化剧本保持跨集悬念无缝衔接
      const prevEpObj = epsNow.filter(e => Number(e.episode_number) < epNum).slice(-1)[0]
      let prevScriptTail = ''
      if (prevEpObj?.id) {
        const [prevRow] = await db.select({
          scriptContent: schema.episodes.scriptContent,
          content: schema.episodes.content,
        }).from(schema.episodes).where(eq(schema.episodes.id, Number(prevEpObj.id)))
        const fullPrev = String(prevRow?.scriptContent || prevRow?.content || '').trim()
        prevScriptTail = fullPrev.slice(-800)
      }

      // 1. 若该集尚未创建，优先使用传入的 episodePlans 或原著小说切片，否则自动续写大纲并新建剧集
      const novelSlice = novelSlices.find(s => s.episodeNumber === epNum)
      if (!epObj) {
        scopedCallbacks.onProgress?.(novelSlice ? '正在按原著小说切片创建本集' : '正在规划本集剧情大纲并创建剧集')
        let plan = mergedPlans.find(p => Number(p.episodeNumber) === epNum)
          || (!mergedPlans.some(p => p.episodeNumber != null) ? mergedPlans[i] : undefined)
        if ((!plan || (!String(plan.synopsis || '').trim() && !String(plan.scriptContent || '').trim())) && novelSlice) {
          plan = {
            episodeNumber: epNum,
            title: plan?.title || novelSlice.title,
            synopsis: novelSlice.sourceExcerpt,
          }
        }
        if (!plan || (!String(plan.synopsis || '').trim() && !String(plan.scriptContent || '').trim())) {
          const generated = await generateNextEpisodeOutlineWithRetry({
            drama: dramaNow,
            characters: dramaNow?.characters || [],
            prevEpisodes: epsNow,
            prevScriptTail,
            episodeNumber: epNum,
            totalEpisodes: endEpNum,
            storyPremise,
            hintTitle: plan?.title,
          }, scopedCallbacks)
          plan = {
            episodeNumber: epNum,
            title: plan?.title || generated.title,
            synopsis: generated.synopsis,
          }
        }
        const created = await pdsCreateEpisode({
          dramaId,
          title: plan.title || `第${epNum}集`,
          rawContent: plan.synopsis || '',
          scriptContent: plan.scriptContent || '',
        }, scopedCallbacks)
        currentEpId = Number(created.id)
        epObj = created
      }

      persistState('running', currentEpId, epNum)

      // 2. 确保本集已具备格式化剧本（若为空壳集则注入原著切片或自动补大纲；改写剧本带 2 次网络抖动重试）
      const [epRow] = await db.select().from(schema.episodes).where(eq(schema.episodes.id, currentEpId))
      if (epRow && !(epRow.scriptContent || '').trim()) {
        if (!(epRow.content || '').trim()) {
          if (novelSlice) {
            scopedCallbacks.onProgress?.('正在写入本集原著小说片段')
            await client.request('PUT', `/episodes/${currentEpId}`, {
              ...(epRow.title ? {} : { title: novelSlice.title }),
              content: novelSlice.sourceExcerpt,
            }, null, callbacks?.abortSignal)
          } else {
            scopedCallbacks.onProgress?.('当前剧集暂无剧情内容，正在自动续写本集大纲')
            const generated = await generateNextEpisodeOutlineWithRetry({
              drama: dramaNow,
              characters: dramaNow?.characters || [],
              prevEpisodes: epsNow.filter(e => Number(e.id) !== currentEpId),
              prevScriptTail,
              episodeNumber: epNum,
              totalEpisodes: endEpNum,
              storyPremise,
              hintTitle: epRow.title || undefined,
            }, scopedCallbacks)
            await client.request('PUT', `/episodes/${currentEpId}`, {
              ...(epRow.title ? {} : { title: generated.title }),
              content: generated.synopsis,
            }, null, callbacks?.abortSignal)
          }
        }
        const rewriteInstruction = novelSlice
          ? `请将当前剧集中的原著小说片段忠实改编为第 ${epNum}/${endEpNum} 集标准格式化竖屏短剧剧本（约90-120秒强冲突快节奏）：忠实保留原著人物姓名、核心对白与关键道具，${prevScriptTail ? '开场无缝承接上一集结尾悬念，' : ''}片尾必须在高潮悬念处卡断留钩子。${storyPremise ? `附加要求：${storyPremise}` : ''}`
          : (prevScriptTail
            ? `严格承接上一集结尾悬念，保持已有角色人设、称呼与画风完全一致；本集为第 ${epNum}/${endEpNum} 集。${storyPremise ? `整体要求：${storyPremise}` : ''}`
            : (storyPremise || undefined))
        let rewriteErr: Error | null = null
        for (let attempt = 0; attempt < 3; attempt++) {
          assertNotAborted(callbacks?.abortSignal)
          try {
            await pdsRewriteScript({ episodeId: currentEpId, instruction: rewriteInstruction }, scopedCallbacks)
            rewriteErr = null
            break
          } catch (err: any) {
            if (callbacks?.abortSignal?.aborted) throw new Error('任务已中止')
            rewriteErr = err instanceof Error ? err : new Error(String(err))
            if (attempt < 2) {
              scopedCallbacks.onProgress?.(`剧本改写遇到临时异常，正在第 ${attempt + 2} 次重试…`)
              await sleep(3000, callbacks?.abortSignal)
            }
          }
        }
        if (rewriteErr) throw rewriteErr
      }

      // 3. 推进本集全链路流水线直到成片交付（或监制卡点/熔断暂停）
      const epRes: any = await pdsAdvancePipeline({
        episodeId: currentEpId,
        mode: params.mode,
        phase: 'auto',
      }, scopedCallbacks)

      if (epRes?.status === 'awaiting_confirmation') {
        persistState('awaiting_confirmation', currentEpId, epNum)
        return {
          status: 'awaiting_confirmation',
          drama_id: dramaId,
          target_total_episodes: endEpNum,
          completed_episode_numbers: [...completedEpisodeNumbers].sort((a, b) => a - b),
          paused_at_episode_number: epNum,
          paused_at_episode_id: currentEpId,
          checkpoint: epRes.checkpoint,
        }
      }

      completedEpisodeNumbers.add(epNum)
      episodeResults.push({
        episode_id: currentEpId,
        episode_number: epNum,
        final_cut: epRes?.final_cut,
      })
      persistState('running', currentEpId, epNum)
      callbacks?.onProgress?.(`【${displayPos}】本集全流程出片完成`, {
        dramaId,
        episodeId: currentEpId,
        episodeNumber: epNum,
      })
    }

    persistState('completed')
    return {
      status: 'completed',
      drama_id: dramaId,
      target_total_episodes: endEpNum,
      completed_count: completedEpisodeNumbers.size,
      completed_episode_numbers: [...completedEpisodeNumbers].sort((a, b) => a - b),
      episodes: episodeResults,
    }
  } finally {
    callbacks?.abortSignal?.removeEventListener('abort', onSeriesAbort)
  }
}
