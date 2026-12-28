/**
 * 替换工作室分段规划与时长对齐纯函数服务
 *
 * 支持两种模式：
 * 1. per_shot（逐镜精细切分）：一镜一段；不足 2.0s 的碎镜并入相邻段；超过 maxSec 的长镜均分
 * 2. merged（同场景智能合并，推荐 ~15s）：
 *    - 保留全部内部切镜点作为 subShots
 *    - 同一场景内的连续短镜头贪心合并到不超过 maxSegmentSec（如 15s，可调 4~45s）
 *    - 遇到 hardBreakCutsSec（视觉大场景切换点）强制断开不跨场景合并
 *    - 确保每段严格满足 HappyWan [2.0s, 45.0s] 区间
 */
import type { DurationFixDecision, ReplaceSegmentMode, ReplaceSubShot } from './types.js'

export const MIN_HAPPYWAN_CLIP_SEC = 2.0
export const HARD_MAX_HAPPYWAN_CLIP_SEC = 45.0
export const DEFAULT_MAX_SEGMENT_SEC = 15.0

export interface PlannedSegment {
  startSec: number
  endSec: number
  /** 段内相对子镜头列表（0 ~ endSec - startSec） */
  subShots: ReplaceSubShot[]
}

export interface BlackTransitionHint {
  startSec: number
  endSec: number
  durationSec: number
}

export interface PlanSegmentsOptions {
  mode?: ReplaceSegmentMode
  /** 视觉检测出的跨场景硬断点（秒），merged 模式下绝不跨越这些点合并 */
  hardBreakCutsSec?: number[]
  /** FFmpeg blackdetect 检出的黑场/淡黑转场区间，自动将场景边界吸附到淡黑结束后 */
  blackTransitions?: BlackTransitionHint[]
  /** 对白发声区间（秒），merged 模式下优先选择不横切正在说话句子的切镜点 */
  speechSpans?: Array<{ startSec: number; endSec: number }>
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000
}

/**
 * 将原始切镜点与硬场景断点按黑场转场吸附：
 * - 任何落在黑场淡出区间 [bt.startSec - 0.65, bt.endSec + 0.04] 内的提前切点，统一移除并吸附到 bt.endSec + 0.04；
 * - 黑场结束后自动注入一条强制硬场景断点，彻底杜绝上一场景人物/背景漏穿到下一段！
 */
export function snapCutsToBlackTransitions(
  rawCutsSec: number[],
  rawHardBreaksSec: number[],
  blackTransitions: BlackTransitionHint[],
  totalDurationSec: number,
): { cuts: number[]; hardBreaks: number[] } {
  const validBts = (blackTransitions || [])
    .filter(bt => Number.isFinite(bt.startSec) && Number.isFinite(bt.endSec) && bt.endSec > 0.4 && bt.endSec < totalDurationSec - 0.4)
  if (!validBts.length) {
    return { cuts: rawCutsSec, hardBreaks: rawHardBreaksSec }
  }
  const inFadeZone = (t: number) =>
    validBts.some(bt => t >= bt.startSec - 0.65 && t <= bt.endSec + 0.04)
  const inHardBreakFadeShadow = (t: number) =>
    validBts.some(bt => t >= bt.startSec - 1.6 && t <= bt.endSec + 0.04)

  const snappedCuts = new Set<number>()
  for (const t of rawCutsSec || []) {
    if (!inFadeZone(t)) snappedCuts.add(round3(t))
  }
  const snappedHard = new Set<number>()
  for (const t of rawHardBreaksSec || []) {
    if (!inHardBreakFadeShadow(t)) snappedHard.add(round3(t))
  }
  for (const bt of validBts) {
    const cleanCut = round3(Math.min(totalDurationSec - 0.1, bt.endSec + 0.04))
    snappedCuts.add(cleanCut)
    snappedHard.add(cleanCut)
  }
  return {
    cuts: Array.from(snappedCuts).sort((a, b) => a - b),
    hardBreaks: Array.from(snappedHard).sort((a, b) => a - b),
  }
}

/**
 * 根据原片所有真实切镜点，为指定区间 [segStartSec, segEndSec] 计算段内相对 subShots
 */
export function deriveSubShotsFromCuts(
  segStartSec: number,
  segEndSec: number,
  allCutsSec: number[],
): ReplaceSubShot[] {
  const start = round3(segStartSec)
  const end = round3(segEndSec)
  const len = round3(Math.max(0.1, end - start))
  const interior = Array.from(
    new Set(
      (allCutsSec || [])
        .map(t => round3(Number(t) - start))
        .filter(t => Number.isFinite(t) && t > 0.25 && t < len - 0.25),
    ),
  ).sort((a, b) => a - b)

  const bounds = [0, ...interior, len]
  const out: ReplaceSubShot[] = []
  for (let i = 0; i < bounds.length - 1; i++) {
    out.push({ startSec: bounds[i], endSec: bounds[i + 1] })
  }
  return out.length ? out : [{ startSec: 0, endSec: len }]
}

function splitOversizedIntervals(
  list: Array<{ startSec: number; endSec: number }>,
  cap: number,
): Array<{ startSec: number; endSec: number }> {
  const out: Array<{ startSec: number; endSec: number }> = []
  for (const seg of list) {
    const len = seg.endSec - seg.startSec
    if (len <= cap + 0.001) {
      out.push(seg)
      continue
    }
    const parts = Math.max(2, Math.ceil(len / cap))
    const step = len / parts
    for (let p = 0; p < parts; p++) {
      const s = p === 0 ? seg.startSec : round3(seg.startSec + step * p)
      const e = p === parts - 1 ? seg.endSec : round3(seg.startSec + step * (p + 1))
      out.push({ startSec: s, endSec: e })
    }
  }
  return out
}

function mergeTinyIntervals(
  intervals: Array<{ startSec: number; endSec: number }>,
  minLen: number,
  maxSec: number,
  hardBreaks: number[] = [],
  blackBreaks: number[] = [],
): Array<{ startSec: number; endSec: number }> {
  const isHard = (t: number) => hardBreaks.some(hb => Math.abs(hb - t) <= 0.08)
  const isBlack = (t: number) => blackBreaks.some(bb => Math.abs(bb - t) <= 0.08)
  const list = intervals.map(i => ({ ...i }))
  let guard = 0
  while (list.length > 1 && guard < 1000) {
    guard += 1
    const shortIdx = list.findIndex(seg => seg.endSec - seg.startSec < minLen - 0.001)
    if (shortIdx === -1) break

    const cur = list[shortIdx]
    const curLen = cur.endSec - cur.startSec
    const left = shortIdx > 0 ? list[shortIdx - 1] : null
    const right = shortIdx < list.length - 1 ? list[shortIdx + 1] : null
    const leftLen = left ? left.endSec - left.startSec : Infinity
    const rightLen = right ? right.endSec - right.startSec : Infinity

    const leftCrossesBlack = Boolean(left && isBlack(cur.startSec))
    const rightCrossesBlack = Boolean(right && isBlack(cur.endSec))
    const leftCrossesHard = Boolean(left && isHard(cur.startSec))
    const rightCrossesHard = Boolean(right && isHard(cur.endSec))

    let mergeLeft = false
    if (left && right) {
      // 最高优先级：严禁跨越黑场转场边界合并（防止上一场尾帧与下一场开场混进同一段）
      if (!leftCrossesBlack && rightCrossesBlack) mergeLeft = true
      else if (leftCrossesBlack && !rightCrossesBlack) mergeLeft = false
      else if (!leftCrossesHard && rightCrossesHard) mergeLeft = true
      else if (leftCrossesHard && !rightCrossesHard) mergeLeft = false
      else {
        const leftFits = leftLen + curLen <= maxSec + 0.001
        const rightFits = rightLen + curLen <= maxSec + 0.001
        if (leftFits && !rightFits) mergeLeft = true
        else if (!leftFits && rightFits) mergeLeft = false
        else mergeLeft = leftLen <= rightLen
      }
    } else {
      mergeLeft = Boolean(left)
    }

    if (mergeLeft && left) {
      list[shortIdx - 1] = { startSec: left.startSec, endSec: cur.endSec }
      list.splice(shortIdx, 1)
    } else if (right) {
      list[shortIdx] = { startSec: cur.startSec, endSec: right.endSec }
      list.splice(shortIdx + 1, 1)
    }
  }
  return list
}

function normalizeClosedIntervals(
  intervals: Array<{ startSec: number; endSec: number }>,
  total: number,
  allCuts: number[],
): PlannedSegment[] {
  const out: PlannedSegment[] = []
  for (let i = 0; i < intervals.length; i++) {
    const startSec = i === 0 ? 0 : out[i - 1].endSec
    const endSec = i === intervals.length - 1 ? total : round3(intervals[i].endSec)
    out.push({
      startSec,
      endSec,
      subShots: deriveSubShotsFromCuts(startSec, endSec, allCuts),
    })
  }
  return out
}

/**
 * 按真实切镜时间点规划处理段（支持 per_shot 逐镜模式 与 merged 同场景合并模式）
 */
export function planSegments(
  cutTimesSec: number[],
  totalDurationSec: number,
  maxSegmentSec = DEFAULT_MAX_SEGMENT_SEC,
  opts: PlanSegmentsOptions = {},
): PlannedSegment[] {
  const total = round3(Number(totalDurationSec))
  if (!Number.isFinite(total) || total < MIN_HAPPYWAN_CLIP_SEC) {
    throw new Error(`原片总时长不得低于 ${MIN_HAPPYWAN_CLIP_SEC} 秒（HappyWan 视频编辑最低时长要求），当前仅 ${Number.isFinite(total) ? total.toFixed(2) : 0} 秒`)
  }

  const maxSec = Math.min(HARD_MAX_HAPPYWAN_CLIP_SEC, Math.max(4, Number(maxSegmentSec) || DEFAULT_MAX_SEGMENT_SEC))
  const mode: ReplaceSegmentMode = opts.mode === 'merged' ? 'merged' : 'per_shot'

  const rawCleanCuts = Array.from(
    new Set(
      (cutTimesSec || [])
        .map(v => round3(Number(v)))
        .filter(v => Number.isFinite(v) && v > 0.05 && v < total - 0.05),
    ),
  ).sort((a, b) => a - b)

  const snapped = snapCutsToBlackTransitions(
    rawCleanCuts,
    (opts.hardBreakCutsSec || []).map(v => round3(Number(v))).filter(v => Number.isFinite(v)),
    opts.blackTransitions || [],
    total,
  )
  const cleanCuts = snapped.cuts
  const hardBreaks = snapped.hardBreaks
  const blackBreaks = (opts.blackTransitions || [])
    .filter(bt => Number.isFinite(bt.endSec) && bt.endSec > 0.4 && bt.endSec < total - 0.4)
    .map(bt => round3(Math.min(total - 0.1, bt.endSec + 0.04)))

  const boundaries = [0, ...cleanCuts, total]
  let atomic: Array<{ startSec: number; endSec: number }> = []
  for (let i = 0; i < boundaries.length - 1; i++) {
    const s = boundaries[i]
    const e = boundaries[i + 1]
    if (e - s > 0.001) atomic.push({ startSec: s, endSec: e })
  }
  if (!atomic.length) atomic = [{ startSec: 0, endSec: total }]

  // 超过 maxSec 的单个长镜头先均分
  atomic = splitOversizedIntervals(atomic, maxSec)

  if (mode === 'per_shot') {
    let intervals = mergeTinyIntervals(atomic, MIN_HAPPYWAN_CLIP_SEC, maxSec, hardBreaks, blackBreaks)
    intervals = splitOversizedIntervals(intervals, HARD_MAX_HAPPYWAN_CLIP_SEC)
    return normalizeClosedIntervals(intervals, total, cleanCuts)
  }

  // ─── merged 模式：同场景内连续镜头贪心合并到 <= maxSec，跨硬场景断点（含黑场转场）必拆 ───
  const isHardBreak = (t: number) => hardBreaks.some(hb => Math.abs(hb - t) <= 0.06)

  // 先按硬场景断点切分成若干「同场景块」
  const sceneBlocks: Array<Array<{ startSec: number; endSec: number }>> = []
  let currentBlock: Array<{ startSec: number; endSec: number }> = []
  for (const shot of atomic) {
    if (currentBlock.length > 0 && isHardBreak(shot.startSec)) {
      sceneBlocks.push(currentBlock)
      currentBlock = [shot]
    } else {
      currentBlock.push(shot)
    }
  }
  if (currentBlock.length) sceneBlocks.push(currentBlock)

  // 每个同场景块内贪心打包到 <= maxSec；若提供了 speechSpans，优先在 [4.0s, maxSec] 内挑不劈断对白发声的切镜点
  const speechSpans = (opts.speechSpans || [])
    .filter(sp => Number.isFinite(sp.startSec) && Number.isFinite(sp.endSec) && sp.endSec > sp.startSec + 0.4)
  const cutsInsideSpeech = (cutTime: number): boolean =>
    speechSpans.some(sp => cutTime > sp.startSec + 0.3 && cutTime < sp.endSec - 0.3)

  const packed: Array<{ startSec: number; endSec: number }> = []
  for (const block of sceneBlocks) {
    let idx = 0
    while (idx < block.length) {
      const curStart = block[idx].startSec
      // 找出不超过 maxSec 的最远可打包镜头下标 lastFit
      let lastFit = idx
      while (lastFit + 1 < block.length && block[lastFit + 1].endSec - curStart <= maxSec + 0.001) {
        lastFit += 1
      }
      // 若尚未到达本 sceneBlock 末尾，且 lastFit 切点恰好劈在某条对白中间，尝试在 >= 4.0s 的候选中回退到最近的「不切对白」切镜点
      let chosenEndIdx = lastFit
      if (lastFit < block.length - 1 && speechSpans.length && cutsInsideSpeech(block[lastFit].endSec)) {
        for (let cand = lastFit - 1; cand >= idx; cand--) {
          const candDur = block[cand].endSec - curStart
          if (candDur < Math.max(MIN_HAPPYWAN_CLIP_SEC + 1.5, 4.0)) break
          if (!cutsInsideSpeech(block[cand].endSec)) {
            chosenEndIdx = cand
            break
          }
        }
      }
      packed.push({ startSec: curStart, endSec: block[chosenEndIdx].endSec })
      idx = chosenEndIdx + 1
    }
  }

  // 合并不足 2s 的尾巴（最高优先级严禁跨越黑场转场边界，其次不跨硬场景断点），严守 maxSec 硬上限（避免超 14.8s 触发 Seedance 2.0 限制）
  let intervals = mergeTinyIntervals(packed, MIN_HAPPYWAN_CLIP_SEC, maxSec, hardBreaks, blackBreaks)
  intervals = splitOversizedIntervals(intervals, maxSec)
  return normalizeClosedIntervals(intervals, total, cleanCuts)
}

/**
 * 校验用户手动调整的切点：每段必须严格落在 [2.0s, 45.0s] 区间内
 */
export function validateManualCutPoints(
  cutTimesSec: number[],
  totalDurationSec: number,
  allDetectedCutsSec: number[] = [],
): PlannedSegment[] {
  const total = round3(Number(totalDurationSec))
  if (!Number.isFinite(total) || total < MIN_HAPPYWAN_CLIP_SEC) {
    throw new Error(`原片总时长不得低于 ${MIN_HAPPYWAN_CLIP_SEC} 秒`)
  }

  const cuts = Array.from(
    new Set(
      (cutTimesSec || [])
        .map(v => round3(Number(v)))
        .filter(v => Number.isFinite(v) && v > 0 && v < total),
    ),
  ).sort((a, b) => a - b)

  const boundaries = [0, ...cuts, total]
  const segments: PlannedSegment[] = []
  for (let i = 0; i < boundaries.length - 1; i++) {
    const startSec = boundaries[i]
    const endSec = boundaries[i + 1]
    const len = round3(endSec - startSec)
    if (len < MIN_HAPPYWAN_CLIP_SEC - 0.001) {
      throw new Error(`第 #${i + 1} 段时长仅 ${len.toFixed(2)} 秒，低于 HappyWan 最低 ${MIN_HAPPYWAN_CLIP_SEC} 秒限制，请调整切点`)
    }
    if (len > HARD_MAX_HAPPYWAN_CLIP_SEC + 0.001) {
      throw new Error(`第 #${i + 1} 段时长 ${len.toFixed(2)} 秒，超过 HappyWan 最高 ${HARD_MAX_HAPPYWAN_CLIP_SEC} 秒限制，请在此段增加切点`)
    }
    segments.push({
      startSec,
      endSec,
      subShots: deriveSubShotsFromCuts(startSec, endSec, allDetectedCutsSec),
    })
  }
  return segments
}

/**
 * 视频编辑返回后时长归一化策略决策
 * - actual >= target - 0.04s：trim（含 1 帧内补齐）
 * - actual >= target * 0.92：stretch（±8% 内平滑变速补齐）
 * - 否则：mismatch（标为时长不符，防止音画严重漂移）
 */
export function decideDurationFix(
  targetDurationSec: number,
  actualDurationSec: number,
): DurationFixDecision {
  const target = Math.max(0.1, Number(targetDurationSec))
  const actual = Math.max(0, Number(actualDurationSec))
  if (actual >= target - 0.04 - 1e-9) {
    return { mode: 'trim', ratio: round3(actual / target) }
  }
  if (actual >= target * 0.92 - 1e-9) {
    return { mode: 'stretch', ratio: round3(target / actual) }
  }
  return { mode: 'mismatch', ratio: round3(actual / target) }
}
