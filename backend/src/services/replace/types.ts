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
export const MAX_EPISODE_GLOSSARY_ITEMS = 20

export interface ReplaceGlossaryItem {
  source: string
  target: string
}

export interface ReplaceEpisodeAudioCharacter {
  name: string
  suggested_translation?: string
  gender?: string
  role_note?: string
}

export interface ReplaceEpisodeAudioContext {
  episode_no: number
  episode_title: string
  detected_language?: string
  episode_summary: string
  characters: ReplaceEpisodeAudioCharacter[]
  glossary?: ReplaceGlossaryItem[]
  updated_at: string
}

export function parseEpisodeAudioContext(raw?: string | null): ReplaceEpisodeAudioContext | null {
  if (!raw || !String(raw).trim()) return null
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const summary = String(parsed.episode_summary ?? parsed.episodeSummary ?? '').trim()
    const charsRaw = Array.isArray(parsed.characters) ? parsed.characters : []
    const characters: ReplaceEpisodeAudioCharacter[] = charsRaw
      .map((c: any) => ({
        name: String(c?.name || '').trim(),
        suggested_translation: String(c?.suggested_translation ?? c?.translation ?? '').trim() || undefined,
        gender: String(c?.gender || '').trim() || undefined,
        role_note: String(c?.role_note ?? c?.note ?? '').trim() || undefined,
      }))
      .filter((c: ReplaceEpisodeAudioCharacter) => Boolean(c.name))
    const glossary = Array.isArray(parsed.glossary)
      ? parsed.glossary
          .map((g: any) => ({
            source: String(g?.source ?? g?.src ?? '').trim().slice(0, 80),
            target: String(g?.target ?? g?.dst ?? '').trim().slice(0, 120),
          }))
          .filter((g: ReplaceGlossaryItem) => Boolean(g.source))
          .slice(0, MAX_EPISODE_GLOSSARY_ITEMS)
      : undefined
    if (!summary && !characters.length && !(glossary && glossary.length)) return null
    return {
      episode_no: Number.isFinite(Number(parsed.episode_no)) ? Number(parsed.episode_no) : 1,
      episode_title: String(parsed.episode_title || '').trim() || '剧集',
      detected_language: String(parsed.detected_language || '').trim() || undefined,
      episode_summary: summary,
      characters,
      ...(glossary ? { glossary } : {}),
      updated_at: String(parsed.updated_at || '').trim() || '',
    }
  } catch {
    return null
  }
}

export const COPYRIGHT_ERROR_CODE = 'COPYRIGHT_RESTRICTED' as const
export const COPYRIGHT_USER_DECISION_HINT =
  '当前剧集视频或背景音乐触发版权保护限制。严禁 Agent 擅自重试、更换线路盲试、切分视频或私自剥离背景音轨；请立即暂停当前集并向用户如实说明版权报错详情，由用户决定下一步（如跳过本集继续下一集、替换去版权音乐后的原片再译制，或终止任务）。'

export function isCopyrightRestrictionError(input: unknown): boolean {
  const text = typeof input === 'string'
    ? input
    : input && typeof input === 'object'
      ? `${(input as any).code || ''} ${(input as any).errorCode || ''} ${(input as any).message || ''}`
      : String(input ?? '')
  if (!text.trim()) return false
  return /copyright|intellectual[\s_-]*property|ip[\s_-]*infring|music[\s_-]*rights|版权|著作权|侵权|受版权保护|音乐版权|音源版权/i.test(text)
}

/**
 * 解析单集术语表 JSON：
 * - 返回 `null` 表示该集尚未单独保存过术语表（应默认复用上一集 / 历史项目术语表）
 * - 返回 `[]` 表示该集已显式清空术语表
 * - 严格截断至单集上限 MAX_EPISODE_GLOSSARY_ITEMS (20)
 */
export function parseEpisodeGlossary(raw?: string | null): ReplaceGlossaryItem[] | null {
  if (raw === null || raw === undefined || String(raw).trim() === '') return null
  try {
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return null
    return parsed
      .map((g: any) => ({
        source: String(g?.source ?? g?.src ?? '').trim().slice(0, 80),
        target: String(g?.target ?? g?.dst ?? '').trim().slice(0, 120),
      }))
      .filter((g: ReplaceGlossaryItem) => Boolean(g.source))
      .slice(0, MAX_EPISODE_GLOSSARY_ITEMS)
  } catch {
    return null
  }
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
  if (code === 'it') return { code: 'it', shortLabel: 'IT', label: 'Italiano（意大利语）' }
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

export type ReplaceAudioOutputMode = 'native_voice' | 'external_dub_sync'

export function normalizeAudioOutputMode(raw?: string | null): ReplaceAudioOutputMode {
  return raw === 'external_dub_sync' ? 'external_dub_sync' : 'native_voice'
}

export type ReplaceCharacterGender = 'male' | 'female' | 'unknown'

export function normalizeCharacterGender(raw?: string | null): ReplaceCharacterGender {
  const s = String(raw || '').trim().toLowerCase()
  if (s === 'male' || s === 'm' || s === '男' || s === '男性') return 'male'
  if (s === 'female' || s === 'f' || s === '女' || s === '女性') return 'female'
  return 'unknown'
}

export interface ReplaceCharacterLookSheet {
  tag: string
  label: string
  outfitDesc: string
  imagePath?: string | null
  taskId?: number | null
  sceneIds?: number[]
}

export interface ReplaceEpisodeDubCue {
  index: number
  startSec: number
  endSec: number
  speaker?: string
  gender?: ReplaceCharacterGender
  sourceText?: string
  targetText: string
}

export interface DirectorDialogueLine {
  cueIndex?: number
  startSec: number
  endSec: number
  speaker: string
  speakerCharacterId?: number | null
  text: string
  sourceText?: string
  deliveryMode: 'onscreen' | 'offscreen' | 'os_inner'
  emotionTone?: string
  speechRate?: string
}

export interface DirectorSubShotPlan {
  shotIndex: number
  startSec: number
  endSec: number
  shotSize: string
  cameraAngleAndMove: string
  sceneId?: number | null
  subjectsInFrame: Array<{
    characterId?: number | null
    name: string
    screenPosition: string
    poseAndFacing?: string
    mouthState?: 'speaking' | 'closed' | 'non_speech_action'
  }>
  actionArc: string
  expressionAndGaze: string
  propsAndPhysics: string[]
  dialogueLines: DirectorDialogueLine[]
  mouthExemptions: string[]
  sfxAndAmbience: string
  visualToneShift?: string
}

export interface DirectorWardrobeNeed {
  characterId: number
  characterName: string
  compatible: boolean
  lookTag: string
  lookLabel: string
  adaptedOutfitDesc: string
  reason?: string
}

export interface SegmentDirectorPlan {
  version: number
  episodeGenreAndTone: string
  sceneSummary: string
  lightingAndPalette: string
  blockingAndAxis: string
  isEmptyShot: boolean
  wardrobeNeeds: DirectorWardrobeNeed[]
  subShots: DirectorSubShotPlan[]
  nonOnscreenSpeakers: string[]
  soundBedNote: string
  audioUsed: boolean
  updatedAt: string
}

export interface ReplaceProjectSettings {
  maxSegmentSec: number
  segmentMode: ReplaceSegmentMode
  sceneThreshold: number
  concurrency: number
  resolution: '480P' | '720P' | '1080P'
  audioOutputMode: ReplaceAudioOutputMode
  mixOriginalBgm: boolean
  targetLocale: string
  targetLanguage: string
  sceneStyle: string
  autoAdaptCostumes: boolean
  autoOpeningAnchor: boolean
  videoConfigId?: number | null
  imageConfigId?: number | null
  visionConfigId?: number | null
  audioConfigId?: number | null
  audioModel?: string | null
  skipKeyframes?: boolean
  translationGlossary?: ReplaceGlossaryItem[]
}

export const DEFAULT_REPLACE_SETTINGS: ReplaceProjectSettings = {
  maxSegmentSec: 15,
  segmentMode: 'merged',
  sceneThreshold: 0.22,
  concurrency: 4,
  resolution: '720P',
  audioOutputMode: 'native_voice',
  mixOriginalBgm: true,
  targetLocale: '欧美真人短剧（好莱坞电影质感）',
  targetLanguage: 'English',
  sceneStyle: '',
  autoAdaptCostumes: true,
  autoOpeningAnchor: true,
  videoConfigId: null,
  imageConfigId: null,
  visionConfigId: null,
  audioConfigId: null,
  audioModel: null,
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
    const segmentMode: ReplaceSegmentMode = p.segmentMode === 'per_shot' ? 'per_shot' : 'merged'
    const sceneThreshold = Number.isFinite(Number(p.sceneThreshold))
      ? Math.round(Math.min(0.6, Math.max(0.1, Number(p.sceneThreshold))) * 100) / 100
      : DEFAULT_REPLACE_SETTINGS.sceneThreshold
    const concurrency = Number.isFinite(Number(p.concurrency))
      ? Math.min(8, Math.max(1, Math.round(Number(p.concurrency))))
      : DEFAULT_REPLACE_SETTINGS.concurrency
    const rawRes = String(p.resolution || '').toUpperCase()
    const resolution: '480P' | '720P' | '1080P' =
      rawRes === '480P' || rawRes === '1080P' ? rawRes : '720P'
    const audioOutputMode = normalizeAudioOutputMode(p.audioOutputMode)
    const mixOriginalBgm = p.mixOriginalBgm !== false
    const targetLocale = typeof p.targetLocale === 'string' && p.targetLocale.trim()
      ? p.targetLocale.trim().slice(0, 120)
      : DEFAULT_REPLACE_SETTINGS.targetLocale
    const targetLanguage = typeof p.targetLanguage === 'string' && p.targetLanguage.trim()
      ? p.targetLanguage.trim().slice(0, 60)
      : DEFAULT_REPLACE_SETTINGS.targetLanguage
    const sceneStyle = typeof p.sceneStyle === 'string' ? p.sceneStyle.trim().slice(0, 300) : ''
    const autoAdaptCostumes = p.autoAdaptCostumes !== false
    const autoOpeningAnchor = p.autoOpeningAnchor !== false
    const translationGlossary: ReplaceGlossaryItem[] = Array.isArray(p.translationGlossary)
      ? p.translationGlossary
        .map((g: any) => ({
          source: String(g?.source ?? g?.src ?? '').trim().slice(0, 80),
          target: String(g?.target ?? g?.dst ?? '').trim().slice(0, 120),
        }))
        .filter((g: ReplaceGlossaryItem) => Boolean(g.source))
        .slice(0, MAX_EPISODE_GLOSSARY_ITEMS)
      : []
    return {
      maxSegmentSec,
      segmentMode,
      sceneThreshold,
      concurrency,
      resolution,
      audioOutputMode,
      mixOriginalBgm,
      targetLocale,
      targetLanguage,
      sceneStyle,
      autoAdaptCostumes,
      autoOpeningAnchor,
      videoConfigId: Number.isInteger(Number(p.videoConfigId)) && Number(p.videoConfigId) > 0 ? Number(p.videoConfigId) : null,
      imageConfigId: Number.isInteger(Number(p.imageConfigId)) && Number(p.imageConfigId) > 0 ? Number(p.imageConfigId) : null,
      visionConfigId: Number.isInteger(Number(p.visionConfigId)) && Number(p.visionConfigId) > 0 ? Number(p.visionConfigId) : null,
      audioConfigId: Number.isInteger(Number(p.audioConfigId)) && Number(p.audioConfigId) > 0 ? Number(p.audioConfigId) : null,
      audioModel: typeof p.audioModel === 'string' && p.audioModel.trim() ? p.audioModel.trim().slice(0, 120) : null,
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
  type: 'analyze' | 'resegment' | 'detect' | 'prepare_assets' | 'export' | 'dub' | 'dub_export'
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
