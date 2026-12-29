/**
 * 复刻工作室（视频编辑本土化翻拍）核心类型与模型策略工具
 *
 * 与「视觉替换（HappyWan 全模态参考分镜复刻）」完全解耦：
 * - 专注视频编辑路线：选什么模型就严格使用什么模型（不自动降级），支持 Seedance 2.6 / 2.5 / 2.0 与 HappyWan 系列
 * - 项目级跨集资产圣经（Series Continuity Bible）：一角多造型定妆照 char#look、跨集场景母版、跨集核心道具卡、角色固定样音
 * - 说话段静音视频编辑 + 角色纯净样音原生改声（100% 帧级对嘴）+ Whisper/多模态语音听审 WER 质检 + OS/画外音混合音轨导出
 */

export type RemakeDirectorModel =
  | 'seed-2-2-turbo-261215'
  | 'coze-2-2-turbo'
  | 'qwen3.8-omni-flash'
  | 'qwen3.5-omni-plus'

export const SUPPORTED_DIRECTOR_MODELS: Array<{
  id: RemakeDirectorModel
  label: string
  shortLabel: string
  provider: 'volcengine' | 'coze' | 'qwen'
  summary: string
}> = [
  {
    id: 'seed-2-2-turbo-261215',
    label: 'Seed 2.2 Turbo 全模态（推荐 · 音画极速精准）',
    shortLabel: 'Seed 2.2 Turbo',
    provider: 'volcengine',
    summary: '字节全模态模型，中文短剧对白听觉与分镜视觉理解均衡，速度快、结构稳定',
  },
  {
    id: 'coze-2-2-turbo',
    label: 'Coze 2.2 Turbo 全模态（扣子音画联合）',
    shortLabel: 'Coze 2.2 Turbo',
    provider: 'coze',
    summary: '扣子全模态音画模型，支持图像+音频同步推理，中文短剧对白、场景衔接与镜头节拍响应快',
  },
  {
    id: 'qwen3.8-omni-flash',
    label: 'Qwen 3.8 Omni Flash 全模态（阿里轻快全模态）',
    shortLabel: 'Qwen 3.8 Omni Flash',
    provider: 'qwen',
    summary: '阿里轻量化全模态模型，支持图像+音频联合推理，适合批量高频拉片',
  },
  {
    id: 'qwen3.5-omni-plus',
    label: 'Qwen 3.5 Omni Plus 全模态（阿里旗舰长记忆）',
    shortLabel: 'Qwen 3.5 Omni Plus',
    provider: 'qwen',
    summary: '阿里旗舰全模态模型，长上下文跨集人物/场景/道具记忆与复杂剧情推理更深',
  },
]

export function normalizeRemakeDirectorModel(raw?: string | null): RemakeDirectorModel {
  const s = String(raw || '').trim().toLowerCase()
  if (s.includes('coze-2-2') || s.includes('coze')) return 'coze-2-2-turbo'
  if (s.includes('qwen3.5-omni-plus') || s.includes('3.5-omni')) return 'qwen3.5-omni-plus'
  if (s.includes('qwen3.8-omni-flash') || s.includes('3.8-omni')) return 'qwen3.8-omni-flash'
  return 'seed-2-2-turbo-261215'
}

export type RemakeVideoModel =
  | 'seedance-2-6-flash-261215'
  | 'seedance-2-6-261215'
  | 'seedance-2-5-260628'
  | 'seedance-2-0-fast-260128'
  | 'seedance-2-0-260128'
  | 'seedance-2-0-mini-260615'
  | 'happywan'
  | 'happywan-prime'

export type RemakeAudioStrategy =
  | 'native_all'           // 默认推荐：全部采用模型原生语音+原片去人声BGM（无需外部译制音轨）
  | 'hybrid_native_spoken' // 混合：正脸说话段保留模型原生英文对嘴声+混原片BGM，OS/画外音/无台词段用外部清晰配音+BGM
  | 'external_dub_all'     // 全部覆盖外部译制音轨

export const DEFAULT_REMAKE_VIDEO_MODEL: RemakeVideoModel = 'happywan'
export const DEFAULT_REMAKE_AUDIO_STRATEGY: RemakeAudioStrategy = 'native_all'

export type RemakeSegmentAudioMode = 'native_spoken' | 'external_dub_os'
export type RemakeAudioTrackChoice = 'native' | 'external_dub'
export type RemakeReferenceMode = 'edit' | 'reference'
/**
 * 视频编辑参考视频的输入音轨来源：
 * - `dubbed`（默认推荐）：先用 DramaDub 英文混音轨（克隆锁死角色音色 + 原片 BGM + 物理音效、0 中文人声）替换原片音轨，
 *   再切 480p 英文有声参考切片（`segXX_dubbed.mp4`）喂给视频编辑模型；若本集尚未译制则自动退回静音输入防中文串音
 * - `silent`：纯静音 `-an` 输入（`segXX_silent.mp4`）
 * - `source`：保留原片中文音轨（`segXX_with_audio.mp4`，易串原语言，仅高级手动切换）
 */
export type RemakeEditAudioMode = 'dubbed' | 'silent' | 'source'

export interface RemakeSettings {
  maxSegmentSec: number
  resolution: '480p' | '720p' | '1080p'
  referenceMode: RemakeReferenceMode
  /** 视频编辑输入参考视频的音轨策略（默认 `dubbed`：优先用译制英文有声底片） */
  editAudioMode: RemakeEditAudioMode
  /** 兼容旧字段：仅当 `editAudioMode === 'source'` 时为 true（保留中文原片音轨） */
  keepSourceAudioInEdit: boolean
  concurrency: number
  enableVisualQa: boolean
  enableAudioQa: boolean
  maxQaAttempts: number
  autoGenerateLookSheets: boolean
  autoGenerateProps: boolean
  bgmDuckDb: number
  burnSubtitles: boolean
}

export const DEFAULT_REMAKE_SETTINGS: RemakeSettings = {
  maxSegmentSec: 14.8, // 严控 <= 14.8s 避免 MP3 帧填充超出 Seedance 15.2s 上限
  resolution: '480p', // 测试默认 480p 省钱提速，正式交付可在工作台切 720p/1080p
  referenceMode: 'edit',
  editAudioMode: 'dubbed', // 默认推荐：先用 DramaDub 替换原片音轨为英语人声+原BGM/音效，再带英文有声参考换人物对嘴
  keepSourceAudioInEdit: false, // 仅保留原片中文音轨时为 true（默认关闭强防中文串音）
  concurrency: 4,
  enableVisualQa: true,
  enableAudioQa: true,
  maxQaAttempts: 1, // 禁用后台自动重抽，仅单次生成+质检评分，重抽由人工按需发起
  autoGenerateLookSheets: true,
  autoGenerateProps: true,
  bgmDuckDb: -6,
  burnSubtitles: false,
}

export const SUPPORTED_REMAKE_MODELS: Array<{
  id: RemakeVideoModel
  label: string
  family: 'seedance' | 'happywan'
  maxSec: number
}> = [
  { id: 'happywan', label: 'HappyWan Edit（默认推荐 · 写实真人视频编辑）', family: 'happywan', maxSec: 15.0 },
  { id: 'happywan-prime', label: 'HappyWan Prime Edit（旗舰画质视频编辑）', family: 'happywan', maxSec: 15.0 },
  { id: 'seedance-2-6-flash-261215', label: 'Seedance 2.6 Flash（字节新一代极速编辑）', family: 'seedance', maxSec: 28.0 },
  { id: 'seedance-2-6-261215', label: 'Seedance 2.6（字节新一代旗舰编辑）', family: 'seedance', maxSec: 28.0 },
  { id: 'seedance-2-5-260628', label: 'Seedance 2.5（字节长镜编辑）', family: 'seedance', maxSec: 28.0 },
  { id: 'seedance-2-0-fast-260128', label: 'Seedance 2.0 Fast（字节视频编辑）', family: 'seedance', maxSec: 14.8 },
  { id: 'seedance-2-0-260128', label: 'Seedance 2.0（字节标准编辑）', family: 'seedance', maxSec: 14.8 },
  { id: 'seedance-2-0-mini-260615', label: 'Seedance 2.0 Mini（字节轻量编辑）', family: 'seedance', maxSec: 14.8 },
]

export interface RemakeLookAsset {
  lookId: string             // e.g. 'base' | 'ocean_surfwear' | 'bedroom_pajamas' | 'gala_gown'
  label: string              // e.g. '白蓝拉链冲浪防晒服套装'
  sceneTags: string[]        // e.g. ['ocean', 'underwater', 'surf']
  outfitDesc: string         // 精确服装剪裁、色号、伤痕/湿润状态锚点
  sourceRefPath?: string | null // 原片首次出现该造型的角色参考帧
  imagePath?: string | null  // 已生成的欧美换装定妆照（相对 DATA_ROOT）
  createdInEpisodeNo: number
  usedEpisodes?: number[]
  updatedAt: string
}

export interface RemakeDubCue {
  index: number
  startSec: number
  endSec: number
  speaker?: string
  mode?: 'spoken' | 'os'
  sourceText?: string
  targetText: string
}

export interface RemakeSegmentCharacterBinding {
  characterId: number
  charKey: string
  lookId: string             // 锁定的造型键（优先命中跨集已有造型定妆照，不再靠文字盲猜！）
  originalLocator: string    // 原片该段中此角色的服装/站位/持物定位
}

export interface RemakeDialogueLine {
  id: number
  startSec: number           // 相对整集秒数
  endSec: number
  speaker: string
  mode: 'spoken' | 'os'
  visibility: 'onscreen' | 'partial_offscreen' | 'offscreen'
  visibleSpeakerCharId?: number | null
  sourceText: string
  targetText: string         // 原译文
  isochronicText: string     // 等音节/等停顿口型译文（防模型念崩或静音空张嘴）
  emotion: string
}

export interface RemakeSegmentDirectorPlan {
  isUnmannedShot: boolean
  shotBeats: string[]
  sfxBeats: string[]
  nonSpeechMouthEvents: Array<string | { t?: string; character?: string; action?: string }>
  visualToneShifts: string
  sceneTransitionNote?: string
  audioAtmosphere: string
  keyPropsSummary: string
  chineseTextToErase: string
  /** 剧情内虚拟影像/全息投影/系统界面/手机电脑屏幕/实体标牌上的中文 → 目标语种本地化替换项（保留载体与版式，严禁擦成空白框） */
  inWorldTextReplacements?: Array<{
    carrier: string
    targetText: string
  }>
  actionSummary: string
  newLookHints?: Array<{
    characterId: number
    lookId: string
    label: string
    outfitDesc: string
    sceneTags: string[]
    anchorSec?: number
  }>
  usedMultimodalAudio?: boolean
  directorModelUsed?: string
}

export type EpisodeContinuityMode =
  | 'series_opening'
  | 'seamless_continuation'
  | 'scene_cut_non_contiguous'
  | 'flashback_or_mixed'

export interface RemakeEpisodeContinuityLink {
  mode: EpisodeContinuityMode
  reason: string
  prevEpisodeNo?: number | null
  inheritsPrevEndingLook: boolean
  inheritedSceneKeys: string[]
  reusedFromEpisodes: number[]
  reusedAssetsSummary: string
  openingState: string
  endingState: string
  plotSummary: string
  directorModel: string
  updatedAt: string
}

export interface RemakeDirectorMemory {
  seriesPremise: string
  visualStyleBible: string
  characterMemories: Array<{
    charKey: string
    name: string
    rolePosition: string
    relationships: string
    originalVisualFingerprint: string
    knownLooks: Array<{
      lookId: string
      label: string
      outfitDesc: string
      episodes: number[]
      applicableScenes: string[]
    }>
    latestState: {
      episodeNo: number
      lookId: string
      condition: string
    }
  }>
  sceneMemories: Array<{
    sceneKey: string
    name: string
    spatialLayout: string
    lightingMood: string
    episodes: number[]
  }>
  propMemories: Array<{
    propKey: string
    name: string
    category: string
    appearance: string
    stateHistory: Array<{ episodeNo: number; status: string; notes: string }>
  }>
  episodeLogs: Array<{
    episodeNo: number
    title: string
    continuityMode: EpisodeContinuityMode
    continuityReason: string
    reusedFromEpisodes: number[]
    reusedAssetsSummary: string
    plotSummary: string
    openingState: string
    endingState: string
    directorModel: string
    updatedAt: string
  }>
  updatedAt: string
}

export interface RemakeMissingAssetWarning {
  role: 'character' | 'scene' | 'prop' | 'voice'
  entityId: number
  entityKey: string
  lookId?: string
  label: string
  reason: string
}

export interface CompiledRemakeSlotInput {
  kind: 'image' | 'video' | 'audio'
  slot: number
  tag: string
  role:
    | 'character_look'
    | 'character_base'
    | 'scene_master'
    | 'prop_master'
    | 'reference_video_silent'
    | 'reference_video_with_audio'
    | 'reference_video_dubbed'
    | 'voice_sample'
  entityId?: number
  entityKey?: string
  lookId?: string
  label: string
  subLabel?: string
  path: string
}

export interface RemakeCompiledInputsPayload {
  model: string
  referenceMode: RemakeReferenceMode
  inputs: CompiledRemakeSlotInput[]
  missingAssets: RemakeMissingAssetWarning[]
}

export interface RemakeContinuityLedger {
  episodeNo: number
  characterStates: Array<{
    charKey: string
    name: string
    activeLookId: string
    injuryOrCondition: string
    holdingProps: string[]
  }>
  propStates: Array<{
    propKey: string
    name: string
    status: string // e.g. 'intact' | 'broken' | 'lost'
    notes: string
  }>
  endingSummary: string
  updatedAt: string
}

export interface RemakeVisualQaReport {
  pass: boolean
  score: number
  identityScore: number
  wardrobeConsistencyScore: number
  lipMotionScore: number
  failedChecks: string[]
  issues: string[]
  retryHint: string
  summary: string
  checkedAt: string
}

export interface RemakeAudioQaReport {
  pass: boolean
  wordOverlapScore: number   // 0..1
  expectedText: string
  heardText: string
  detectedGlitches: string[] // e.g. ['repetition', 'garbled_scream', 'missing_words']
  recommendedTrackChoice: RemakeAudioTrackChoice
  summary: string
  checkedAt: string
}

export interface RemakeJobState {
  type: 'dub' | 'analyze' | 'auto_cast' | 'prepare_assets' | 'render' | 'export'
  episodeId?: number
  status: 'running' | 'completed' | 'failed' | 'cancelled'
  progress: number
  message: string
  startedAt: string
  updatedAt: string
  error?: string
}

/** 复刻工作室视频生成并发度硬上限：严格控制在 5 以下（1..4） */
export const REMAKE_MAX_CONCURRENCY = 4

export function clampRemakeConcurrency(val?: unknown): number {
  const num = Number(val)
  if (!Number.isFinite(num) || num <= 0) return DEFAULT_REMAKE_SETTINGS.concurrency
  return Math.min(REMAKE_MAX_CONCURRENCY, Math.max(1, Math.floor(num)))
}

export function parseRemakeSettings(raw?: string | null): RemakeSettings {
  if (!raw) return { ...DEFAULT_REMAKE_SETTINGS }
  try {
    const obj = JSON.parse(raw)
    const rawRes = String(obj.resolution || '').trim().toLowerCase()
    const resolution: RemakeSettings['resolution'] =
      rawRes === '480p' || rawRes === '720p' || rawRes === '1080p'
        ? (rawRes as RemakeSettings['resolution'])
        : DEFAULT_REMAKE_SETTINGS.resolution
    const referenceMode: RemakeReferenceMode =
      obj.referenceMode === 'reference' ? 'reference' : 'edit'
    const rawEditAudio = String(obj.editAudioMode || '').trim().toLowerCase()
    const editAudioMode: RemakeEditAudioMode =
      rawEditAudio === 'dubbed' || rawEditAudio === 'silent' || rawEditAudio === 'source'
        ? (rawEditAudio as RemakeEditAudioMode)
        : (obj.keepSourceAudioInEdit === true ? 'source' : DEFAULT_REMAKE_SETTINGS.editAudioMode)
    const keepSourceAudioInEdit = editAudioMode === 'source'
    return {
      maxSegmentSec: Math.min(28, Math.max(6, Number(obj.maxSegmentSec ?? DEFAULT_REMAKE_SETTINGS.maxSegmentSec) || 14.8)),
      resolution,
      referenceMode,
      editAudioMode,
      keepSourceAudioInEdit,
      concurrency: clampRemakeConcurrency(obj.concurrency ?? DEFAULT_REMAKE_SETTINGS.concurrency),
      enableVisualQa: obj.enableVisualQa !== false,
      enableAudioQa: obj.enableAudioQa !== false,
      maxQaAttempts: 1,
      autoGenerateLookSheets: obj.autoGenerateLookSheets !== false,
      autoGenerateProps: obj.autoGenerateProps !== false,
      bgmDuckDb: Number.isFinite(Number(obj.bgmDuckDb)) ? Math.min(0, Math.max(-18, Number(obj.bgmDuckDb))) : -6,
      burnSubtitles: Boolean(obj.burnSubtitles),
    }
  } catch {
    return { ...DEFAULT_REMAKE_SETTINGS }
  }
}

export function isSeedanceModel(model?: string | null): boolean {
  return /^(?:doubao-)?seedance-2/i.test(String(model || '').trim())
}

export function isSeedance25Model(model?: string | null): boolean {
  return /^(?:doubao-)?seedance-2-[56]/i.test(String(model || '').trim())
}

export function isHappyWanModel(model?: string | null): boolean {
  return /^happywan(?:-[\w.]+)?$/i.test(String(model || '').trim())
}

export function normalizeRemakeVideoModel(raw?: string | null): RemakeVideoModel {
  const s = String(raw || '').trim().toLowerCase()
  if ((s.includes('seedance-2-6') || s.includes('2.6')) && s.includes('flash')) return 'seedance-2-6-flash-261215'
  if (s.includes('seedance-2-6') || s.includes('2.6')) return 'seedance-2-6-261215'
  if (s.includes('seedance-2-5') || s.includes('2.5')) return 'seedance-2-5-260628'
  if (s.includes('seedance-2-0-mini') || s.includes('2.0-mini')) return 'seedance-2-0-mini-260615'
  if (s.includes('seedance-2-0-fast') || s.includes('2.0-fast')) return 'seedance-2-0-fast-260128'
  if (/^(?:doubao-)?seedance-2-0-\d{6}$/.test(s) || s === 'seedance-2.0') return 'seedance-2-0-260128'
  if (s.includes('happywan-prime')) return 'happywan-prime'
  if (s.includes('happywan')) return 'happywan'
  return DEFAULT_REMAKE_VIDEO_MODEL
}

export function isPrivacyRealPersonError(msg: string): boolean {
  const low = String(msg || '').toLowerCase()
  if (low.includes('privacyinformation') || low.includes('may contain real person')) return true
  if ((low.includes('inputimagesensitivecontentdetected') || low.includes('inputvideosensitivecontentdetected'))
    && (low.includes('real person') || low.includes('privacy'))) {
    return true
  }
  return false
}

export function isSeedanceAudioDurationError(msg: string): boolean {
  const low = String(msg || '').toLowerCase()
  return low.includes('audio duration') && (low.includes('15.2') || low.includes('invalidparameter') || low.includes('seedance'))
}

export function isIpInfringementError(msg: string): boolean {
  const low = String(msg || '').toLowerCase()
  return low.includes('ipinfringement') || low.includes('iprerror') || low.includes('ip infringement')
}

export function isModerationSafetyError(msg: string): boolean {
  const low = String(msg || '').toLowerCase()
  return [
    'sensitivecontentdetected', 'content_policy', 'safety', 'moderation', 'nsfw',
    'inappropriate', 'ipinfringement', 'iprerror', '违规', '敏感', '审核', '侵权',
  ].some(k => low.includes(k))
}

export function parseJsonSafe<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback
  try {
    const v = JSON.parse(raw)
    return (v === null || v === undefined) ? fallback : (v as T)
  } catch {
    return fallback
  }
}

export function slugifyAssetKey(raw: string, prefix: string): string {
  const ascii = String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32)
  if (ascii) return ascii
  let hash = 0
  for (const ch of String(raw || prefix)) hash = ((hash * 31) + ch.charCodeAt(0)) >>> 0
  return `${prefix}_${hash.toString(36).slice(0, 6)}`
}
