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

export interface PlanSegmentsOptions {
  mode?: ReplaceSegmentMode
  /** 视觉检测出的跨场景硬断点（秒），merged 模式下绝不跨越这些点合并 */
  hardBreakCutsSec?: number[]
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000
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
): Array<{ startSec: number; endSec: number }> {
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

    let mergeLeft = false
    if (left && right) {
      const leftFits = leftLen + curLen <= maxSec + 0.001
      const rightFits = rightLen + curLen <= maxSec + 0.001
      if (leftFits && !rightFits) mergeLeft = true
      else if (!leftFits && rightFits) mergeLeft = false
      else mergeLeft = leftLen <= rightLen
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

  const cleanCuts = Array.from(
    new Set(
      (cutTimesSec || [])
        .map(v => round3(Number(v)))
        .filter(v => Number.isFinite(v) && v > 0.05 && v < total - 0.05),
    ),
  ).sort((a, b) => a - b)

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
    let intervals = mergeTinyIntervals(atomic, MIN_HAPPYWAN_CLIP_SEC, maxSec)
    intervals = splitOversizedIntervals(intervals, HARD_MAX_HAPPYWAN_CLIP_SEC)
    return normalizeClosedIntervals(intervals, total, cleanCuts)
  }

  // ─── merged 模式：同场景内连续镜头贪心合并到 <= maxSec，跨硬场景断点必拆 ───
  const hardBreaks = (opts.hardBreakCutsSec || [])
    .map(v => round3(Number(v)))
    .filter(v => Number.isFinite(v))

  const isHardBreak = (t: number) => hardBreaks.some(hb => Math.abs(hb - t) <= 0.05)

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

  // 每个同场景块内贪心打包到 <= maxSec
  const packed: Array<{ startSec: number; endSec: number }> = []
  for (const block of sceneBlocks) {
    let curStart = block[0].startSec
    let curEnd = block[0].endSec
    for (let i = 1; i < block.length; i++) {
      const next = block[i]
      if (next.endSec - curStart <= maxSec + 0.001) {
        curEnd = next.endSec
      } else {
        packed.push({ startSec: curStart, endSec: curEnd })
        curStart = next.startSec
        curEnd = next.endSec
      }
    }
    packed.push({ startSec: curStart, endSec: curEnd })
  }

  // 合并不足 2s 的尾巴，并兜底 45s 硬上限
  let intervals = mergeTinyIntervals(packed, MIN_HAPPYWAN_CLIP_SEC, HARD_MAX_HAPPYWAN_CLIP_SEC)
  intervals = splitOversizedIntervals(intervals, HARD_MAX_HAPPYWAN_CLIP_SEC)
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
