/**
 * 分镜故事板（图1 电影多格叙事台本 + 图2《场景与走位设计》站位骨架故事板）
 * + 多模态视觉（VLM）看图精写视频提示词 + 前镜视频结尾帧上下文衔接服务
 *
 * 完整流水线：
 * 1. 复杂多人/多机位场景可先推演并生成「图2 站位骨架故事板（场景与走位设计）」（写入 storyboards.blocking_image / blocking_prompt / staging_json）
 * 2. 基于分镜 description / image_prompt + 绑定的场景/角色(含造型卡)/道具原图（+ 站位骨架图），
 *    生成「图1 电影级多格叙事分镜故事板」（含镜号、景别递进角标、底部时间码场记栏，写入 storyboards.composed_image）
 * 3. 故事板落盘后，自动调用多模态视觉模型同时读取「图1 分镜故事板 + 图2 站位骨架 + 上一镜视频结尾帧 + 绑定资产参考图」，
 *    重写高信息密度 video_prompt（并严格剥离分镜边框/角标，保证视频成片为纯电影画面）
 * 4. 顺序链式视频生成时，在上一镜视频落盘并提取 _tail.jpg 后，通过 syncNextShotPromptWithPrevTail
 *    将上一镜结尾帧的姿态、左右站位、视线与光影状态注入下一镜 video_prompt 上下文并绑定 @上一镜尾帧
 */
import fs from 'node:fs'
import { and, asc, eq, isNull } from 'drizzle-orm'
import { db, schema } from '../db/index.js'
import { now } from '../utils/response.js'
import { getAbsolutePath, readImageAsCompressedDataUrl } from '../utils/storage.js'
import { extractVideoTailFrame } from '../utils/video-poster.js'
import { fetchWithConnectRetry } from '../utils/http-client.js'
import { logTaskError, logTaskProgress, logTaskStart, logTaskSuccess, logTaskWarn } from '../utils/task-logger.js'
import { getActiveConfig, getConfigById, getTextProviderBaseUrl, isOfficialProvider, parseConfigMaxConcurrency, parseConfigTemperature, type AIConfig } from './ai.js'
import { getDramaStylePrompt } from './style-preset.js'
import { getStylingsByCharacterIds } from './character-stylings.js'
import { resolveVoiceMentions } from './character-voice-references.js'
import { resolveEpisodeVideoCapability, type VideoModelCapability } from './video-model-capabilities.js'
import { generateImage } from './generation.js'
import {
  listEnabledLibrarySkills,
  loadVideoModelPromptSkill,
  readSkillBody,
  readSkillReferenceFile,
  VIDEO_MODEL_SKILL_ID_SET,
} from '../agents/skills.js'
import { applyOpenAICompatibleThinkingBody } from './thinking-bridge.js'

const VISION_MODEL_RE = /(omni|vl\b|-vl-|vision|qwen(?:3\.[7-9]|4)|glm-5\.(?:3-flash|4)|kimi-k(?:2\.5|3)|gpt-4o|gpt-4\.1|gpt-[5-9]|gemini|claude-(?:[3-9]|opus|sonnet|haiku)|pixtral|minimax-m3)/i
const PURE_TEXT_MODEL_RE = /^(?:deepseek-(?:chat|reasoner|v3|v4|flash)|qwen.*coder)/i

function visionModelTier(model: string): number {
  const m = String(model || '').trim()
  if (/(omni-flash|-vl-|vl\b|vision|gemini-.*flash|gpt-4o-mini|pixtral)/i.test(m)) return 1
  if (/(omni|gpt-4o|gpt-4\.1|gpt-[5-9]|gemini|claude-(?:[3-9]|opus|sonnet|haiku)|kimi-k(?:2\.5|3)|glm-5\.(?:3-flash|4)|minimax-m3)/i.test(m)) return 2
  if (/qwen(?:3\.[7-9]|4)/i.test(m)) return 3
  return 99
}
const VOICE_TOKEN_RE = /#[^\s#@，。！？；、：,.!?;:「」“”"'（）()[\]{}<>]{1,100}/gu
const COMPLEX_BLOCKING_CUE_RE = /对峙|抢|夺|包围|婚礼|宴会|礼堂|教堂|人群|宾客|追逐|打斗|过肩|正反打|转身|走向|冲上|递给|交出|推门|围观|站位|走位|机位|confront|crowd|wedding|banquet|hall|church|chase|fight|over-the-shoulder|hand over|walk toward|surround|blocking/i

export interface StagingElement {
  id: string
  kind: 'character' | 'prop' | 'group'
  ref_id?: number
  name: string
  prop_note?: string
  posture?: string
  position_lock?: boolean
  depth: 'background' | 'midground' | 'foreground'
  horizontal: 'left' | 'center' | 'right'
  x: number
  y: number
  facing?: string
  move_to_x?: number
  move_to_y?: number
  move_note?: string
}

export interface StagingCamera {
  number: number
  label: string
  shot_type: string
  angle: string
  x: number
  y: number
  target_x: number
  target_y: number
}

export type StagingCameraAxis = 'forward' | 'reverse' | 'side_left' | 'side_right' | 'overhead'

export interface StagingPlanSpec {
  is_complex: boolean
  sequence_id?: string
  sub_zone?: string
  crowd_state?: string
  camera_axis?: StagingCameraAxis | string
  background_behind_subject?: string
  scene_layout: string
  elements: StagingElement[]
  cameras: StagingCamera[]
  notes?: string
}

export interface PrevTailContinuityGateResult {
  allowed: boolean
  reason: string
}

export interface StoryboardBoundRef {
  kind: 'scene' | 'character' | 'prop'
  id: number
  name: string
  imageUrl: string | null
  description: string
  hasVoice?: boolean
  voiceAudioUrl?: string | null
}

export interface StoryboardAssetContext {
  storyboard: typeof schema.storyboards.$inferSelect
  episode: typeof schema.episodes.$inferSelect
  drama: typeof schema.dramas.$inferSelect
  scene: typeof schema.scenes.$inferSelect | null
  refs: StoryboardBoundRef[]
  readyRefs: StoryboardBoundRef[]
  validVoiceCharacters: Array<{ name: string; voiceAudioUrl: string | null; bound: boolean }>
  validVoiceNames: Set<string>
  panelCount: number
  aspectRatio: string
  language: string
  episodeStartSec: number
  prevStoryboard: typeof schema.storyboards.$inferSelect | null
  prevTailFrameUrl: string | null
  prevTailGate: PrevTailContinuityGateResult
  stagingPlan: StagingPlanSpec
  hasExplicitStaging: boolean
  isComplexBlocking: boolean
}

export interface ParsedStoryboardPanel {
  index: number
  shotNumberLabel: string
  shotScale: string
  timecode: string
  caption: string
  visualDetail: string
}

/** 正在自动执行 VLM 看图重写提示词的分镜集合（episodeId -> Set<storyboardId>） */
const activeRewritesByEpisode = new Map<number, Set<number>>()
const activeRewritePromises = new Map<number, Promise<void>>()

function markRewriteActive(episodeId: number, storyboardId: number, active: boolean) {
  let set = activeRewritesByEpisode.get(episodeId)
  if (active) {
    if (!set) {
      set = new Set<number>()
      activeRewritesByEpisode.set(episodeId, set)
    }
    set.add(storyboardId)
  } else if (set) {
    set.delete(storyboardId)
    if (!set.size) activeRewritesByEpisode.delete(episodeId)
  }
}

export function getRewritingStoryboardIdsForEpisode(episodeId: number): number[] {
  return [...(activeRewritesByEpisode.get(episodeId) || [])]
}

export function isStoryboardRewriting(storyboardId: number): boolean {
  for (const set of activeRewritesByEpisode.values()) {
    if (set.has(storyboardId)) return true
  }
  return false
}

export function formatTimecodeHMS(totalSeconds: number): string {
  const sec = Math.max(0, Math.floor(Number.isFinite(totalSeconds) ? totalSeconds : 0))
  const h = Math.floor(sec / 3600)
  const m = Math.floor((sec % 3600) / 60)
  const s = sec % 60
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

/** 根据子镜头描述推算多格故事板格数（2~4 格，保证每镜画出连续动态演进） */
export function countStoryboardPanels(description?: string | null): number {
  const text = String(description || '').trim()
  if (!text) return 2
  const matches = text.match(/【(?:镜头|分镜|画面)\s*\d+】|\[(?:Shot|Panel|镜头)\s*\d+\]|(?:^|\n)\s*(?:Panel|Shot|镜号)\s*\d+\s*[:：]?/gim)
  if (matches?.length) {
    return Math.min(4, Math.max(2, matches.length))
  }
  const lines = text.split(/\n+/).map(l => l.trim()).filter(Boolean)
  if (lines.length >= 4) return 4
  if (lines.length === 3) return 3
  return 2
}

/**
 * 为多格连续故事板选择最匹配的画布尺寸（保证每个子格自身接近目标画幅，且满足 Seedream 2K 像素下限）：
 * - 9:16 竖屏：2~3 格 → 1920x1080（1×2 / 1×3 横排竖格）；4 格 → 1080x1920（2×2 竖格）
 * - 16:9 横屏：2 格 → 1080x1920（2×1 竖排横格）；3~4 格 → 1920x1080（2×2 横格）
 */
export function resolveStoryboardSheetSize(aspectRatio?: string | null, panelCount = 3): string {
  const isPortrait = String(aspectRatio || '9:16').trim() === '9:16'
  if (isPortrait) {
    return panelCount >= 4 ? '1080x1920' : '1920x1080'
  }
  return panelCount <= 2 ? '1080x1920' : '1920x1080'
}

export function describeStoryboardLayout(aspectRatio: string, panelCount: number, isZh: boolean): string {
  const isPortrait = aspectRatio === '9:16'
  if (isZh) {
    if (isPortrait) {
      return panelCount >= 4
        ? '2×2 四格连续竖屏（9:16）电影分镜故事板台本，从左上→右上→左下→右下依次呈现 4 个镜头画面'
        : `1×${panelCount} 横向并排的 ${panelCount} 格连续竖屏（9:16）电影分镜故事板台本，从左到右依次呈现 ${panelCount} 个镜头画面`
    }
    return panelCount <= 2
      ? '2×1 上下两格连续横屏（16:9）电影分镜故事板台本，从上到下依次呈现 2 个镜头画面'
      : `2×2 四格连续横屏（16:9）电影分镜故事板台本，从左上→右上→左下→右下依次呈现 ${panelCount} 个镜头画面`
  }
  if (isPortrait) {
    return panelCount >= 4
      ? '2x2 four-panel sequential vertical (9:16) cinematic storyboard sheet reading top-left → top-right → bottom-left → bottom-right'
      : `1x${panelCount} horizontal strip of ${panelCount} tall vertical (9:16) sequential cinematic storyboard panels reading strictly left-to-right`
  }
  return panelCount <= 2
    ? '2x1 vertical stack of 2 widescreen (16:9) sequential cinematic storyboard panels reading top-to-bottom'
    : `2x2 grid of ${panelCount} widescreen (16:9) sequential cinematic storyboard panels reading top-left to bottom-right`
}

/** 判定该分镜是否为适合先画「图2 站位骨架故事板（场景与走位设计）」的复杂调度镜头 */
export function detectComplexBlockingShot(input: {
  characterCount: number
  propCount?: number
  panelCount?: number
  description?: string | null
  atmosphere?: string | null
  blockingImage?: string | null
}): boolean {
  if (String(input.blockingImage || '').trim()) return true
  if (input.characterCount >= 3) return true
  const text = `${input.description || ''}\n${input.atmosphere || ''}`
  if (input.characterCount >= 2 && (COMPLEX_BLOCKING_CUE_RE.test(text) || (input.propCount || 0) >= 1 || (input.panelCount || 0) >= 3)) {
    return true
  }
  return false
}

export function parseStagingJson(raw?: string | null): StagingPlanSpec | null {
  const s = String(raw || '').trim()
  if (!s) return null
  try {
    const parsed = JSON.parse(s)
    if (!parsed || typeof parsed !== 'object') return null
    const elements: StagingElement[] = Array.isArray(parsed.elements)
      ? parsed.elements.map((el: any, idx: number) => {
          const x = Number.isFinite(Number(el.x)) ? Math.min(95, Math.max(5, Number(el.x))) : 50
          const y = Number.isFinite(Number(el.y)) ? Math.min(95, Math.max(5, Number(el.y))) : 50
          const zone = coordsToZone(x, y)
          return {
            id: String(el.id || `el_${idx + 1}`),
            kind: el.kind === 'prop' || el.kind === 'group' ? el.kind : 'character',
            ref_id: Number.isFinite(Number(el.ref_id)) ? Number(el.ref_id) : undefined,
            name: String(el.name || '').trim() || `元素${idx + 1}`,
            prop_note: el.prop_note ? String(el.prop_note).trim() : undefined,
            posture: el.posture ? String(el.posture).trim() : undefined,
            position_lock: typeof el.position_lock === 'boolean' ? el.position_lock : undefined,
            depth: el.depth === 'background' || el.depth === 'foreground' || el.depth === 'midground' ? el.depth : zone.depth,
            horizontal: el.horizontal === 'left' || el.horizontal === 'right' || el.horizontal === 'center' ? el.horizontal : zone.horizontal,
            x,
            y,
            facing: el.facing ? String(el.facing).trim() : undefined,
            move_to_x: Number.isFinite(Number(el.move_to_x)) ? Number(el.move_to_x) : undefined,
            move_to_y: Number.isFinite(Number(el.move_to_y)) ? Number(el.move_to_y) : undefined,
            move_note: el.move_note ? String(el.move_note).trim() : undefined,
          }
        })
      : []
    const cameras: StagingCamera[] = Array.isArray(parsed.cameras)
      ? parsed.cameras.map((cam: any, idx: number) => ({
          number: Number.isFinite(Number(cam.number)) ? Number(cam.number) : idx + 1,
          label: String(cam.label || `机位${idx + 1}`).trim(),
          shot_type: String(cam.shot_type || '中景').trim(),
          angle: String(cam.angle || '平视').trim(),
          x: Number.isFinite(Number(cam.x)) ? Math.min(95, Math.max(5, Number(cam.x))) : (idx % 2 === 0 ? 18 : 82),
          y: Number.isFinite(Number(cam.y)) ? Math.min(95, Math.max(5, Number(cam.y))) : 84,
          target_x: Number.isFinite(Number(cam.target_x)) ? Number(cam.target_x) : 50,
          target_y: Number.isFinite(Number(cam.target_y)) ? Number(cam.target_y) : 35,
        }))
      : []
    const rawAxis = String(parsed.camera_axis || '').trim().toLowerCase()
    return {
      is_complex: Boolean(parsed.is_complex),
      sequence_id: parsed.sequence_id ? String(parsed.sequence_id).trim() : undefined,
      sub_zone: parsed.sub_zone ? String(parsed.sub_zone).trim() : undefined,
      crowd_state: parsed.crowd_state ? String(parsed.crowd_state).trim() : undefined,
      camera_axis: rawAxis || undefined,
      background_behind_subject: parsed.background_behind_subject ? String(parsed.background_behind_subject).trim() : undefined,
      scene_layout: String(parsed.scene_layout || '').trim(),
      elements,
      cameras,
      notes: parsed.notes ? String(parsed.notes).trim() : undefined,
    }
  } catch {
    return null
  }
}

export function coordsToZone(x: number, y: number): {
  depth: 'background' | 'midground' | 'foreground'
  horizontal: 'left' | 'center' | 'right'
} {
  const depth = y < 34 ? 'background' : y > 66 ? 'foreground' : 'midground'
  const horizontal = x < 34 ? 'left' : x > 66 ? 'right' : 'center'
  return { depth, horizontal }
}

const STAGING_LOCK_ZH_RE = /^【场次环境与站位硬锁】[^\n]*\n?/gm
const STAGING_LOCK_EN_RE = /^\[Scene State & Blocking Lock\][^\n]*\n?/gim

function normalizeSubZoneToken(raw?: string | null): string {
  return String(raw || '').replace(/[\s·\-—_，,。.:：()（）[\]【】]/g, '').toLowerCase().trim()
}

function detectSubZoneBucket(text: string): string | null {
  const s = String(text || '')
  if (!s.trim()) return null
  if (/(?:主席台|演讲台|讲台|舞台中央|台上|podium|stage\s*center)/i.test(s)) return 'stage_podium'
  if (/(?:大门外|台阶|石阶|广场|室外|outdoor\s*steps?|plaza)/i.test(s)) return 'outer_steps'
  if (/(?:过道|走廊|通道|aisle|corridor|hallway)/i.test(s)) return 'aisle_corridor'
  if (/(?:门口|门前|大门|推门|doorway|entrance\s*door)/i.test(s)) return 'doorway'
  if (/(?:倒数第.{1,3}排|座位区|座椅区|观众席|台下座位|前排座位|后排座位|seats?\s*section|audience\s*row)/i.test(s)) return 'audience_seats'
  return null
}

/** 按优先级解析物理子区域桶：显式 sub_zone > 分镜 location > 标题与画面描述（防“坐在后排望向台上”被误判为主席台） */
function resolveStoryboardSubZoneBucket(input: {
  subZone?: string | null
  location?: string | null
  title?: string | null
  description?: string | null
}): string | null {
  return (
    detectSubZoneBucket(String(input.subZone || ''))
    || detectSubZoneBucket(String(input.location || ''))
    || detectSubZoneBucket([input.title, String(input.description || '').slice(0, 140)].filter(Boolean).join(' '))
  )
}

function formatPostureLabel(posture: string | undefined, isZh: boolean): string {
  const p = String(posture || '').trim().toLowerCase()
  if (!p) return ''
  if (p === 'seated' || p === 'sitting' || p.includes('坐')) return isZh ? '坐姿锁定未起身' : 'seated (locked)'
  if (p === 'standing' || p.includes('站')) return isZh ? '站姿锁定' : 'standing (locked)'
  if (p === 'walking' || p.includes('走') || p.includes('行')) return isZh ? '行走移动中' : 'walking'
  if (p === 'crouching' || p.includes('蹲')) return isZh ? '蹲姿' : 'crouching'
  if (p === 'lying' || p.includes('躺')) return isZh ? '躺姿' : 'lying'
  return posture!.trim()
}

/** 剥离已注入的【场次环境与站位硬锁】行（保证重试/二次提交幂等不重复） */
export function stripStagingLockDirective(prompt: string): string {
  return String(prompt || '')
    .replace(STAGING_LOCK_ZH_RE, '')
    .replace(STAGING_LOCK_EN_RE, '')
    .trim()
}

/**
 * 将结构化 `staging_json` 确定性编译为视频模型高优先级硬约束行：
 * 1. 解耦 `@场景名` 空镜参考图（仅继承建筑结构材质与主光色温，强制覆写场内动态人群/陈设状态）；
 * 2. 锁定当前物理子区域、每位角色的屏幕/空间坐标与坐站姿态（防无故起身走动或左右跳位）；
 * 3. 锁定当前机位朝向下人物背后的固定参照物与禁项（防反打时把前方舞台大屏画到背后）。
 */
export function compileStagingLockDirective(
  plan: StagingPlanSpec | null | undefined,
  opts: { sceneName?: string | null; isZh?: boolean; boundCharacterIds?: number[] } = {},
): string {
  if (!plan) return ''
  const isZh = opts.isZh !== false
  const subZone = String(plan.sub_zone || '').trim()
  const crowdState = String(plan.crowd_state || '').trim()
  const bgBehind = String(plan.background_behind_subject || '').trim()
  const boundIdSet = opts.boundCharacterIds?.length ? new Set(opts.boundCharacterIds) : null

  const charElements = (plan.elements || []).filter(el => {
    if (el.kind !== 'character') return false
    if (boundIdSet && el.ref_id != null && !boundIdSet.has(el.ref_id)) return false
    return true
  })

  const hasMeaningfulSpatial = Boolean(
    subZone || crowdState || bgBehind || charElements.some(el => el.posture || el.position_lock !== undefined || el.facing),
  )
  if (!hasMeaningfulSpatial) return ''

  const parts: string[] = []
  const cleanScene = String(opts.sceneName || '').trim()

  if (cleanScene && crowdState) {
    parts.push(
      isZh
        ? `@${cleanScene} 参考图仅继承建筑材质与主光结构，场内动态环境强制锁定为：${crowdState}（严禁退化为参考空镜的无人空座/空场状态）`
        : `@${cleanScene} reference is strictly for architecture/materials/lighting only; override live occupancy to: ${crowdState} (never revert to the empty-scene reference state)`,
    )
  } else if (crowdState) {
    parts.push(
      isZh
        ? `场内动态环境强制锁定为：${crowdState}（严禁退化为无人空场）`
        : `Live environment state locked: ${crowdState} (never revert to an empty room)`,
    )
  }

  if (subZone) {
    parts.push(isZh ? `当前物理子区域：${subZone}` : `Active sub-zone: ${subZone}`)
  }

  if (charElements.length > 0) {
    const horizMapZh = { left: '居左', center: '居中', right: '居右' } as const
    const depthMapZh = { foreground: '前景', midground: '中景', background: '后景' } as const
    const charDesc = charElements.map(el => {
      const postureTxt = formatPostureLabel(el.posture, isZh)
      const hasWalk = Boolean(el.move_to_x != null || el.move_to_y != null || (el.move_note && /走|移|起身|迈步|walk|stand up/i.test(el.move_note)))
      const lockTxt = !hasWalk && el.position_lock !== false
        ? (isZh ? '，严禁擅自起身走动或左右换位' : ', locked in place without unscripted movement')
        : (el.move_note ? (isZh ? `，动线：${el.move_note}` : `, move: ${el.move_note}`) : '')
      if (isZh) {
        const meta = [
          `${horizMapZh[el.horizontal]}/${depthMapZh[el.depth]}(x=${el.x}%)`,
          postureTxt,
          el.facing ? `${el.facing}` : '',
        ].filter(Boolean).join('，')
        return `${el.name}（${meta}${lockTxt}）`
      }
      const meta = [
        `${el.horizontal}/${el.depth}(x=${el.x}%)`,
        postureTxt,
        el.facing || '',
      ].filter(Boolean).join(', ')
      return `${el.name} (${meta}${lockTxt})`
    }).join(isZh ? '；' : '; ')
    parts.push(isZh ? `人物站位与姿态锁定：${charDesc}` : `Character blocking lock: ${charDesc}`)
  }

  if (bgBehind) {
    parts.push(isZh ? `主体背后背景锚定：${bgBehind}` : `Background behind subject: ${bgBehind}`)
  }

  if (!parts.length) return ''
  const prefix = isZh ? '【场次环境与站位硬锁】' : '[Scene State & Blocking Lock] '
  return `${prefix}${parts.join(isZh ? '；' : '; ')}。`
}

/** 幂等注入【场次环境与站位硬锁】行（置于【前镜衔接】之后或首行） */
export function injectStagingLockDirective(existingPrompt: string, directive: string): string {
  const cleanDirective = directive.replace(/\r?\n/g, ' ').trim()
  const stripped = stripStagingLockDirective(existingPrompt)
  if (!cleanDirective) return stripped
  if (!stripped) return cleanDirective
  const lines = stripped.split('\n')
  if (lines[0] && (lines[0].startsWith('【前镜衔接】') || /^\[Prev-Shot Continuity\]/i.test(lines[0]))) {
    return [lines[0], cleanDirective, ...lines.slice(1)].join('\n')
  }
  return `${cleanDirective}\n${stripped}`
}

function areSubZonesCompatible(rawA?: string | null, rawB?: string | null): boolean {
  const stripParens = (s?: string | null) =>
    String(s || '')
      .replace(/[（(][^）)]*[）)]/g, '')
      .trim()
  const normA = normalizeSubZoneToken(stripParens(rawA))
  const normB = normalizeSubZoneToken(stripParens(rawB))
  if (!normA || !normB) return true
  if (normA === normB) return true
  const minLen = Math.min(normA.length, normB.length)
  if (minLen >= 3 && (normA.includes(normB) || normB.includes(normA))) return true
  let commonPrefix = 0
  while (commonPrefix < minLen && normA[commonPrefix] === normB[commonPrefix]) commonPrefix++
  return commonPrefix >= 3
}

/**
 * 三重同源门控：判定上一镜视频结尾帧（@上一镜尾帧）是否允许传入当前镜：
 * 1. 同场景 + 同物理子区域（如从“主席台讲台”切到“倒数第三排座位区”立即拦截，防止人物瞬移上讲台）；
 * 2. 出场核心角色有交集（如上镜仅[校长]、本镜[林小舟, 许念]无交集，立即拦截）；
 * 3. 机位轴线未发生 180° 正反打翻转（forward ↔ reverse / side_left ↔ side_right 立即拦截）。
 */
export function evaluatePrevTailContinuityGate(input: {
  prevStoryboard: { sceneId?: number | null; location?: string | null; title?: string | null; description?: string | null }
  currStoryboard: { sceneId?: number | null; location?: string | null; title?: string | null; description?: string | null }
  prevPlan?: StagingPlanSpec | null
  currPlan?: StagingPlanSpec | null
  prevCharacterIds: number[]
  currCharacterIds: number[]
}): PrevTailContinuityGateResult {
  const { prevStoryboard, currStoryboard, prevPlan, currPlan, prevCharacterIds, currCharacterIds } = input

  // 1. 跨场景直接拦截
  if (prevStoryboard.sceneId && currStoryboard.sceneId && prevStoryboard.sceneId !== currStoryboard.sceneId) {
    return { allowed: false, reason: 'cross_scene' }
  }

  // 2a. 语义子区域桶比对优先（防止“礼堂主席台讲台区”误串到“礼堂倒数第三排座位区”）
  const prevBucket = resolveStoryboardSubZoneBucket({
    subZone: prevPlan?.sub_zone,
    location: prevStoryboard.location,
    title: prevStoryboard.title,
    description: prevStoryboard.description,
  })
  const currBucket = resolveStoryboardSubZoneBucket({
    subZone: currPlan?.sub_zone,
    location: currStoryboard.location,
    title: currStoryboard.title,
    description: currStoryboard.description,
  })
  if (prevBucket && currBucket && prevBucket !== currBucket) {
    return { allowed: false, reason: `sub_zone_bucket_mismatch:${prevBucket}->${currBucket}` }
  }

  // 2b. 显式 sub_zone 兼容性比对（忽略括号局部修饰并允许共享 >=3 字核心物理锚点前缀的连续微移）
  const prevSubNorm = normalizeSubZoneToken(prevPlan?.sub_zone)
  const currSubNorm = normalizeSubZoneToken(currPlan?.sub_zone)
  if (prevSubNorm && currSubNorm && !areSubZonesCompatible(prevPlan?.sub_zone, currPlan?.sub_zone)) {
    return { allowed: false, reason: 'sub_zone_changed' }
  }

  // 3. 核心出场角色交集检查
  if (prevCharacterIds.length > 0 && currCharacterIds.length > 0) {
    const overlap = prevCharacterIds.some(id => currCharacterIds.includes(id))
    if (!overlap) {
      return { allowed: false, reason: 'no_character_overlap' }
    }
  }

  // 4. 机位朝向 180° 翻转检查
  const prevAxis = String(prevPlan?.camera_axis || '').trim().toLowerCase()
  const currAxis = String(currPlan?.camera_axis || '').trim().toLowerCase()
  const isOppositeAxis = (
    (prevAxis === 'forward' && currAxis === 'reverse')
    || (prevAxis === 'reverse' && currAxis === 'forward')
    || (prevAxis === 'side_left' && currAxis === 'side_right')
    || (prevAxis === 'side_right' && currAxis === 'side_left')
  )
  if (isOppositeAxis) {
    return { allowed: false, reason: `reverse_camera_axis_flip:${prevAxis}->${currAxis}` }
  }

  return { allowed: true, reason: 'continuous_same_sub_zone' }
}

export interface StoryboardSequenceInfo {
  sequence_index: number
  sequence_key: string
  sequence_id: string | null
  sub_zone: string
  scene_location: string
  crowd_state: string | null
  camera_axis: string | null
  background_behind_subject: string | null
  has_explicit_staging: boolean
}

const SUB_ZONE_BUCKET_LABEL_ZH: Record<string, string> = {
  stage_podium: '主席台',
  audience_seats: '观众座位区',
  aisle_corridor: '过道区',
  doorway: '大门入口',
  outer_steps: '门外台阶',
}

/**
 * 为整集有序分镜计算权威的「场次（Sequence / 子区域）」分组信息与相邻镜头的三重尾帧门控结论，
 * 同时兼容新拆解（带 staging_json）与历史剧集（按 scene_id + 子区域语义桶自动归组）。
 */
export function computeStoryboardSequenceMetadata(
  rows: Array<{
    id: number
    storyboardNumber: number
    sceneId: number | null
    location: string | null
    title: string | null
    description: string | null
    stagingJson: string | null
  }>,
  opts: {
    scenesById: Map<number, { id: number; location: string }>
    charIdsByStoryboard: Map<number, number[]>
  },
): Map<number, { sequence_info: StoryboardSequenceInfo; prev_tail_gate: PrevTailContinuityGateResult }> {
  const result = new Map<number, { sequence_info: StoryboardSequenceInfo; prev_tail_gate: PrevTailContinuityGateResult }>()
  const parsedPlans = rows.map(r => parseStagingJson(r.stagingJson))

  let seqIndex = 0
  let prevSig = ''
  let prevExplicitSeqId = ''

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]
    const plan = parsedPlans[i]
    const prevRow = i > 0 ? rows[i - 1] : null
    const prevPlan = i > 0 ? parsedPlans[i - 1] : null

    const prevTailGate: PrevTailContinuityGateResult = prevRow
      ? evaluatePrevTailContinuityGate({
          prevStoryboard: prevRow,
          currStoryboard: row,
          prevPlan,
          currPlan: plan,
          prevCharacterIds: opts.charIdsByStoryboard.get(prevRow.id) || [],
          currCharacterIds: opts.charIdsByStoryboard.get(row.id) || [],
        })
      : { allowed: false, reason: 'first_shot' }

    const sceneLocation = row.sceneId != null ? (opts.scenesById.get(row.sceneId)?.location || '') : ''
    const rawLoc = String(row.location || '').trim()
    const bucket = resolveStoryboardSubZoneBucket({
      subZone: plan?.sub_zone,
      location: rawLoc,
      title: row.title,
      description: row.description,
    })

    let subZoneLabel = String(plan?.sub_zone || '').trim()
    if (!subZoneLabel) {
      if (rawLoc && sceneLocation && normalizeSubZoneToken(rawLoc) !== normalizeSubZoneToken(sceneLocation)) {
        subZoneLabel = rawLoc
      } else if (bucket && SUB_ZONE_BUCKET_LABEL_ZH[bucket]) {
        const bucketLabel = SUB_ZONE_BUCKET_LABEL_ZH[bucket]
        subZoneLabel = sceneLocation && !sceneLocation.includes(bucketLabel)
          ? `${sceneLocation} · ${bucketLabel}`
          : (rawLoc || sceneLocation || bucketLabel)
      } else {
        subZoneLabel = rawLoc || sceneLocation || '未绑定场景'
      }
    }

    const explicitSeqId = normalizeSubZoneToken(plan?.sequence_id)
    const groupSig = `${row.sceneId ?? 0}:${bucket || normalizeSubZoneToken(subZoneLabel)}`

    let startsNewSeq = i === 0
    if (!startsNewSeq) {
      if (explicitSeqId && prevExplicitSeqId) {
        startsNewSeq = explicitSeqId !== prevExplicitSeqId
      } else {
        startsNewSeq = groupSig !== prevSig
      }
    }

    if (startsNewSeq) {
      seqIndex++
      prevSig = groupSig
      prevExplicitSeqId = explicitSeqId
    } else if (explicitSeqId && !prevExplicitSeqId) {
      prevExplicitSeqId = explicitSeqId
    }

    // 同场次若首镜子区域名较泛而后续镜更具体，或反之，统一沿用首镜子区域标题保持卡片标题稳定
    const sequenceKey = plan?.sequence_id?.trim() || `seq_${seqIndex}_${groupSig}`
    result.set(row.id, {
      sequence_info: {
        sequence_index: seqIndex,
        sequence_key: sequenceKey,
        sequence_id: plan?.sequence_id || null,
        sub_zone: subZoneLabel,
        scene_location: sceneLocation,
        crowd_state: plan?.crowd_state || null,
        camera_axis: plan?.camera_axis || null,
        background_behind_subject: plan?.background_behind_subject || null,
        has_explicit_staging: Boolean(plan),
      },
      prev_tail_gate: prevTailGate,
    })
  }

  return result
}

/**
 * 分镜落库时自动补全并校准同场次（sequence_id / 同 scene_id + sub_zone）的站位与动态环境一致性：
 * - 若某镜未提供 staging_json，自动生成含 sub_zone/elements 的结构化默认站位；
 * - 同 sequence_id 内自动向下继承缺失的 crowd_state，并锁定未触发走位角色的 (x, y, posture) 防止跨镜飘移。
 */
export function ensureSequenceConsistentStagingPlans(
  shots: Array<{
    shot_number: number
    scene_id?: number | null
    location?: string | null
    title?: string | null
    description?: string | null
    atmosphere?: string | null
    character_ids?: number[]
    prop_ids?: number[]
    staging?: any
    staging_json?: string | null
  }>,
  lookup: {
    scenesById: Map<number, { id: number; location: string; prompt?: string | null }>
    charsById: Map<number, { id: number; name: string }>
    propsById?: Map<number, { id: number; name: string }>
    priorSequencePlans?: StagingPlanSpec[]
    isZh: boolean
  },
): string[] {
  const sequenceAnchors = new Map<string, {
    crowd_state?: string
    sub_zone?: string
    charCoords: Map<string, { x: number; y: number; depth: 'background' | 'midground' | 'foreground'; horizontal: 'left' | 'center' | 'right'; posture?: string; facing?: string }>
  }>()

  const registerAnchor = (seqKey: string, plan: StagingPlanSpec) => {
    let entry = sequenceAnchors.get(seqKey)
    if (!entry) {
      entry = { crowd_state: plan.crowd_state, sub_zone: plan.sub_zone, charCoords: new Map() }
      sequenceAnchors.set(seqKey, entry)
    }
    if (!entry.crowd_state && plan.crowd_state) entry.crowd_state = plan.crowd_state
    if (!entry.sub_zone && plan.sub_zone) entry.sub_zone = plan.sub_zone
    for (const el of plan.elements || []) {
      if (el.kind !== 'character') continue
      const key = el.ref_id != null ? `id:${el.ref_id}` : `name:${el.name}`
      if (!entry.charCoords.has(key)) {
        entry.charCoords.set(key, {
          x: el.x,
          y: el.y,
          depth: el.depth,
          horizontal: el.horizontal,
          posture: el.posture,
          facing: el.facing,
        })
      }
    }
  }

  for (const prev of lookup.priorSequencePlans || []) {
    if (prev.sequence_id) registerAnchor(prev.sequence_id, prev)
  }

  let autoSeqCounter = 0
  let lastAutoSeqKey = ''
  let lastAutoGroupSig = ''

  return shots.map(shot => {
    const scene = shot.scene_id != null ? lookup.scenesById.get(shot.scene_id) ?? null : null
    const rawStaging = shot.staging
      ? JSON.stringify(shot.staging)
      : (shot.staging_json || '')
    const parsed = parseStagingJson(rawStaging)

    const charIds = shot.character_ids || []
    const refs: StoryboardBoundRef[] = []
    if (scene) {
      refs.push({ kind: 'scene', id: scene.id, name: scene.location, imageUrl: null, description: scene.prompt || '' })
    }
    for (const cid of charIds) {
      const ch = lookup.charsById.get(cid)
      if (ch) refs.push({ kind: 'character', id: ch.id, name: ch.name, imageUrl: null, description: '' })
    }
    for (const pid of shot.prop_ids || []) {
      const pr = lookup.propsById?.get(pid)
      if (pr) refs.push({ kind: 'prop', id: pr.id, name: pr.name, imageUrl: null, description: '' })
    }

    const plan: StagingPlanSpec = parsed || buildDefaultStagingPlan({
      scene,
      refs,
      description: shot.description,
      isComplex: charIds.length >= 2,
      isZh: lookup.isZh,
    })

    // 推断 sub_zone
    if (!plan.sub_zone) {
      const loc = String(shot.location || '').trim()
      if (loc && scene?.location && loc !== scene.location) {
        plan.sub_zone = loc
      } else if (loc) {
        plan.sub_zone = loc
      }
    }

    // 推断/对齐 sequence_id
    const subBucket = detectSubZoneBucket([plan.sub_zone, shot.location, shot.title].filter(Boolean).join(' ')) || normalizeSubZoneToken(plan.sub_zone || shot.location)
    const groupSig = `${shot.scene_id ?? 0}:${subBucket}`
    if (!plan.sequence_id) {
      if (groupSig !== lastAutoGroupSig) {
        autoSeqCounter++
        lastAutoGroupSig = groupSig
        lastAutoSeqKey = `seq_${autoSeqCounter}_${subBucket || 'zone'}`
      }
      plan.sequence_id = lastAutoSeqKey
    } else {
      lastAutoGroupSig = groupSig
      lastAutoSeqKey = plan.sequence_id
    }

    // 补齐已绑定但未出现在 elements 中的角色
    const existingCharKeys = new Set(
      plan.elements
        .filter(e => e.kind === 'character')
        .flatMap(e => [e.ref_id != null ? `id:${e.ref_id}` : '', `name:${e.name}`].filter(Boolean)),
    )
    const anchor = sequenceAnchors.get(plan.sequence_id)
    if (anchor) {
      if (!plan.crowd_state && anchor.crowd_state) plan.crowd_state = anchor.crowd_state
      if (!plan.sub_zone && anchor.sub_zone) plan.sub_zone = anchor.sub_zone
    }

    for (const cid of charIds) {
      const ch = lookup.charsById.get(cid)
      if (!ch) continue
      if (existingCharKeys.has(`id:${ch.id}`) || existingCharKeys.has(`name:${ch.name}`)) continue
      const saved = anchor?.charCoords.get(`id:${ch.id}`) || anchor?.charCoords.get(`name:${ch.name}`)
      const x = saved?.x ?? 50
      const y = saved?.y ?? 58
      const zone = coordsToZone(x, y)
      plan.elements.push({
        id: `char_${ch.id}`,
        kind: 'character',
        ref_id: ch.id,
        name: ch.name,
        depth: saved?.depth ?? zone.depth,
        horizontal: saved?.horizontal ?? zone.horizontal,
        x,
        y,
        posture: saved?.posture,
        facing: saved?.facing,
        position_lock: true,
      })
    }

    // 对同场次中无显式走位动作的角色，稳定继承首次锚定的坐标与坐站姿态
    if (anchor) {
      for (const el of plan.elements) {
        if (el.kind !== 'character') continue
        const hasMove = Boolean(el.move_to_x != null || el.move_to_y != null || (el.move_note && /走|移|起身|站起|离席|walk|stand/i.test(el.move_note)))
        if (hasMove) continue
        const saved = (el.ref_id != null ? anchor.charCoords.get(`id:${el.ref_id}`) : undefined) || anchor.charCoords.get(`name:${el.name}`)
        if (saved && el.position_lock !== false) {
          if (!parsed?.elements?.length) {
            el.x = saved.x
            el.y = saved.y
            el.depth = saved.depth
            el.horizontal = saved.horizontal
          }
          if (!el.posture && saved.posture) el.posture = saved.posture
          if (!el.facing && saved.facing) el.facing = saved.facing
        }
      }
    }

    registerAnchor(plan.sequence_id, plan)
    return JSON.stringify(plan)
  })
}

/** 基于当前分镜已绑定场景/角色/道具与描述，推断一套可直接编辑与出图的默认空间站位与机位方案 */
export function buildDefaultStagingPlan(input: {
  scene: { location: string; prompt?: string | null } | null
  refs: StoryboardBoundRef[]
  description?: string | null
  isComplex: boolean
  isZh: boolean
}): StagingPlanSpec {
  const chars = input.refs.filter(r => r.kind === 'character')
  const props = input.refs.filter(r => r.kind === 'prop')

  const elements: StagingElement[] = []
  const charSlots: Array<{ x: number; y: number; facing: string }> = chars.length <= 1
    ? [{ x: 50, y: 58, facing: input.isZh ? '朝向镜头/后景' : 'facing camera/stage' }]
    : chars.length === 2
      ? [
          { x: 30, y: 62, facing: input.isZh ? '面朝右上方' : 'facing right-back' },
          { x: 70, y: 40, facing: input.isZh ? '面朝左下方' : 'facing left-front' },
        ]
      : [
          { x: 50, y: 74, facing: input.isZh ? '背向镜头面向后景主位' : 'facing background stage' },
          { x: 38, y: 24, facing: input.isZh ? '面向前景' : 'facing foreground' },
          { x: 64, y: 24, facing: input.isZh ? '面向前景' : 'facing foreground' },
          { x: 22, y: 52, facing: input.isZh ? '朝向中央通道' : 'facing center aisle' },
          { x: 78, y: 52, facing: input.isZh ? '朝向中央通道' : 'facing center aisle' },
        ]

  chars.forEach((ch, idx) => {
    const slot = charSlots[idx % charSlots.length]
    const zone = coordsToZone(slot.x, slot.y)
    const attachedProp = idx === 0 && props.length === 1 ? props[0].name : undefined
    elements.push({
      id: `char_${ch.id}`,
      kind: 'character',
      ref_id: ch.id,
      name: ch.name,
      prop_note: attachedProp ? (input.isZh ? `持${attachedProp}` : `holding ${attachedProp}`) : undefined,
      depth: zone.depth,
      horizontal: zone.horizontal,
      x: slot.x,
      y: slot.y,
      facing: slot.facing,
      ...(idx === 0 && chars.length >= 2
        ? {
            move_to_x: charSlots[1].x,
            move_to_y: charSlots[1].y + 16,
            move_note: input.isZh ? '视线对峙/推进走位' : 'gaze & blocking path',
          }
        : {}),
    })
  })

  // 多道具时将独立道具也放上画布（单道具已默认挂到主角手持备注时仍保留坐标以便调整）
  props.forEach((pr, idx) => {
    const x = idx % 2 === 0 ? 54 : 44
    const y = idx === 0 ? 68 : 48
    const zone = coordsToZone(x, y)
    elements.push({
      id: `prop_${pr.id}`,
      kind: 'prop',
      ref_id: pr.id,
      name: pr.name,
      depth: zone.depth,
      horizontal: zone.horizontal,
      x,
      y,
    })
  })

  const cameras: StagingCamera[] = [
    {
      number: 1,
      label: input.isZh ? '机位1' : 'Camera 1',
      shot_type: input.isZh ? (chars.length >= 2 ? '过肩镜头' : '中近景') : (chars.length >= 2 ? 'Over-the-Shoulder' : 'Medium Close-Up'),
      angle: input.isZh ? '平视略低角度' : 'Eye-level slight low angle',
      x: 18,
      y: 82,
      target_x: 56,
      target_y: 30,
    },
    {
      number: 2,
      label: input.isZh ? '机位2' : 'Camera 2',
      shot_type: input.isZh ? '平视中近景' : 'Eye-level Medium Close-Up',
      angle: input.isZh ? '反打平视' : 'Reverse eye-level',
      x: 82,
      y: 82,
      target_x: 46,
      target_y: 56,
    },
  ]

  const sceneLayout = input.scene
    ? [input.scene.location, input.scene.prompt].filter(Boolean).join('：').slice(0, 180)
    : (input.isZh ? '室内立体透视空间，后景为主视觉焦点，中景布置环境陈设，前景留出通道与机位架设区' : '3D perspective interior with focal background area, midground props/furniture, and foreground aisle for camera placement')

  return {
    is_complex: input.isComplex,
    scene_layout: sceneLayout,
    elements,
    cameras,
  }
}

/** 确保指定分镜若已有生成视频则已提取高清结尾帧（_tail.jpg）并写回 storyboards.last_frame_image */
export async function ensureStoryboardTailFrame(storyboardId: number): Promise<string | null> {
  const [sb] = await db.select().from(schema.storyboards).where(eq(schema.storyboards.id, storyboardId))
  if (!sb || sb.deletedAt) return null

  const existingTail = String(sb.lastFrameImage || '').trim()
  if (existingTail) {
    const abs = getAbsolutePath(existingTail)
    if (abs && fs.existsSync(abs)) return existingTail
  }

  const videoRel = String(sb.videoUrl || sb.composedVideoUrl || '').trim()
  if (!videoRel) return null
  const videoAbs = getAbsolutePath(videoRel)
  if (!videoAbs || !fs.existsSync(videoAbs)) return null

  const extracted = await extractVideoTailFrame(videoRel)
  if (!extracted) return null

  await db.update(schema.storyboards)
    .set({ lastFrameImage: extracted, updatedAt: now() })
    .where(eq(schema.storyboards.id, storyboardId))

  return extracted
}

export async function collectStoryboardAssetContext(storyboardId: number): Promise<StoryboardAssetContext> {
  const [sb] = await db.select().from(schema.storyboards).where(eq(schema.storyboards.id, storyboardId))
  if (!sb || sb.deletedAt) throw new Error(`分镜 #${storyboardId} 不存在`)
  const [ep] = await db.select().from(schema.episodes).where(eq(schema.episodes.id, sb.episodeId))
  if (!ep) throw new Error(`剧集 #${sb.episodeId} 不存在`)
  const [drama] = await db.select().from(schema.dramas).where(eq(schema.dramas.id, ep.dramaId))
  if (!drama) throw new Error(`项目 #${ep.dramaId} 不存在`)

  const epStoryboards = (await db.select().from(schema.storyboards)
    .where(and(eq(schema.storyboards.episodeId, sb.episodeId), isNull(schema.storyboards.deletedAt)))
    .orderBy(asc(schema.storyboards.storyboardNumber), asc(schema.storyboards.id)))

  let episodeStartSec = 0
  let prevStoryboard: typeof schema.storyboards.$inferSelect | null = null
  for (const item of epStoryboards) {
    if (item.id === sb.id) break
    episodeStartSec += Math.max(1, Number(item.duration) || 5)
    prevStoryboard = item
  }

  let prevTailFrameUrl: string | null = null
  if (prevStoryboard) {
    const candidate = String(prevStoryboard.lastFrameImage || '').trim()
    if (candidate && fs.existsSync(getAbsolutePath(candidate))) {
      prevTailFrameUrl = candidate
    } else if (prevStoryboard.videoUrl || prevStoryboard.composedVideoUrl) {
      prevTailFrameUrl = await ensureStoryboardTailFrame(prevStoryboard.id).catch(() => null)
    }
  }

  const scene = sb.sceneId
    ? (await db.select().from(schema.scenes).where(and(eq(schema.scenes.id, sb.sceneId), isNull(schema.scenes.deletedAt))))[0] ?? null
    : null

  const charLinks = await db.select().from(schema.storyboardCharacters)
    .where(eq(schema.storyboardCharacters.storyboardId, sb.id))
  const propLinks = await db.select().from(schema.storyboardProps)
    .where(eq(schema.storyboardProps.storyboardId, sb.id))

  const allChars = await db.select().from(schema.characters)
    .where(and(eq(schema.characters.dramaId, drama.id), isNull(schema.characters.deletedAt)))
  const allProps = await db.select().from(schema.props)
    .where(and(eq(schema.props.dramaId, drama.id), isNull(schema.props.deletedAt)))

  const stylingsMap = await getStylingsByCharacterIds(charLinks.map(l => l.characterId))
  const charById = new Map(allChars.map(c => [c.id, c]))
  const propById = new Map(allProps.map(p => [p.id, p]))

  const refs: StoryboardBoundRef[] = []
  if (scene) {
    refs.push({
      kind: 'scene',
      id: scene.id,
      name: scene.location,
      imageUrl: scene.imageUrl || null,
      description: [scene.location, scene.time, scene.prompt, scene.lighting].filter(Boolean).join(' · '),
    })
  }

  const validVoiceNames = new Set<string>()
  const boundCharIds = new Set(charLinks.map(l => l.characterId))

  for (const link of charLinks) {
    const ch = charById.get(link.characterId)
    if (!ch) continue
    const styling = link.stylingId
      ? (stylingsMap.get(ch.id) || []).find(s => s.id === link.stylingId)
      : null
    const effectiveImg = styling?.imageUrl || ch.imageUrl || null
    const hasVoice = Boolean(ch.voiceAudioUrl?.trim())
    if (hasVoice) validVoiceNames.add(ch.name)
    refs.push({
      kind: 'character',
      id: ch.id,
      name: ch.name,
      imageUrl: effectiveImg,
      description: [ch.name, ch.appearance, styling?.styling || ch.styling, ch.description].filter(Boolean).join(' · '),
      hasVoice,
      voiceAudioUrl: ch.voiceAudioUrl || null,
    })
  }

  for (const link of propLinks) {
    const pr = propById.get(link.propId)
    if (!pr) continue
    refs.push({
      kind: 'prop',
      id: pr.id,
      name: pr.name,
      imageUrl: pr.imageUrl || null,
      description: [pr.name, pr.type, pr.description].filter(Boolean).join(' · '),
    })
  }

  const validVoiceCharacters = allChars.map(c => ({
    name: c.name,
    voiceAudioUrl: c.voiceAudioUrl || null,
    bound: boundCharIds.has(c.id),
  }))

  const seenImg = new Set<string>()
  const readyRefs = refs.filter(r => {
    const u = String(r.imageUrl || '').trim()
    if (!u || seenImg.has(u)) return false
    seenImg.add(u)
    return true
  })

  const panelCount = countStoryboardPanels(sb.description)
  const language = drama.language || 'zh'
  const isZh = language.startsWith('zh')
  const parsedStaging = parseStagingJson(sb.stagingJson)
  const prevParsedStaging = prevStoryboard ? parseStagingJson(prevStoryboard.stagingJson) : null
  const prevCharIds = prevStoryboard
    ? (await db.select({ characterId: schema.storyboardCharacters.characterId })
        .from(schema.storyboardCharacters)
        .where(eq(schema.storyboardCharacters.storyboardId, prevStoryboard.id)))
        .map(r => r.characterId)
    : []
  const prevTailGate: PrevTailContinuityGateResult = prevStoryboard
    ? evaluatePrevTailContinuityGate({
        prevStoryboard,
        currStoryboard: sb,
        prevPlan: prevParsedStaging,
        currPlan: parsedStaging,
        prevCharacterIds: prevCharIds,
        currCharacterIds: charLinks.map(l => l.characterId),
      })
    : { allowed: false, reason: 'no_prev_storyboard' }

  const isComplexBlocking = Boolean(
    sb.blockingImage?.trim()
    || parsedStaging?.is_complex
    || detectComplexBlockingShot({
      characterCount: charLinks.length,
      propCount: propLinks.length,
      panelCount,
      description: sb.description,
      atmosphere: sb.atmosphere,
      blockingImage: sb.blockingImage,
    }),
  )
  const stagingPlan = parsedStaging || buildDefaultStagingPlan({
    scene,
    refs,
    description: sb.description,
    isComplex: isComplexBlocking,
    isZh,
  })

  return {
    storyboard: sb,
    episode: ep,
    drama,
    scene,
    refs,
    readyRefs,
    validVoiceCharacters,
    validVoiceNames,
    panelCount,
    aspectRatio: drama.aspectRatio || '9:16',
    language,
    episodeStartSec,
    prevStoryboard,
    prevTailFrameUrl,
    prevTailGate,
    stagingPlan,
    hasExplicitStaging: Boolean(parsedStaging),
    isComplexBlocking,
  }
}

function detectShotScale(segment: string, fallbackIdx: number, totalPanels: number, isZh: boolean): string {
  const s = segment
  if (/大特写|极特写|extreme close-?up|ecu/i.test(s)) return isZh ? '特写' : 'Close-Up'
  if (/特写|close-?up/i.test(s)) return isZh ? '特写' : 'Close-Up'
  if (/中近景|过肩|medium close-?up|ots|over-the-shoulder/i.test(s)) return isZh ? '中近景' : 'Medium Close-Up'
  if (/近景|close shot/i.test(s)) return isZh ? '近景' : 'Close Shot'
  if (/大远景|远景|全景|wide shot|establishing|full shot/i.test(s)) return isZh ? '全景' : 'Wide Shot'
  if (/中景|medium shot/i.test(s)) return isZh ? '中景' : 'Medium Shot'

  // 电影蒙太奇默认递进：确保相邻两格形成景别对比与视觉呼吸感（对标图1：特写/近景 → 全景/中景 → 中近景 → 特写/落幅）
  const zhCurve = totalPanels <= 2
    ? ['近景', '中景']
    : totalPanels === 3
      ? ['全景', '中近景', '特写']
      : ['特写', '全景', '中景', '中近景']
  const enCurve = totalPanels <= 2
    ? ['Close Shot', 'Medium Shot']
    : totalPanels === 3
      ? ['Wide Shot', 'Medium Close-Up', 'Close-Up']
      : ['Close-Up', 'Wide Shot', 'Medium Shot', 'Medium Close-Up']
  return isZh ? zhCurve[fallbackIdx % zhCurve.length] : enCurve[fallbackIdx % enCurve.length]
}

function summarizePanelCaption(rawBeat: string, isZh: boolean): string {
  const cleaned = rawBeat
    .replace(/^【(?:镜头|分镜|画面)\s*\d+】\s*/i, '')
    .replace(/^\[(?:Shot|Panel|镜头)\s*\d+\]\s*/i, '')
    .replace(/^(?:Panel|Shot|镜号)\s*\d+\s*[:：]?\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) return isZh ? '画面情绪推进与动作演进。' : 'Visual beat progression.'
  const maxLen = isZh ? 24 : 58
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen).replace(/[，,、；;：:\s]+$/, '')}。` : cleaned
}

/** 将分镜描述拆解为带镜号、景别、精确时间码与动作场记的图1 结构化分格清单 */
export function parseSubShotPanels(ctx: StoryboardAssetContext): ParsedStoryboardPanel[] {
  const isZh = ctx.language.startsWith('zh')
  const duration = Math.max(2, Number(ctx.storyboard.duration) || 8)
  const rawDesc = String(ctx.storyboard.description || '').trim()

  let rawBeats: string[] = []
  if (rawDesc) {
    const markerSplit = rawDesc
      .split(/(?=【(?:镜头|分镜|画面)\s*\d+】|\[(?:Shot|Panel|镜头)\s*\d+\]|(?:^|\n)\s*(?:Panel|Shot|镜号)\s*\d+\s*[:：]?)/gim)
      .map(s => s.trim())
      .filter(Boolean)
    if (markerSplit.length >= 2) {
      rawBeats = markerSplit.slice(0, ctx.panelCount)
    } else {
      const lines = rawDesc.split(/\n+/).map(l => l.trim()).filter(Boolean)
      if (lines.length >= 2) rawBeats = lines.slice(0, ctx.panelCount)
      else rawBeats = [rawDesc]
    }
  }

  while (rawBeats.length < ctx.panelCount) {
    const idx = rawBeats.length
    const base = rawBeats[0] || ctx.storyboard.title || ''
    rawBeats.push(
      idx === 1
        ? (isZh ? `${base}（动作推进与情绪升级落幅）` : `${base} (action progression and emotional beat landing)`)
        : (isZh ? `${base}（细节特写与情绪收束）` : `${base} (emotional detail reaction & beat resolution)`),
    )
  }

  const stepSec = duration / rawBeats.length
  const panels: ParsedStoryboardPanel[] = []
  for (let i = 0; i < rawBeats.length; i++) {
    const beat = rawBeats[i]
    const shotNumStr = String(i + 1).padStart(2, '0')
    let scale = detectShotScale(beat, i, rawBeats.length, isZh)
    // 防止连续两格偷懒同景别，增强图1 的景别层次感
    if (i > 0 && panels[i - 1].shotScale === scale && !/特写|近景|中近景|中景|全景|远景|close-?up|medium|wide/i.test(beat)) {
      scale = detectShotScale('', i, rawBeats.length, isZh)
    }
    const tcSec = ctx.episodeStartSec + Math.round(i * stepSec)
    panels.push({
      index: i + 1,
      shotNumberLabel: isZh ? `镜号 ${shotNumStr}` : `SHOT ${shotNumStr}`,
      shotScale: scale,
      timecode: formatTimecodeHMS(tcSec),
      caption: summarizePanelCaption(beat, isZh),
      visualDetail: beat.replace(/\s+/g, ' ').trim(),
    })
  }
  return panels
}

function serializeStagingSummaryForStoryboard(plan: StagingPlanSpec, isZh: boolean): string {
  if (!plan.elements.length && !plan.cameras.length) return ''
  const depthMapZh = { background: '后景', midground: '中景', foreground: '前景' }
  const horizMapZh = { left: '偏左', center: '居中', right: '偏右' }
  const elemDesc = plan.elements.map(el => {
    const pos = isZh
      ? `${depthMapZh[el.depth]}${horizMapZh[el.horizontal]}`
      : `${el.depth}-${el.horizontal}`
    const note = el.prop_note ? `（${el.prop_note}）` : ''
    const facing = el.facing ? (isZh ? `，${el.facing}` : `, ${el.facing}`) : ''
    const move = el.move_note ? (isZh ? `，动线：${el.move_note}` : `, motion: ${el.move_note}`) : ''
    return `${el.name}${note}[${pos}${facing}${move}]`
  }).join('；')
  const camDesc = plan.cameras.map(cam =>
    isZh ? `${cam.label}（${cam.shot_type}·${cam.angle}）` : `${cam.label} (${cam.shot_type}, ${cam.angle})`,
  ).join('；')
  return isZh
    ? `空间站位与机位骨架约束：${plan.scene_layout ? `${plan.scene_layout}。` : ''}角色与道具方位：${elemDesc}。机位规划：${camDesc}。`
    : `Spatial Blocking & Camera Skeleton: ${plan.scene_layout ? `${plan.scene_layout}. ` : ''}Subject positions: ${elemDesc}. Camera rigs: ${camDesc}.`
}

/**
 * 构建达到「图1 电影级导演分镜故事板」水准的生图提示词（专供用户按需修改调优）：
 * - 自动参考「上一镜头视频结尾帧（若有） + 全量绑定多参（场景/多角色造型卡/多道具/站位骨架/附加参考图，上限 8 张）」
 * - 当 image_prompt 为空时仅在内存动态合成生图提示词，绝不反向覆盖写脏 storyboards.image_prompt
 * - 暖米白电影分镜台本装帧，每格含左上「镜号 01..N」、右上「景别」角标与底部时间码场记栏
 */
export async function buildAnchoredStoryboardSheetPrompt(
  ctx: StoryboardAssetContext,
  opts: { includePrevTail?: boolean } = {},
): Promise<{
  prompt: string
  referenceImages: string[]
  size: string
  panelCount: number
  panels: ParsedStoryboardPanel[]
  usedPrevTail: boolean
}> {
  const isZh = ctx.language.startsWith('zh')
  const stylePrompt = await getDramaStylePrompt(ctx.drama.id)
  const layoutDesc = describeStoryboardLayout(ctx.aspectRatio, ctx.panelCount, isZh)
  const size = resolveStoryboardSheetSize(ctx.aspectRatio, ctx.panelCount)
  const duration = ctx.storyboard.duration || 8
  const panels = parseSubShotPanels(ctx)
  const includePrevTail = opts.includePrevTail !== false
  const sameSceneAsPrev = Boolean(
    ctx.prevStoryboard
    && ((ctx.storyboard.sceneId && ctx.prevStoryboard.sceneId === ctx.storyboard.sceneId)
      || (ctx.storyboard.location && ctx.prevStoryboard.location === ctx.storyboard.location)),
  )

  const refImages: string[] = []
  const refMappingLines: string[] = []
  const pushRef = (url: string | null | undefined, desc: string) => {
    const clean = String(url || '').trim()
    if (!clean || refImages.includes(clean) || refImages.length >= 8) return
    refImages.push(clean)
    refMappingLines.push(isZh ? `参考图${refImages.length}（${desc}）` : `Reference Image ${refImages.length} (${desc})`)
  }

  // 1. 优先挂载上一镜头视频结尾帧，确保本故事板首格（镜号 01 起幅）与前镜无缝衔接
  let usedPrevTail = false
  if (includePrevTail && ctx.prevTailFrameUrl) {
    usedPrevTail = true
    pushRef(
      ctx.prevTailFrameUrl,
      isZh
        ? (sameSceneAsPrev
          ? '上一镜头结尾帧 — 本故事板第 1 格（镜号 01 起幅）必须紧密承接该结尾帧中的人物落幅姿态、屏幕左右站位（严守 180° 轴线）、视线朝向、手持道具位置与同场景光影色调，实现跨镜头无缝顺接'
          : '上一镜头结尾帧 — 承接上一镜头结尾处角色的外观造型、情绪状态与动作动势，自然转场切入本镜新场景起幅（新场景环境以本镜场景参考图为准）')
        : (sameSceneAsPrev
          ? 'Previous Shot Ending Frame — Panel 1 (SHOT 01 opening) MUST directly continue the ending posture, screen-left/right 180° axis placement, gaze direction, held prop position, and lighting from this frame'
          : 'Previous Shot Ending Frame — Carry over character appearance, emotional tension, and motion momentum cleanly into this new scene opening'),
    )
  }

  // 2. 挂载全量多参：绑定场景 + 全部绑定角色(含造型卡) + 全部绑定道具
  for (const ref of ctx.readyRefs) {
    const kindLabel = isZh
      ? (ref.kind === 'scene' ? '场景环境' : ref.kind === 'character' ? '角色外貌与服装定妆' : '关键道具')
      : (ref.kind === 'scene' ? 'Environment/Scene' : ref.kind === 'character' ? 'Character identity & costume' : 'Key Prop')
    pushRef(
      ref.imageUrl,
      isZh
        ? `${kindLabel}：${ref.name} — 严格保持其五官、发型、服饰材质与色彩一致`
        : `${kindLabel}: ${ref.name} — strictly preserve face, hair, costume, and colors`,
    )
  }

  // 3. 若该分镜已有图2 站位骨架图，挂入参考图用于锁定多人空间透视与机位，同时明示成图按项目全彩风格渲染
  if (ctx.storyboard.blockingImage?.trim()) {
    pushRef(
      ctx.storyboard.blockingImage,
      isZh
        ? '《场景与走位设计》站位骨架图 — 仅用于锁定房间空间几何、人物前中后景左右站位与摄影机机位角度，成图必须按项目视觉风格全彩电影级渲染，禁止画成黑白素描线稿'
        : 'Scene & Blocking Blueprint — use ONLY to lock room geometry, character foreground/midground/background placement, and camera angles; render panels in full-color project visual style, NOT monochrome sketch',
    )
  }

  // 4. 若该分镜挂有额外自定义参考图（reference_images JSON），一并纳入多参
  if (ctx.storyboard.referenceImages?.trim()) {
    try {
      const extraRefs = JSON.parse(ctx.storyboard.referenceImages)
      if (Array.isArray(extraRefs)) {
        for (const u of extraRefs) {
          if (typeof u === 'string' && u.trim()) {
            pushRef(u, isZh ? '附加视觉参考图' : 'Additional Visual Reference')
          }
        }
      }
    } catch {}
  }

  // 全量角色外貌锚点（防多格之间换装/换脸）
  const charAnchors = ctx.refs
    .filter(r => r.kind === 'character')
    .map(r => r.description.slice(0, 140))
    .join('；')

  const stagingConstraint = (ctx.storyboard.blockingImage?.trim() || ctx.storyboard.stagingJson?.trim())
    ? serializeStagingSummaryForStoryboard(ctx.stagingPlan, isZh)
    : ''

  const prevContinuityNote = usedPrevTail && ctx.prevStoryboard
    ? (isZh
      ? `前镜尾帧衔接约束（来自上一镜 #${ctx.prevStoryboard.storyboardNumber}）：${sameSceneAsPrev ? '同场景连续镜头，镜号 01 起幅画面必须与参考图1（上一镜头结尾帧）的人物姿态、左右站位、手持物及光影保持严密连续' : '跨场景衔接，镜号 01 起幅自然承接参考图1（上一镜头结尾帧）的角色状态与动势并切入本镜新环境'}。`
      : `Previous-shot ending continuity (from Shot #${ctx.prevStoryboard.storyboardNumber}): ${sameSceneAsPrev ? 'Same-scene cut — SHOT 01 MUST directly continue character pose, left/right blocking, prop state, and lighting from Reference Image 1 (Previous Shot Ending Frame).' : 'Cross-scene cut — SHOT 01 carries over character state and momentum from Reference Image 1 into this new scene.'}`)
    : ''

  const structuredPanelsBlock = panels.map(p => (
    isZh
      ? `- ${p.shotNumberLabel} | 景别：${p.shotScale} | 底部时间码场记：「${p.timecode} ${p.caption}」\n  画面内容：${p.visualDetail}`
      : `- ${p.shotNumberLabel} | Shot Scale: ${p.shotScale} | Bottom Caption Bar: "${p.timecode} ${p.caption}"\n  Visual Content: ${p.visualDetail}`
  )).join('\n')

  // 不再把默认模板反向写回 storyboards.image_prompt，保持用户调优输入框干净
  const userImagePrompt = String(ctx.storyboard.imagePrompt || '').trim()
  const corePanelPrompt = userImagePrompt || (isZh
    ? [
        `${layoutDesc}，完整可视化呈现这 ${duration} 秒的电影级连续镜头蒙太奇演进：`,
        structuredPanelsBlock,
      ].join('\n')
    : [
        `${layoutDesc}, visually blueprinting this ${duration}-second cinematic montage progression:`,
        structuredPanelsBlock,
      ].join('\n'))

  const editorialSpec = isZh
    ? [
        `顶级影视导演分镜故事板单图排版（对标专业电影分镜台本）：${layoutDesc}。`,
        '台本装帧与角标规范：',
        '- 整张画布采用干净暖米白色电影分镜台本外框，相邻分格之间以利落的米白色留白分割线（可带细微胶片切口感）清晰分区；',
        '- 每一格左上角印有精致深炭灰+米白双色胶囊角标「镜号 01」「镜号 02」…，右上角印有景别角标「景别 特写 / 近景 / 中近景 / 中景 / 全景」；',
        '- 每一格最底部边缘设一条纤细深色半透明电影场记横条，左侧白色等宽时间码（HH:MM:SS），右侧一行简明剧情动作场记；',
        '- 严格保证全格光影方向、色温调色、角色长相服装与场景结构高度统一，相邻格必须呈现鲜明的景别变化与电影构图呼吸感（特写/全景/中景/正反打递进）。',
      ].join('\n')
    : [
        `Studio-grade cinematic director storyboard sheet: ${layoutDesc}.`,
        'Editorial Frame & Overlay Specification:',
        '- Clean warm-ivory editorial storyboard board border with crisp sequential panel dividers separating each frame;',
        '- Each panel features a neat dark-charcoal & ivory top-left badge ("SHOT 01", "SHOT 02"...) and top-right shot-scale badge ("CLOSE-UP / MEDIUM / WIDE");',
        '- Along the bottom edge of each panel sits a slim translucent dark cinema caption strip with monospace HH:MM:SS timecode on the left and a concise 1-line director beat note on the right;',
        '- Maintain strict lighting, color grading, costume, and identity consistency across all panels with purposeful shot-size progression.',
      ].join('\n')

  const promptParts = [
    stylePrompt || '',
    editorialSpec,
    refMappingLines.length ? refMappingLines.join('；') : '',
    prevContinuityNote,
    charAnchors ? (isZh ? `出场角色全量外观锁定（逐格严格一致）：${charAnchors}` : `Locked character appearance across all panels: ${charAnchors}`) : '',
    stagingConstraint,
    corePanelPrompt,
    !corePanelPrompt.includes('镜号') && !corePanelPrompt.includes('SHOT ') ? (isZh ? `逐格镜号与景别时间码对照：\n${structuredPanelsBlock}` : `Panel-by-panel shot badges & timecodes:\n${structuredPanelsBlock}`) : '',
    ctx.storyboard.atmosphere ? (isZh ? `统一电影光影与色调：${ctx.storyboard.atmosphere}` : `Unified cinematic lighting & color script: ${ctx.storyboard.atmosphere}`) : '',
    isZh
      ? '画质红线：除规定的四角镜号/景别小角标与底部场记横条外，画面人物与场景区域内严禁出现任何漫画对话气泡、悬浮对白文字、杂乱涂鸦或水印，角标绝不遮挡人物面部。'
      : 'QUALITY GUARDRAIL: Except for the clean corner shot/scale badges and slim bottom timecode bar, strictly NO comic speech bubbles, NO floating dialogue text over faces, and NO watermarks.',
  ].filter(Boolean)

  return {
    prompt: promptParts.join('\n\n'),
    referenceImages: refImages.slice(0, 8),
    size,
    panelCount: ctx.panelCount,
    panels,
    usedPrevTail,
  }
}

/**
 * 构建达到「图2《场景与走位设计》」水准的站位骨架故事板生图提示词：
 * - 暖米白专业导演手绘设定稿纸 + 顶部标题「场景与走位设计」
 * - 左侧 72%：45° 俯视建筑空间透视灰阶铅笔/钢笔素描线稿 + 人物/道具精确站位 + 黑色虚线走位/视线箭头 + 摄影机机位图标与视场角射线
 * - 右侧 28%：上区出场角色半身剪影图例（含持物备注）+ 下区机位图标与景别说明图例
 */
export function buildBlockingStoryboardPrompt(
  ctx: StoryboardAssetContext,
  planOverride?: StagingPlanSpec | null,
  opts: { includePrevTail?: boolean } = {},
): {
  prompt: string
  referenceImages: string[]
  size: string
  stagingPlan: StagingPlanSpec
} {
  const isZh = ctx.language.startsWith('zh')
  const plan = planOverride || ctx.stagingPlan
  const includePrevTail = opts.includePrevTail !== false
  const sameSceneAsPrev = Boolean(
    ctx.prevStoryboard
    && ((ctx.storyboard.sceneId && ctx.prevStoryboard.sceneId === ctx.storyboard.sceneId)
      || (ctx.storyboard.location && ctx.prevStoryboard.location === ctx.storyboard.location)),
  )
  const depthZh = { background: '后景', midground: '中景', foreground: '前景' }
  const horizZh = { left: '左侧', center: '中央', right: '右侧' }

  const elementLines = plan.elements.map((el, idx) => {
    const zoneLabel = isZh
      ? `${depthZh[el.depth]}${horizZh[el.horizontal]}`
      : `${el.depth} ${el.horizontal}`
    const held = el.prop_note ? (isZh ? `（${el.prop_note}）` : ` (${el.prop_note})`) : ''
    const facing = el.facing ? (isZh ? `，朝向：${el.facing}` : `, facing: ${el.facing}`) : ''
    const move = el.move_note ? (isZh ? `，画一条清晰黑色虚线箭头标示其走位/视线方向（${el.move_note}）` : `, draw a crisp dashed arrow showing movement/sightline (${el.move_note})`) : ''
    return `${idx + 1}. ${el.name}${held}：位于空间${zoneLabel}（约横向 ${Math.round(el.x)}%、纵深 ${Math.round(el.y)}%）${facing}${move}。`
  })

  const castLegendLines = plan.elements
    .filter(el => el.kind === 'character' || el.kind === 'group')
    .map(el => `${el.name}${el.prop_note ? `（${el.prop_note}）` : ''}`)
  const finalCastLegend = castLegendLines.length
    ? castLegendLines
    : ctx.refs.filter(r => r.kind === 'character').map(r => r.name)

  const cameraLines = plan.cameras.map(cam => {
    const zone = coordsToZone(cam.x, cam.y)
    const zoneLabel = isZh ? `${depthZh[zone.depth]}${horizZh[zone.horizontal]}` : `${zone.depth} ${zone.horizontal}`
    return isZh
      ? `- ${cam.label}（${cam.shot_type}）：架设在左侧主图${zoneLabel}地面，机头朝向被摄主体，带淡灰色扇形视场角（FOV）虚线射线；右侧机位图例标注「${cam.label}（${cam.shot_type}）」`
      : `- ${cam.label} (${cam.shot_type}): placed at ${zoneLabel} of the floorplan aimed at the subject with subtle FOV cone rays; right legend lists "${cam.label} (${cam.shot_type})"`
  })

  const referenceImages: string[] = []
  if (ctx.scene?.imageUrl?.trim()) {
    referenceImages.push(ctx.scene.imageUrl.trim())
  }
  const usePrevTailForBlocking = Boolean(includePrevTail && sameSceneAsPrev && ctx.prevTailFrameUrl && !referenceImages.includes(ctx.prevTailFrameUrl))
  if (usePrevTailForBlocking && ctx.prevTailFrameUrl) {
    referenceImages.push(ctx.prevTailFrameUrl)
  }

  const prompt = isZh
    ? [
        '专业影视导演手绘《场景与走位设计》建筑透视站位骨架故事板（16:9 横版设定图稿，暖米白色手绘纸张质感，精致单色灰阶铅笔与钢笔墨线素描风格，严禁彩色照片渲染）。',
        '',
        '【整体版式结构】',
        '- 整张图纸外围有干净利落的深炭灰细实线装帧边框；',
        '- 顶部左上方标题栏印有清晰沉稳的中文手写感印刷标题：「场景与走位设计」；',
        '- 主体区域采用左宽右窄两栏布局：左侧占约 72% 宽度为「俯视 45° 空间透视走位主图」，右侧占约 28% 宽度以垂直细线隔开为「角色与机位图例栏」。',
        '',
        '【左侧主图：45° 俯视建筑空间透视与人物走位素描】',
        referenceImages.length
          ? '- 参考图1 仅用于还原该场景的建筑墙体、舞台/门窗与家具陈设几何结构，必须完整转绘为干净的高级灰阶建筑素描线稿。'
          : '',
        usePrevTailForBlocking
          ? `- 参考图${referenceImages.length} 为同场景上一镜头结尾帧，请参考其中角色在空间中的初始落位作为本图走位起点，保持 180° 轴线与空间方位连贯。`
          : '',
        `- 场景空间几何：${plan.scene_layout || ctx.scene?.location || '室内透视空间，清晰的墙体、出入口与陈设透视关系'}。`,
        '- 人物与关键道具精确站位（按实际比例画入透视空间中，用干净素描人像区分主角与配角）：',
        ...(elementLines.length ? elementLines : ['1. 主角站立于前景中央通道面向后景主体。']),
        '- 走位与视线标注：在地面与关键角色之间用清晰、克制的黑色虚线带箭头（----->）标明人物行走动线与对峙视线轴线。',
        '- 摄影机机位布置：在前景对应拍摄位置绘制写实手绘风小型摄影机图标（带支架与微弱视场角虚线扇区），明确呈现镜头拍摄角度：',
        ...(cameraLines.length ? cameraLines : ['- 机位1（过肩镜头）位于前景左下角斜拍中后景；机位2（平视中近景）位于前景右下角侧拍中央通道。']),
        '',
        '【右侧图例栏（上下分区，排版清爽工整）】',
        `- 上半区「出场角色图例」：每个角色配一枚简洁高级的灰阶半身人像剪影图标，右侧工整排印清晰黑色中文名：${finalCastLegend.length ? finalCastLegend.join('、') : '主角、配角'}。`,
        `- 下半区（水平细线分隔）「机位设计图例」：每个机位配一枚简洁手绘摄影机图标，右侧排印：${plan.cameras.map(c => `${c.label}（${c.shot_type}）`).join('、') || '机位1（过肩镜头）、机位2（平视中近景）'}。`,
        '',
        '【视觉质感与防错红线】',
        '- 全图严格保持统一的暖米白底色 + 黑灰铅笔墨线建筑手绘质感，线条细腻干净、透视精准、信息层级一目了然；',
        '- 严禁出现彩色照片贴图、杂乱乱码文字、漫画对话气泡或水印。',
      ].filter(Boolean).join('\n')
    : [
        'Professional Film Director Hand-Drawn "SCENE & BLOCKING DESIGN" Architectural Perspective Blueprint (16:9 widescreen drafting sheet on warm ivory paper, crisp monochrome grayscale pencil & ink architectural line-art style, strictly NO full-color photorealistic rendering).',
        '',
        '[Layout Structure]',
        '- Clean charcoal drafting border around the sheet with top-left title header: "SCENE & BLOCKING DESIGN";',
        '- Two-column split: Left 72% viewport = Elevated 45-degree bird\'s-eye 3D perspective architectural blocking sketch; Right 28% sidebar separated by a vertical rule = Cast & Camera Legend.',
        '',
        '[Left Main Viewport: 45° Elevated Bird\'s-Eye Perspective Blocking]',
        referenceImages.length
          ? '- Use Reference Image 1 ONLY for room architecture, walls, doors, and furniture geometry, translated cleanly into monochrome architectural pencil-ink line art.'
          : '',
        `- Architectural Geometry: ${plan.scene_layout || ctx.scene?.location || 'Clear 3D interior floorplan with walls, stage/focal points, and furniture'}.`,
        '- Character & Prop Spatial Placement:',
        ...(elementLines.length ? elementLines : ['1. Protagonist standing in foreground center aisle facing background focal area.']),
        '- Dashed Movement & Sightline Arrows (----->) on the floor showing walking trajectories and gaze/confrontation lines.',
        '- Physical Camera Icons with subtle FOV frustum lines:',
        ...(cameraLines.length ? cameraLines : ['- Camera 1 (Over-the-Shoulder) front-left; Camera 2 (Eye-level Medium Close-Up) front-right.']),
        '',
        '[Right Legend Sidebar]',
        `- Upper Cast Legend: Clean grayscale bust silhouette icons with bold labels: ${finalCastLegend.length ? finalCastLegend.join(', ') : 'Protagonist, Supporting Cast'}.`,
        `- Lower Camera Legend (below horizontal divider): Clean line-art camera icons with labels: ${plan.cameras.map(c => `${c.label} (${c.shot_type})`).join(', ') || 'Camera 1 (Over-the-Shoulder), Camera 2 (Medium Close-Up)'}.`,
        '',
        'STRICT CONSTRAINT: Unified warm-ivory drafting paper & clean architectural graphite/ink shading only; NO color photos, NO comic speech bubbles, NO garbled text, NO watermarks.',
      ].filter(Boolean).join('\n')

  return {
    prompt,
    referenceImages,
    size: '1920x1080',
    stagingPlan: plan,
  }
}

/** 扫描已启用的文本/多模态配置，找出支持视觉读图的模型候选（优先用户显式指定，其次如 qwen3.8-omni-flash / qwen3.5-omni-plus） */
export async function resolveVisionModelCandidates(preferred?: {
  model?: string | null
  configId?: number | null
}): Promise<Array<{ config: AIConfig; model: string }>> {
  const rows = (await db.select().from(schema.aiServiceConfigs)
    .where(eq(schema.aiServiceConfigs.serviceType, 'text')))
    .filter(r => r.isActive && (
      isOfficialProvider('text', r.provider)
      || ['openai', 'custom', 'volcengine', 'gemini', 'anthropic'].includes(String(r.provider || '').toLowerCase())
    ))
    .sort((a, b) => {
      const aPref = preferred?.configId && a.id === preferred.configId ? 1 : 0
      const bPref = preferred?.configId && b.id === preferred.configId ? 1 : 0
      if (aPref !== bPref) return bPref - aPref
      return (b.priority || 0) - (a.priority || 0)
    })

  const candidates: Array<{ config: AIConfig; model: string }> = []
  const seen = new Set<string>()
  const push = (row: typeof schema.aiServiceConfigs.$inferSelect, model: string) => {
    const clean = String(model || '').trim()
    if (!clean) return
    const key = `${row.id}:${clean}`
    if (seen.has(key)) return
    seen.add(key)
    candidates.push({
      config: {
        id: row.id,
        provider: row.provider || 'openai',
        baseUrl: row.baseUrl,
        apiKey: row.apiKey,
        model: clean,
        temperature: parseConfigTemperature(row.settings),
        maxConcurrency: parseConfigMaxConcurrency(row.settings),
      },
      model: clean,
    })
  }

  const isVisionModel = (m: string) => VISION_MODEL_RE.test(m) && !PURE_TEXT_MODEL_RE.test(m)

  if (preferred?.model && isVisionModel(preferred.model)) {
    const targetRow = rows.find(r => preferred.configId && r.id === preferred.configId) || rows[0]
    if (targetRow) push(targetRow, preferred.model)
  }

  for (const row of rows) {
    const prov = String(row.provider || '').toLowerCase()
    if (!['openai', 'custom', 'volcengine', 'gemini', 'anthropic'].includes(prov)) continue
    let models: string[] = []
    try {
      const parsed = row.model ? JSON.parse(row.model) : []
      models = Array.isArray(parsed) ? parsed.map(String) : []
    } catch {}
    const visionModels = models
      .filter(m => isVisionModel(m) && !/realtime|embedding|tts|rerank/i.test(m))
      .sort((a, b) => visionModelTier(a) - visionModelTier(b))
    for (const m of visionModels) push(row, m)
  }

  return candidates
}

/**
 * 清洗 VLM / 文本重写产出的 video_prompt：
 * - 去掉 markdown 代码块围栏与多余前缀
 * - 清除所有非合法已绑定音色角色的 #token（如 #Panel1 / #Shot1 / ### 标题），杜绝 resolveVoiceMentions 报错
 * - 保留 @故事板 / @Storyboard、@站位骨架 / @Blocking、@上一镜尾帧 / @PrevTail 合法锚点
 */
export function sanitizeRewrittenVideoPrompt(
  rawPrompt: string,
  opts: {
    validVoiceNames: Set<string>
    hasStoryboardImage: boolean
    language: string
    description?: string
  },
): string {
  let text = String(rawPrompt || '').trim()
  text = text.replace(/^```(?:[a-zA-Z0-9_-]+)?\s*\n?/i, '').replace(/\n?```\s*$/i, '').trim()
  text = text.replace(/^(?:video_prompt|视频提示词)\s*[:：]\s*/i, '').trim()
  text = text.replace(/^[ \t]*#{1,6}[ \t]+/gm, '')

  const validNames = [...opts.validVoiceNames].sort((a, b) => b.length - a.length)
  text = text.replace(VOICE_TOKEN_RE, (match) => {
    if (/^#\d+$/.test(match)) return match
    const body = match.slice(1)
    for (const name of validNames) {
      if (body === name || body === `${name}音色`) return match
    }
    return body
  })

  if (validNames.length > 0) {
    const escapeReg = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    for (const name of validNames) {
      const escaped = escapeReg(name)
      const zhSpeakRe = new RegExp(
        `(^|[\\s，。；、：！？\\]\\）】])(?:@)?${escaped}((?:[（(][^）)\\n]{1,18}[）)])?[^\\n，。；！？#]{0,8}(?:说|道|喊|吼|问|低语|轻声道|冷笑道|开口道|回答|喃喃道|嘶声道)\\s*[:：])`,
        'g',
      )
      text = text.replace(zhSpeakRe, `$1#${name}$2`)

      const enSpeakRe = new RegExp(
        `(^|[\\s,.;:!?\\])\\]])(?:@)?${escaped}((?:\\s*\\([^)\\n]{1,24}\\))?\\s+(?:says|whispers|shouts|asks|replies|mutters|yells)\\s*:)`,
        'gi',
      )
      text = text.replace(enSpeakRe, `$1#${name}$2`)
    }
  }

  if (opts.hasStoryboardImage) {
    const hasAnchor = /@(?:图片\d+)?(?:故事板|Storyboard)/i.test(text)
    if (!hasAnchor) {
      const anchor = opts.language.startsWith('zh')
        ? '参考 @故事板 的多格连续构图、景别切镜与人物走位，'
        : 'Following the sequential multi-panel framing, cuts, and blocking in @Storyboard, '
      text = `${anchor}${text}`
    }
  }

  return text.trim()
}

async function callOpenAICompatibleChat(
  config: AIConfig,
  model: string,
  messages: any[],
  opts?: { maxTokens?: number; timeoutMs?: number },
): Promise<string> {
  const baseUrl = getTextProviderBaseUrl(config).replace(/\/+$/, '')
  const url = `${baseUrl}/chat/completions`
  const maxTokens = opts?.maxTokens ?? 16384
  const primaryBody = applyOpenAICompatibleThinkingBody(
    {
      model,
      messages,
      temperature: 0.45,
      max_tokens: maxTokens,
      stream: true,
    },
    {
      providerName: config.provider,
      baseURL: baseUrl,
      modelName: model,
      defaultMaxTokens: maxTokens,
    },
  )

  const doRequest = (payload: Record<string, any>) =>
    fetchWithConnectRetry(
      url,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${config.apiKey}`,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(opts?.timeoutMs ?? 120_000),
      },
      { maxRetries: 1, backoffMs: [1000], allowFiremuxFailover: true },
    )

  let resp = await doRequest(primaryBody)
  if (resp.status === 400) {
    const errText = await resp.clone().text().catch(() => '')
    if (/thinking|enable_thinking|reasoning_effort|max_tokens/i.test(errText)) {
      const fallbackBody: Record<string, any> = { ...primaryBody, max_tokens: Math.min(maxTokens, 8192) }
      delete fallbackBody.thinking
      delete fallbackBody.enable_thinking
      delete fallbackBody.reasoning_effort
      logTaskWarn('StoryboardVLM', 'thinking-fallback-retry', { model, reason: errText.slice(0, 160) })
      resp = await doRequest(fallbackBody)
    }
  }
  if (!resp.ok) {
    const errText = await resp.text().catch(() => '')
    throw new Error(`VLM API error ${resp.status}: ${errText.slice(0, 300)}`)
  }
  const contentType = String(resp.headers.get('content-type') || '').toLowerCase()
  if (contentType.includes('text/event-stream') && resp.body) {
    const reader = resp.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let fullText = ''
    let reasoningChars = 0
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split(/\r?\n/)
      buffer = lines.pop() || ''
      for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed.startsWith('data:')) continue
        const dataStr = trimmed.slice(5).trim()
        if (!dataStr || dataStr === '[DONE]') continue
        try {
          const chunk = JSON.parse(dataStr)
          const rcDelta = chunk?.choices?.[0]?.delta?.reasoning_content
          if (typeof rcDelta === 'string') reasoningChars += rcDelta.length
          const delta = chunk?.choices?.[0]?.delta?.content
          if (typeof delta === 'string') fullText += delta
          else if (Array.isArray(delta)) {
            for (const part of delta) {
              if (typeof part === 'string') fullText += part
              else if (typeof part?.text === 'string') fullText += part.text
            }
          }
        } catch { /* ignore partial/comment SSE frames */ }
      }
    }
    if (reasoningChars > 0) {
      logTaskProgress('StoryboardVLM', 'deep-thinking-done', { model, reasoningChars })
    }
    if (fullText.trim()) return fullText.trim()
    throw new Error('VLM 流式返回内容为空')
  }

  const data = await resp.json() as any
  const rcMsg = data?.choices?.[0]?.message?.reasoning_content
  if (typeof rcMsg === 'string' && rcMsg.length > 0) {
    logTaskProgress('StoryboardVLM', 'deep-thinking-done', { model, reasoningChars: rcMsg.length })
  }
  const content = data?.choices?.[0]?.message?.content
  if (typeof content === 'string' && content.trim()) return content.trim()
  if (Array.isArray(content)) {
    const joined = content.map((p: any) => (typeof p === 'string' ? p : p?.text || '')).join('').trim()
    if (joined) return joined
  }
  throw new Error('VLM 返回内容为空')
}

/** 一键用导演级结构化模板（或文本模型）将当前分镜升维为图1 标准的多格分镜台本提示词并落库 */
export async function synthesizeDirectorStoryboardPrompt(
  storyboardId: number,
  opts: { model?: string | null; configId?: number | null } = {},
): Promise<{ storyboard_id: number; image_prompt: string; panel_count: number }> {
  const ctx = await collectStoryboardAssetContext(storyboardId)
  const isZh = ctx.language.startsWith('zh')
  const panels = parseSubShotPanels(ctx)
  const layoutDesc = describeStoryboardLayout(ctx.aspectRatio, ctx.panelCount, isZh)
  const charList = ctx.refs.filter(r => r.kind === 'character').map(r => r.description).join('\n')
  const propList = ctx.refs.filter(r => r.kind === 'prop').map(r => r.description).join('\n')
  const stagingSummary = serializeStagingSummaryForStoryboard(ctx.stagingPlan, isZh)

  const deterministicFallback = [
    isZh
      ? `${layoutDesc}，暖米白电影分镜台本外框，每格左上角「镜号 01..${String(panels.length).padStart(2, '0')}」、右上角「景别」角标，底部深色半透明时间码场记栏：`
      : `${layoutDesc}, warm-ivory editorial storyboard board, top-left SHOT badge, top-right shot-scale badge, slim bottom timecode caption strip:`,
    ...panels.map(p => (
      isZh
        ? `${p.shotNumberLabel} [景别：${p.shotScale} | 时间码：${p.timecode} | 底部场记：「${p.caption}」]\n画面构图：${p.visualDetail}`
        : `${p.shotNumberLabel} [Scale: ${p.shotScale} | TC: ${p.timecode} | Caption: "${p.caption}"]\nVisual Composition: ${p.visualDetail}`
    )),
  ].join('\n\n')

  let finalPrompt = deterministicFallback
  const prevNote = ctx.prevTailFrameUrl && ctx.prevStoryboard
    ? `上一镜 (#${ctx.prevStoryboard.storyboardNumber}) 已生成视频并提取结尾帧，请确保镜号 01 起幅自然承接上一镜结尾的人物姿态、屏幕左右站位（180° 轴线）与光影状态。`
    : ''
  const visionCandidates = ctx.prevTailFrameUrl
    ? await resolveVisionModelCandidates({ model: opts.model, configId: opts.configId })
    : []
  const textCfg = (opts.configId ? await getConfigById(opts.configId) : null) || await getActiveConfig('text')
  if (visionCandidates.length > 0 && ctx.prevTailFrameUrl) {
    try {
      const tailDataUrl = await readImageAsCompressedDataUrl(ctx.prevTailFrameUrl, { maxWidth: 768, maxHeight: 768, quality: 78 })
      if (tailDataUrl) {
        const cand = visionCandidates[0]
        const sys = isZh
          ? '你是顶级电影分镜台本美术指导。请结合附图（上一镜头视频的真实结尾帧）与本镜剧情，输出可直接驱动多参生图模型的「电影级多格连续分镜故事板台本提示词（image_prompt）」：每格包含「镜号 01..N」「景别（特写/近景/中近景/中景/全景，相邻格景别递进）」「底部时间码 HH:MM:SS + 一句凝练场记」与高密度电影构图描写，且镜号 01 必须精准承接附图中上一镜结尾的人物姿态、左右站位与光影。严禁在画面人物区写漫画对话气泡。只输出最终提示词正文。'
          : 'You are a cinema storyboard art director. Inspect the attached previous shot ending frame and write a studio-grade multi-panel storyboard sheet prompt (image_prompt) with SHOT 01..N, shot scale progression, bottom HH:MM:SS caption bar, and SHOT 01 directly continuing the posture, left/right blocking, and lighting seen in the previous ending frame. No speech bubbles over faces. Output ONLY the prompt.'
        const usr = [
          `布局：${layoutDesc}，总时长 ${ctx.storyboard.duration || 8}s，起始时间码 ${formatTimecodeHMS(ctx.episodeStartSec)}`,
          prevNote,
          ctx.scene ? `场景：${ctx.scene.location}（${ctx.scene.time}）— ${ctx.scene.prompt}` : '',
          charList ? `出场角色设定：\n${charList}` : '',
          propList ? `关键道具：\n${propList}` : '',
          stagingSummary,
          `原始分镜描述：\n${ctx.storyboard.description || ctx.storyboard.imagePrompt || ''}`,
          ctx.storyboard.atmosphere ? `光影氛围：${ctx.storyboard.atmosphere}` : '',
          `参考分格骨架：\n${deterministicFallback}`,
        ].filter(Boolean).join('\n\n')
        const out = await callOpenAICompatibleChat(cand.config, cand.model, [
          { role: 'system', content: sys },
          {
            role: 'user',
            content: [
              { type: 'text', text: usr },
              { type: 'image_url', image_url: { url: tailDataUrl } },
            ],
          },
        ], { maxTokens: 4096, timeoutMs: 45_000 })
        const cleaned = out.replace(/^```[\w-]*\n?/, '').replace(/\n?```$/, '').trim()
        if (cleaned.length >= 40) finalPrompt = cleaned
      }
    } catch (err: any) {
      logTaskWarn('StoryboardPrompt', 'vlm-synthesize-fallback', { storyboardId, error: err?.message })
    }
  }
  if (finalPrompt === deterministicFallback && textCfg) {
    try {
      const model = opts.model || textCfg.model
      const sys = isZh
        ? '你是顶级电影分镜台本美术指导。请将用户提供的分镜描述重写为可直接驱动生图模型的「电影级多格连续分镜故事板台本提示词（image_prompt）」，严格达到电影台本标准：每格包含「镜号 01..N」「景别（特写/近景/中近景/中景/全景，禁止相邻格机械同景别）」「底部时间码 HH:MM:SS + 一句凝练场记」与高密度电影构图描写（含角色完整外观服装锚点、180° 轴线左右站位、景深光影层次），严禁在画面人物区写漫画对话气泡。只输出最终提示词正文，不要解释或代码块。'
        : 'You are an elite cinema storyboard art director. Rewrite the shot description into a studio-grade multi-panel sequential storyboard sheet prompt (image_prompt). Each panel MUST specify SHOT 01..N, distinct shot scale progression (Close-Up / Medium / Wide), bottom timecode HH:MM:SS + concise 1-line director caption, full character appearance/costume anchors, 180° left/right blocking, and cinematic lighting/DOF. Strictly NO speech bubbles over faces. Output ONLY the final prompt text.'
      const usr = [
        `布局：${layoutDesc}，总时长 ${ctx.storyboard.duration || 8}s，起始时间码 ${formatTimecodeHMS(ctx.episodeStartSec)}`,
        prevNote,
        ctx.scene ? `场景：${ctx.scene.location}（${ctx.scene.time}）— ${ctx.scene.prompt}` : '',
        charList ? `出场角色设定：\n${charList}` : '',
        propList ? `关键道具：\n${propList}` : '',
        stagingSummary,
        `原始分镜描述：\n${ctx.storyboard.description || ctx.storyboard.imagePrompt || ''}`,
        ctx.storyboard.atmosphere ? `光影氛围：${ctx.storyboard.atmosphere}` : '',
        `参考分格骨架：\n${deterministicFallback}`,
      ].filter(Boolean).join('\n\n')
      const out = await callOpenAICompatibleChat(textCfg, model, [
        { role: 'system', content: sys },
        { role: 'user', content: usr },
      ], { maxTokens: 4096, timeoutMs: 45_000 })
      const cleaned = out.replace(/^```[\w-]*\n?/, '').replace(/\n?```$/, '').trim()
      if (cleaned.length >= 40) finalPrompt = cleaned
    } catch (err: any) {
      logTaskWarn('StoryboardPrompt', 'llm-synthesize-fallback', { storyboardId, error: err?.message })
    }
  }

  await db.update(schema.storyboards)
    .set({ imagePrompt: finalPrompt, updatedAt: now() })
    .where(eq(schema.storyboards.id, storyboardId))

  return { storyboard_id: storyboardId, image_prompt: finalPrompt, panel_count: panels.length }
}

/** 推演并落库当前分镜的「图2 站位骨架（staging_json + blocking_prompt）」 */
export async function deriveStoryboardStagingPlan(
  storyboardId: number,
  opts: { model?: string | null; configId?: number | null; useAi?: boolean } = {},
): Promise<{
  storyboard_id: number
  staging_plan: StagingPlanSpec
  blocking_prompt: string
  is_complex_blocking: boolean
}> {
  const ctx = await collectStoryboardAssetContext(storyboardId)
  const isZh = ctx.language.startsWith('zh')
  let plan: StagingPlanSpec = { ...ctx.stagingPlan, is_complex: true }

  if (opts.useAi !== false) {
    const textCfg = (opts.configId ? await getConfigById(opts.configId) : null) || await getActiveConfig('text')
    if (textCfg) {
      try {
        const model = opts.model || textCfg.model
        const sys = isZh
          ? '你是资深电影摄影指导与场面调度导演。请根据剧本分镜描述、场景与出场角色/道具，输出一个严格合法的 JSON 对象（不要代码块围栏与任何多余文字），用于渲染《场景与走位设计》俯视建筑走位与机位图。JSON 结构：{"scene_layout":"简明建筑与陈设空间透视布局","elements":[{"id":"char_1","kind":"character","name":"角色名","prop_note":"可选持物如持礼物盒","x":50,"y":72,"facing":"面朝后景","move_note":"可选走位或视线方向"}],"cameras":[{"number":1,"label":"机位1","shot_type":"过肩镜头","angle":"平视","x":18,"y":82,"target_x":52,"target_y":28},{"number":2,"label":"机位2","shot_type":"平视中近景","angle":"平视","x":82,"y":82,"target_x":48,"target_y":58}]}。坐标规则：x 为横向 10~90（左→右），y 为纵深 15~85（15=后景深处，50=中景，85=前景靠镜头）。'
          : 'You are a film director of photography. Return ONLY valid JSON (no markdown fences) for an overhead Scene & Blocking Design blueprint: {"scene_layout":"...","elements":[{"id":"char_1","kind":"character","name":"Name","prop_note":"optional held prop","x":50,"y":72,"facing":"facing background","move_note":"optional movement/sightline"}],"cameras":[{"number":1,"label":"Camera 1","shot_type":"Over-the-Shoulder","angle":"Eye-level","x":18,"y":82,"target_x":52,"target_y":28}]}. Coordinates: x in 10..90 (left->right), y in 15..85 (15=background, 50=midground, 85=foreground).'
        const usr = [
          ctx.scene ? `场景：${ctx.scene.location}（${ctx.scene.time}）— ${ctx.scene.prompt}` : '场景：未指定',
          `绑定角色：${ctx.refs.filter(r => r.kind === 'character').map(r => `${r.name}(id=${r.id})`).join('、') || '无'}`,
          `绑定道具：${ctx.refs.filter(r => r.kind === 'prop').map(r => `${r.name}(id=${r.id})`).join('、') || '无'}`,
          `分镜画面描述：\n${ctx.storyboard.description || ctx.storyboard.imagePrompt || ''}`,
        ].join('\n')
        const raw = await callOpenAICompatibleChat(textCfg, model, [
          { role: 'system', content: sys },
          { role: 'user', content: usr },
        ], { maxTokens: 2048, timeoutMs: 40_000 })
        const jsonMatch = raw.match(/\{[\s\S]*\}/)
        if (jsonMatch) {
          const parsed = parseStagingJson(jsonMatch[0])
          if (parsed && (parsed.elements.length || parsed.cameras.length)) {
            plan = {
              ...parsed,
              is_complex: true,
              elements: parsed.elements.map(el => ({ ...el, ...coordsToZone(el.x, el.y) })),
            }
          }
        }
      } catch (err: any) {
        logTaskWarn('BlockingStaging', 'derive-fallback', { storyboardId, error: err?.message })
      }
    }
  }

  const built = buildBlockingStoryboardPrompt(ctx, plan)
  await db.update(schema.storyboards)
    .set({
      stagingJson: JSON.stringify(plan),
      blockingPrompt: built.prompt,
      updatedAt: now(),
    })
    .where(eq(schema.storyboards.id, storyboardId))

  return {
    storyboard_id: storyboardId,
    staging_plan: plan,
    blocking_prompt: built.prompt,
    is_complex_blocking: true,
  }
}

export interface MatchedLibrarySkill {
  id: string
  name: string
  references: string[]
}

function safeReadRefExcerpt(skillId: string, refPath: string, maxChars: number): string | null {
  try {
    const res = readSkillReferenceFile(skillId, refPath, { maxChars })
    return res.content.trim() || null
  } catch {
    return null
  }
}

/**
 * 为单镜 VLM 视频提示词重写动态匹配当前【已开启】的全局扩展技能（skills/library/*）。
 */
export async function matchEnabledLibrarySkillsForShot(
  ctx: StoryboardAssetContext,
  videoCap: VideoModelCapability,
): Promise<{ matched: MatchedLibrarySkill[]; guidancePrompt: string }> {
  const enabled = await listEnabledLibrarySkills(ctx.language)
  if (!enabled.length) return { matched: [], guidancePrompt: '' }

  const shotText = [
    ctx.storyboard.description || '',
    ctx.storyboard.atmosphere || '',
    ctx.storyboard.imagePrompt || '',
    ctx.drama.title || '',
    ctx.drama.description || '',
  ].join('\n')
  const shotLower = shotText.toLowerCase()
  const hasCharacters = ctx.refs.some(r => r.kind === 'character')
  const matched: MatchedLibrarySkill[] = []
  const sections: string[] = []

  // 0. 第一优先级：按当前视频模型自动挂载对应的官方提示词指南 Skill（HappyWan / Wan3 / MiniMax H3 / Seedance 2.0 / 2.5）
  const modelSkill = loadVideoModelPromptSkill(videoCap, ctx.language)
  if (modelSkill) {
    matched.push({ id: modelSkill.skillId, name: modelSkill.name, references: [] })
    sections.push(modelSkill.formattedPrompt)
  }

  for (const skill of enabled) {
    // 跳过其他非当前视频模型的专属提示词 Skill，防止跨模型规则互相干扰
    if (VIDEO_MODEL_SKILL_ID_SET.has(skill.id)) continue

    if (skill.slug === 'micro-expression-video-generator') {
      const emotionCue = /特写|近景|眼神|微表情|表情|嘴角|眉毛|泪|忍|顿|僵|愣|颤|咬牙|笑|怒|悲|慌|对白|说：|说:|close-up|close up|micro-expression|eyes|tears|smile|trembl|jaw|lip|gaze|says:/i.test(shotText)
      if (hasCharacters || emotionCue) {
        const loadedRefs: string[] = []
        const chunks: string[] = []
        const guardrails = safeReadRefExcerpt(skill.id, 'references/video-prompt-guardrails.md', 2600)
        if (guardrails) {
          loadedRefs.push('references/video-prompt-guardrails.md')
          chunks.push(guardrails)
        }
        const muscle = safeReadRefExcerpt(skill.id, 'references/muscle-dispatch-library.md', 1400)
        if (muscle) {
          loadedRefs.push('references/muscle-dispatch-library.md')
          chunks.push(muscle)
        }
        if (!chunks.length) {
          try {
            chunks.push(readSkillBody(skill.id, { lang: ctx.language }).instructions.slice(0, 2000))
          } catch { /* ignore */ }
        }
        if (chunks.length) {
          matched.push({ id: skill.id, name: skill.name, references: loadedRefs })
          sections.push(`### [${skill.name}] (${skill.id})\n请遵守微表情极性锁（防假笑/嘴角安全规则）与四拍节律（Baseline→Leakage→Recovery→After-state）：\n${chunks.join('\n\n')}`)
        }
      }
      continue
    }

    if (skill.slug === 'novel-to-drama-production') {
      const loadedRefs: string[] = []
      const chunks: string[] = []
      const videoProdRef = 'references/video-production.md'
      const videoProd = safeReadRefExcerpt(skill.id, videoProdRef, 1800)
      if (videoProd) {
        loadedRefs.push(videoProdRef)
        chunks.push(videoProd)
      }
      if (!chunks.length) {
        try {
          chunks.push(readSkillBody(skill.id, { lang: ctx.language }).instructions.slice(0, 1800))
        } catch { /* ignore */ }
      }
      if (chunks.length) {
        matched.push({ id: skill.id, name: skill.name, references: loadedRefs })
        sections.push(`### [${skill.name}] (${skill.id})\n请结合短剧投产提示词规范（单镜单一清晰运镜、无台词段避免幻觉台词、严禁把UI/文字画到人脸）：\n${chunks.join('\n\n')}`)
      }
      continue
    }

    if (skill.slug === 'film-reference-prompt-writer') {
      const filmCue = /电影|胶片|质感|光影|逆光|侧光|霓虹|赛博|暗黑|冷暖|景深|广角|长焦|镜头|推镜|摇镜|移镜|跟拍|雨|烟|雾|film|cinematic|noir|anamorphic|35mm|50mm|85mm|lighting|neon|silhouette|lens|dolly|tracking/i.test(shotText)
      if (filmCue) {
        const loadedRefs: string[] = []
        const chunks: string[] = []
        const refPath = 'references/prompt-and-output.md'
        const excerpt = safeReadRefExcerpt(skill.id, refPath, 2000)
        if (excerpt) {
          loadedRefs.push(refPath)
          chunks.push(excerpt)
        } else {
          try {
            chunks.push(readSkillBody(skill.id, { lang: ctx.language }).instructions.slice(0, 1800))
          } catch { /* ignore */ }
        }
        if (chunks.length) {
          matched.push({ id: skill.id, name: skill.name, references: loadedRefs })
          sections.push(`### [${skill.name}] (${skill.id})\n请运用电影摄影与光影语言转译（焦段/景深/布光层次/材质颗粒），避免空泛形容词：\n${chunks.join('\n\n')}`)
        }
      }
      continue
    }

    const hitTriggers = skill.trigger_words.filter(tw => tw.trim().length >= 2 && shotLower.includes(tw.trim().toLowerCase()))
    if (hitTriggers.length > 0) {
      try {
        const body = readSkillBody(skill.id, { lang: ctx.language }).instructions.slice(0, 1600)
        if (body) {
          matched.push({ id: skill.id, name: skill.name, references: [] })
          sections.push(`### [${skill.name}] (${skill.id})\n${body}`)
        }
      } catch { /* ignore */ }
    }
  }

  if (!sections.length) return { matched: [], guidancePrompt: '' }

  const header = ctx.language.startsWith('zh')
    ? '## 已匹配并激活的专业技能指导（仅从用户已开启技能库动态挑选）\n请在不违背上述硬性格式与 @/# 约束的前提下，将以下专业技能的关键法则自然融入视频提示词：'
    : '## Dynamically Matched Enabled Skills Guidance\nIncorporate the following enabled skill rules naturally into the video_prompt without violating the hard @/# and timecode rules above:'

  return {
    matched,
    guidancePrompt: `${header}\n\n${sections.join('\n\n')}`,
  }
}

function buildRewritePrompts(
  ctx: StoryboardAssetContext,
  videoCap: VideoModelCapability,
  hasVisualImages: boolean,
  imageLabels: string[],
  skillGuidancePrompt = '',
  includePrevTail = true,
): { system: string; user: string } {
  const isZh = ctx.language.startsWith('zh')
  const duration = ctx.storyboard.duration || 8
  const sbAnchor = isZh ? '@故事板' : '@Storyboard'
  const blockingAnchor = isZh ? '@站位骨架' : '@Blocking'
  const prevTailAnchor = isZh ? '@上一镜尾帧' : '@PrevTail'
  const hasBlocking = Boolean(ctx.storyboard.blockingImage?.trim())
  const hasPrevTail = Boolean(includePrevTail && ctx.prevTailFrameUrl)
  const sameSceneAsPrev = Boolean(
    ctx.prevStoryboard
    && ((ctx.storyboard.sceneId && ctx.prevStoryboard.sceneId === ctx.storyboard.sceneId)
      || (ctx.storyboard.location && ctx.prevStoryboard.location === ctx.storyboard.location)),
  )

  const boundSceneMention = ctx.scene ? `@${ctx.scene.location}` : (isZh ? '（无场景）' : '(none)')
  const boundCharMentions = ctx.refs.filter(r => r.kind === 'character').map(r => `@${r.name}`).join(', ') || (isZh ? '（无角色）' : '(none)')
  const boundPropMentions = ctx.refs.filter(r => r.kind === 'prop').map(r => `@${r.name}`).join(', ') || (isZh ? '（无道具）' : '(none)')
  const voiceList = [...ctx.validVoiceNames].map(n => `#${n}`).join(', ')

  if (isZh) {
    const anchorsDesc = [
      ctx.storyboard.composedImage ? `${sbAnchor}（参考多格分镜演进与构图）` : '',
      hasBlocking ? `${blockingAnchor}（参考《场景与走位设计》空间透视、人物前中后景左右站位与机位轴线）` : '',
      hasPrevTail ? `${prevTailAnchor}（${sameSceneAsPrev ? '同场景无缝顺接上一镜视频结尾帧姿态、左右站位、视线与光影' : '跨场景自然承接上一镜结尾帧角色状态与情绪动势'}）` : '',
    ].filter(Boolean).join('、')

    const system = [
      '你是顶级电影摄影指导与 AI 视频提示词导演。你的核心任务是：仔细观察输入的多格「分镜故事板图」、（若有）「《场景与走位设计》站位骨架图」、（若有）「上一镜视频真实结尾帧」以及场景/角色/道具参考图，将其精准转译为高信息密度、可直接用于视频生成的 video_prompt。',
      '',
      '硬性写作规范：',
      `1. 第 1 行写参考与视觉总控锚点：包含 ${anchorsDesc || '资产锚点'}、精确的场景/角色/道具 @引用（${boundSceneMention} / ${boundCharMentions} / ${boundPropMentions}），并写清主光方向、色温反差、镜头质感与空气介质（雨丝/烟尘/霓虹反光/粒子）。`,
      '   - 重要净化红线：图1 分镜故事板中的外框、左上「镜号」角标、右上「景别」角标与底部时间码场记条仅作导演分镜切镜参考，生成的视频必须是纯净无边框的全屏电影画面，严禁在提示词中要求渲染分镜边框、角标或底部字幕条！',
      hasPrevTail
        ? `   - 前镜尾帧衔接要求：必须观察 ${prevTailAnchor} 的真实画面落幅（人物屏幕左右位置、身体/头部姿态、眼神方向、手持道具与光影），在首行锚点与 [0s-...] 起幅段明确写清如何承接 ${prevTailAnchor}，严禁跳轴或瞬移！`
        : '',
      `2. 后续行按子镜头真实节奏分配精确动态时间轴（例如 [0s-1.8s]、[1.8s-5s]、[5s-${duration}s]），首尾相连、总时长严格等于 ${duration} 秒。严禁机械地按每 3 秒切分！`,
      '3. 每个时间段必须写满 4 层画面信息：',
      '   - 景别、机位角度与运镜轨迹（推/拉/摇/移/跟拍/甩镜/焦点切换，严格贴合故事板对应格画面与站位机位图）；',
      '   - 前景/中景/背景的空间构图与人物左右站位朝向（严守 180° 轴线）；',
      '   - 精细人物微表情、眼神焦点、肢体动作与道具/环境物理交互（衣角翻飞、雨滴溅射、火花、灰尘、光斑变化）；',
      '   - 若该段有台词或旁白，完整保留原分镜 description 中的台词，不得篡改或遗漏。',
      voiceList
        ? `4. 音色引用规则：仅在以下角色开口说台词时使用对应音色标签：${voiceList}。除此之外，全文严禁出现任何 # 符号（禁止 #镜头1、#Panel1 或 Markdown # 标题）。`
        : '4. 全文严禁出现任何 # 符号（当前分镜无绑定音色角色，禁止 #镜头1、#Panel1 或 Markdown # 标题）。',
      '5. 只输出最终可直接落库的 video_prompt 正文，不要输出解释、前言、标题或代码块围栏。',
      ...(skillGuidancePrompt ? ['', skillGuidancePrompt] : []),
    ].filter(Boolean).join('\n')

    const user = [
      hasVisualImages ? `附图说明（按顺序）：${imageLabels.join(' | ')}` : '（当前无附图，请基于以下分镜结构写出极高画面信息密度的视频提示词）',
      `目标视频模型：${videoCap.label}（支持 ${videoCap.minDurationSec}-${videoCap.maxDurationSec}s），画幅：${ctx.aspectRatio}，本镜时长：${duration}s`,
      `绑定场景：${boundSceneMention}`,
      `绑定角色：${boundCharMentions}`,
      `绑定道具：${boundPropMentions}`,
      hasPrevTail && ctx.prevStoryboard
        ? `上一镜（#${ctx.prevStoryboard.storyboardNumber}）剧情落幅摘要（${sameSceneAsPrev ? '同场景连续' : '跨场景切镜'}）：${(ctx.prevStoryboard.description || ctx.prevStoryboard.videoPrompt || '').slice(-220)}`
        : '',
      `原分镜画面与台词描述（description）：\n${ctx.storyboard.description || '（空）'}`,
      `原氛围描述（atmosphere）：${ctx.storyboard.atmosphere || '（空）'}`,
      ctx.storyboard.imagePrompt ? `故事板分格设计稿（image_prompt）：\n${ctx.storyboard.imagePrompt}` : '',
      hasBlocking ? serializeStagingSummaryForStoryboard(ctx.stagingPlan, true) : '',
      '请结合故事板、站位骨架与上一镜结尾帧（如有）重写高密度 video_prompt：',
    ].filter(Boolean).join('\n\n')

    return { system, user }
  }

  const anchorsDescEn = [
    ctx.storyboard.composedImage ? `${sbAnchor} (visual blueprint for sequential framing & cuts)` : '',
    hasBlocking ? `${blockingAnchor} (overhead architectural spatial blocking & camera placement)` : '',
    hasPrevTail ? `${prevTailAnchor} (${sameSceneAsPrev ? 'same-scene direct pose/eyeline/lighting continuation from previous video ending frame' : 'cross-scene momentum & continuity bridge from previous video ending frame'})` : '',
  ].filter(Boolean).join(', ')

  const system = [
    'You are an elite film cinematographer and AI video prompt director. Inspect the provided multi-panel Storyboard Sheet, optional Overhead Blocking Blueprint, optional Previous Shot Ending Frame, and Scene/Character/Prop references, and translate them into a rich, high-information-density video_prompt.',
    '',
    'Hard rules:',
    `1. Line 1 is the Visual & Continuity Anchor: cite ${anchorsDescEn || 'bound assets'}, exact @references (${boundSceneMention}, ${boundCharMentions}, ${boundPropMentions}), plus lighting direction, color contrast, lens texture, and atmospheric medium.`,
    '   - Purity Guardrail: Storyboard borders, corner SHOT/scale badges, and bottom timecode bars in @Storyboard are director layout aids ONLY — the video must be full-bleed pure cinema footage with ZERO borders, badges, or caption bars.',
    hasPrevTail
      ? `   - Previous Tail Continuity: Observe the exact final pose, screen-left/right position, gaze direction, prop state, and lighting in ${prevTailAnchor} and explicitly anchor [0s-...] to continue cleanly from ${prevTailAnchor}.`
      : '',
    `2. Subsequent lines use exact dynamic timecode spans aligned to the storyboard panels (e.g. [0s-1.8s], [1.8s-5s], [5s-${duration}s]) summing strictly to ${duration}s. NEVER use mechanical 3-second chunks!`,
    '3. Every timecoded line must pack 4 dense visual layers:',
    '   - Shot size, camera angle, and camera motion matching the storyboard panels and blocking cameras;',
    '   - Foreground/midground/background depth and 180° screen-left/right positioning & facing direction;',
    '   - Fine facial micro-expressions, eye-line shifts, hand/prop interaction, and physical environment reaction;',
    '   - Verbatim spoken dialogue or narration from the shot description (never alter or drop lines).',
    voiceList
      ? `4. Voice reference rule: ONLY use these exact voice tags when the corresponding character speaks: ${voiceList}. NEVER use '#' for anything else (NO #Shot1, NO #Panel1, NO Markdown headings).`
      : '4. NEVER use any "#" character anywhere in the output (no bound voices on this shot; NO #Shot1, NO #Panel1, NO Markdown headings).',
    '5. Output ONLY the final video_prompt text — no preamble, no explanation, no markdown code fences.',
    ...(skillGuidancePrompt ? ['', skillGuidancePrompt] : []),
  ].filter(Boolean).join('\n')

  const user = [
    hasVisualImages ? `Attached images (in order): ${imageLabels.join(' | ')}` : '(No image attached; write a cinematically dense video_prompt from the structured storyboard data below.)',
    `Target video model: ${videoCap.label} (supports ${videoCap.minDurationSec}-${videoCap.maxDurationSec}s), Aspect Ratio: ${ctx.aspectRatio}, Shot Duration: ${duration}s`,
    `Bound Scene: ${boundSceneMention}`,
    `Bound Characters: ${boundCharMentions}`,
    `Bound Props: ${boundPropMentions}`,
    hasPrevTail && ctx.prevStoryboard
      ? `Previous Shot (#${ctx.prevStoryboard.storyboardNumber}) Ending Beat (${sameSceneAsPrev ? 'Same Scene' : 'Scene Cut'}): ${(ctx.prevStoryboard.description || ctx.prevStoryboard.videoPrompt || '').slice(-220)}`
      : '',
    `Original Shot Description & Dialogue:\n${ctx.storyboard.description || '(empty)'}`,
    `Atmosphere: ${ctx.storyboard.atmosphere || '(empty)'}`,
    ctx.storyboard.imagePrompt ? `Storyboard Sheet Panel Blueprint (image_prompt):\n${ctx.storyboard.imagePrompt}` : '',
    hasBlocking ? serializeStagingSummaryForStoryboard(ctx.stagingPlan, false) : '',
    'Now inspect the attached blueprints and references above and write the upgraded high-density video_prompt:',
  ].filter(Boolean).join('\n\n')

  return { system, user }
}

export interface RewriteVideoPromptResult {
  storyboard_id: number
  video_prompt: string
  vision_model: string
  used_vision: boolean
  image_count: number
  matched_skills: MatchedLibrarySkill[]
}

/**
 * 看「图1 多格分镜故事板 + 图2 站位骨架 + 上一镜视频尾帧 + 绑定角色/场景/道具参考图」，由多模态视觉模型重写高密度 video_prompt
 */
export async function rewriteVideoPromptFromStoryboard(
  storyboardId: number,
  opts: {
    model?: string | null
    configId?: number | null
    videoModel?: string | null
    videoConfigId?: number | null
    includePrevTail?: boolean
  } = {},
): Promise<RewriteVideoPromptResult> {
  const ctx = await collectStoryboardAssetContext(storyboardId)
  const videoCap = await resolveEpisodeVideoCapability(ctx.episode.id, {
    videoModel: opts.videoModel,
    videoConfigId: opts.videoConfigId,
  })
  const includePrevTail = opts.includePrevTail !== false

  const imageEntries: Array<{ label: string; dataUrl: string }> = []
  const tryLoadImage = async (relUrl: string | null | undefined, label: string, maxDim = 768) => {
    if (!relUrl || imageEntries.length >= 6) return
    const abs = getAbsolutePath(relUrl)
    if (!abs || !fs.existsSync(abs)) return
    try {
      const dataUrl = await readImageAsCompressedDataUrl(relUrl, { maxWidth: maxDim, maxHeight: maxDim, quality: 78 })
      if (dataUrl) imageEntries.push({ label, dataUrl })
    } catch (err: any) {
      logTaskWarn('StoryboardVLM', 'image-read-skip', { storyboardId, label, error: err?.message })
    }
  }

  const hasStoryboardImage = Boolean(ctx.storyboard.composedImage?.trim())
  if (ctx.storyboard.composedImage) {
    await tryLoadImage(
      ctx.storyboard.composedImage,
      ctx.language.startsWith('zh') ? '图1: 多格连续分镜故事板（@故事板）' : 'Image 1: Multi-Panel Storyboard Sheet (@Storyboard)',
      960,
    )
  }
  if (ctx.storyboard.blockingImage) {
    const idx = imageEntries.length + 1
    await tryLoadImage(
      ctx.storyboard.blockingImage,
      ctx.language.startsWith('zh') ? `图${idx}: 《场景与走位设计》站位骨架图（@站位骨架）` : `Image ${idx}: Scene & Blocking Design (@Blocking)`,
      896,
    )
  }
  if (includePrevTail && ctx.prevTailFrameUrl) {
    const idx = imageEntries.length + 1
    await tryLoadImage(
      ctx.prevTailFrameUrl,
      ctx.language.startsWith('zh') ? `图${idx}: 上一镜视频真实结尾帧（@上一镜尾帧）` : `Image ${idx}: Previous Shot Video Ending Frame (@PrevTail)`,
      768,
    )
  }
  for (const ref of ctx.readyRefs) {
    const idx = imageEntries.length + 1
    await tryLoadImage(
      ref.imageUrl,
      ctx.language.startsWith('zh') ? `图${idx}: ${ref.kind === 'scene' ? '场景' : ref.kind === 'character' ? '角色' : '道具'} @${ref.name}` : `Image ${idx}: ${ref.kind} @${ref.name}`,
      640,
    )
  }

  const visionCandidates = await resolveVisionModelCandidates({
    model: opts.model,
    configId: opts.configId,
  })
  const { matched: matchedSkills, guidancePrompt: skillGuidancePrompt } = await matchEnabledLibrarySkillsForShot(ctx, videoCap)

  logTaskStart('StoryboardVLM', 'rewrite-video-prompt', {
    storyboardId,
    episodeId: ctx.episode.id,
    imageCount: imageEntries.length,
    hasBlocking: Boolean(ctx.storyboard.blockingImage),
    hasPrevTail: Boolean(includePrevTail && ctx.prevTailFrameUrl),
    visionCandidates: visionCandidates.map(c => c.model),
    videoModel: videoCap.model,
    matchedSkills: matchedSkills.map(s => s.id),
  })

  let rawOutput = ''
  let usedModel = ''
  let usedVision = false

  if (imageEntries.length > 0 && visionCandidates.length > 0) {
    const { system, user } = buildRewritePrompts(ctx, videoCap, true, imageEntries.map(e => e.label), skillGuidancePrompt, includePrevTail)
    const userContent: any[] = [
      { type: 'text', text: user },
      ...imageEntries.map(e => ({
        type: 'image_url',
        image_url: { url: e.dataUrl },
      })),
    ]
    for (const candidate of visionCandidates) {
      try {
        rawOutput = await callOpenAICompatibleChat(candidate.config, candidate.model, [
          { role: 'system', content: system },
          { role: 'user', content: userContent },
        ])
        usedModel = candidate.model
        usedVision = true
        break
      } catch (err: any) {
        logTaskWarn('StoryboardVLM', 'vision-candidate-failed', {
          storyboardId,
          model: candidate.model,
          error: err?.message,
        })
      }
    }
  }

  if (!rawOutput) {
    const fallbackCfg = (opts.configId ? await getConfigById(opts.configId) : null) || await getActiveConfig('text')
    if (!fallbackCfg) throw new Error('未配置可用的文本或多模态模型，无法重写视频提示词')
    const fallbackModel = opts.model || fallbackCfg.model
    const { system, user } = buildRewritePrompts(ctx, videoCap, false, [], skillGuidancePrompt, includePrevTail)
    rawOutput = await callOpenAICompatibleChat(fallbackCfg, fallbackModel, [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ])
    usedModel = fallbackModel
    usedVision = false
  }

  const cleanPrompt = sanitizeRewrittenVideoPrompt(rawOutput, {
    validVoiceNames: ctx.validVoiceNames,
    hasStoryboardImage,
    language: ctx.language,
  })

  resolveVoiceMentions(cleanPrompt, ctx.validVoiceCharacters)

  await db.update(schema.storyboards)
    .set({ videoPrompt: cleanPrompt, updatedAt: now() })
    .where(eq(schema.storyboards.id, storyboardId))

  logTaskSuccess('StoryboardVLM', 'rewrite-video-prompt', {
    storyboardId,
    visionModel: usedModel,
    usedVision,
    imageCount: imageEntries.length,
    promptLength: cleanPrompt.length,
    matchedSkills: matchedSkills.map(s => s.id),
  })

  return {
    storyboard_id: storyboardId,
    video_prompt: cleanPrompt,
    vision_model: usedModel,
    used_vision: usedVision,
    image_count: imageEntries.length,
    matched_skills: matchedSkills,
  }
}

const PREV_TAIL_PREFIX_ZH_RE = /^【前镜衔接】[^\n]*\n?/m
const PREV_TAIL_PREFIX_EN_RE = /^\[Prev-Shot Continuity\][^\n]*\n?/im

/** 剥离旧的前镜尾帧衔接行 */
export function stripPrevTailContinuityLine(existingPrompt: string): string {
  return String(existingPrompt || '')
    .replace(PREV_TAIL_PREFIX_ZH_RE, '')
    .replace(PREV_TAIL_PREFIX_EN_RE, '')
    .trim()
}

/** 幂等剥离旧的前镜尾帧衔接行并注入新衔接行（同时去重正文开头重复的承接句） */
export function injectPrevTailContinuityLine(existingPrompt: string, bridgeLine: string): string {
  let stripped = stripPrevTailContinuityLine(existingPrompt)
  const cleanLine = bridgeLine.replace(/\r?\n/g, ' ').trim()
  if (!cleanLine) return stripped
  if (stripped) {
    stripped = stripped.replace(
      /(^(?:9:16|16:9|1:1|4:3|3:4)[^\n；。]{0,40}[；。]\s*)承接(?:上一镜落幅|@上一镜尾帧)[^；。\n]{0,120}[；。]\s*/,
      '$1',
    )
    stripped = stripped.replace(/^承接(?:上一镜落幅|@上一镜尾帧)[^；。\n]{0,120}[；。]\s*/, '')
  }
  return stripped ? `${cleanLine}\n${stripped}` : cleanLine
}

export interface SyncPrevTailResult {
  storyboard_id: number
  prev_storyboard_id: number | null
  prev_tail_frame_url: string | null
  video_prompt: string
  used_vision: boolean
  updated: boolean
  gate_blocked?: boolean
  gate_reason?: string
}

/**
 * 顺序链式核心钩子：先经「三重同源门控（同子区域 + 角色交集 + 同向轴线）」校验；
 * - 门控通过：提取紧邻上一镜视频结尾帧并注入 @上一镜尾帧 衔接上下文；
 * - 门控拦截（如跨子区域“主席台→座位区”、角色无交集或 180° 反打）：剥离残留前镜尾帧引用，防止前镜尾帧污染本镜站位。
 */
export async function syncNextShotPromptWithPrevTail(
  storyboardId: number,
  opts: {
    visionModel?: string | null
    visionConfigId?: number | null
    useVision?: boolean
  } = {},
): Promise<SyncPrevTailResult> {
  const ctx = await collectStoryboardAssetContext(storyboardId)
  const currentPrompt = String(ctx.storyboard.videoPrompt || '').trim()

  if (!ctx.prevStoryboard || !ctx.prevTailFrameUrl) {
    return {
      storyboard_id: storyboardId,
      prev_storyboard_id: ctx.prevStoryboard?.id ?? null,
      prev_tail_frame_url: null,
      video_prompt: currentPrompt,
      used_vision: false,
      updated: false,
    }
  }

  if (!ctx.prevTailGate.allowed) {
    const cleaned = stripPrevTailContinuityLine(currentPrompt)
    const changed = cleaned !== currentPrompt
    if (changed) {
      await db.update(schema.storyboards)
        .set({ videoPrompt: cleaned, updatedAt: now() })
        .where(eq(schema.storyboards.id, storyboardId))
    }
    logTaskSuccess('PrevTailBridge', 'gate-blocked', {
      storyboardId,
      prevStoryboardId: ctx.prevStoryboard.id,
      reason: ctx.prevTailGate.reason,
      strippedStaleLine: changed,
    })
    return {
      storyboard_id: storyboardId,
      prev_storyboard_id: ctx.prevStoryboard.id,
      prev_tail_frame_url: null,
      video_prompt: cleaned,
      used_vision: false,
      updated: changed,
      gate_blocked: true,
      gate_reason: ctx.prevTailGate.reason,
    }
  }

  // 若当前分镜尚无 video_prompt，直接走全量看图（含上一镜尾帧）生成一次到位
  if (!currentPrompt) {
    try {
      const rewritten = await rewriteVideoPromptFromStoryboard(storyboardId, {
        model: opts.visionModel,
        configId: opts.visionConfigId,
        includePrevTail: true,
      })
      return {
        storyboard_id: storyboardId,
        prev_storyboard_id: ctx.prevStoryboard.id,
        prev_tail_frame_url: ctx.prevTailFrameUrl,
        video_prompt: rewritten.video_prompt,
        used_vision: rewritten.used_vision,
        updated: true,
      }
    } catch (err: any) {
      logTaskWarn('PrevTailBridge', 'empty-prompt-rewrite-fallback', { storyboardId, error: err?.message })
    }
  }

  const isZh = ctx.language.startsWith('zh')
  const sameScene = Boolean(
    (ctx.storyboard.sceneId && ctx.prevStoryboard.sceneId === ctx.storyboard.sceneId)
    || (ctx.storyboard.location && ctx.prevStoryboard.location === ctx.storyboard.location),
  )

  const extractCleanTailExcerpt = (raw: string): string => {
    const cleaned = String(raw || '')
      .replace(/【镜头\d+】/g, ' ')
      .replace(/#/g, '')
      .replace(/\s+/g, ' ')
      .trim()
    if (!cleaned) return ''
    const clauses = cleaned
      .split(/(?<=[。！？!?；;])/)
      .map(s => s.trim())
      .filter(Boolean)
    if (!clauses.length) return cleaned.slice(0, 68)
    let picked = clauses[clauses.length - 1]
    if (picked.length < 24 && clauses.length >= 2) {
      picked = `${clauses[clauses.length - 2]}${picked}`
    }
    return picked.length > 72 ? picked.slice(0, 72) : picked
  }
  const prevBeatExcerpt = extractCleanTailExcerpt(ctx.prevStoryboard.description || ctx.prevStoryboard.title || '')

  let bridgeLine = isZh
    ? (sameScene
      ? `【前镜衔接】承接 @上一镜尾帧 的结尾落幅姿态、人物屏幕左右站位、视线朝向与同场景光影氛围${prevBeatExcerpt ? `（紧接上镜落幅：${prevBeatExcerpt}）` : ''}，严守 180° 轴线无缝顺接本镜起幅。`
      : `【前镜衔接】承接 @上一镜尾帧 结尾处角色造型与情绪动势${prevBeatExcerpt ? `（上镜落幅：${prevBeatExcerpt}）` : ''}，自然剪辑转场切入本镜新场景起幅。`)
    : (sameScene
      ? `[Prev-Shot Continuity] Seamlessly continue from @PrevTail ending pose, screen-left/right placement, gaze direction, and lighting into this shot's opening frame while preserving the 180° axis.`
      : `[Prev-Shot Continuity] Bridge naturally from @PrevTail character state and emotional momentum into this shot's new scene opening frame.`)

  let usedVision = false
  if (opts.useVision !== false) {
    const visionCandidates = await resolveVisionModelCandidates({
      model: opts.visionModel,
      configId: opts.visionConfigId,
    })
    if (visionCandidates.length > 0) {
      try {
        const tailDataUrl = await readImageAsCompressedDataUrl(ctx.prevTailFrameUrl, { maxWidth: 768, maxHeight: 768, quality: 78 })
        if (tailDataUrl) {
          const stagingSummary = ctx.hasExplicitStaging ? serializeStagingSummaryForStoryboard(ctx.stagingPlan, isZh).slice(0, 260) : ''
          const sys = isZh
            ? '你是电影连续性场记与摄影指导。请观察附图（上一镜视频的真实结尾帧），用【一句话（不超过 75 字）】写清：画面中人物的精确落幅姿态、屏幕左右站位、视线朝向、手持道具与主光色调，以及下一镜起幅应如何承接 @上一镜尾帧。硬性铁律：必须严格尊重本镜剧本规定的站立/坐姿与站位（例如角色规定站立则严禁擅自写成落座），必须以「【前镜衔接】承接 @上一镜尾帧 」开头，严禁出现任何 # 符号或换行。'
            : 'You are a cinema continuity supervisor. Observe the attached ending frame of the previous shot and write ONE concise sentence (<= 45 words) stating the exact final posture, screen-left/right position, gaze, held prop, and lighting, and how the next shot opens from @PrevTail. Never contradict the next shot blocking/posture (standing vs seated). Start with "[Prev-Shot Continuity] Continuing from @PrevTail ". No "#" symbols or newlines.'
          const usr = isZh
            ? `上一镜与本镜关系：${sameScene ? '同场景无缝连续' : '跨场景剪辑转场'}。${stagingSummary ? `\n本镜站位与姿态锁定：${stagingSummary}` : ''}\n本镜开篇内容：${(ctx.storyboard.description || currentPrompt).slice(0, 260)}`
            : `Relation: ${sameScene ? 'Same-scene continuous cut' : 'Cross-scene cut'}.${stagingSummary ? `\nNext shot blocking lock: ${stagingSummary}` : ''}\nNext shot opening: ${(ctx.storyboard.description || currentPrompt).slice(0, 260)}`
          for (const cand of visionCandidates.slice(0, 2)) {
            if (!['openai', 'custom', 'volcengine'].includes(String(cand.config.provider || '').toLowerCase())) continue
            try {
              const out = await callOpenAICompatibleChat(cand.config, cand.model, [
                { role: 'system', content: sys },
                {
                  role: 'user',
                  content: [
                    { type: 'text', text: usr },
                    { type: 'image_url', image_url: { url: tailDataUrl } },
                  ],
                },
              ], { maxTokens: 2048, timeoutMs: 35_000 })
              const cleaned = out.replace(/#/g, '').replace(/\r?\n+/g, ' ').trim()
              if (cleaned.length >= 16) {
                bridgeLine = isZh
                  ? (cleaned.startsWith('【前镜衔接】') ? cleaned : `【前镜衔接】承接 @上一镜尾帧 ，${cleaned}`)
                  : (/^\[Prev-Shot Continuity\]/i.test(cleaned) ? cleaned : `[Prev-Shot Continuity] Continuing from @PrevTail, ${cleaned}`)
                if (isZh && !bridgeLine.includes('@上一镜尾帧')) {
                  bridgeLine = bridgeLine.replace(/^【前镜衔接】/, '【前镜衔接】承接 @上一镜尾帧 ，')
                }
                if (!isZh && !/@PrevTail/i.test(bridgeLine)) {
                  bridgeLine = bridgeLine.replace(/^\[Prev-Shot Continuity\]/i, '[Prev-Shot Continuity] Continuing from @PrevTail,')
                }
                usedVision = true
                break
              }
            } catch (err: any) {
              logTaskWarn('PrevTailBridge', 'vlm-bridge-fallback', { storyboardId, model: cand.model, error: err?.message })
            }
          }
        }
      } catch (err: any) {
        logTaskWarn('PrevTailBridge', 'vlm-bridge-fallback', { storyboardId, error: err?.message })
      }
    }
  }

  const mergedPrompt = injectPrevTailContinuityLine(currentPrompt, bridgeLine)
  const sanitized = sanitizeRewrittenVideoPrompt(mergedPrompt, {
    validVoiceNames: ctx.validVoiceNames,
    hasStoryboardImage: Boolean(ctx.storyboard.composedImage?.trim()),
    language: ctx.language,
  })
  resolveVoiceMentions(sanitized, ctx.validVoiceCharacters)

  await db.update(schema.storyboards)
    .set({ videoPrompt: sanitized, updatedAt: now() })
    .where(eq(schema.storyboards.id, storyboardId))

  logTaskSuccess('PrevTailBridge', 'synced', {
    storyboardId,
    prevStoryboardId: ctx.prevStoryboard.id,
    usedVision,
    sameScene,
  })

  return {
    storyboard_id: storyboardId,
    prev_storyboard_id: ctx.prevStoryboard.id,
    prev_tail_frame_url: ctx.prevTailFrameUrl,
    video_prompt: sanitized,
    used_vision: usedVision,
    updated: true,
  }
}

/** 发起单镜「图2《场景与走位设计》站位骨架故事板」生图任务 */
export async function generateBlockingStoryboardSheet(
  storyboardId: number,
  opts: {
    model?: string | null
    configId?: number | null
    stagingPlan?: StagingPlanSpec | null
    blockingPrompt?: string | null
    includePrevTail?: boolean
    autoGenerateStoryboard?: boolean
    autoRewritePrompt?: boolean
    visionModel?: string | null
    visionConfigId?: number | null
  } = {},
): Promise<{
  task_id: number
  storyboard_id: number
  size: string
  blocking_prompt: string
  staging_plan: StagingPlanSpec
  auto_generate_storyboard: boolean
}> {
  const ctx = await collectStoryboardAssetContext(storyboardId)
  const plan = opts.stagingPlan || ctx.stagingPlan
  const built = buildBlockingStoryboardPrompt(ctx, plan, { includePrevTail: opts.includePrevTail !== false })
  const effectivePrompt = String(opts.blockingPrompt || ctx.storyboard.blockingPrompt || '').trim() || built.prompt

  await db.update(schema.storyboards)
    .set({
      stagingJson: JSON.stringify(plan),
      blockingPrompt: effectivePrompt,
      updatedAt: now(),
    })
    .where(eq(schema.storyboards.id, storyboardId))

  const taskId = await generateImage({
    storyboardId: ctx.storyboard.id,
    dramaId: ctx.drama.id,
    prompt: effectivePrompt,
    model: opts.model || undefined,
    size: built.size,
    referenceImages: built.referenceImages,
    frameType: 'blocking',
    configId: opts.configId ?? ctx.episode.imageConfigId ?? undefined,
    autoGenerateStoryboard: opts.autoGenerateStoryboard === true,
    autoRewritePrompt: opts.autoRewritePrompt === true,
    visionModel: opts.visionModel || undefined,
    visionConfigId: opts.visionConfigId ?? undefined,
  })

  return {
    task_id: taskId,
    storyboard_id: ctx.storyboard.id,
    size: built.size,
    blocking_prompt: effectivePrompt,
    staging_plan: plan,
    auto_generate_storyboard: opts.autoGenerateStoryboard === true,
  }
}

/** 发起单镜「图1 多格分镜故事板」按需调优生图任务（默认参考上一镜尾帧 + 全量多参；默认不覆盖已有 video_prompt） */
export async function generateStoryboardSheet(
  storyboardId: number,
  opts: {
    model?: string | null
    configId?: number | null
    includePrevTail?: boolean
    autoRewritePrompt?: boolean
    visionModel?: string | null
    visionConfigId?: number | null
  } = {},
): Promise<{
  task_id: number
  storyboard_id: number
  size: string
  panel_count: number
  reference_count: number
  used_prev_tail: boolean
  auto_rewrite_prompt: boolean
}> {
  const ctx = await collectStoryboardAssetContext(storyboardId)
  const built = await buildAnchoredStoryboardSheetPrompt(ctx, { includePrevTail: opts.includePrevTail !== false })
  const autoRewritePrompt = opts.autoRewritePrompt === true

  const taskId = await generateImage({
    storyboardId: ctx.storyboard.id,
    dramaId: ctx.drama.id,
    prompt: built.prompt,
    model: opts.model || undefined,
    size: built.size,
    referenceImages: built.referenceImages,
    frameType: 'composed',
    configId: opts.configId ?? ctx.episode.imageConfigId ?? undefined,
    autoRewritePrompt,
    visionModel: opts.visionModel || undefined,
    visionConfigId: opts.visionConfigId ?? undefined,
  })

  return {
    task_id: taskId,
    storyboard_id: ctx.storyboard.id,
    size: built.size,
    panel_count: built.panelCount,
    reference_count: built.referenceImages.length,
    used_prev_tail: built.usedPrevTail,
    auto_rewrite_prompt: autoRewritePrompt,
  }
}

/** 供 generation.ts 在 composed_image 落盘后触发的异步 VLM 看图重写钩子 */
export function triggerAutoStoryboardPromptRewrite(
  storyboardId: number,
  opts: { model?: string | null; configId?: number | null } = {},
): Promise<void> {
  const existing = activeRewritePromises.get(storyboardId)
  if (existing) return existing

  const run = (async () => {
    const [sb] = await db.select({ episodeId: schema.storyboards.episodeId })
      .from(schema.storyboards)
      .where(eq(schema.storyboards.id, storyboardId))
    if (!sb) return
    markRewriteActive(sb.episodeId, storyboardId, true)
    try {
      await rewriteVideoPromptFromStoryboard(storyboardId, opts)
    } catch (err: any) {
      logTaskError('StoryboardVLM', 'auto-rewrite-failed', {
        storyboardId,
        episodeId: sb.episodeId,
        error: err?.message,
      })
    } finally {
      markRewriteActive(sb.episodeId, storyboardId, false)
      activeRewritePromises.delete(storyboardId)
    }
  })()

  activeRewritePromises.set(storyboardId, run)
  return run
}
