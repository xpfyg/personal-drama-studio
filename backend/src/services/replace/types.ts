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

export type ReplaceProjectType = 'visual_replace' | 'video_translate'

export function normalizeProjectType(raw?: string | null): ReplaceProjectType {
  return raw === 'video_translate' ? 'video_translate' : 'visual_replace'
}

export type ReplaceSubtitleMode = 'target_only' | 'bilingual' | 'off'
export type ReplaceDialogueEnhancement = 'off' | 'low' | 'medium' | 'high'

export const DEFAULT_DUB_SUBTITLE_MODE: ReplaceSubtitleMode = 'target_only'
export const DEFAULT_DUB_SUBTITLE_PRESET = 'comic_cinema' as const
export const DEFAULT_DUB_SUBTITLE_SCALE = 0.85
export const DEFAULT_DUB_MARGIN_V_PCT = 15.5

export interface ReplaceGlossaryItem {
  source: string
  target: string
}

export interface ReplaceDubCue {
  index: number
  startSec: number
  endSec: number
  sourceText: string
  targetText: string
}

export interface ReplaceDubLanguageOption {
  code: string
  shortLabel: string
  label: string
}

export const REPLACE_DUB_LANGUAGES: readonly ReplaceDubLanguageOption[] = [
  { code: 'en', shortLabel: 'EN', label: 'English（英语）' },
  { code: 'es', shortLabel: 'ES', label: 'Español（西班牙语）' },
  { code: 'ja', shortLabel: 'JA', label: '日本語（日语）' },
  { code: 'ko', shortLabel: 'KO', label: '한국어（韩语）' },
  { code: 'id', shortLabel: 'ID', label: 'Bahasa Indonesia（印尼语）' },
  { code: 'th', shortLabel: 'TH', label: 'ภาษาไทย（泰语）' },
  { code: 'vi', shortLabel: 'VI', label: 'Tiếng Việt（越南语）' },
  { code: 'pt', shortLabel: 'PT', label: 'Português（葡萄牙语）' },
  { code: 'fr', shortLabel: 'FR', label: 'Français（法语）' },
  { code: 'de', shortLabel: 'DE', label: 'Deutsch（德语）' },
  { code: 'ar', shortLabel: 'AR', label: 'العربية（阿拉伯语）' },
  { code: 'ru', shortLabel: 'RU', label: 'Русский（俄语）' },
  { code: 'zh', shortLabel: 'ZH', label: '简体中文' },
] as const

export function resolveDubLanguageOption(codeRaw?: string | null): ReplaceDubLanguageOption {
  const code = String(codeRaw || '').trim().toLowerCase()
  const hit = REPLACE_DUB_LANGUAGES.find(l => l.code === code)
  if (hit) return hit
  const safe = code || 'en'
  return { code: safe, shortLabel: safe.toUpperCase(), label: safe }
}

export type ReplaceSubtitleEraseMode = 'off' | 'smart_stroke' | 'sttn_ai' | 'delogo' | 'frosted_bar'
export type ReplaceSubtitleDetectStatus = 'unchecked' | 'detected' | 'clean' | 'manual'

export function normalizeSubtitleEraseMode(
  raw?: string | null,
  fallback: ReplaceSubtitleEraseMode = 'off',
): ReplaceSubtitleEraseMode {
  const s = String(raw || '').trim().toLowerCase()
  if (s === 'off') return 'off'
  if (s === 'smart_stroke' || s === 'route_a') return 'smart_stroke'
  if (s === 'sttn_ai' || s === 'route_b') return 'sttn_ai'
  if (s === 'delogo') return 'delogo'
  if (s === 'frosted_bar') return 'frosted_bar'
  return fallback
}

export interface ReplaceSubtitleEraseBox {
  xPct: number
  yPct: number
  wPct: number
  hPct: number
}

export interface ReplaceSubtitleEraseConfig {
  detectStatus: ReplaceSubtitleDetectStatus
  hasHardSubtitles: boolean
  mode: ReplaceSubtitleEraseMode
  lastActiveMode?: 'smart_stroke' | 'sttn_ai'
  alignNewSubtitle?: boolean
  onlyDuringCues: boolean
  box: ReplaceSubtitleEraseBox
  sampleTexts: string[]
  sampledAtSecs?: number[]
  reason: string
  checkedAt?: string | null
}

export function normalizeSubtitleEraseBox(
  raw?: Partial<ReplaceSubtitleEraseBox> | null,
  isPortrait = false,
): ReplaceSubtitleEraseBox {
  const def = isPortrait
    ? { xPct: 6, yPct: 76, wPct: 88, hPct: 10 }
    : { xPct: 10, yPct: 82, wPct: 80, hPct: 11 }
  const xPct = Number.isFinite(Number(raw?.xPct)) ? Math.min(48, Math.max(1, Number(raw!.xPct))) : def.xPct
  const yPct = Number.isFinite(Number(raw?.yPct)) ? Math.min(94, Math.max(35, Number(raw!.yPct))) : def.yPct
  const wPct = Number.isFinite(Number(raw?.wPct))
    ? Math.min(98 - xPct, Math.max(15, Number(raw!.wPct)))
    : Math.min(98 - xPct, def.wPct)
  const hPct = Number.isFinite(Number(raw?.hPct))
    ? Math.min(98 - yPct, Math.max(4, Number(raw!.hPct)))
    : Math.min(98 - yPct, def.hPct)
  return {
    xPct: Math.round(xPct * 10) / 10,
    yPct: Math.round(yPct * 10) / 10,
    wPct: Math.round(wPct * 10) / 10,
    hPct: Math.round(hPct * 10) / 10,
  }
}

export function parseSubtitleEraseConfig(
  raw?: string | null,
  isPortrait = false,
): ReplaceSubtitleEraseConfig {
  const fallback: ReplaceSubtitleEraseConfig = {
    detectStatus: 'unchecked',
    hasHardSubtitles: false,
    mode: 'off',
    lastActiveMode: 'smart_stroke',
    alignNewSubtitle: false,
    onlyDuringCues: true,
    box: normalizeSubtitleEraseBox(null, isPortrait),
    sampleTexts: [],
    sampledAtSecs: [],
    reason: '',
    checkedAt: null,
  }
  if (!raw) return fallback
  try {
    const p = JSON.parse(raw) || {}
    const detectStatus: ReplaceSubtitleDetectStatus =
      p.detectStatus === 'detected' || p.detectStatus === 'clean' || p.detectStatus === 'manual'
        ? p.detectStatus
        : 'unchecked'
    const mode: ReplaceSubtitleEraseMode = normalizeSubtitleEraseMode(p.mode, 'off')
    const lastActiveMode: 'smart_stroke' | 'sttn_ai' =
      p.lastActiveMode === 'sttn_ai' ? 'sttn_ai' : (mode === 'sttn_ai' ? 'sttn_ai' : 'smart_stroke')
    return {
      detectStatus,
      hasHardSubtitles: Boolean(p.hasHardSubtitles),
      mode,
      lastActiveMode,
      alignNewSubtitle: Boolean(p.alignNewSubtitle),
      onlyDuringCues: p.onlyDuringCues !== false,
      box: normalizeSubtitleEraseBox(p.box, isPortrait),
      sampleTexts: Array.isArray(p.sampleTexts)
        ? p.sampleTexts.map((s: any) => String(s || '').trim()).filter(Boolean).slice(0, 6)
        : [],
      sampledAtSecs: Array.isArray(p.sampledAtSecs)
        ? p.sampledAtSecs
          .map((n: any) => Number(n))
          .filter((n: number) => Number.isFinite(n) && n >= 0)
          .slice(0, 8)
        : [],
      reason: String(p.reason || '').trim(),
      checkedAt: p.checkedAt ? String(p.checkedAt) : null,
    }
  } catch {
    return fallback
  }
}

export type ReplaceSegmentMode = 'merged' | 'per_shot'

export type ReplaceCharacterMode = 'replace_actor' | 'wardrobe_only' | 'keep'

export function normalizeCharacterMode(
  raw?: string | null,
  replaceEnabled?: boolean | null,
): ReplaceCharacterMode {
  if (raw === 'wardrobe_only') return 'wardrobe_only'
  if (raw === 'keep') return 'keep'
  if (raw === 'replace_actor') return 'replace_actor'
  return replaceEnabled === false ? 'keep' : 'replace_actor'
}

export type ReplaceItemType = 'wardrobe' | 'prop'

export function normalizeItemType(raw?: string | null): ReplaceItemType {
  return raw === 'wardrobe' ? 'wardrobe' : 'prop'
}

export interface ReplaceSegmentItemBinding {
  itemId: number
  originalDescription?: string
  screenPosition?: string
  bbox?: [number, number, number, number]
  anchorTimeSec?: number
  subShotIndex?: number
  disabled?: boolean
}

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
  audioConfigId?: number | null
  skipKeyframes?: boolean
  translationGlossary?: ReplaceGlossaryItem[]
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
  audioConfigId: null,
  skipKeyframes: false,
  translationGlossary: [],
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
    const translationGlossary: ReplaceGlossaryItem[] = Array.isArray(p.translationGlossary)
      ? p.translationGlossary
        .map((g: any) => ({
          source: String(g?.source ?? g?.src ?? '').trim().slice(0, 80),
          target: String(g?.target ?? g?.dst ?? '').trim().slice(0, 120),
        }))
        .filter((g: ReplaceGlossaryItem) => Boolean(g.source))
        .slice(0, 100)
      : []
    return {
      maxSegmentSec,
      segmentMode,
      sceneThreshold,
      concurrency,
      resolution,
      videoConfigId: Number.isInteger(Number(p.videoConfigId)) && Number(p.videoConfigId) > 0 ? Number(p.videoConfigId) : null,
      imageConfigId: Number.isInteger(Number(p.imageConfigId)) && Number(p.imageConfigId) > 0 ? Number(p.imageConfigId) : null,
      visionConfigId: Number.isInteger(Number(p.visionConfigId)) && Number(p.visionConfigId) > 0 ? Number(p.visionConfigId) : null,
      audioConfigId: Number.isInteger(Number(p.audioConfigId)) && Number(p.audioConfigId) > 0 ? Number(p.audioConfigId) : null,
      skipKeyframes: Boolean(p.skipKeyframes),
      translationGlossary,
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
  type: 'analyze' | 'resegment' | 'detect' | 'export' | 'dub' | 'dub_export'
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
