/**
 * 同集顺序链式视频生成调度服务（默认开启：Sequential Chained Generation）
 *
 * 核心链路（mode = 'sequential'，默认）：
 *   Shot k 生成完成 → 自动提取 Shot k 视频真实结尾帧 (_tail.jpg → last_frame_image)
 *   → 调用 syncNextShotPromptWithPrevTail 将上一镜结尾帧的姿态/站位/视线/光影衔接写入 Shot k+1 的 video_prompt 上下文
 *   → 按统一优先级组装 Shot k+1 的参考图（@故事板 → @站位骨架 → @上一镜尾帧 → @场景 → @角色 → @道具）并解析 @图片N 与 #角色音色
 *   → 提交 Shot k+1 视频任务并等待落盘，再继续 Shot k+2 …
 *
 * 同时也兼容 mode = 'concurrent' 并发快速赶工模式。
 */
import fs from 'node:fs'
import path from 'node:path'
import { and, asc, desc, eq, isNull } from 'drizzle-orm'
import { db, schema } from '../db/index.js'
import { DATA_ROOT } from '../utils/paths.js'
import { logTaskError, logTaskProgress, logTaskStart, logTaskSuccess } from '../utils/task-logger.js'
import { getDramaStylePrompt } from './style-preset.js'
import { resolveStoryboardVoicesWithAudioClayFallback } from './character-voice-references.js'
import { applyAudioClayVideoGuard } from './clay-audio.js'
import { resolveEpisodeVideoCapability } from './video-model-capabilities.js'
import {
  collectStoryboardAssetContext,
  compileStagingLockDirective,
  ensureStoryboardTailFrame,
  injectStagingLockDirective,
  stripPrevTailContinuityLine,
  syncNextShotPromptWithPrevTail,
} from './storyboard-pipeline.js'
import { generateVideo, isGenerationTaskActive } from './generation.js'

export type VideoChainMode = 'sequential' | 'concurrent'
export type VideoChainPhase = 'idle' | 'extracting_tail' | 'enriching_prompt' | 'reviewing_prompt' | 'generating_video'

export interface NextShotReviewHookContext {
  episodeId: number
  prevStoryboardId: number
  prevShotNumber: number
  prevTailFrameUrl: string | null
  nextStoryboardId: number
  nextShotNumber: number
}

export type NextShotReviewHook = (
  ctx: NextShotReviewHookContext,
) => Promise<{ action: 'continue' | 'pause_for_user' } | void>

const nextShotReviewHooks = new Map<number, NextShotReviewHook>()

/** 为顺序链式制片注册「上一镜成片后 → 下一镜开拍前提示词审查」钩子 */
export function registerEpisodeNextShotHook(episodeId: number, hook: NextShotReviewHook) {
  nextShotReviewHooks.set(episodeId, hook)
}

export function unregisterEpisodeNextShotHook(episodeId: number, hook?: NextShotReviewHook) {
  if (!hook || nextShotReviewHooks.get(episodeId) === hook) {
    nextShotReviewHooks.delete(episodeId)
  }
}

export interface VideoChainItemResult {
  storyboard_id: number
  storyboard_number: number
  task_id?: number
  status: 'pending' | 'running' | 'completed' | 'failed' | 'skipped'
  chained_prev_tail?: boolean
  prev_tail_frame_url?: string | null
  error?: string
}

export interface EpisodeVideoChainStatus {
  episode_id: number
  status: 'idle' | 'running' | 'done' | 'cancelled' | 'error'
  mode: VideoChainMode
  chain_prev_tail: boolean
  total: number
  completed: number
  failed: number
  current_storyboard_id?: number
  current_shot_number?: number
  current_phase: VideoChainPhase
  task_ids: number[]
  items: VideoChainItemResult[]
  errors: Array<{ storyboard_id: number; storyboard_number: number; error: string }>
  started_at?: string
  finished_at?: string
  paused_for_review?: boolean
}

const activeChains = new Map<number, EpisodeVideoChainStatus>()
const cancelFlags = new Set<number>()

function sleep(ms: number) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/**
 * 按全栈统一参考图顺序组装单镜视频提交载荷（与前端 boundRefSlots / resolveVideoPromptRefs 100% 一致）：
 * 1. @故事板 / @Storyboard (composed_image)
 * 2. @站位骨架 / @Blocking (blocking_image)
 * 3. @上一镜尾帧 / @PrevTail (紧邻上一镜视频结尾帧 last_frame_image，当 chainPrevTail !== false)
 * 4. @场景location (scene.image_url)
 * 5. @角色name (character effective_image_url，含造型卡)
 * 6. @道具name (prop.image_url)
 */
export async function assembleStoryboardVideoPayload(
  storyboardId: number,
  opts: {
    model?: string | null
    configId?: number | null
    chainPrevTail?: boolean
    rawPromptOverride?: string | null
    includeStylePrefix?: boolean
  } = {},
): Promise<{
  dramaId: number
  episodeId: number
  storyboardId: number
  storyboardNumber: number
  prompt: string
  referenceImageUrls: string[]
  referenceVideoUrls: string[]
  referenceAudioUrls: string[]
  duration: number
  aspectRatio: string
  resolution: string
  configId?: number
  model?: string
  prevTailFrameUrl: string | null
  refIndexMap: Record<string, number>
}> {
  const ctx = await collectStoryboardAssetContext(storyboardId)
  const effectiveConfigId = opts.configId ?? ctx.episode.videoConfigId ?? undefined
  const videoCap = await resolveEpisodeVideoCapability(ctx.episode.id, {
    videoModel: opts.model,
    videoConfigId: effectiveConfigId,
  })
  const maxRefs = videoCap.maxReferenceImages || 9
  const chainPrevTail = opts.chainPrevTail !== false

  const referenceImageUrls: string[] = []
  const refIndexMap: Record<string, number> = {}
  const pushRef = (url: string | null | undefined, aliases: string[]) => {
    const clean = String(url || '').trim()
    if (!clean || referenceImageUrls.length >= maxRefs) return
    let idx = referenceImageUrls.indexOf(clean)
    if (idx === -1) {
      referenceImageUrls.push(clean)
      idx = referenceImageUrls.length - 1
    }
    for (const alias of aliases) {
      const a = String(alias || '').trim()
      if (a && !(a in refIndexMap)) refIndexMap[a] = idx + 1
    }
  }

  if (ctx.storyboard.composedImage) {
    pushRef(ctx.storyboard.composedImage, ['故事板', 'Storyboard'])
  }
  if (ctx.storyboard.blockingImage) {
    pushRef(ctx.storyboard.blockingImage, ['站位骨架', '白模站位图', '白模站位', 'Blocking', 'ClayBlocking'])
  }
  const referenceVideoUrls: string[] = []
  const clayVideoUrl = String(ctx.storyboard.clayVideoUrl || '').trim()
  if (clayVideoUrl) {
    referenceVideoUrls.push(clayVideoUrl)
  }

  const prevTailAllowed = chainPrevTail && !clayVideoUrl && ctx.prevTailGate.allowed
  const prevTailFrameUrl = prevTailAllowed ? ctx.prevTailFrameUrl : null
  if (prevTailFrameUrl) {
    pushRef(prevTailFrameUrl, ['上一镜尾帧', 'PrevTail'])
  }
  for (const ref of ctx.readyRefs) {
    pushRef(ref.imageUrl, [ref.name])
  }

  let prompt = String(opts.rawPromptOverride ?? ctx.storyboard.videoPrompt ?? ctx.storyboard.description ?? '').trim()
  if (!prevTailFrameUrl) {
    prompt = stripPrevTailContinuityLine(prompt)
  }
  // 当绑定了 3D 白模参考视频（referenceVideoUrls）时，由白模视频本身锁定动态 3D 走位与切镜，不注入静态 2D 站位锁避免冲突
  if (ctx.hasExplicitStaging && prompt && referenceVideoUrls.length === 0) {
    const stagingDirective = compileStagingLockDirective(ctx.stagingPlan, {
      sceneName: ctx.scene?.location,
      isZh: true,
      boundCharacterIds: ctx.refs.filter(r => r.kind === 'character').map(r => r.id),
    })
    if (stagingDirective) {
      prompt = injectStagingLockDirective(prompt, stagingDirective)
    }
  }
  const names = Object.keys(refIndexMap).sort((a, b) => b.length - a.length)
  for (const name of names) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const re = new RegExp(`@(?!图片\\d+)${escaped}`, 'g')
    prompt = prompt.replace(re, `@图片${refIndexMap[name]}（${name}）`)
  }
  prompt = prompt.replace(/@(?:Image|图)(\d+)/gi, '@图片$1')
  let hasAudioClay = false
  if (referenceVideoUrls.length > 0) {
    prompt = prompt.replace(/(?:参考\s*)?(?:@(?:白模预演|白模参考|视频1)|@(?:ClayRender|Video1)\b)/gi, '参考视频1')
    if (prompt && !/参考视频\s*1|视频\s*1|Video\s*1|白模/i.test(prompt)) {
      prompt = `${prompt}\n参考视频1这个白模视频的主体动作、运动轨迹、运镜、切镜、空间关系等时序信息。`
    }
    const guard = await applyAudioClayVideoGuard(prompt, referenceVideoUrls)
    prompt = guard.prompt
    hasAudioClay = guard.hasAudioClay
  }

  const maxAudioCount = /happywan|wan3/i.test(String(opts.model || videoCap.model || '')) ? 6 : 3
  const voices = await resolveStoryboardVoicesWithAudioClayFallback(prompt, storyboardId, [], {
    hasAudioClay,
    maxAudioCount,
  })
  prompt = voices.prompt

  if (opts.includeStylePrefix !== false && prompt) {
    const stylePrompt = await getDramaStylePrompt(ctx.drama.id)
    if (stylePrompt && !prompt.startsWith(stylePrompt.slice(0, 32))) {
      prompt = `${stylePrompt}，\n${prompt}`
    }
  }

  return {
    dramaId: ctx.drama.id,
    episodeId: ctx.episode.id,
    storyboardId: ctx.storyboard.id,
    storyboardNumber: ctx.storyboard.storyboardNumber,
    prompt,
    referenceImageUrls,
    referenceVideoUrls,
    referenceAudioUrls: voices.audioUrls,
    duration: Number(ctx.storyboard.duration) || 5,
    aspectRatio: ctx.aspectRatio || '9:16',
    resolution: ctx.episode.resolution || '720p',
    configId: effectiveConfigId,
    model: opts.model || undefined,
    prevTailFrameUrl,
    refIndexMap,
  }
}

interface PersistedVideoChainEntry {
  episodeId: number
  mode: VideoChainMode
  chainPrevTail: boolean
  model?: string | null
  configId?: number | null
  visionModel?: string | null
  visionConfigId?: number | null
  startedAt: string
}

function activeChainsFilePath(): string {
  return path.join(DATA_ROOT, '.active-video-chains.json')
}

function readPersistedVideoChains(): Record<string, PersistedVideoChainEntry> {
  try {
    const file = activeChainsFilePath()
    if (!fs.existsSync(file)) return {}
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8'))
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function writePersistedVideoChains(map: Record<string, PersistedVideoChainEntry>) {
  try {
    const file = activeChainsFilePath()
    fs.mkdirSync(path.dirname(file), { recursive: true })
    if (Object.keys(map).length === 0) {
      if (fs.existsSync(file)) fs.unlinkSync(file)
      return
    }
    fs.writeFileSync(file, JSON.stringify(map, null, 2), 'utf-8')
  } catch { /* ignore persistence errors */ }
}

function saveActiveChainSnapshot(entry: PersistedVideoChainEntry) {
  const map = readPersistedVideoChains()
  map[String(entry.episodeId)] = entry
  writePersistedVideoChains(map)
}

function removeActiveChainSnapshot(episodeId: number) {
  const map = readPersistedVideoChains()
  if (String(episodeId) in map) {
    delete map[String(episodeId)]
    writePersistedVideoChains(map)
  }
}

async function findLatestStoryboardVideoTask(storyboardId: number) {
  const [row] = await db.select({
    id: schema.sysTask.id,
    status: schema.sysTask.status,
    stage: schema.sysTask.stage,
    errorMsg: schema.sysTask.errorMsg,
  })
    .from(schema.sysTask)
    .where(and(eq(schema.sysTask.type, 'video'), eq(schema.sysTask.storyboardId, storyboardId)))
    .orderBy(desc(schema.sysTask.id))
    .limit(1)
  return row ?? null
}

/**
 * 等待单个视频任务到达终态（completed / failed / cancelled）。
 * 不设硬编码墙钟超时（避免电脑休眠唤醒或排队稍久时抢跑下一镜）；
 * 仅在任务状态为 processing 且连续多次不在活跃轮询/队列中（孤儿任务）时安全退出。
 */
export async function waitForSysTaskTerminal(
  taskId: number,
  opts: { shouldCancel?: () => boolean } = {},
): Promise<{
  status: 'completed' | 'failed' | 'cancelled'
  error?: string
}> {
  let inactiveStreak = 0
  while (true) {
    if (opts.shouldCancel?.()) {
      return { status: 'cancelled', error: '链式任务已手动取消' }
    }
    const [row] = await db.select({
      status: schema.sysTask.status,
      errorMsg: schema.sysTask.errorMsg,
    }).from(schema.sysTask).where(eq(schema.sysTask.id, taskId))
    if (!row) return { status: 'failed', error: '任务记录丢失' }
    if (row.status === 'completed') return { status: 'completed' }
    if (row.status === 'failed') return { status: 'failed', error: row.errorMsg || '视频生成失败' }
    if (isGenerationTaskActive(taskId)) {
      inactiveStreak = 0
    } else {
      inactiveStreak++
      if (inactiveStreak >= 4) {
        return {
          status: 'failed',
          error: row.errorMsg || '后台生成任务未在运行队列中（可能已中断），请恢复或重试',
        }
      }
    }
    await sleep(3000)
  }
}

export async function startEpisodeVideoChain(
  episodeId: number,
  opts: {
    mode?: VideoChainMode
    chainPrevTail?: boolean
    storyboardIds?: number[]
    model?: string | null
    configId?: number | null
    visionModel?: string | null
    visionConfigId?: number | null
    forceNew?: boolean
  } = {},
): Promise<{ started: boolean; already_running?: boolean; status: EpisodeVideoChainStatus }> {
  const existing = activeChains.get(episodeId)
  if (existing && existing.status === 'running') {
    return { started: false, already_running: true, status: existing }
  }

  const mode: VideoChainMode = opts.mode === 'concurrent' ? 'concurrent' : 'sequential'
  const chainPrevTail = opts.chainPrevTail !== false

  const allSbs = await db.select().from(schema.storyboards)
    .where(and(eq(schema.storyboards.episodeId, episodeId), isNull(schema.storyboards.deletedAt)))
    .orderBy(asc(schema.storyboards.storyboardNumber), asc(schema.storyboards.id))

  const reqIds = Array.isArray(opts.storyboardIds) && opts.storyboardIds.length
    ? new Set(opts.storyboardIds.map(Number).filter(n => Number.isInteger(n) && n > 0))
    : null

  const targets = allSbs.filter(sb => {
    if (reqIds) return reqIds.has(sb.id)
    return opts.forceNew === true || !String(sb.videoUrl || '').trim()
  })

  const state: EpisodeVideoChainStatus = {
    episode_id: episodeId,
    status: targets.length ? 'running' : 'done',
    mode,
    chain_prev_tail: chainPrevTail,
    total: targets.length,
    completed: 0,
    failed: 0,
    current_phase: 'idle',
    task_ids: [],
    items: targets.map(sb => ({
      storyboard_id: sb.id,
      storyboard_number: sb.storyboardNumber,
      status: 'pending',
    })),
    errors: [],
    started_at: new Date().toISOString(),
    ...(!targets.length ? { finished_at: new Date().toISOString() } : {}),
  }

  activeChains.set(episodeId, state)
  cancelFlags.delete(episodeId)

  if (!targets.length) {
    return { started: false, status: state }
  }

  saveActiveChainSnapshot({
    episodeId,
    mode,
    chainPrevTail,
    model: opts.model ?? null,
    configId: opts.configId ?? null,
    visionModel: opts.visionModel ?? null,
    visionConfigId: opts.visionConfigId ?? null,
    startedAt: state.started_at!,
  })

  logTaskStart('VideoChain', mode, {
    episodeId,
    total: targets.length,
    chainPrevTail,
    shots: targets.map(t => t.storyboardNumber).join(','),
  })

  const shouldCancel = () => cancelFlags.has(episodeId)
  let pausedForReview = false

  const runSingleShot = async (item: VideoChainItemResult, waitUntilDone: boolean) => {
    if (shouldCancel() || pausedForReview) {
      item.status = 'skipped'
      return
    }
    item.status = 'running'
    state.current_storyboard_id = item.storyboard_id
    state.current_shot_number = item.storyboard_number

    try {
      // 0. 若本镜已有在途 processing 视频任务（如服务重启恢复后的任务），直接接管等待而不重复提交
      const latestSelfTask = await findLatestStoryboardVideoTask(item.storyboard_id)
      if (latestSelfTask?.status === 'processing' && isGenerationTaskActive(latestSelfTask.id)) {
        item.task_id = latestSelfTask.id
        if (!state.task_ids.includes(latestSelfTask.id)) state.task_ids.push(latestSelfTask.id)
        state.current_phase = 'generating_video'
        logTaskProgress('VideoChain', 'shot-adopted-inflight', {
          episodeId,
          storyboardId: item.storyboard_id,
          shotNumber: item.storyboard_number,
          taskId: latestSelfTask.id,
        })
        if (waitUntilDone) {
          const res = await waitForSysTaskTerminal(latestSelfTask.id, { shouldCancel })
          if (res.status === 'completed') {
            item.status = 'completed'
            state.completed++
            await ensureStoryboardTailFrame(item.storyboard_id).catch(() => null)
          } else if (res.status === 'cancelled') {
            item.status = 'skipped'
          } else {
            item.status = 'failed'
            item.error = res.error || '生成失败'
            state.failed++
            state.errors.push({
              storyboard_id: item.storyboard_id,
              storyboard_number: item.storyboard_number,
              error: item.error,
            })
          }
        }
        return
      }

      // 0b. 非强制重抽时，若等待期间本镜视频已落盘，直接标完成并确保尾帧就绪
      if (opts.forceNew !== true) {
        const [freshSb] = await db.select({ videoUrl: schema.storyboards.videoUrl })
          .from(schema.storyboards)
          .where(eq(schema.storyboards.id, item.storyboard_id))
        if (String(freshSb?.videoUrl || '').trim()) {
          item.status = 'completed'
          state.completed++
          await ensureStoryboardTailFrame(item.storyboard_id).catch(() => null)
          return
        }
      }

      // 1. 若开启尾帧衔接且存在上一镜，先确保上一镜无在途任务，再提取尾帧并写入本镜 video_prompt
      if (chainPrevTail) {
        state.current_phase = 'extracting_tail'
        let preCtx = await collectStoryboardAssetContext(item.storyboard_id)
        if (preCtx.prevStoryboard) {
          const latestPrevTask = await findLatestStoryboardVideoTask(preCtx.prevStoryboard.id)
          if (latestPrevTask?.status === 'processing') {
            logTaskProgress('VideoChain', 'wait-prev-shot-inflight', {
              episodeId,
              storyboardId: item.storyboard_id,
              prevStoryboardId: preCtx.prevStoryboard.id,
              prevTaskId: latestPrevTask.id,
            })
            await waitForSysTaskTerminal(latestPrevTask.id, { shouldCancel })
            if (shouldCancel()) {
              item.status = 'skipped'
              return
            }
            preCtx = await collectStoryboardAssetContext(item.storyboard_id)
          }
        }
        if (preCtx.prevStoryboard && (preCtx.prevStoryboard.videoUrl || preCtx.prevStoryboard.composedVideoUrl || preCtx.prevStoryboard.lastFrameImage)) {
          await ensureStoryboardTailFrame(preCtx.prevStoryboard.id)
          state.current_phase = 'enriching_prompt'
          const synced = await syncNextShotPromptWithPrevTail(item.storyboard_id, {
            visionModel: opts.visionModel,
            visionConfigId: opts.visionConfigId,
          })
          item.chained_prev_tail = Boolean(synced.prev_tail_frame_url)
          item.prev_tail_frame_url = synced.prev_tail_frame_url

          // 顺序链式模式下，上一镜视频完成后触发全局助手的上下文提示词审查/修复钩子（共创模式可暂停提醒用户）
          if (mode === 'sequential') {
            const reviewHook = nextShotReviewHooks.get(episodeId)
            if (reviewHook) {
              state.current_phase = 'reviewing_prompt'
              const freshAfterSync = await collectStoryboardAssetContext(item.storyboard_id)
              const decision = await reviewHook({
                episodeId,
                prevStoryboardId: preCtx.prevStoryboard.id,
                prevShotNumber: preCtx.prevStoryboard.storyboardNumber,
                prevTailFrameUrl: synced.prev_tail_frame_url ?? freshAfterSync.prevTailFrameUrl ?? null,
                nextStoryboardId: item.storyboard_id,
                nextShotNumber: item.storyboard_number,
              })
              if (decision?.action === 'pause_for_user') {
                pausedForReview = true
                state.paused_for_review = true
                item.status = 'skipped'
                logTaskProgress('VideoChain', 'paused-for-prompt-review', {
                  episodeId,
                  prevShotNumber: preCtx.prevStoryboard.storyboardNumber,
                  nextShotNumber: item.storyboard_number,
                })
                return
              }
            }
          }
        }
      }

      if (shouldCancel() || pausedForReview) {
        item.status = 'skipped'
        return
      }

      // 2. 组装含 @故事板 / @站位骨架 / @上一镜尾帧 / 绑定资产的提交载荷并提交视频任务
      state.current_phase = 'generating_video'
      const payload = await assembleStoryboardVideoPayload(item.storyboard_id, {
        model: opts.model,
        configId: opts.configId,
        chainPrevTail,
        includeStylePrefix: true,
      })

      const taskId = await generateVideo({
        storyboardId: payload.storyboardId,
        dramaId: payload.dramaId,
        prompt: payload.prompt,
        model: payload.model,
        referenceMode: 'reference',
        referenceImageUrls: payload.referenceImageUrls,
        referenceVideoUrls: payload.referenceVideoUrls.length ? payload.referenceVideoUrls : undefined,
        referenceAudioUrls: payload.referenceAudioUrls,
        generateAudio: true,
        duration: payload.duration,
        aspectRatio: payload.aspectRatio,
        resolution: payload.resolution,
        configId: payload.configId,
        forceNew: true,
      })

      item.task_id = taskId
      state.task_ids.push(taskId)
      logTaskProgress('VideoChain', 'shot-submitted', {
        episodeId,
        storyboardId: item.storyboard_id,
        shotNumber: item.storyboard_number,
        taskId,
        chainedPrevTail: Boolean(payload.prevTailFrameUrl),
      })

      if (waitUntilDone) {
        const res = await waitForSysTaskTerminal(taskId, { shouldCancel })
        if (res.status === 'completed') {
          item.status = 'completed'
          state.completed++
          // 确保当前镜视频结尾帧已落盘，立即可供下一镜衔接
          await ensureStoryboardTailFrame(item.storyboard_id).catch(() => null)
        } else if (res.status === 'cancelled') {
          item.status = 'skipped'
        } else {
          item.status = 'failed'
          item.error = res.error || '生成失败'
          state.failed++
          state.errors.push({
            storyboard_id: item.storyboard_id,
            storyboard_number: item.storyboard_number,
            error: item.error,
          })
        }
      }
    } catch (err: any) {
      item.status = 'failed'
      item.error = err?.message || '提交视频生成失败'
      state.failed++
      state.errors.push({
        storyboard_id: item.storyboard_id,
        storyboard_number: item.storyboard_number,
        error: item.error!,
      })
      logTaskError('VideoChain', 'shot-failed', {
        episodeId,
        storyboardId: item.storyboard_id,
        error: item.error,
      })
    }
  }

  void (async () => {
    try {
      if (mode === 'sequential') {
        for (const item of state.items) {
          if (shouldCancel() || pausedForReview) {
            item.status = 'skipped'
            continue
          }
          await runSingleShot(item, true)
        }
      } else {
        // 并发模式：全部并行提交，然后并发等待落盘
        await Promise.all(state.items.map(item => runSingleShot(item, false)))
        await Promise.all(state.items.map(async (item) => {
          if (!item.task_id || item.status === 'failed' || item.status === 'skipped' || item.status === 'completed') return
          const res = await waitForSysTaskTerminal(item.task_id, { shouldCancel })
          if (res.status === 'completed') {
            item.status = 'completed'
            state.completed++
          } else if (res.status === 'cancelled') {
            item.status = 'skipped'
          } else {
            item.status = 'failed'
            item.error = res.error || '生成失败'
            state.failed++
            state.errors.push({
              storyboard_id: item.storyboard_id,
              storyboard_number: item.storyboard_number,
              error: item.error,
            })
          }
        }))
      }
      state.status = shouldCancel() ? 'cancelled' : 'done'
    } catch (err: any) {
      state.status = 'error'
      state.errors.push({ storyboard_id: 0, storyboard_number: 0, error: err?.message || '链式任务异常' })
    } finally {
      state.current_phase = 'idle'
      state.current_storyboard_id = undefined
      state.current_shot_number = undefined
      state.finished_at = new Date().toISOString()
      cancelFlags.delete(episodeId)
      removeActiveChainSnapshot(episodeId)
      logTaskSuccess('VideoChain', 'finished', {
        episodeId,
        mode,
        status: state.status,
        completed: state.completed,
        failed: state.failed,
      })
    }
  })()

  return { started: true, status: state }
}

export function getEpisodeVideoChainStatus(episodeId: number): EpisodeVideoChainStatus {
  return activeChains.get(episodeId) || {
    episode_id: episodeId,
    status: 'idle',
    mode: 'sequential',
    chain_prev_tail: true,
    total: 0,
    completed: 0,
    failed: 0,
    current_phase: 'idle',
    task_ids: [],
    items: [],
    errors: [],
  }
}

export function cancelEpisodeVideoChain(episodeId: number): { cancelled: boolean; status: EpisodeVideoChainStatus } {
  removeActiveChainSnapshot(episodeId)
  const existing = activeChains.get(episodeId)
  if (!existing || existing.status !== 'running') {
    return { cancelled: false, status: getEpisodeVideoChainStatus(episodeId) }
  }
  cancelFlags.add(episodeId)
  return { cancelled: true, status: existing }
}

/** 进程启动时自动接续被重启打断的串行视频链（搭配 resumeInterruptedTasks 接管在途任务，不重复扣费） */
export async function resumeInterruptedVideoChains() {
  const persisted = readPersistedVideoChains()
  const entries = Object.values(persisted)
  if (!entries.length) return

  for (const entry of entries) {
    try {
      const sbs = await db.select({
        id: schema.storyboards.id,
        videoUrl: schema.storyboards.videoUrl,
      }).from(schema.storyboards)
        .where(and(eq(schema.storyboards.episodeId, entry.episodeId), isNull(schema.storyboards.deletedAt)))
      const hasMissing = sbs.some(sb => !String(sb.videoUrl || '').trim())
      if (!hasMissing) {
        removeActiveChainSnapshot(entry.episodeId)
        continue
      }
      logTaskProgress('VideoChain', 'resume-after-restart', {
        episodeId: entry.episodeId,
        mode: entry.mode,
        chainPrevTail: entry.chainPrevTail,
      })
      await startEpisodeVideoChain(entry.episodeId, {
        mode: entry.mode,
        chainPrevTail: entry.chainPrevTail,
        model: entry.model,
        configId: entry.configId,
        visionModel: entry.visionModel,
        visionConfigId: entry.visionConfigId,
        forceNew: false,
      })
    } catch (err: any) {
      logTaskError('VideoChain', 'resume-failed', {
        episodeId: entry.episodeId,
        error: err?.message || String(err),
      })
    }
  }
}
