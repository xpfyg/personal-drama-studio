/**
 * 替换工作室（Replace Studio）共享领域类型定义
 */

export type Orientation8 =
  | 'front'
  | 'front_left'
  | 'left'
  | 'back_left'
  | 'back'
  | 'back_right'
  | 'right'
  | 'front_right'

export const ORIENTATION_8_VALUES: readonly Orientation8[] = [
  'front',
  'front_left',
  'left',
  'back_left',
  'back',
  'back_right',
  'right',
  'front_right',
] as const

export const ORIENTATION_LABELS_ZH: Record<Orientation8, string> = {
  front: '正面',
  front_left: '左正面（左前45°）',
  left: '左侧面（左90°）',
  back_left: '左背面（左后45°/过肩）',
  back: '正背面',
  back_right: '右背面（右后45°/过肩）',
  right: '右侧面（右90°）',
  front_right: '右正面（右前45°）',
}

export function normalizeOrientation8(raw?: string | null): Orientation8 {
  const s = String(raw || '').trim().toLowerCase()
  if ((ORIENTATION_8_VALUES as readonly string[]).includes(s)) {
    return s as Orientation8
  }
  if (/front.?left|左前|左正/.test(s)) return 'front_left'
  if (/front.?right|右前|右正/.test(s)) return 'front_right'
  if (/back.?left|左后|左背/.test(s)) return 'back_left'
  if (/back.?right|右后|右背/.test(s)) return 'back_right'
  if (/left|左侧/.test(s)) return 'left'
  if (/right|右侧/.test(s)) return 'right'
  if (/back|背面|过肩/.test(s)) return 'back'
  return 'front'
}

export type ReplaceSegmentMode = 'merged' | 'per_shot'

export interface ReplaceSubShot {
  startSec: number
  endSec: number
}

export interface ReplaceProjectSettings {
  maxSegmentSec: number
  segmentMode: ReplaceSegmentMode
  sceneThreshold: number
  concurrency: number
  resolution: '480P' | '720P' | '1080P'
  videoConfigId?: number | null
  imageConfigId?: number | null
  visionConfigId?: number | null
  skipKeyframes?: boolean
}

export const DEFAULT_REPLACE_SETTINGS: ReplaceProjectSettings = {
  maxSegmentSec: 15,
  segmentMode: 'per_shot',
  sceneThreshold: 0.22,
  concurrency: 2,
  resolution: '720P',
  videoConfigId: null,
  imageConfigId: null,
  visionConfigId: null,
  skipKeyframes: false,
}

export function parseReplaceSettings(raw?: string | null): ReplaceProjectSettings {
  if (!raw) return { ...DEFAULT_REPLACE_SETTINGS }
  try {
    const p = JSON.parse(raw) || {}
    const maxSegmentSec = Number.isFinite(Number(p.maxSegmentSec))
      ? Math.min(45, Math.max(4, Math.round(Number(p.maxSegmentSec))))
      : DEFAULT_REPLACE_SETTINGS.maxSegmentSec
    const segmentMode: ReplaceSegmentMode = p.segmentMode === 'merged' ? 'merged' : 'per_shot'
    const sceneThreshold = Number.isFinite(Number(p.sceneThreshold))
      ? Math.round(Math.min(0.6, Math.max(0.1, Number(p.sceneThreshold))) * 100) / 100
      : DEFAULT_REPLACE_SETTINGS.sceneThreshold
    const concurrency = Number.isFinite(Number(p.concurrency))
      ? Math.min(6, Math.max(1, Math.round(Number(p.concurrency))))
      : DEFAULT_REPLACE_SETTINGS.concurrency
    const rawRes = String(p.resolution || '').toUpperCase()
    const resolution: '480P' | '720P' | '1080P' =
      rawRes === '480P' || rawRes === '1080P' ? rawRes : '720P'
    return {
      maxSegmentSec,
      segmentMode,
      sceneThreshold,
      concurrency,
      resolution,
      videoConfigId: Number.isInteger(Number(p.videoConfigId)) && Number(p.videoConfigId) > 0 ? Number(p.videoConfigId) : null,
      imageConfigId: Number.isInteger(Number(p.imageConfigId)) && Number(p.imageConfigId) > 0 ? Number(p.imageConfigId) : null,
      visionConfigId: Number.isInteger(Number(p.visionConfigId)) && Number(p.visionConfigId) > 0 ? Number(p.visionConfigId) : null,
      skipKeyframes: Boolean(p.skipKeyframes),
    }
  } catch {
    return { ...DEFAULT_REPLACE_SETTINGS }
  }
}

export interface ReplaceSegmentBinding {
  characterId: number
  orientation: Orientation8
  originalAppearance?: string
  screenPosition?: string
  bbox?: [number, number, number, number]
  /** 该人物框位锚定的段内相对时间戳（秒，0 ~ 段长） */
  anchorTimeSec?: number
  /** 所属段内子镜头索引（0-based） */
  subShotIndex?: number
}

export interface ReplaceCharacterAppearance {
  episodeId?: number
  episodeNo?: number
  segmentId: number
  segmentIdx: number
  orientation: Orientation8
  screenPosition?: string
  originalAppearance?: string
  bbox?: [number, number, number, number]
  anchorTimeSec?: number
}

export interface ReplaceJobState {
  type: 'analyze' | 'resegment' | 'detect' | 'export'
  status: 'running' | 'completed' | 'failed'
  progress: number
  message: string
  episodeId?: number
  error?: string
  updatedAt: string
}

export interface ReplaceQaReport {
  score: number
  usable: boolean
  identityScore: number
  motionFidelityScore: number
  lightingBlendScore: number
  issues: string[]
  summary: string
  checkedAt: string
}

export interface DurationFixDecision {
  mode: 'trim' | 'stretch' | 'mismatch'
  ratio: number
}
