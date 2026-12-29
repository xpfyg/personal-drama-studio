/**
 * 复刻工作室 · 视频编辑任务调度 Watcher（严格遵循“选什么模型就用什么模型”，不自动降级）
 *
 * 核心执行链路：
 * 1. 严格使用项目所选模型（或单段手动重抽显式指定的模型）与所选参考模式（edit / reference），绝不自动切换模型或自动降级模式
 * 2. 自动按模型 ID 精确匹配已启用的 AI 视频服务配置（如 TokenSatu / 火山方舟官方），避免误发到错误通道
 * 3. 禁用一切后台自动重抽（无论上游报错、超时还是视觉/语音 QA 未达标，均只落盘结果与原因，绝不自动发起二次计费生成；是否重抽完全由用户手动决定）
 * 4. 完成后按配置分辨率（测试默认 480p）归一化视频（`native_spoken` 段保留原生英文对嘴音轨），自动执行「原生语音 WER 听审 + 视觉 6 格 QA」并写入评估报告
 * 5. 支持服务端重启自动恢复中断中的任务 (`resumeInterruptedRemakeTasks`)
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { and, desc, eq, inArray } from 'drizzle-orm'
import { db, schema } from '../../db/index.js'
import { DATA_ROOT, STORAGE_ROOT } from '../../utils/paths.js'
import { now } from '../../utils/response.js'
import { isOfficialProvider } from '../ai.js'
import { cancelSysTask, generateVideo } from '../generation.js'
import { normalizeVideoTake } from '../replace/ffmpeg-ops.js'
import { runRemakeTakeAudioQa, runRemakeTakeVisualQa } from './audio-qa.js'
import {
  ensureRemakeInputVideo480p,
  ensureRemakeSegmentAudioClip480p,
  ensureRemakeSegmentDubbedClip480p,
  recompileRemakeSegmentPrompt,
} from './series-bible.js'
import {
  clampRemakeConcurrency,
  isHappyWanModel,
  isSeedance25Model,
  normalizeRemakeVideoModel,
  parseJsonSafe,
  parseRemakeSettings,
  REMAKE_MAX_CONCURRENCY,
  type RemakeCompiledInputsPayload,
  type RemakeReferenceMode,
  type RemakeSegmentAudioMode,
  type RemakeVideoModel,
} from './types.js'

const POLL_INTERVAL_MS = 4000
/** 单条任务在真正提交给上游（离开本地 queued 队列）后的执行超时上限：30 分钟 */
export const TAKE_ACTIVE_TIMEOUT_MS = 30 * 60 * 1000
/** 单条任务在本地并发队列等待槽位的最大兜底时长：6 小时（排队期间绝不扣减上游执行超时） */
export const TAKE_QUEUE_MAX_WAIT_MS = 6 * 60 * 60 * 1000

export interface RemakeTakeTimeoutState {
  watchStartedMs: number
  activeStartedMs: number | null
}

/**
 * 复刻任务超时判定：
 * - `sysTask.stage === 'queued'` 表示任务仍在本地并发池排队、尚未发往中转站，此时不消耗上游执行超时；
 * - 仅当任务离开本地队列进入 `submitting` / `polling` / `transferring` / `downloading` 后，才开始计算 30 分钟执行超时。
 */
export function evaluateRemakeTakeTimeout(
  state: RemakeTakeTimeoutState,
  sysStage: string | null | undefined,
  nowMs: number,
  opts?: { activeTimeoutMs?: number; queueMaxWaitMs?: number },
): { timedOut: boolean; reason: string | null; nextActiveStartedMs: number | null } {
  const activeLimit = opts?.activeTimeoutMs ?? TAKE_ACTIVE_TIMEOUT_MS
  const queueLimit = opts?.queueMaxWaitMs ?? TAKE_QUEUE_MAX_WAIT_MS
  if (sysStage === 'queued') {
    if (nowMs - state.watchStartedMs >= queueLimit) {
      return {
        timedOut: true,
        reason: `本地并发队列等待超时（超过 ${Math.round(queueLimit / 60000)} 分钟仍未获得执行槽位）`,
        nextActiveStartedMs: state.activeStartedMs,
      }
    }
    return { timedOut: false, reason: null, nextActiveStartedMs: state.activeStartedMs }
  }

  const activeStart = state.activeStartedMs ?? nowMs
  if (nowMs - activeStart >= activeLimit) {
    return {
      timedOut: true,
      reason: `上游视频生成超时（提交执行后超过 ${Math.round(activeLimit / 60000)} 分钟未完成）`,
      nextActiveStartedMs: activeStart,
    }
  }
  return { timedOut: false, reason: null, nextActiveStartedMs: activeStart }
}

const activeWatchers = new Set<number>()
const inFlightSegmentSubmissions = new Set<number>()

export class RemakeSegmentBusyError extends Error {
  segmentId: number
  segmentIndex: number | null
  activeTakeId: number | null

  constructor(segmentId: number, segmentIndex: number | null, activeTakeId: number | null, message: string) {
    super(message)
    this.name = 'RemakeSegmentBusyError'
    this.segmentId = segmentId
    this.segmentIndex = segmentIndex
    this.activeTakeId = activeTakeId
  }
}

export function isRemakeSegmentSubmitting(segmentId: number): boolean {
  return inFlightSegmentSubmissions.has(segmentId)
}

/**
 * 查找指定分段当前是否已有正在排队或渲染中的活跃 Take。
 * 若发现底层 sys_task 已失败/丢失或未成功入队的陈旧僵尸记录，自动自愈收敛为 failed，避免永久卡死分段。
 */
export async function findActiveRemakeSegmentTake(
  segmentId: number,
): Promise<typeof schema.remakeTakes.$inferSelect | null> {
  const candidates = await db.select().from(schema.remakeTakes)
    .where(
      and(
        eq(schema.remakeTakes.segmentId, segmentId),
        inArray(schema.remakeTakes.status, ['queued', 'processing']),
      ),
    )
    .orderBy(desc(schema.remakeTakes.id))

  for (const tk of candidates) {
    if (!tk.sysTaskId) {
      if (inFlightSegmentSubmissions.has(segmentId)) {
        return tk
      }
      await db.update(schema.remakeTakes)
        .set({ status: 'failed', errorMsg: tk.errorMsg || '未完成底层队列提交，已自动清理', updatedAt: now() })
        .where(eq(schema.remakeTakes.id, tk.id))
      continue
    }

    const [sysTask] = await db.select().from(schema.sysTask).where(eq(schema.sysTask.id, tk.sysTaskId))
    if (!sysTask) {
      await db.update(schema.remakeTakes)
        .set({ status: 'failed', errorMsg: '底层生成任务记录已清理或丢失', updatedAt: now() })
        .where(eq(schema.remakeTakes.id, tk.id))
      continue
    }
    if (sysTask.status === 'failed') {
      await db.update(schema.remakeTakes)
        .set({ status: 'failed', errorMsg: sysTask.errorMsg || '视频生成任务失败', updatedAt: now() })
        .where(eq(schema.remakeTakes.id, tk.id))
      continue
    }
    // sysTask.status === 'processing'，或 'completed' 且 watcher 正在归一化/跑 QA
    return tk
  }
  return null
}

function toAbsPath(rel: string): string {
  return path.isAbsolute(rel) ? rel : path.join(DATA_ROOT, rel.replace(/^\/+/, ''))
}

function toRelPath(abs: string): string {
  return path.relative(DATA_ROOT, abs).replace(/\\/g, '/')
}

function resolveNormCanvas(
  resolution: '480p' | '720p' | '1080p',
  srcWidth?: number | null,
  srcHeight?: number | null,
): { width: number; height: number } {
  const sw = Number(srcWidth || 720)
  const sh = Number(srcHeight || 1280)
  const shortTarget = resolution === '480p' ? 480 : resolution === '1080p' ? 1080 : 720
  const even = (n: number) => Math.max(2, Math.round(n / 2) * 2)
  if (sh >= sw) {
    return { width: even(shortTarget), height: even(shortTarget * (sh / Math.max(1, sw))) }
  }
  return { width: even(shortTarget * (sw / Math.max(1, sh))), height: even(shortTarget) }
}

/**
 * 严格按所选模型 ID 匹配已启用的视频 AI 服务配置，保证“选什么模型就用什么模型”，绝不跨模型代发。
 */
async function resolveVideoConfigForExactModel(model: string): Promise<{ configId?: number; submitModel: string }> {
  const rows = (await db.select().from(schema.aiServiceConfigs)
    .where(eq(schema.aiServiceConfigs.serviceType, 'video')))
    .filter(r => r.isActive && isOfficialProvider('video', r.provider))
    .sort((a, b) => (b.priority || 0) - (a.priority || 0))

  const targetLower = model.trim().toLowerCase()
  const bareLower = targetLower.replace(/^doubao-/i, '')
  const doubaoLower = `doubao-${bareLower}`

  // 第一优先级：完全同名命中
  for (const r of rows) {
    let models: string[] = []
    try { models = r.model ? JSON.parse(r.model) : [] } catch { models = [] }
    const exact = models.find(m => String(m || '').trim().toLowerCase() === targetLower)
    if (exact) return { configId: r.id, submitModel: exact }
  }

  // 第二优先级：同系列模型名兼容（仅限 doubao- 前缀差异，仍是同一型号，不换其他模型）
  for (const r of rows) {
    let models: string[] = []
    try { models = r.model ? JSON.parse(r.model) : [] } catch { models = [] }
    const alias = models.find((m) => {
      const ml = String(m || '').trim().toLowerCase()
      return ml === bareLower || ml === doubaoLower
    })
    if (alias) return { configId: r.id, submitModel: alias }
  }

  // 兜底沿用当前优先级最高的启用视频配置，但仍严格透传所选 model，绝不改模型
  return { configId: rows[0]?.id, submitModel: model }
}

export interface EnqueueRemakeOptions {
  videoModelOverride?: string
  referenceModeOverride?: RemakeReferenceMode
  promptOverride?: string
  promptAppend?: string
  retryHint?: string
  attemptNo?: number
  concurrency?: number
}

/**
 * 受控并发池调度器：将并发数严格限制在 [1, REMAKE_MAX_CONCURRENCY]（即 1..4，严格 < 5），
 * 按输入索引顺序返回各分段处理结果。
 */
export async function runWithRemakeConcurrency<T, R>(
  items: T[],
  concurrency: number | undefined,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (!items.length) return []
  const safeCap = Math.min(REMAKE_MAX_CONCURRENCY, clampRemakeConcurrency(concurrency))
  const limit = Math.min(items.length, safeCap)
  const results = new Array<R>(items.length)
  let cursor = 0

  const runners = Array.from({ length: limit }, async () => {
    while (true) {
      const idx = cursor++
      if (idx >= items.length) break
      results[idx] = await worker(items[idx], idx)
    }
  })

  await Promise.all(runners)
  return results
}

async function submitSingleTakeAttempt(
  projectId: number,
  episodeId: number,
  segmentId: number,
  opts: EnqueueRemakeOptions = {},
): Promise<{ takeId: number; segmentId: number }> {
  if (inFlightSegmentSubmissions.has(segmentId)) {
    throw new RemakeSegmentBusyError(segmentId, null, null, '该分段正在提交渲染任务，请勿重复点击')
  }
  inFlightSegmentSubmissions.add(segmentId)

  try {
    const [project] = await db.select().from(schema.remakeProjects).where(eq(schema.remakeProjects.id, projectId))
    const [episode] = await db.select().from(schema.remakeEpisodes).where(eq(schema.remakeEpisodes.id, episodeId))
    const [segment] = await db.select().from(schema.remakeSegments).where(eq(schema.remakeSegments.id, segmentId))
    if (!project || !episode || !segment) throw new Error('项目、剧集或分段不存在')

    const existingActive = await findActiveRemakeSegmentTake(segmentId)
    if (existingActive) {
      const stateText = existingActive.status === 'queued' ? '排队中' : '渲染中'
      throw new RemakeSegmentBusyError(
        segmentId,
        segment.segmentIndex,
        existingActive.id,
        `第 ${segment.segmentIndex} 段已有任务在渲染队列中（Take #${existingActive.id}，${stateText}），请等待完成后再提交`,
      )
    }

    const settings = parseRemakeSettings(project.settingsJson)
    const segCompiledMeta = parseJsonSafe<RemakeCompiledInputsPayload | null>(segment.compiledInputsJson, null)
    // 严格遵守“选什么模型就是什么模型”：绝不自动降级到其他模型
    const reqModel: RemakeVideoModel = normalizeRemakeVideoModel(opts.videoModelOverride || project.videoModel)
    const actualModel: RemakeVideoModel = reqModel
    const refMode: RemakeReferenceMode =
      opts.referenceModeOverride || segCompiledMeta?.referenceMode || settings.referenceMode || 'edit'

    // 按所选模型 & 模式编译提示词与精确素材槽位
    const compiled = await recompileRemakeSegmentPrompt(segmentId, actualModel, refMode)
    let finalPrompt = (opts.promptOverride || segment.promptOverride || compiled.prompt).trim()
    if (opts.retryHint?.trim()) {
      finalPrompt += `\n【上轮质检打回硬修正（必须解决）】${opts.retryHint.trim()}`
    }
    if (opts.promptAppend?.trim()) {
      finalPrompt += `\n【人工微调要求】${opts.promptAppend.trim()}`
    }

    const audioMode = (segment.audioMode as RemakeSegmentAudioMode) || 'external_dub_os'
    const isHw = isHappyWanModel(actualModel)
    const maxDur = isSeedance25Model(actualModel) ? 30 : 15
    const durationParam = (isHw && refMode === 'edit')
      ? -1
      : Math.max(4, Math.min(maxDur, Math.round(segment.durationSec)))

    let refVideo480pPath: string | null = null
    if (refMode === 'edit' && compiled.refVideoPath) {
      if (
        settings.editAudioMode === 'dubbed'
        && episode.dubbedAudioPath
        && fs.existsSync(toAbsPath(episode.dubbedAudioPath))
        && episode.sourceVideoPath
        && fs.existsSync(toAbsPath(episode.sourceVideoPath))
      ) {
        refVideo480pPath = await ensureRemakeSegmentDubbedClip480p({
          projectId,
          episodeId,
          segmentIndex: segment.segmentIndex,
          sourceVideoRelOrAbs: episode.sourceVideoPath,
          dubbedAudioRelOrAbs: episode.dubbedAudioPath,
          startSec: segment.startSec,
          durationSec: segment.durationSec,
          width: episode.width,
          height: episode.height,
        })
        if (!refVideo480pPath) {
          refVideo480pPath = await ensureRemakeInputVideo480p(compiled.refVideoPath, { preserveAudio: true })
        }
      } else if (settings.editAudioMode === 'source' || settings.keepSourceAudioInEdit) {
        if (episode.sourceVideoPath && fs.existsSync(toAbsPath(episode.sourceVideoPath))) {
          refVideo480pPath = await ensureRemakeSegmentAudioClip480p({
            projectId,
            episodeId,
            segmentIndex: segment.segmentIndex,
            sourceVideoRelOrAbs: episode.sourceVideoPath,
            startSec: segment.startSec,
            durationSec: segment.durationSec,
            width: episode.width,
            height: episode.height,
          })
        }
        if (!refVideo480pPath) {
          refVideo480pPath = await ensureRemakeInputVideo480p(compiled.refVideoPath, { preserveAudio: true })
        }
      } else {
        refVideo480pPath = await ensureRemakeInputVideo480p(compiled.refVideoPath)
      }
    }
    const refVideoUrls = refVideo480pPath ? [refVideo480pPath] : undefined
    const refAudioUrls = compiled.refAudioPaths.length ? compiled.refAudioPaths : undefined

    const resolvedCfg = await resolveVideoConfigForExactModel(actualModel)

    const preferNativeTrack = project.audioStrategy === 'native_all' || audioMode === 'native_spoken'

    const [takeRow] = await db.insert(schema.remakeTakes).values({
      projectId,
      episodeId,
      segmentId,
      videoModelRequested: reqModel,
      videoModelActual: resolvedCfg.submitModel,
      referenceModeActual: refMode,
      fallbackReason: '',
      attemptNo: opts.attemptNo || 1,
      status: 'queued',
      prompt: finalPrompt,
      refImagesJson: JSON.stringify(compiled.refImagePaths),
      refVideoPath: refVideoUrls?.[0] || null,
      refAudiosJson: JSON.stringify(refAudioUrls || []),
      audioTrackChoice: preferNativeTrack ? 'native' : 'external_dub',
      createdAt: now(),
      updatedAt: now(),
    }).returning()

    try {
      const maxConcurrency = clampRemakeConcurrency(opts.concurrency ?? settings.concurrency)
      const sysTaskId = await generateVideo({
        configId: resolvedCfg.configId,
        prompt: finalPrompt,
        model: resolvedCfg.submitModel,
        referenceMode: refMode,
        referenceImageUrls: compiled.refImagePaths.length ? compiled.refImagePaths : undefined,
        referenceVideoUrls: refVideoUrls,
        referenceAudioUrls: refAudioUrls,
        generateAudio: true,
        duration: durationParam,
        aspectRatio: (isHw && refMode === 'edit') ? 'adaptive' : (episode.aspectRatio || '9:16'),
        resolution: settings.resolution,
        watermark: false,
        forceNew: true,
        maxConcurrency,
      })

      const [createdSys] = await db.select({ stage: schema.sysTask.stage })
        .from(schema.sysTask)
        .where(eq(schema.sysTask.id, sysTaskId))
      const initialTakeStatus = createdSys?.stage === 'queued' ? 'queued' : 'processing'

      await db.update(schema.remakeTakes)
        .set({ sysTaskId, status: initialTakeStatus, updatedAt: now() })
        .where(eq(schema.remakeTakes.id, takeRow.id))

      await db.update(schema.remakeEpisodes)
        .set({ status: 'rendering', updatedAt: now() })
        .where(eq(schema.remakeEpisodes.id, episodeId))

      void watchRemakeTake(takeRow.id)
      return { takeId: takeRow.id, segmentId }
    } catch (err: any) {
      const errMsg = err?.message || String(err)
      await db.update(schema.remakeTakes)
        .set({ status: 'failed', errorMsg: errMsg, updatedAt: now() })
        .where(eq(schema.remakeTakes.id, takeRow.id))
      throw err
    }
  } finally {
    inFlightSegmentSubmissions.delete(segmentId)
  }
}

async function finalizeCompletedRemakeTake(
  take: typeof schema.remakeTakes.$inferSelect,
  sysTask: typeof schema.sysTask.$inferSelect,
  opts?: { onlyAdoptIfEmpty?: boolean },
): Promise<boolean> {
  if (!sysTask.localPath || !fs.existsSync(toAbsPath(sysTask.localPath))) return false
  const [project] = await db.select().from(schema.remakeProjects).where(eq(schema.remakeProjects.id, take.projectId))
  const [episode] = await db.select().from(schema.remakeEpisodes).where(eq(schema.remakeEpisodes.id, take.episodeId))
  const [segment] = await db.select().from(schema.remakeSegments).where(eq(schema.remakeSegments.id, take.segmentId))
  if (!project || !episode || !segment) return false

  const settings = parseRemakeSettings(project.settingsJson)
  const takesDir = path.join(STORAGE_ROOT, 'remake', String(take.projectId), `ep_${take.episodeId}`, 'takes')
  await fsp.mkdir(takesDir, { recursive: true })
  const rawAbs = path.join(takesDir, `take_${take.id}_raw.mp4`)
  const normAbs = path.join(takesDir, `take_${take.id}_norm.mp4`)
  await fsp.copyFile(toAbsPath(sysTask.localPath), rawAbs)

  // native_all、native_spoken 或有声底片参考（_dubbed / _with_audio）归一化时完整保留原生音频流，并按配置分辨率档位输出
  const preserveAudio =
    project.audioStrategy === 'native_all'
    || segment.audioMode === 'native_spoken'
    || Boolean(take.refVideoPath && /_(?:with_audio|dubbed)\.mp4$/i.test(take.refVideoPath))
  const canvas = resolveNormCanvas(settings.resolution, episode.width, episode.height)
  const normRes = await normalizeVideoTake(rawAbs, normAbs, {
    targetDurationSec: segment.durationSec,
    width: canvas.width,
    height: canvas.height,
    fps: Math.round(episode.fps || 25),
    preserveAudio,
  })

  const rawRel = toRelPath(rawAbs)
  const normRel = toRelPath(normAbs)
  await db.update(schema.remakeTakes)
    .set({
      status: 'completed',
      errorMsg: null,
      rawVideoPath: rawRel,
      normVideoPath: normRel,
      actualDurationSec: normRes.actualDurationSec,
      updatedAt: now(),
    })
    .where(eq(schema.remakeTakes.id, take.id))

  // 自动执行双质检（原生语音 WER 听审 + 视觉 6 格并排 QA），仅写入评估报告供人工审阅，绝不自动重抽
  if (settings.enableAudioQa && segment.audioMode === 'native_spoken') {
    await runRemakeTakeAudioQa(take.id).catch(() => {})
  }
  if (settings.enableVisualQa) {
    await runRemakeTakeVisualQa(take.id).catch(() => {})
  }

  // 自动采纳最新完成的 Take（历史超时回收时仅在当前段尚未采纳其他版本时自动采纳，避免覆盖新版本）
  if (!opts?.onlyAdoptIfEmpty || !segment.adoptedTakeId) {
    await db.update(schema.remakeSegments)
      .set({ adoptedTakeId: take.id, updatedAt: now() })
      .where(eq(schema.remakeSegments.id, segment.id))
  }

  return true
}

async function watchRemakeTake(takeId: number): Promise<void> {
  if (activeWatchers.has(takeId)) return
  activeWatchers.add(takeId)
  const watchStartedMs = Date.now()
  let activeStartedMs: number | null = null

  try {
    while (true) {
      const [take] = await db.select().from(schema.remakeTakes).where(eq(schema.remakeTakes.id, takeId))
      if (!take || take.status === 'completed' || take.status === 'failed') return
      if (!take.sysTaskId) return

      const [sysTask] = await db.select().from(schema.sysTask).where(eq(schema.sysTask.id, take.sysTaskId))
      if (!sysTask) {
        await db.update(schema.remakeTakes)
          .set({ status: 'failed', errorMsg: '底层生成任务记录丢失', updatedAt: now() })
          .where(eq(schema.remakeTakes.id, takeId))
        return
      }

      if (sysTask.status === 'failed') {
        const errMsg = sysTask.errorMsg || '视频生成任务失败'
        await db.update(schema.remakeTakes)
          .set({ status: 'failed', errorMsg: errMsg, updatedAt: now() })
          .where(eq(schema.remakeTakes.id, takeId))
        return
      }

      if (sysTask.status === 'completed' && sysTask.localPath && fs.existsSync(toAbsPath(sysTask.localPath))) {
        await finalizeCompletedRemakeTake(take, sysTask)
        return
      }

      // 如实同步排队/执行状态，让界面区分「排队中」与「正在中转站生成」
      const expectedStatus = sysTask.stage === 'queued' ? 'queued' : 'processing'
      if (take.status !== expectedStatus) {
        await db.update(schema.remakeTakes)
          .set({ status: expectedStatus, updatedAt: now() })
          .where(eq(schema.remakeTakes.id, takeId))
      }

      const timeoutCheck = evaluateRemakeTakeTimeout(
        { watchStartedMs, activeStartedMs },
        sysTask.stage,
        Date.now(),
      )
      activeStartedMs = timeoutCheck.nextActiveStartedMs
      if (timeoutCheck.timedOut) {
        const timeoutErr = timeoutCheck.reason || '上游视频生成超时'
        await db.update(schema.remakeTakes)
          .set({ status: 'failed', errorMsg: timeoutErr, updatedAt: now() })
          .where(eq(schema.remakeTakes.id, takeId))
        await cancelSysTask(sysTask.id, timeoutErr).catch(() => {})
        return
      }

      await new Promise(r => setTimeout(r, POLL_INTERVAL_MS))
    }
  } finally {
    activeWatchers.delete(takeId)
  }
}

export interface EnqueueRemakeBatchResult {
  queued: Array<{ takeId: number; segmentId: number }>
  skipped_active: Array<{ segmentId: number; segmentIndex: number; activeTakeId: number | null }>
  failed: Array<{ segmentId: number; segmentIndex: number; error: string }>
}

/**
 * 批量提交整集分段渲染：
 * - 自动跳过已有排队/渲染中任务的分段，杜绝重复入队；
 * - 单段参数校验失败（如引用音频超长）时记录到 failed 并继续提交其余分段，避免整批中断导致用户重复点击；
 * - 若所选分段全部已在渲染队列中，则直接抛出提示阻止重复提交。
 */
export async function enqueueRemakeEpisodeBatch(
  projectId: number,
  episodeId: number,
  segmentIds: number[],
  opts: EnqueueRemakeOptions = {},
): Promise<EnqueueRemakeBatchResult> {
  const uniqueIds = Array.from(new Set(segmentIds.filter(n => Number.isInteger(n) && n > 0)))
  if (!uniqueIds.length) throw new Error('请选择至少一个分段')

  const [projectRow] = await db.select({ settingsJson: schema.remakeProjects.settingsJson })
    .from(schema.remakeProjects)
    .where(eq(schema.remakeProjects.id, projectId))
  const projSettings = parseRemakeSettings(projectRow?.settingsJson)
  const effectiveConcurrency = clampRemakeConcurrency(opts.concurrency ?? projSettings.concurrency)
  const submitOpts: EnqueueRemakeOptions = { ...opts, concurrency: effectiveConcurrency }

  const segRows = await db.select({
    id: schema.remakeSegments.id,
    segmentIndex: schema.remakeSegments.segmentIndex,
  })
    .from(schema.remakeSegments)
    .where(and(eq(schema.remakeSegments.episodeId, episodeId), inArray(schema.remakeSegments.id, uniqueIds)))
  const segIndexById = new Map<number, number>(segRows.map(r => [r.id, r.segmentIndex]))

  type SegmentSubmitOutcome =
    | { kind: 'queued'; item: { takeId: number; segmentId: number } }
    | { kind: 'skipped'; item: { segmentId: number; segmentIndex: number; activeTakeId: number | null } }
    | { kind: 'failed'; item: { segmentId: number; segmentIndex: number; error: string } }

  const outcomes = await runWithRemakeConcurrency<number, SegmentSubmitOutcome>(
    uniqueIds,
    effectiveConcurrency,
    async (sid) => {
      const segIdx = segIndexById.get(sid) ?? 0
      if (inFlightSegmentSubmissions.has(sid)) {
        return { kind: 'skipped', item: { segmentId: sid, segmentIndex: segIdx, activeTakeId: null } }
      }
      const existingActive = await findActiveRemakeSegmentTake(sid)
      if (existingActive) {
        return { kind: 'skipped', item: { segmentId: sid, segmentIndex: segIdx, activeTakeId: existingActive.id } }
      }
      try {
        const item = await submitSingleTakeAttempt(projectId, episodeId, sid, submitOpts)
        return { kind: 'queued', item }
      } catch (err: any) {
        if (err instanceof RemakeSegmentBusyError) {
          return {
            kind: 'skipped',
            item: {
              segmentId: sid,
              segmentIndex: err.segmentIndex ?? segIdx,
              activeTakeId: err.activeTakeId,
            },
          }
        }
        return {
          kind: 'failed',
          item: {
            segmentId: sid,
            segmentIndex: segIdx,
            error: err?.message || String(err),
          },
        }
      }
    },
  )

  const queued: Array<{ takeId: number; segmentId: number }> = []
  const skipped_active: Array<{ segmentId: number; segmentIndex: number; activeTakeId: number | null }> = []
  const failed: Array<{ segmentId: number; segmentIndex: number; error: string }> = []
  for (const outcome of outcomes) {
    if (outcome.kind === 'queued') queued.push(outcome.item)
    else if (outcome.kind === 'skipped') skipped_active.push(outcome.item)
    else failed.push(outcome.item)
  }

  if (queued.length === 0 && skipped_active.length > 0 && failed.length === 0) {
    throw new Error(`所选分段均已在渲染队列中（共 ${skipped_active.length} 段正在排队或渲染），请勿重复提交`)
  }
  if (queued.length === 0 && failed.length > 0) {
    const first = failed[0]
    const prefix = first.segmentIndex ? `第 ${first.segmentIndex} 段：` : ''
    throw new Error(`${prefix}${first.error}`)
  }

  return { queued, skipped_active, failed }
}

/**
 * 单段或显式严格模式提交视频编辑渲染（已有渲染队列时直接拒绝重复提交）
 */
export async function enqueueRemakeSegmentTakes(
  projectId: number,
  episodeId: number,
  segmentIds: number[],
  opts: EnqueueRemakeOptions = {},
): Promise<Array<{ takeId: number; segmentId: number }>> {
  const uniqueIds = Array.from(new Set(segmentIds.filter(n => Number.isInteger(n) && n > 0)))
  if (!uniqueIds.length) throw new Error('请选择至少一个分段')

  if (uniqueIds.length === 1) {
    const single = await submitSingleTakeAttempt(projectId, episodeId, uniqueIds[0], opts)
    return [single]
  }

  const [projectRow] = await db.select({ settingsJson: schema.remakeProjects.settingsJson })
    .from(schema.remakeProjects)
    .where(eq(schema.remakeProjects.id, projectId))
  const projSettings = parseRemakeSettings(projectRow?.settingsJson)
  const effectiveConcurrency = clampRemakeConcurrency(opts.concurrency ?? projSettings.concurrency)
  const submitOpts: EnqueueRemakeOptions = { ...opts, concurrency: effectiveConcurrency }

  return runWithRemakeConcurrency(uniqueIds, effectiveConcurrency, sid =>
    submitSingleTakeAttempt(projectId, episodeId, sid, submitOpts),
  )
}

/**
 * 一键停止某集全部正在排队或渲染中的复刻抽卡任务（同步从内存并发队列移除尚未提交的排队任务，避免继续向外部发起计费请求）
 */
export async function stopRemakeEpisodeRenders(
  projectId: number,
  episodeId: number,
  reason = '用户手动停止渲染任务',
): Promise<{ stoppedCount: number; takeIds: number[]; sysTaskIds: number[] }> {
  const activeTakes = await db.select().from(schema.remakeTakes)
    .where(
      and(
        eq(schema.remakeTakes.projectId, projectId),
        eq(schema.remakeTakes.episodeId, episodeId),
        inArray(schema.remakeTakes.status, ['queued', 'processing']),
      ),
    )

  const takeIds: number[] = []
  const sysTaskIds: number[] = []
  const ts = now()
  for (const tk of activeTakes) {
    takeIds.push(tk.id)
    await db.update(schema.remakeTakes)
      .set({ status: 'failed', errorMsg: reason, updatedAt: ts })
      .where(eq(schema.remakeTakes.id, tk.id))
    if (tk.sysTaskId) {
      sysTaskIds.push(tk.sysTaskId)
      await cancelSysTask(tk.sysTaskId, reason).catch(() => {})
    }
  }

  await db.update(schema.remakeEpisodes)
    .set({ status: 'ready', updatedAt: ts })
    .where(and(eq(schema.remakeEpisodes.id, episodeId), eq(schema.remakeEpisodes.status, 'rendering')))

  return { stoppedCount: takeIds.length, takeIds, sysTaskIds }
}

/**
 * 服务端重启时自动恢复所有 queued/processing 状态的复刻渲染监听，
 * 收敛未完成入队的陈旧记录，并自动回收因旧版 25 分钟排队计时误标超时但底层 sys_task 已实际完成出片的 Take
 */
export async function resumeInterruptedRemakeTasks(): Promise<void> {
  const rows = await db.select().from(schema.remakeTakes)
    .where(inArray(schema.remakeTakes.status, ['queued', 'processing']))
    .orderBy(desc(schema.remakeTakes.id))
  for (const row of rows) {
    if (row.sysTaskId) {
      void watchRemakeTake(row.id)
    } else {
      await db.update(schema.remakeTakes)
        .set({ status: 'failed', errorMsg: row.errorMsg || '服务重启前任务未完成入队，请重新提交', updatedAt: now() })
        .where(eq(schema.remakeTakes.id, row.id))
    }
  }

  // 自动回收此前被误判「任务等待超时」但中转站已实际完成并落盘的 Take，避免白扣费丢片
  const timedOutRows = await db.select().from(schema.remakeTakes)
    .where(eq(schema.remakeTakes.status, 'failed'))
    .orderBy(desc(schema.remakeTakes.id))
    .limit(50)
  for (const row of timedOutRows) {
    if (!row.sysTaskId || !String(row.errorMsg || '').includes('超时')) continue
    const [sysTask] = await db.select().from(schema.sysTask).where(eq(schema.sysTask.id, row.sysTaskId))
    if (sysTask && sysTask.status === 'completed' && sysTask.localPath && fs.existsSync(toAbsPath(sysTask.localPath))) {
      await finalizeCompletedRemakeTake(row, sysTask, { onlyAdoptIfEmpty: true }).catch(() => {})
    }
  }
}
