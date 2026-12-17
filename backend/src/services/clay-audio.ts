/**
 * 双轨有声白模配声与防 BGM 污染守卫服务（clay-audio.ts）
 *
 * 核心原则：
 * 1. 单镜白模（storyboards.clay_video_url）：仅包含「角色对白 + 物理动作音效（Foley）」，严格剥离 BGM！
 *    - 防止 HappyWan / Seedance 在 reference 模式下把 BGM 与人声混糊、产生电音或误判鼓点为张嘴；
 *    - 保护后期 ./pds edit 拆镜挖水、J-Cut 与反转前 0.45s BGM 骤停抽空的自由度。
 * 2. 双引擎自动容灾：
 *    - 优先尝试火山方舟 SeedAudio 1.5 多模态（传入白模视频 + 最多 6 条角色参考音色 + seed-audio-1-5-pe 无 BGM 脚本）；
 *    - 若未启用或返回 ModelNotOpen/404/503，自动切换至在线 TTS VoiceDesign + 工作台精修物理动作音效库逐切点精准混音。
 * 3. 生视频提交守卫（applyAudioClayVideoGuard）：
 *    - 探测到参考白模含音轨时，自动向视频提示词注入「对齐开口时序 + 严禁背景配乐」双守卫指令。
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { v4 as uuid } from 'uuid'
import { and, asc, desc, eq, inArray, isNull } from 'drizzle-orm'
import { db, schema } from '../db/index.js'
import { DATA_ROOT, STORAGE_ROOT } from '../utils/paths.js'
import { now } from '../utils/response.js'
import { ffmpegPath, ffprobePath } from '../utils/ffmpeg.js'
import { logTaskProgress, logTaskStart, logTaskSuccess, logTaskWarn } from '../utils/task-logger.js'
import type { AIConfig } from './ai.js'
import {
  DEFAULT_VOLCENGINE_AUDIO_MODEL,
  SEED_AUDIO_MAX_REF_AUDIOS,
  VOLCENGINE_ARK_ACTIVATION_URL,
  VolcengineModelNotOpenError,
  runVolcengineArkAudioTask,
} from './volcengine-ark-audio.js'
import { synthesizeDialogueLineViaActiveTts } from './tts-voice.js'

const execFileAsync = promisify(execFile)

export const AUDIO_CLAY_GUARD_MARKER = '【有声白模声画对齐与无BGM守卫】'
/** 火山方舟 SeedAudio 1.5 短剧默认语速偏移：30 对应 1.3x 语速（[-50, 100]，0 为 1.0x） */
export const DEFAULT_CLAY_SPEECH_RATE = 30

/**
 * 兼容倍率写法（如 1.3 -> 30、1.0 -> 0、0.8 -> -20）与方舟原生整数偏移写法（[-50, 100]，如 30 -> 30）
 */
export function normalizeSeedAudioSpeechRate(raw?: number | null): number {
  if (raw === undefined || raw === null || !Number.isFinite(Number(raw))) {
    return DEFAULT_CLAY_SPEECH_RATE
  }
  const n = Number(raw)
  if (n === 0) return 0
  if (n > 0 && n <= 2.5 && (!Number.isInteger(n) || n === 1 || n === 2)) {
    return Math.max(-50, Math.min(100, Math.round((n - 1) * 100)))
  }
  return Math.max(-50, Math.min(100, Math.round(n)))
}

export interface MediaAudioProbe {
  exists: boolean
  hasAudio: boolean
  durationSec: number
  absPath: string | null
}

export interface ParsedClayDialogueLine {
  speaker: string
  emotion: string
  text: string
  isPhone: boolean
}

export interface ParsedClayFoleyCue {
  kind: 'footsteps' | 'motion_cloth' | 'paper_bag' | 'prop_impact' | 'phone_beep' | 'wind_passby'
  startSec: number
  durSec: number
  volume: number
  extraFilter?: string
  note: string
}

export interface ParsedClayCutSegment {
  startSec: number
  endSec: number
  rawText: string
  lines: ParsedClayDialogueLine[]
  foley: ParsedClayFoleyCue[]
}

export type ClaySeedVideoRefPolicy = 'auto' | 'none' | 'always'

export type ClayBgmStylePreset = 'auto' | 'warm' | 'tense' | 'melancholy' | 'kinetic'

export interface ClayAudioDubResult {
  storyboard_id: number
  storyboard_number: number
  clay_video_url: string
  duration_sec: number
  engine: 'seed_audio_1_5' | 'tts_foley'
  used_video_ref: boolean
  dialogue_count: number
  sfx_count: number
  has_bgm: boolean
  bgm_style?: string
  seed_audio_prompt: string
  fallback_reason?: string
  activation_url?: string
}

export function resolveLocalMediaAbsPath(urlOrPath?: string | null): string | null {
  const raw = String(urlOrPath || '').trim()
  if (!raw || /^https?:\/\//i.test(raw) || /^data:/i.test(raw)) return null
  if (/^\/?static\//i.test(raw)) {
    const rel = raw.replace(/^\/+/, '')
    const abs = path.resolve(DATA_ROOT, rel)
    if (abs.startsWith(path.resolve(STORAGE_ROOT))) return abs
    return null
  }
  const abs = path.resolve(raw)
  return abs
}

export async function probeMediaAudioInfo(urlOrPath?: string | null): Promise<MediaAudioProbe> {
  const absPath = resolveLocalMediaAbsPath(urlOrPath)
  if (!absPath || !fs.existsSync(absPath)) {
    return { exists: false, hasAudio: false, durationSec: 0, absPath }
  }
  const ffprobeBin = ffprobePath || 'ffprobe'
  try {
    const { stdout } = await execFileAsync(ffprobeBin, [
      '-v', 'error',
      '-show_entries', 'format=duration',
      '-show_entries', 'stream=codec_type',
      '-of', 'json',
      absPath,
    ], { timeout: 15_000 })
    const parsed = JSON.parse(stdout || '{}')
    const streams: any[] = Array.isArray(parsed?.streams) ? parsed.streams : []
    const hasAudio = streams.some(s => s?.codec_type === 'audio')
    const rawDur = Number(parsed?.format?.duration)
    const durationSec = Number.isFinite(rawDur) && rawDur > 0 ? Math.round(rawDur * 1000) / 1000 : 0
    return { exists: true, hasAudio, durationSec, absPath }
  } catch {
    return { exists: true, hasAudio: false, durationSec: 0, absPath }
  }
}

/**
 * 生视频提交守卫：当参考视频（白模）自带音轨时，明确告知视频模型：
 * 1) 对齐参考视频的开口闭嘴起止时刻与物理动作节奏生成匹配唇形；
 * 2) 严禁生成背景配乐（无 BGM），把配乐留给后期多轨剪辑台独立铺设。
 */
export async function applyAudioClayVideoGuard(
  prompt: string,
  referenceVideoUrls?: string[],
): Promise<{ prompt: string; hasAudioClay: boolean; applied: boolean }> {
  const firstVideo = (referenceVideoUrls || []).map(u => String(u || '').trim()).find(Boolean)
  if (!firstVideo) return { prompt, hasAudioClay: false, applied: false }
  const probe = await probeMediaAudioInfo(firstVideo)
  if (!probe.hasAudio) return { prompt, hasAudioClay: false, applied: false }

  const trimmed = String(prompt || '').trim()
  if (trimmed.includes(AUDIO_CLAY_GUARD_MARKER)) {
    return { prompt: trimmed, hasAudioClay: true, applied: false }
  }

  const guardLine =
    `${AUDIO_CLAY_GUARD_MARKER}参考视频1已包含角色对白与物理动作音效的精确起止时序，` +
    `请严格对齐其开口闭嘴时刻、切镜卡点与动作声源节奏生成匹配的真实人物唇形与现场原声；` +
    `不要背景配乐（无BGM），仅保留清晰人声对白、物理动作音效与自然环境底声。`
  return {
    prompt: trimmed ? `${trimmed}\n${guardLine}` : guardLine,
    hasAudioClay: true,
    applied: true,
  }
}

function inferFoleyForSegment(segText: string, startSec: number, endSec: number): ParsedClayFoleyCue[] {
  const cues: ParsedClayFoleyCue[] = []
  const dur = Math.max(0.5, endSec - startSec)

  if (/脚步|迈步|走上前|走远|步入|大步|走去/.test(segText)) {
    const steps = Math.min(3, Math.max(1, Math.floor(dur / 0.85)))
    for (let i = 0; i < steps; i++) {
      const t = startSec + 0.08 + i * 0.65
      if (t + 0.45 <= endSec) {
        cues.push({
          kind: 'footsteps',
          startSec: t,
          durSec: 0.55,
          volume: Math.max(0.14, 0.26 - i * 0.04),
          note: '脚步声',
        })
      }
    }
  }
  if (/起身|站起|拽住|拍肩|拍了拍|拍拍|拉扯/.test(segText)) {
    cues.push({
      kind: 'motion_cloth',
      startSec: startSec + Math.min(0.4, dur * 0.2),
      durSec: 0.42,
      volume: 0.22,
      extraFilter: 'lowpass=f=2000',
      note: '衣料与起身/拍肩声',
    })
  }
  if (/塑料袋|菜袋|纸袋|车票|翻找|排骨/.test(segText)) {
    cues.push({
      kind: 'paper_bag',
      startSec: startSec + Math.min(0.9, dur * 0.3),
      durSec: 0.48,
      volume: 0.20,
      extraFilter: 'highpass=f=900',
      note: '塑料袋或纸张轻响',
    })
  }
  if (/掀翻|拍落|拍净|摆正|落地|递过|水瓶/.test(segText)) {
    cues.push({
      kind: 'prop_impact',
      startSec: Math.max(startSec + 0.1, endSec - 0.55),
      durSec: 0.29,
      volume: 0.28,
      extraFilter: 'lowpass=f=2500',
      note: '道具接触/拍落声',
    })
  }
  if (/挂断|嘟一声|嘟声|提示音|响铃|短信/.test(segText)) {
    cues.push({
      kind: 'phone_beep',
      startSec: startSec + 0.06,
      durSec: 0.34,
      volume: 0.28,
      extraFilter: 'lowpass=f=2400',
      note: '电话挂断/提示音',
    })
  }
  if (/晚风|风吹|滑过|无人轿车|无人车/.test(segText)) {
    cues.push({
      kind: 'wind_passby',
      startSec: startSec + Math.min(0.35, dur * 0.15),
      durSec: Math.min(1.05, dur * 0.65),
      volume: 0.22,
      extraFilter: 'lowpass=f=1100',
      note: '晚风或车辆滑过声',
    })
  }
  return cues
}

export function parseStoryboardDialogueAndFoleyPlan(
  rawPrompt: string,
  durationSec: number,
  knownSpeakers: string[] = [],
): ParsedClayCutSegment[] {
  const text = String(rawPrompt || '').trim()
  const totalDur = Math.max(2, Number(durationSec) || 10)
  const segRegex = /\[(\d+(?:\.\d+)?)s?\s*[-–~:]\s*(\d+(?:\.\d+)?)s?\]/g
  const matches = [...text.matchAll(segRegex)]

  const rawSegments: Array<{ startSec: number; endSec: number; body: string }> = []
  if (matches.length > 0) {
    for (let i = 0; i < matches.length; i++) {
      const m = matches[i]
      const s = Math.max(0, Math.min(totalDur - 0.3, Number(m[1])))
      const e = Math.max(s + 0.3, Math.min(totalDur, Number(m[2])))
      const bodyStart = (m.index ?? 0) + m[0].length
      const bodyEnd = i + 1 < matches.length ? (matches[i + 1].index ?? text.length) : text.length
      rawSegments.push({ startSec: s, endSec: e, body: text.slice(bodyStart, bodyEnd).trim() })
    }
  } else {
    rawSegments.push({ startSec: 0, endSec: totalDur, body: text })
  }

  const knownSet = new Set(knownSpeakers.map(s => s.trim()).filter(Boolean))
  // 匹配 #角色（语气）："台词" 或 角色（语气）：“台词”
  const lineRe = /#?([^\s#@，。！？；、：,.!?;:「」“”"'（）()[\]{}<>]{1,16})(?:\s*[（(]([^）)]{1,40})[）)])?\s*[：:]\s*[“"「]([^”"」]{1,200})[”"」]/gu

  return rawSegments.map((seg) => {
    const lines: ParsedClayDialogueLine[] = []
    for (const lm of seg.body.matchAll(lineRe)) {
      const speaker = String(lm[1] || '').trim()
      if (!speaker || /^(?:场景|画面|主体|镜头|镜\d+|整体|风格|声音|音乐|音效|音频规格)$/.test(speaker)) continue
      if (knownSet.size > 0 && !knownSet.has(speaker) && !seg.body.includes(`#${speaker}`)) {
        // 若分镜绑定了明确角色清单，避免把非角色叙述词误判成说话人
        continue
      }
      const emotion = String(lm[2] || '').trim() || '自然真实'
      const lineText = String(lm[3] || '').trim()
      if (!lineText) continue
      const isPhone = /电话|听筒|免提|通话/.test(`${emotion} ${seg.body.slice(Math.max(0, (lm.index ?? 0) - 24), (lm.index ?? 0) + 24)}`)
      lines.push({ speaker, emotion, text: lineText, isPhone })
    }
    return {
      startSec: seg.startSec,
      endSec: seg.endSec,
      rawText: seg.body,
      lines,
      foley: inferFoleyForSegment(seg.body, seg.startSec, seg.endSec),
    }
  })
}

/**
 * 判定调用 SeedAudio 1.5 时是否需要把白模视频作为参考（reference_video）：
 * - 文戏/对白镜头（存在台词）：默认不传白模视频（仅传精确 [起点s:终点s] 时间轴 + 角色 @音频X），
 *   避免无五官几何人偶与灰白石膏块误导人声开口与材质混响；
 * - 纯动作/打斗/追车/撞击无台词镜：自动挂载白模视频，让运动能量与碰撞帧校准 Foley 重击点。
 */
export function shouldAttachClayVideoToSeedAudio(
  segments: ParsedClayCutSegment[],
  rawPrompt: string,
  policy: ClaySeedVideoRefPolicy = 'auto',
): boolean {
  if (policy === 'none') return false
  if (policy === 'always') return true
  const totalLines = segments.reduce((sum, seg) => sum + seg.lines.length, 0)
  if (totalLines > 0) return false
  const totalFoley = segments.reduce((sum, seg) => sum + seg.foley.length, 0)
  if (/打斗|格挡|击飞|碰撞|相撞|机甲|巨兽|追车|爆炸|坍塌|横扫|重击|挥拳|冲撞/.test(String(rawPrompt || ''))) {
    return true
  }
  return totalFoley >= 3
}

/**
 * 按 seed-audio-1-5-pe 规范为含 BGM 的有声白模生成纯器乐情绪配乐描述
 */
export function inferSeedAudioBgmDescription(rawText: string, bgmStyle?: string | null): string {
  const style = String(bgmStyle || '').trim()
  const lower = style.toLowerCase()
  const presets: Record<Exclude<ClayBgmStylePreset, 'auto'>, string> = {
    warm: '柔和原声钢琴以疏朗短句承载旋律，温暖大提琴长音轻托句尾，节奏舒缓连贯；人物对白期间缩减伴奏密度给人声留出清晰前景空间，句间与动作间隙温和舒展，结尾自然轻收（纯器乐背景配乐，不含人声哼唱或歌词）。',
    tense: '克制低沉的合成器脉冲低音与稀疏冷感钢琴短动机低调铺底，营造都市现实压迫与悬念张力；对白期间压低伴奏不盖人声，言语交锋与动作停顿处律动微推进，结尾留出冷冽余韵（纯器乐背景配乐，不含人声哼唱或歌词）。',
    melancholy: '疏朗忧郁的钢琴单音与轻薄弦乐长音在背景轻柔铺底，情绪克制隐忍；对白期间保持极轻伴奏托底，停顿与转身处微幅浮现，最后两秒自然渐弱留白（纯器乐背景配乐，不含人声哼唱或歌词）。',
    kinetic: '紧凑低频打击乐律动与短促弦乐断奏推进节奏，动作重击处力度呼应；有人声对白时自动避让前景人声，结尾干脆收束（纯器乐背景配乐，不含人声哼唱或歌词）。',
  }

  if (lower === 'warm' || style === '温暖' || style === '温情') return presets.warm
  if (lower === 'tense' || style === '悬疑' || style === '压抑' || style === '冲突') return presets.tense
  if (lower === 'melancholy' || style === '伤感' || style === '暮色' || style === '离别') return presets.melancholy
  if (lower === 'kinetic' || style === '燃' || style === '打斗' || style === '紧凑') return presets.kinetic

  if (style && lower !== 'auto' && style !== '自动') {
    return `纯器乐背景配乐（不含人声哼唱或歌词）：${style}；对白期间保持克制铺底给人声留出清晰前景空间，句间适度呼吸，结尾自然收束。`
  }

  const text = String(rawText || '')
  if (/打斗|格挡|击飞|机甲|巨兽|追车|爆炸|重击/.test(text)) return presets.kinetic
  if (/排骨|买菜|回家吃饭|温和带笑|团圆|治愈/.test(text)) return presets.warm
  if (/分手|分开|回县城|眼眶|哽咽|暮色|黄昏|屠宰场|背影/.test(text)) return presets.melancholy
  if (/讥诮|白面书生|质问|冷淡|对峙|悬念/.test(text)) return presets.tense
  return '克制现代都市影视器乐配乐，以轻柔钢琴短句与温暖弦乐低音低调铺底；对白期间缩减伴奏密度给人声留出清晰前景空间，句间适度呼吸，结尾自然渐弱收束（纯器乐背景配乐，不含人声哼唱或歌词）。'
}

/**
 * 按 seed-audio-1-5-pe 规范生成时间轴声音脚本（默认无 BGM；当 includeBgm=true 时融入克制器乐情绪配乐层）
 */
export function buildSeedAudioPromptFromPlan(
  segments: ParsedClayCutSegment[],
  durationSec: number,
  charAudioIndexMap: Map<string, number>,
  opts: { includeVideoRef?: boolean; includeBgm?: boolean; bgmStyle?: string | null; rawPrompt?: string } = {},
): string {
  const includeVideoRef = Boolean(opts.includeVideoRef)
  const includeBgm = Boolean(opts.includeBgm)
  const syncDesc = includeVideoRef
    ? '依据参考视频 @视频1 的动作与切镜节奏同步声音'
    : '严格按各时间区间的对白与动作时序发声'
  const out: string[] = includeBgm
    ? [
        `音频规格：采样率约为40.00 kHz，双声道。整体为自然写实的现代影视对白、动作拟音与情绪配乐融合风格，近景人声干净清晰居前，动作音效真实克制，背景器乐配乐与对白层次分明。总时长 ${durationSec.toFixed(1)} 秒，${syncDesc}。`,
        `[0.0s:${durationSec.toFixed(1)}s] 背景配乐：${inferSeedAudioBgmDescription(opts.rawPrompt || segments.map(s => s.rawText).join(' '), opts.bgmStyle)}`,
      ]
    : [
        `音频规格：采样率约为40.00 kHz，双声道。整体为自然写实的现代影视对白与动作拟音风格，近景人声干净清晰居前，动作音效真实克制。总时长 ${durationSec.toFixed(1)} 秒，${syncDesc}，不要背景音乐。`,
      ]
  for (const seg of segments) {
    const parts: string[] = []
    if (seg.foley.length) {
      parts.push(`动作音效：${[...new Set(seg.foley.map(f => f.note))].join('、')}。`)
    }
    for (const line of seg.lines) {
      const idx = charAudioIndexMap.get(line.speaker)
      const refTag = idx ? `（@音频${idx}）` : ''
      const channelDesc = line.isPhone ? '通过电话听筒传来、略带距离感与轻微失真，' : ''
      parts.push(`${line.speaker}${refTag}${channelDesc}以${line.emotion}的语气说：“${line.text}”`)
    }
    if (!parts.length) {
      parts.push('无台词，保留自然克制的现场空间底声。')
    }
    out.push(`[${seg.startSec.toFixed(1)}s:${seg.endSec.toFixed(1)}s] ${parts.join(' ')}`)
  }
  return out.join('\n')
}

async function findActiveSeedAudioConfig(): Promise<AIConfig | null> {
  const rows = await db.select().from(schema.aiServiceConfigs)
  const hasExplicitSeedModel = (raw: string | null) => {
    try {
      const arr = raw ? JSON.parse(raw) : []
      return Array.isArray(arr) && arr.some(m => /seed-audio/i.test(String(m || '')))
    } catch {
      return false
    }
  }
  const candidates = rows
    .filter(r =>
      (r.serviceType === 'audio' || r.serviceType === 'tts' || r.serviceType === 'music')
      && r.isActive
      && String(r.apiKey || '').trim()
      && (r.provider === 'volcengine' || hasExplicitSeedModel(r.model)),
    )
    .sort((a, b) => {
      const prioDiff = (b.priority || 0) - (a.priority || 0)
      if (prioDiff !== 0) return prioDiff
      const directDiff = Number(b.provider === 'volcengine') - Number(a.provider === 'volcengine')
      if (directDiff !== 0) return directDiff
      return Number(hasExplicitSeedModel(b.model)) - Number(hasExplicitSeedModel(a.model))
    })
  const chosen = candidates[0]
  if (!chosen) return null
  let models: string[] = []
  try { models = chosen.model ? JSON.parse(chosen.model) : [] } catch {}
  const explicitSeed = models.find(m => /seed-audio/i.test(String(m || '')))
  return {
    id: chosen.id,
    provider: chosen.provider || 'volcengine',
    baseUrl: chosen.baseUrl,
    apiKey: chosen.apiKey,
    model: explicitSeed || models[0] || DEFAULT_VOLCENGINE_AUDIO_MODEL,
  }
}

async function pickCuratedSfxMap(): Promise<Map<ParsedClayFoleyCue['kind'], string>> {
  const rows = await db.select().from(schema.sfxTracks)
  const byId = new Map<number, string>()
  for (const r of rows) {
    const abs = resolveLocalMediaAbsPath(r.audioUrl)
    if (abs && fs.existsSync(abs)) byId.set(r.id, abs)
  }
  const map = new Map<ParsedClayFoleyCue['kind'], string>()
  const assign = (kind: ParsedClayFoleyCue['kind'], ids: number[], pattern: RegExp) => {
    for (const id of ids) {
      const hit = byId.get(id)
      if (hit) { map.set(kind, hit); return }
    }
    const found = rows.find(r => pattern.test(`${r.title} ${r.tags || ''}`) && byId.has(r.id))
    if (found) map.set(kind, byId.get(found.id)!)
  }
  assign('footsteps', [12], /脚步|footstep/i)
  assign('motion_cloth', [14, 18], /起身|衣料|挪动/i)
  assign('paper_bag', [16], /抽屉|翻找|纸/i)
  assign('prop_impact', [5], /落地|物品|坠落/i)
  assign('phone_beep', [25, 28], /提示音|点击|短信/i)
  assign('wind_passby', [36, 21], /呼啸|转场|风/i)
  return map
}

async function trimLineSilenceToWav(inFile: string, outWav: string, isPhone: boolean): Promise<number> {
  const ffmpegBin = ffmpegPath || 'ffmpeg'
  const filters = [
    'aresample=48000',
    'aformat=sample_fmts=fltp:channel_layouts=stereo',
    'silenceremove=start_periods=1:start_duration=0.02:start_threshold=-38dB:stop_periods=-1:stop_duration=0.14:stop_threshold=-38dB',
    'areverse',
    'silenceremove=start_periods=1:start_duration=0.03:start_threshold=-38dB',
    'areverse',
  ]
  if (isPhone) {
    filters.push('highpass=f=420', 'lowpass=f=3100', 'acompressor=threshold=-18dB:ratio=3:attack=10:release=80', 'volume=0.88')
  }
  await execFileAsync(ffmpegBin, ['-y', '-i', inFile, '-af', filters.join(','), '-c:a', 'pcm_s16le', outWav], { timeout: 30_000 })
  const info = await probeMediaAudioInfo(outWav)
  return Math.max(0.18, info.durationSec)
}

/**
 * 为单条已生成白模的分镜合成有声白模并更新 storyboards.clayVideoUrl（可选是否包含 SeedAudio 原生 BGM）
 */
export async function dubStoryboardClayAudio(
  storyboardId: number,
  opts: {
    mode?: 'auto' | 'seed_audio' | 'seedaudio' | 'tts_foley'
    refVideo?: ClaySeedVideoRefPolicy
    customPrompt?: string
    referenceCharacterNames?: string[]
    speechRate?: number
    includeBgm?: boolean
    bgmStyle?: string
  } = {},
): Promise<ClayAudioDubResult> {
  const includeBgm = Boolean(opts.includeBgm)
  const bgmStyle = typeof opts.bgmStyle === 'string' && opts.bgmStyle.trim() ? opts.bgmStyle.trim() : undefined
  const mode: 'auto' | 'seed_audio' | 'tts_foley' =
    opts.mode === 'seedaudio' || opts.mode === 'seed_audio'
      ? 'seed_audio'
      : opts.mode === 'tts_foley'
        ? 'tts_foley'
        : 'auto'
  const refVideoPolicy: ClaySeedVideoRefPolicy =
    opts.refVideo === 'none' || opts.refVideo === 'always' ? opts.refVideo : 'auto'
  const [sb] = await db.select().from(schema.storyboards)
    .where(and(eq(schema.storyboards.id, storyboardId), isNull(schema.storyboards.deletedAt)))
  if (!sb) throw new Error(`分镜 #${storyboardId} 不存在`)

  const rawClayUrl = String(sb.clayVideoUrl || '').trim()
  if (!rawClayUrl) throw new Error(`分镜 #${sb.storyboardNumber} 尚未生成白模视频，无法配声`)
  const probe = await probeMediaAudioInfo(rawClayUrl)
  if (!probe.exists || !probe.absPath) throw new Error(`白模视频文件不存在: ${rawClayUrl}`)
  const durationSec = probe.durationSec > 0 ? probe.durationSec : Math.max(2, Number(sb.duration) || 10)

  const charLinks = await db.select().from(schema.storyboardCharacters)
    .where(eq(schema.storyboardCharacters.storyboardId, storyboardId))
  const charIds = charLinks.map(l => l.characterId)
  const chars = charIds.length
    ? await db.select().from(schema.characters)
      .where(inArray(schema.characters.id, charIds))
      .orderBy(asc(schema.characters.id))
    : []
  const charByName = new Map(chars.map(c => [c.name, c]))

  const plan = parseStoryboardDialogueAndFoleyPlan(
    sb.videoPrompt || sb.description || '',
    durationSec,
    chars.map(c => c.name),
  )

  const charAudioIndexMap = new Map<string, number>()
  const refAudioUrls: string[] = []
  const explicitRefNames = Array.isArray(opts.referenceCharacterNames)
    ? opts.referenceCharacterNames.map(s => String(s || '').trim()).filter(Boolean)
    : []
  if (explicitRefNames.length > 0) {
    let dramaCharMap: Map<string, typeof schema.characters.$inferSelect> | null = null
    for (const name of explicitRefNames) {
      let c = charByName.get(name)
      if (!c) {
        if (!dramaCharMap) {
          const [epRow] = await db.select({ dramaId: schema.episodes.dramaId })
            .from(schema.episodes)
            .where(eq(schema.episodes.id, sb.episodeId))
          const dramaChars = epRow?.dramaId
            ? await db.select().from(schema.characters)
              .where(and(eq(schema.characters.dramaId, epRow.dramaId), isNull(schema.characters.deletedAt)))
              .orderBy(asc(schema.characters.id))
            : []
          dramaCharMap = new Map(dramaChars.map(dc => [dc.name, dc]))
        }
        c = dramaCharMap.get(name)
      }
      const vUrl = String(c?.voiceAudioUrl || '').trim()
      if (vUrl && refAudioUrls.length < SEED_AUDIO_MAX_REF_AUDIOS) {
        refAudioUrls.push(vUrl)
        charAudioIndexMap.set(name, refAudioUrls.length)
      }
    }
  } else {
    const speakingNames = new Set(plan.flatMap(seg => seg.lines.map(l => l.speaker)))
    const orderedChars = speakingNames.size > 0
      ? chars.filter(c => speakingNames.has(c.name))
      : chars
    for (const c of orderedChars) {
      const vUrl = String(c.voiceAudioUrl || '').trim()
      if (vUrl && refAudioUrls.length < SEED_AUDIO_MAX_REF_AUDIOS) {
        refAudioUrls.push(vUrl)
        charAudioIndexMap.set(c.name, refAudioUrls.length)
      }
    }
  }
  const useVideoRef = durationSec >= 4 && durationSec <= 360
    && shouldAttachClayVideoToSeedAudio(plan, sb.videoPrompt || sb.description || '', refVideoPolicy)
  const customPromptText = String(opts.customPrompt || '').trim()
  const seedAudioPrompt = customPromptText
    || buildSeedAudioPromptFromPlan(plan, durationSec, charAudioIndexMap, {
      includeVideoRef: useVideoRef,
      includeBgm,
      bgmStyle,
      rawPrompt: sb.videoPrompt || sb.description || '',
    })

  logTaskStart('ClayAudioDub', mode, {
    storyboardId,
    shotNumber: sb.storyboardNumber,
    durationSec,
    segments: plan.length,
    refAudios: refAudioUrls.length,
    refVideoPolicy,
    useVideoRef,
    includeBgm,
    ...(includeBgm ? { bgmStyle: bgmStyle || 'auto' } : {}),
  })

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), `clay-dub-${storyboardId}-`))
  const ffmpegBin = ffmpegPath || 'ffmpeg'
  const outFilename = `clay-dub-${uuid()}.mp4`
  const outRelUrl = `static/videos/${outFilename}`
  const outAbsPath = path.join(STORAGE_ROOT, 'videos', outFilename)
  await fsp.mkdir(path.dirname(outAbsPath), { recursive: true })

  let engineUsed: 'seed_audio_1_5' | 'tts_foley' = 'tts_foley'
  let actualHasBgm = false
  let fallbackReason: string | undefined
  let activationUrl: string | undefined

  try {
    // 1. 优先尝试火山方舟 SeedAudio 1.5 多模态直传（参考白模视频 + 最多 6 条角色参考音色）
    if (mode === 'auto' || mode === 'seed_audio') {
      const arkCfg = await findActiveSeedAudioConfig()
      if (arkCfg) {
        try {
          // 默认使用 1.3x 短剧语速（speech_rate = 30），高密度对白自动微调至 35；支持传入 1.3 倍率或 30 偏移
          let resolvedSpeechRate: number = DEFAULT_CLAY_SPEECH_RATE
          if (opts.speechRate !== undefined && Number.isFinite(Number(opts.speechRate))) {
            resolvedSpeechRate = normalizeSeedAudioSpeechRate(opts.speechRate)
          } else {
            const quotedMatches = [...seedAudioPrompt.matchAll(/[“"「]([^”"」]{1,200})[”"」]/gu)]
            const spokenChars = quotedMatches.reduce((sum, m) => sum + String(m[1] || '').replace(/[\s，。！？；、：,.!?;:…—-]/g, '').length, 0)
            const lineCount = quotedMatches.length
            const effectiveCps = (spokenChars + lineCount * 2.2) / Math.max(4, durationSec)
            if (effectiveCps >= 6.0) resolvedSpeechRate = 35
          }
          const arkRes = await runVolcengineArkAudioTask(arkCfg, {
            prompt: seedAudioPrompt,
            preferStem: includeBgm ? 'composite' : 'dialogue',
            referenceVideoUrls: useVideoRef ? [rawClayUrl] : [],
            referenceAudioUrls: refAudioUrls,
            audioConfig: { speech_rate: resolvedSpeechRate },
            include: includeBgm ? ['subtitles.jsonl'] : undefined,
            outputFormat: 'mp3',
          })
          const arkAudioFile = path.join(tmpDir, `seed_audio.${arkRes.ext}`)
          await fsp.writeFile(arkAudioFile, arkRes.buffer)
          const rawAudioDur = (await probeMediaAudioInfo(arkAudioFile)).durationSec
          let muxInputFile = arkAudioFile
          let needsTempoFit = false
          let tempoFactor = 1.0
          let fadeOutDur = 0.08

          if (includeBgm) {
            // 含 BGM 音轨绝不运行 silenceremove（会切碎轻柔乐器尾音），优先依据 subtitles.jsonl 判断对白是否真正超时
            let lastSpokenEndSec = 0
            const jsonlSub = (arkRes.subtitles || []).find(s => s.format.includes('jsonl'))
            if (jsonlSub?.url) {
              try {
                const subResp = await fetch(jsonlSub.url, { signal: AbortSignal.timeout(10_000) })
                if (subResp.ok) {
                  const subText = await subResp.text()
                  for (const rawLine of subText.split(/\r?\n/)) {
                    const line = rawLine.trim()
                    if (!line) continue
                    try {
                      const obj = JSON.parse(line)
                      const endVal = Number(obj?.end ?? obj?.end_time)
                      if (Number.isFinite(endVal) && endVal > lastSpokenEndSec) {
                        lastSpokenEndSec = endVal
                      }
                    } catch {}
                  }
                }
              } catch {}
            }
            if (lastSpokenEndSec > 0) {
              if (lastSpokenEndSec > durationSec - 0.08) {
                needsTempoFit = true
                tempoFactor = Math.min(1.35, lastSpokenEndSec / Math.max(1.0, durationSec - 0.12))
              }
            } else if (rawAudioDur > durationSec + 1.8) {
              needsTempoFit = true
              tempoFactor = Math.min(1.35, rawAudioDur / Math.max(1.0, durationSec - 0.12))
            }
            fadeOutDur = Math.min(1.0, Math.max(0.35, durationSec * 0.06))
          } else {
            // 无 BGM 干声：探测有效尾音时长，先压缩过长句间静默，再按需微幅保调 atempo 贴合
            const trimmedProbeWav = path.join(tmpDir, 'seed_audio_trimmed.wav')
            let activeDurSec = rawAudioDur
            try {
              await execFileAsync(ffmpegBin, [
                '-y', '-i', arkAudioFile,
                '-af', 'areverse,silenceremove=start_periods=1:start_duration=0.12:start_threshold=-42dB,areverse',
                '-c:a', 'pcm_s16le', trimmedProbeWav,
              ], { timeout: 30_000 })
              const tInfo = await probeMediaAudioInfo(trimmedProbeWav)
              if (tInfo.durationSec > 0.2) activeDurSec = tInfo.durationSec
            } catch {}
            let effectiveDurSec = activeDurSec
            if (effectiveDurSec > durationSec + 0.10) {
              const compactedWav = path.join(tmpDir, 'seed_audio_compacted.wav')
              try {
                await execFileAsync(ffmpegBin, [
                  '-y', '-i', arkAudioFile,
                  '-af', 'silenceremove=start_periods=1:start_duration=0.03:start_threshold=-40dB:stop_periods=-1:stop_duration=0.22:stop_threshold=-40dB',
                  '-c:a', 'pcm_s16le', compactedWav,
                ], { timeout: 30_000 })
                const cInfo = await probeMediaAudioInfo(compactedWav)
                if (cInfo.durationSec > 1.0 && cInfo.durationSec < effectiveDurSec) {
                  muxInputFile = compactedWav
                  effectiveDurSec = cInfo.durationSec
                }
              } catch {}
            }
            needsTempoFit = effectiveDurSec > durationSec - 0.05
            tempoFactor = needsTempoFit
              ? Math.min(1.55, effectiveDurSec / Math.max(1.0, durationSec - 0.08))
              : 1.0
          }
          const tempoFilter = needsTempoFit ? `,atempo=${tempoFactor.toFixed(4)}` : ''
          const fadeOutStart = Math.max(0, durationSec - fadeOutDur)
          await execFileAsync(ffmpegBin, [
            '-y',
            '-i', probe.absPath,
            '-i', muxInputFile,
            '-filter_complex', `[1:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo${tempoFilter},loudnorm=I=-16:TP=-1.5:LRA=11,apad=whole_dur=${durationSec.toFixed(3)},atrim=0:${durationSec.toFixed(3)},afade=t=out:st=${fadeOutStart.toFixed(3)}:d=${fadeOutDur.toFixed(3)}[aout]`,
            '-map', '0:v:0',
            '-map', '[aout]',
            '-c:v', 'copy',
            '-c:a', 'aac',
            '-ar', '48000',
            '-ac', '2',
            '-b:a', '192k',
            '-movflags', '+faststart',
            outAbsPath,
          ], { timeout: 60_000 })
          engineUsed = 'seed_audio_1_5'
          actualHasBgm = includeBgm
        } catch (err: any) {
          if (mode === 'seed_audio') throw err
          fallbackReason = err?.message || 'SeedAudio 1.5 暂不可用'
          if (err instanceof VolcengineModelNotOpenError || /ModelNotOpen/i.test(String(err?.message || ''))) {
            activationUrl = VOLCENGINE_ARK_ACTIVATION_URL
          }
          logTaskWarn('ClayAudioDub', 'seed-audio-fallback-to-tts', { storyboardId, reason: fallbackReason })
        }
      } else if (mode === 'seed_audio') {
        throw new Error('未找到启用的火山方舟 SeedAudio 1.5 配置，请先在设置中心启用火山方舟音频服务')
      } else {
        fallbackReason = '未启用火山方舟 SeedAudio 1.5，已自动切换至在线 TTS + 精修物理音效引擎'
      }
    }

    // 2. 自动容灾 / tts_foley 模式：在线 TTS VoiceDesign 逐句合成 + 精修动作音效切点精准对齐混音（严格无 BGM）
    let dialogueCount = 0
    let sfxCount = 0
    if (engineUsed === 'tts_foley') {
      const sfxMap = await pickCuratedSfxMap()
      const inputs: string[] = ['-i', probe.absPath]
      const filters: string[] = [
        `anullsrc=r=48000:cl=stereo,atrim=0:${durationSec.toFixed(3)},asetpts=PTS-STARTPTS[bed]`,
      ]
      const mixLabels: string[] = ['[bed]']
      let inputIdx = 1
      let lineSeq = 0

      for (const seg of plan) {
        const winStart = Math.max(0.05, seg.startSec + 0.08)
        const winEnd = Math.min(durationSec - 0.05, seg.endSec - 0.06)
        const winDur = Math.max(0.4, winEnd - winStart)

        if (seg.lines.length > 0) {
          const synthItems: Array<{ wav: string; dur: number; line: ParsedClayDialogueLine }> = []
          for (const line of seg.lines) {
            lineSeq++
            const ttsRes = await synthesizeDialogueLineViaActiveTts({
              speakerName: line.speaker,
              character: charByName.get(line.speaker) || null,
              emotionHint: line.emotion,
              text: line.text,
            })
            const rawFile = path.join(tmpDir, `line_${lineSeq}.${ttsRes.ext}`)
            const wavFile = path.join(tmpDir, `line_${lineSeq}.wav`)
            await fsp.writeFile(rawFile, ttsRes.buffer)
            const dur = await trimLineSilenceToWav(rawFile, wavFile, line.isPhone)
            synthItems.push({ wav: wavFile, dur, line })
            dialogueCount++
          }

          const n = synthItems.length
          const sumDur = synthItems.reduce((acc, it) => acc + it.dur, 0)
          let gap = n > 1 ? 0.08 : 0
          let usable = winDur - gap * (n - 1)
          let speed = 1.0
          if (sumDur > usable) {
            gap = n > 1 ? 0.03 : 0
            usable = Math.max(0.35, winDur - gap * (n - 1))
            speed = Math.min(1.9, sumDur / usable)
          }
          let cursor = winStart
          for (const item of synthItems) {
            const effDur = item.dur / speed
            const delayMs = Math.max(0, Math.round(cursor * 1000))
            const tempo = Math.abs(speed - 1.0) < 0.01 ? 'anull' : `atempo=${speed.toFixed(4)}`
            const foSt = Math.max(0, effDur - 0.03)
            inputs.push('-i', item.wav)
            const lbl = `dlg_${inputIdx}`
            filters.push(
              `[${inputIdx}:a]${tempo},afade=t=in:st=0:d=0.015,afade=t=out:st=${foSt.toFixed(3)}:d=0.03,` +
              `volume=1.05,adelay=${delayMs}|${delayMs},apad=whole_dur=${durationSec.toFixed(3)},atrim=0:${durationSec.toFixed(3)}[${lbl}]`,
            )
            mixLabels.push(`[${lbl}]`)
            cursor += effDur + gap
            inputIdx++
          }
        }

        for (const f of seg.foley) {
          const sfxFile = sfxMap.get(f.kind)
          if (!sfxFile) continue
          const delayMs = Math.max(0, Math.round(f.startSec * 1000))
          const foSt = Math.max(0, f.durSec - 0.12)
          const extra = f.extraFilter ? `,${f.extraFilter}` : ''
          inputs.push('-i', sfxFile)
          const lbl = `sfx_${inputIdx}`
          filters.push(
            `[${inputIdx}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,` +
            `atrim=start=0:end=${f.durSec.toFixed(3)},asetpts=PTS-STARTPTS${extra},` +
            `afade=t=in:st=0:d=0.03,afade=t=out:st=${foSt.toFixed(3)}:d=0.12,` +
            `volume=${f.volume.toFixed(3)},adelay=${delayMs}|${delayMs},apad=whole_dur=${durationSec.toFixed(3)},atrim=0:${durationSec.toFixed(3)}[${lbl}]`,
          )
          mixLabels.push(`[${lbl}]`)
          sfxCount++
          inputIdx++
        }
      }

      let fallbackBgmAbs: string | null = null
      if (includeBgm) {
        const bgmRows = await db.select().from(schema.bgmTracks).orderBy(desc(schema.bgmTracks.id))
        const hit = bgmRows.find(b => {
          const p = resolveLocalMediaAbsPath(b.audioUrl)
          return Boolean(p && fs.existsSync(p))
        })
        if (hit) fallbackBgmAbs = resolveLocalMediaAbsPath(hit.audioUrl)
      }

      if (fallbackBgmAbs) {
        const bgmFadeOutStart = Math.max(0, durationSec - 0.9)
        inputs.push('-i', fallbackBgmAbs)
        const bgmIdx = inputIdx++
        filters.push(
          `${mixLabels.join('')}amix=inputs=${mixLabels.length}:duration=first:dropout_transition=0:normalize=0,alimiter=limit=0.95,asplit=2[voice_sc][voice_mix]`,
          `[${bgmIdx}:a]aloop=loop=-1:size=2e+09,atrim=0:${durationSec.toFixed(3)},asetpts=PTS-STARTPTS,aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,volume=0.20,afade=t=in:st=0:d=0.4,afade=t=out:st=${bgmFadeOutStart.toFixed(3)}:d=0.9[bgm_raw]`,
          `[bgm_raw][voice_sc]sidechaincompress=threshold=0.035:ratio=6:attack=60:release=450:makeup=1[bgm_ducked]`,
          `[voice_mix][bgm_ducked]amix=inputs=2:duration=first:dropout_transition=0:normalize=0,alimiter=limit=0.95,loudnorm=I=-16:TP=-1.5:LRA=11,atrim=0:${durationSec.toFixed(3)}[aout]`,
        )
        actualHasBgm = true
      } else {
        filters.push(
          `${mixLabels.join('')}amix=inputs=${mixLabels.length}:duration=first:dropout_transition=0:normalize=0,` +
          `alimiter=limit=0.95,loudnorm=I=-16:TP=-1.5:LRA=11,atrim=0:${durationSec.toFixed(3)}[aout]`,
        )
      }
      await execFileAsync(ffmpegBin, [
        '-y',
        ...inputs,
        '-filter_complex', filters.join(';'),
        '-map', '0:v:0',
        '-map', '[aout]',
        '-c:v', 'copy',
        '-c:a', 'aac',
        '-ar', '48000',
        '-ac', '2',
        '-b:a', '192k',
        '-movflags', '+faststart',
        outAbsPath,
      ], { timeout: 90_000 })
    } else {
      dialogueCount = plan.reduce((s, p) => s + p.lines.length, 0)
      sfxCount = plan.reduce((s, p) => s + p.foley.length, 0)
    }

    let nextClaySceneJson: string | undefined
    if (sb.claySceneJson) {
      try {
        const parsed = JSON.parse(sb.claySceneJson)
        if (parsed && typeof parsed === 'object') {
          parsed.meta = {
            ...(parsed.meta && typeof parsed.meta === 'object' ? parsed.meta : {}),
            hasAudio: true,
            hasBgm: actualHasBgm,
            bgmStyle: actualHasBgm ? (bgmStyle || 'auto') : null,
            audioEngine: engineUsed,
          }
          nextClaySceneJson = JSON.stringify(parsed, null, 2)
        }
      } catch {}
    }

    await db.update(schema.storyboards)
      .set({
        clayVideoUrl: outRelUrl,
        ...(nextClaySceneJson ? { claySceneJson: nextClaySceneJson } : {}),
        updatedAt: now(),
      })
      .where(eq(schema.storyboards.id, storyboardId))

    logTaskSuccess('ClayAudioDub', engineUsed, { storyboardId, outRelUrl, dialogueCount, sfxCount, hasBgm: actualHasBgm })
    return {
      storyboard_id: storyboardId,
      storyboard_number: sb.storyboardNumber,
      clay_video_url: outRelUrl,
      duration_sec: durationSec,
      engine: engineUsed,
      used_video_ref: engineUsed === 'seed_audio_1_5' ? useVideoRef : false,
      dialogue_count: dialogueCount,
      sfx_count: sfxCount,
      has_bgm: actualHasBgm,
      ...(actualHasBgm ? { bgm_style: bgmStyle || 'auto' } : {}),
      seed_audio_prompt: seedAudioPrompt,
      ...(fallbackReason ? { fallback_reason: fallbackReason } : {}),
      ...(activationUrl ? { activation_url: activationUrl } : {}),
    }
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
  }
}

export async function dubEpisodeClayAudio(
  episodeId: number,
  opts: {
    storyboardIds?: number[]
    mode?: 'auto' | 'seed_audio' | 'seedaudio' | 'tts_foley'
    refVideo?: ClaySeedVideoRefPolicy
    speechRate?: number
    includeBgm?: boolean
    bgmStyle?: string
  } = {},
): Promise<{
  episode_id: number
  dubbed_count: number
  succeeded: number
  total: number
  failed: number
  has_bgm: boolean
  bgm_style?: string
  items: ClayAudioDubResult[]
  errors: Array<{ storyboard_id: number; storyboard_number: number; error: string }>
}> {
  const includeBgm = Boolean(opts.includeBgm)
  const bgmStyle = typeof opts.bgmStyle === 'string' && opts.bgmStyle.trim() ? opts.bgmStyle.trim() : undefined
  const rows = await db.select().from(schema.storyboards)
    .where(and(eq(schema.storyboards.episodeId, episodeId), isNull(schema.storyboards.deletedAt)))
    .orderBy(asc(schema.storyboards.storyboardNumber), asc(schema.storyboards.id))
  const filterSet = Array.isArray(opts.storyboardIds) && opts.storyboardIds.length
    ? new Set(opts.storyboardIds.map(Number))
    : null
  const targets = rows.filter(r => String(r.clayVideoUrl || '').trim() && (!filterSet || filterSet.has(r.id)))
  if (!targets.length) {
    throw new Error('当前集没有已生成的白模分镜，请先生成或上传白模预演')
  }

  const items: ClayAudioDubResult[] = []
  const errors: Array<{ storyboard_id: number; storyboard_number: number; error: string }> = []
  const concurrency = 2
  let cursor = 0
  const worker = async () => {
    while (cursor < targets.length) {
      const idx = cursor++
      const sb = targets[idx]
      try {
        logTaskProgress('ClayAudioDub', 'episode-shot', {
          episodeId,
          storyboardId: sb.id,
          shot: sb.storyboardNumber,
          includeBgm,
        })
        const res = await dubStoryboardClayAudio(sb.id, {
          mode: opts.mode,
          refVideo: opts.refVideo,
          speechRate: opts.speechRate,
          includeBgm,
          bgmStyle,
        })
        items.push(res)
      } catch (err: any) {
        errors.push({
          storyboard_id: sb.id,
          storyboard_number: sb.storyboardNumber,
          error: err?.message || '白模配声失败',
        })
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, () => worker()))
  items.sort((a, b) => a.storyboard_number - b.storyboard_number || a.storyboard_id - b.storyboard_id)
  errors.sort((a, b) => a.storyboard_number - b.storyboard_number || a.storyboard_id - b.storyboard_id)
  const anyHasBgm = items.some(it => it.has_bgm)
  return {
    episode_id: episodeId,
    dubbed_count: items.length,
    succeeded: items.length,
    total: targets.length,
    failed: errors.length,
    has_bgm: anyHasBgm || includeBgm,
    ...(includeBgm ? { bgm_style: bgmStyle || 'auto' } : {}),
    items,
    errors,
  }
}

export interface PrelayUtterance {
  text: string
  start_sec: number
  end_sec: number
}

export interface ClayPrelayAudioResult {
  storyboard_id: number
  storyboard_number: number
  title: string
  engine: 'seed_audio_1_5' | 'tts_foley'
  speech_rate: number
  has_bgm: boolean
  bgm_style?: string
  duration_sec: number
  synced_storyboard_duration?: number
  first_speech_sec: number
  last_speech_sec: number
  audio_url: string
  abs_audio_path: string
  reference_characters: string[]
  seed_audio_prompt: string
  utterances: PrelayUtterance[]
  subtitles_srt?: string
  subtitles_jsonl?: string
  fallback_reason?: string
  activation_url?: string
}

export interface PrelayShotPromptSpec {
  prompt?: string
  reference_characters?: string[]
  ref_chars?: string[]
  tail_pad_sec?: number
}

async function persistPrelayAudioToStoryboard(
  storyboardId: number,
  info: {
    audioUrl: string
    durationSec: number
    syncDuration?: boolean
    tailPadSec?: number
    existingClaySceneJson?: string | null
  },
): Promise<number | undefined> {
  let meta: Record<string, any> = {}
  if (info.existingClaySceneJson) {
    try {
      const parsed = JSON.parse(info.existingClaySceneJson)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) meta = parsed
    } catch { /* ignore */ }
  }
  const pad = Math.max(0, Number(info.tailPadSec) || 0)
  meta.prelay_audio_url = info.audioUrl
  meta.prelay_duration_sec = Math.round(info.durationSec * 1000) / 1000
  if (pad > 0) meta.prelay_tail_pad_sec = pad

  const updatePayload: Record<string, any> = {
    claySceneJson: JSON.stringify(meta),
    updatedAt: now(),
  }
  let syncedDuration: number | undefined
  if (info.syncDuration !== false) {
    syncedDuration = Math.max(2, Math.ceil(info.durationSec + pad))
    updatePayload.duration = syncedDuration
  }
  await db.update(schema.storyboards)
    .set(updatePayload)
    .where(eq(schema.storyboards.id, storyboardId))
  return syncedDuration
}

/**
 * 解析 SeedAudio 1.5 返回的 subtitles.jsonl（逐字 {char, start, end} 秒级时间戳），
 * 按句末标点或 ≥0.28s 停顿聚合成句级 utterances，供外部 Agent 驱动 Blender 切镜与重音急推。
 */
export function parseSeedAudioSubtitlesJsonl(jsonlText: string): {
  utterances: PrelayUtterance[]
  first_speech_sec: number
  last_speech_sec: number
} {
  const round3 = (n: number) => Math.round(n * 1000) / 1000
  const tokens: Array<{ char: string; start: number; end: number }> = []
  for (const rawLine of String(jsonlText || '').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    try {
      const obj = JSON.parse(line)
      const ch = String(obj?.char ?? obj?.text ?? '')
      const s = Number(obj?.start ?? obj?.start_time)
      const e = Number(obj?.end ?? obj?.end_time)
      if (!ch || !Number.isFinite(s) || !Number.isFinite(e)) continue
      tokens.push({ char: ch, start: s, end: Math.max(s, e) })
    } catch {}
  }
  if (!tokens.length) {
    return { utterances: [], first_speech_sec: 0, last_speech_sec: 0 }
  }

  const punctOnlyRe = /^[\s，。！？；、：,.!?;:…—\-“”"''（）()【】[\]]+$/
  const sentenceEndRe = /[。！？!?；;…]/
  let firstSpeech = 0
  let lastSpeech = 0
  for (const t of tokens) {
    if (!punctOnlyRe.test(t.char) && t.end > t.start) {
      if (firstSpeech === 0 || t.start < firstSpeech) firstSpeech = t.start
      if (t.end > lastSpeech) lastSpeech = t.end
    }
  }
  if (lastSpeech === 0) {
    firstSpeech = tokens[0].start
    lastSpeech = tokens[tokens.length - 1].end
  }

  const utterances: PrelayUtterance[] = []
  let curText = ''
  let curStart = -1
  let curEnd = 0

  const flush = () => {
    const cleaned = curText.trim()
    if (cleaned && curStart >= 0) {
      utterances.push({
        text: cleaned,
        start_sec: round3(curStart),
        end_sec: round3(Math.max(curStart, curEnd)),
      })
    }
    curText = ''
    curStart = -1
    curEnd = 0
  }

  for (const tok of tokens) {
    const isPunct = punctOnlyRe.test(tok.char)
    if (curStart >= 0 && !isPunct && tok.start - curEnd >= 0.28) {
      flush()
    }
    if (curStart < 0) {
      if (isPunct) continue
      curStart = tok.start
      curEnd = tok.end
      curText = tok.char
    } else {
      curText += tok.char
      if (tok.end > curEnd) curEnd = tok.end
    }
    if (sentenceEndRe.test(tok.char)) {
      flush()
    }
  }
  flush()

  return {
    utterances,
    first_speech_sec: round3(firstSpeech),
    last_speech_sec: round3(lastSpeech),
  }
}

/**
 * 为「音频先行（Audio-First Pre-lay）」构建不硬卡死固定秒数的自然事件顺序 SeedAudio 1.5 脚本，
 * 让 SeedAudio 以自然 1.3x 短剧语速直出真实时长与逐字时间戳，再反向驱动 Blender 白模。
 */
export function buildPrelaySeedAudioPrompt(
  rawText: string,
  charAudioIndexMap: Map<string, number>,
  opts: { includeBgm?: boolean; bgmStyle?: string | null; knownSpeakers?: string[] } = {},
): string {
  const includeBgm = Boolean(opts.includeBgm)
  const segments = parseStoryboardDialogueAndFoleyPlan(rawText, 30, opts.knownSpeakers || [])
  const out: string[] = includeBgm
    ? [
        '音频规格：采样率约为40.00 kHz，双声道。整体为自然写实的现代影视短剧对白、动作拟音与情绪配乐融合风格，近景人声干净清晰居前，动作音效真实克制，对话衔接紧凑利落，纯器乐背景配乐与对白层次分明。',
        `背景配乐：${inferSeedAudioBgmDescription(rawText, opts.bgmStyle)}`,
      ]
    : [
        '音频规格：采样率约为40.00 kHz，双声道。整体为自然写实的现代影视短剧对白与动作拟音风格，近景人声干净清晰居前，动作音效真实克制，对话衔接紧凑利落，不要背景音乐。',
      ]

  let hasAnyEvent = false
  for (const seg of segments) {
    const parts: string[] = []
    if (seg.foley.length) {
      parts.push(`伴随动作音效：${[...new Set(seg.foley.map(f => f.note))].join('、')}。`)
    }
    for (const line of seg.lines) {
      const idx = charAudioIndexMap.get(line.speaker)
      const refTag = idx ? `（@音频${idx}）` : ''
      const channelDesc = line.isPhone ? '通过电话听筒传来、略带距离感与轻微失真，' : ''
      parts.push(`${line.speaker}${refTag}${channelDesc}以${line.emotion}的语气说：“${line.text}”`)
    }
    if (parts.length) {
      hasAnyEvent = true
      out.push(parts.join(' '))
    }
  }
  if (!hasAnyEvent) {
    const cleanSummary = String(rawText || '').replace(/\s+/g, ' ').trim().slice(0, 300)
    out.push(cleanSummary
      ? `依据以下剧情场景与动作自然生成现场环境底声与动作拟音：${cleanSummary}`
      : '保留自然克制的现场空间环境底声与动作拟音，平稳收束。')
  }
  return out.join('\n')
}

/**
 * 外部 Agent 专用「SeedAudio 原声先行（Audio-First Pre-lay）」接口：
 * 无需预先存在白模视频，直接调用 SeedAudio 1.5 生成 48kHz 立体声母带 WAV（零 atempo 拉伸）+
 * 官方 subtitles.srt / subtitles.jsonl + 解析后的句级 utterances 时间戳，供外部 Agent 驱动本地 Blender 白模。
 */
export async function generateStoryboardPrelayAudio(
  storyboardId: number,
  opts: {
    mode?: 'auto' | 'seed_audio' | 'seedaudio' | 'tts_foley'
    customPrompt?: string
    referenceCharacterNames?: string[]
    speechRate?: number
    includeBgm?: boolean
    bgmStyle?: string
    syncDuration?: boolean
    tailPadSec?: number
  } = {},
): Promise<ClayPrelayAudioResult> {
  const includeBgm = Boolean(opts.includeBgm)
  const bgmStyle = typeof opts.bgmStyle === 'string' && opts.bgmStyle.trim() ? opts.bgmStyle.trim() : undefined
  const mode: 'auto' | 'seed_audio' | 'tts_foley' =
    opts.mode === 'seedaudio' || opts.mode === 'seed_audio'
      ? 'seed_audio'
      : opts.mode === 'tts_foley'
        ? 'tts_foley'
        : 'auto'

  const [sb] = await db.select().from(schema.storyboards)
    .where(and(eq(schema.storyboards.id, storyboardId), isNull(schema.storyboards.deletedAt)))
  if (!sb) throw new Error(`分镜 #${storyboardId} 不存在`)

  const charLinks = await db.select().from(schema.storyboardCharacters)
    .where(eq(schema.storyboardCharacters.storyboardId, storyboardId))
  const charIds = charLinks.map(l => l.characterId)
  const chars = charIds.length
    ? await db.select().from(schema.characters)
      .where(inArray(schema.characters.id, charIds))
      .orderBy(asc(schema.characters.id))
    : []
  const charByName = new Map(chars.map(c => [c.name, c]))

  const rawText = sb.videoPrompt || sb.description || ''
  const plan = parseStoryboardDialogueAndFoleyPlan(rawText, Math.max(4, Number(sb.duration) || 15), chars.map(c => c.name))

  const charAudioIndexMap = new Map<string, number>()
  const refAudioUrls: string[] = []
  const explicitRefNames = Array.isArray(opts.referenceCharacterNames)
    ? opts.referenceCharacterNames.map(s => String(s || '').trim()).filter(Boolean)
    : []
  if (explicitRefNames.length > 0) {
    let dramaCharMap: Map<string, typeof schema.characters.$inferSelect> | null = null
    for (const name of explicitRefNames) {
      let c = charByName.get(name)
      if (!c) {
        if (!dramaCharMap) {
          const [epRow] = await db.select({ dramaId: schema.episodes.dramaId })
            .from(schema.episodes)
            .where(eq(schema.episodes.id, sb.episodeId))
          const dramaChars = epRow?.dramaId
            ? await db.select().from(schema.characters)
              .where(and(eq(schema.characters.dramaId, epRow.dramaId), isNull(schema.characters.deletedAt)))
              .orderBy(asc(schema.characters.id))
            : []
          dramaCharMap = new Map(dramaChars.map(dc => [dc.name, dc]))
        }
        c = dramaCharMap.get(name)
      }
      const vUrl = String(c?.voiceAudioUrl || '').trim()
      if (vUrl && refAudioUrls.length < SEED_AUDIO_MAX_REF_AUDIOS) {
        refAudioUrls.push(vUrl)
        charAudioIndexMap.set(name, refAudioUrls.length)
      }
    }
  } else {
    const speakingNames = new Set(plan.flatMap(seg => seg.lines.map(l => l.speaker)))
    const orderedChars = speakingNames.size > 0
      ? chars.filter(c => speakingNames.has(c.name))
      : chars
    for (const c of orderedChars) {
      const vUrl = String(c.voiceAudioUrl || '').trim()
      if (vUrl && refAudioUrls.length < SEED_AUDIO_MAX_REF_AUDIOS) {
        refAudioUrls.push(vUrl)
        charAudioIndexMap.set(c.name, refAudioUrls.length)
      }
    }
  }

  const speechRate = normalizeSeedAudioSpeechRate(opts.speechRate)
  const customPromptText = String(opts.customPrompt || '').trim()
  const seedAudioPrompt = customPromptText
    || buildPrelaySeedAudioPrompt(rawText, charAudioIndexMap, {
      includeBgm,
      bgmStyle,
      knownSpeakers: chars.map(c => c.name),
    })

  logTaskStart('ClayPrelayAudio', mode, {
    storyboardId,
    shotNumber: sb.storyboardNumber,
    speechRate,
    includeBgm,
    refAudios: refAudioUrls.length,
  })

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), `clay-prelay-${storyboardId}-`))
  const ffmpegBin = ffmpegPath || 'ffmpeg'
  const outFilename = `prelay-sb${storyboardId}-${uuid().slice(0, 8)}.wav`
  const outRelUrl = `static/audio/${outFilename}`
  const outAbsPath = path.join(STORAGE_ROOT, 'audio', outFilename)
  await fsp.mkdir(path.dirname(outAbsPath), { recursive: true })

  let engineUsed: 'seed_audio_1_5' | 'tts_foley' = 'tts_foley'
  let actualHasBgm = false
  let fallbackReason: string | undefined
  let activationUrl: string | undefined
  let subtitlesSrt: string | undefined
  let subtitlesJsonl: string | undefined
  let parsedTiming = { utterances: [] as PrelayUtterance[], first_speech_sec: 0, last_speech_sec: 0 }

  try {
    if (mode === 'auto' || mode === 'seed_audio') {
      const arkCfg = await findActiveSeedAudioConfig()
      if (arkCfg) {
        try {
          const arkRes = await runVolcengineArkAudioTask(arkCfg, {
            prompt: seedAudioPrompt,
            preferStem: includeBgm ? 'composite' : 'dialogue',
            referenceAudioUrls: refAudioUrls,
            audioConfig: { speech_rate: speechRate },
            include: ['subtitles.jsonl', 'subtitles.srt'],
            outputFormat: 'wav',
            timeoutMs: 240_000,
          })
          const rawFile = path.join(tmpDir, `prelay_raw.${arkRes.ext}`)
          await fsp.writeFile(rawFile, arkRes.buffer)
          const filterParts: string[] = []
          // OpenAI 兼容中转站（/v1/audio/speech）不透传 audio_config.speech_rate，若目标语速倍率偏离 1.0 则本地补做保调 atempo
          if (arkRes.viaRelaySpeechEndpoint && speechRate !== 0) {
            const mult = Math.max(0.5, Math.min(2.0, Math.round((1 + speechRate / 100) * 100) / 100))
            if (Math.abs(mult - 1.0) >= 0.03) {
              filterParts.push(`atempo=${mult.toFixed(3)}`)
            }
          }
          filterParts.push('aresample=48000,aformat=sample_fmts=s16:channel_layouts=stereo,loudnorm=I=-16:TP=-1.5:LRA=11')
          await execFileAsync(ffmpegBin, [
            '-y', '-i', rawFile,
            '-af', filterParts.join(','),
            '-c:a', 'pcm_s16le', outAbsPath,
          ], { timeout: 60_000 })

          for (const sub of arkRes.subtitles || []) {
            try {
              const dl = await fetch(sub.url, { signal: AbortSignal.timeout(20_000) })
              if (!dl.ok) continue
              const txt = await dl.text()
              if (sub.format.includes('jsonl')) subtitlesJsonl = txt
              else if (sub.format.includes('srt')) subtitlesSrt = txt
            } catch {}
          }
          if (subtitlesJsonl) {
            parsedTiming = parseSeedAudioSubtitlesJsonl(subtitlesJsonl)
          } else {
            // 中转站未返回 subtitles.jsonl 时，按实际输出音频时长与台词字数占比生成兜底句级时间戳
            const finalProbe = await probeMediaAudioInfo(outAbsPath)
            const totalDur = Math.max(1, finalProbe.durationSec || 8)
            const lines = plan.flatMap(seg => seg.lines)
            if (lines.length > 0) {
              const weights = lines.map(l => Math.max(2, l.text.replace(/\s+/g, '').length))
              const totalW = weights.reduce((a, b) => a + b, 0)
              const usableStart = Math.min(0.25, totalDur * 0.04)
              const usableSpan = Math.max(0.6, totalDur - usableStart - Math.min(0.35, totalDur * 0.06))
              let cursorSec = usableStart
              const utterances: PrelayUtterance[] = []
              for (let i = 0; i < lines.length; i++) {
                const segDur = (weights[i] / totalW) * usableSpan
                const startSec = Math.round(cursorSec * 1000) / 1000
                const endSec = Math.round(Math.min(totalDur, cursorSec + segDur) * 1000) / 1000
                utterances.push({ text: lines[i].text, start_sec: startSec, end_sec: endSec })
                cursorSec += segDur
              }
              parsedTiming = {
                utterances,
                first_speech_sec: utterances[0]?.start_sec || 0,
                last_speech_sec: utterances[utterances.length - 1]?.end_sec || totalDur,
              }
            }
          }
          engineUsed = 'seed_audio_1_5'
          actualHasBgm = includeBgm
        } catch (err: any) {
          if (mode === 'seed_audio') throw err
          fallbackReason = err?.message || 'SeedAudio 1.5 暂不可用'
          if (err instanceof VolcengineModelNotOpenError || /ModelNotOpen/i.test(String(err?.message || ''))) {
            activationUrl = VOLCENGINE_ARK_ACTIVATION_URL
          }
          logTaskWarn('ClayPrelayAudio', 'seed-audio-fallback-to-tts', { storyboardId, reason: fallbackReason })
        }
      } else if (mode === 'seed_audio') {
        throw new Error('未找到启用的火山方舟 SeedAudio 1.5 配置，请先在设置中心启用火山方舟音频服务')
      } else {
        fallbackReason = '未启用火山方舟 SeedAudio 1.5，已自动切换至在线 TTS 预录'
      }
    }

    if (engineUsed === 'tts_foley') {
      const allLines = plan.flatMap(seg => seg.lines)
      const synthItems: Array<{ wav: string; dur: number; text: string }> = []
      let seq = 0
      for (const line of allLines) {
        seq++
        const ttsRes = await synthesizeDialogueLineViaActiveTts({
          speakerName: line.speaker,
          character: charByName.get(line.speaker) || null,
          emotionHint: line.emotion,
          text: line.text,
        })
        const rawFile = path.join(tmpDir, `line_${seq}.${ttsRes.ext}`)
        const wavFile = path.join(tmpDir, `line_${seq}.wav`)
        await fsp.writeFile(rawFile, ttsRes.buffer)
        const dur = await trimLineSilenceToWav(rawFile, wavFile, line.isPhone)
        synthItems.push({ wav: wavFile, dur, text: line.text })
      }
      if (!synthItems.length) {
        await execFileAsync(ffmpegBin, [
          '-y', '-f', 'lavfi', '-t', String(Math.max(4, Number(sb.duration) || 8)),
          '-i', 'anullsrc=r=48000:cl=stereo', '-c:a', 'pcm_s16le', outAbsPath,
        ], { timeout: 30_000 })
      } else {
        let cursor = 0.25
        const utterances: PrelayUtterance[] = []
        const inputs: string[] = []
        const filters: string[] = []
        const labels: string[] = []
        const gap = 0.22
        const totalDur = Math.max(2, synthItems.reduce((s, it) => s + it.dur + gap, 0.5))
        filters.push(`anullsrc=r=48000:cl=stereo,atrim=0:${totalDur.toFixed(3)},asetpts=PTS-STARTPTS[bed]`)
        labels.push('[bed]')
        synthItems.forEach((item, idx) => {
          const delayMs = Math.round(cursor * 1000)
          inputs.push('-i', item.wav)
          const lbl = `l${idx}`
          filters.push(`[${idx}:a]adelay=${delayMs}|${delayMs},apad=whole_dur=${totalDur.toFixed(3)},atrim=0:${totalDur.toFixed(3)}[${lbl}]`)
          labels.push(`[${lbl}]`)
          utterances.push({
            text: item.text,
            start_sec: Math.round(cursor * 1000) / 1000,
            end_sec: Math.round((cursor + item.dur) * 1000) / 1000,
          })
          cursor += item.dur + gap
        })
        filters.push(`${labels.join('')}amix=inputs=${labels.length}:duration=first:dropout_transition=0:normalize=0,loudnorm=I=-16:TP=-1.5:LRA=11[aout]`)
        await execFileAsync(ffmpegBin, [
          '-y', ...inputs, '-filter_complex', filters.join(';'),
          '-map', '[aout]', '-c:a', 'pcm_s16le', '-ar', '48000', '-ac', '2', outAbsPath,
        ], { timeout: 60_000 })
        parsedTiming = {
          utterances,
          first_speech_sec: utterances[0]?.start_sec ?? 0,
          last_speech_sec: utterances[utterances.length - 1]?.end_sec ?? 0,
        }
      }
    }

    const probe = await probeMediaAudioInfo(outAbsPath)
    const durationSec = probe.durationSec > 0 ? probe.durationSec : Math.max(2, Number(sb.duration) || 10)
    const syncedDuration = await persistPrelayAudioToStoryboard(storyboardId, {
      audioUrl: outRelUrl,
      durationSec,
      syncDuration: opts.syncDuration,
      tailPadSec: opts.tailPadSec,
      existingClaySceneJson: sb.claySceneJson,
    })
    logTaskSuccess('ClayPrelayAudio', engineUsed, {
      storyboardId,
      outRelUrl,
      durationSec,
      syncedDuration,
      utterances: parsedTiming.utterances.length,
      hasBgm: actualHasBgm,
    })

    return {
      storyboard_id: storyboardId,
      storyboard_number: sb.storyboardNumber,
      title: sb.title || '',
      engine: engineUsed,
      speech_rate: speechRate,
      has_bgm: actualHasBgm,
      ...(actualHasBgm ? { bgm_style: bgmStyle || 'auto' } : {}),
      duration_sec: durationSec,
      ...(syncedDuration !== undefined ? { synced_storyboard_duration: syncedDuration } : {}),
      first_speech_sec: parsedTiming.first_speech_sec,
      last_speech_sec: parsedTiming.last_speech_sec,
      audio_url: outRelUrl,
      abs_audio_path: outAbsPath,
      reference_characters: [...charAudioIndexMap.keys()],
      seed_audio_prompt: seedAudioPrompt,
      utterances: parsedTiming.utterances,
      ...(subtitlesSrt ? { subtitles_srt: subtitlesSrt } : {}),
      ...(subtitlesJsonl ? { subtitles_jsonl: subtitlesJsonl } : {}),
      ...(fallbackReason ? { fallback_reason: fallbackReason } : {}),
      ...(activationUrl ? { activation_url: activationUrl } : {}),
    }
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
  }
}

export function resolveShotPromptFromMap(
  shotPrompts: Record<string, PrelayShotPromptSpec | string> | undefined,
  storyboardNumber: number,
  storyboardId: number,
): { customPrompt?: string; referenceCharacterNames?: string[]; tailPadSec?: number } {
  if (!shotPrompts || typeof shotPrompts !== 'object') return {}
  const pad2 = String(storyboardNumber).padStart(2, '0')
  const raw =
    shotPrompts[String(storyboardNumber)]
    ?? shotPrompts[`shot_${pad2}`]
    ?? shotPrompts[`shot_${storyboardNumber}`]
    ?? shotPrompts[`id:${storyboardId}`]
  if (!raw) return {}
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    return trimmed ? { customPrompt: trimmed } : {}
  }
  const customPrompt = typeof raw.prompt === 'string' && raw.prompt.trim() ? raw.prompt.trim() : undefined
  const refList = Array.isArray(raw.reference_characters)
    ? raw.reference_characters
    : Array.isArray(raw.ref_chars)
      ? raw.ref_chars
      : undefined
  const referenceCharacterNames = refList?.map((x) => String(x || '').trim()).filter(Boolean)
  const tailPadSec = raw.tail_pad_sec !== undefined && Number.isFinite(Number(raw.tail_pad_sec))
    ? Number(raw.tail_pad_sec)
    : undefined
  return {
    ...(customPrompt ? { customPrompt } : {}),
    ...(referenceCharacterNames?.length ? { referenceCharacterNames } : {}),
    ...(tailPadSec !== undefined ? { tailPadSec } : {}),
  }
}

export async function generateEpisodePrelayAudio(
  episodeId: number,
  opts: {
    storyboardIds?: number[]
    mode?: 'auto' | 'seed_audio' | 'seedaudio' | 'tts_foley'
    speechRate?: number
    includeBgm?: boolean
    bgmStyle?: string
    shotPrompts?: Record<string, PrelayShotPromptSpec | string>
    syncDuration?: boolean
    tailPadSec?: number
  } = {},
): Promise<{
  episode_id: number
  count: number
  total_duration_sec: number
  speech_rate: number
  has_bgm: boolean
  bgm_style?: string
  episode_audio_url: string | null
  abs_episode_audio_path: string | null
  items: ClayPrelayAudioResult[]
  errors: Array<{ storyboard_id: number; storyboard_number: number; error: string }>
}> {
  const includeBgm = Boolean(opts.includeBgm)
  const bgmStyle = typeof opts.bgmStyle === 'string' && opts.bgmStyle.trim() ? opts.bgmStyle.trim() : undefined
  const speechRate = normalizeSeedAudioSpeechRate(opts.speechRate)
  const rows = await db.select().from(schema.storyboards)
    .where(and(eq(schema.storyboards.episodeId, episodeId), isNull(schema.storyboards.deletedAt)))
    .orderBy(asc(schema.storyboards.storyboardNumber), asc(schema.storyboards.id))
  const filterSet = Array.isArray(opts.storyboardIds) && opts.storyboardIds.length
    ? new Set(opts.storyboardIds.map(Number))
    : null
  const targets = filterSet ? rows.filter(r => filterSet.has(r.id)) : rows
  if (!targets.length) {
    throw new Error('当前集没有可生成原声的分镜，请先拆解或创建分镜')
  }

  const items: ClayPrelayAudioResult[] = []
  const errors: Array<{ storyboard_id: number; storyboard_number: number; error: string }> = []
  const concurrency = 2
  let cursor = 0
  const worker = async () => {
    while (cursor < targets.length) {
      const idx = cursor++
      const sb = targets[idx]
      try {
        const spec = resolveShotPromptFromMap(opts.shotPrompts, sb.storyboardNumber, sb.id)
        logTaskProgress('ClayPrelayAudio', 'episode-shot', {
          episodeId,
          storyboardId: sb.id,
          shot: sb.storyboardNumber,
          includeBgm,
          hasCustomPrompt: Boolean(spec.customPrompt),
        })
        const res = await generateStoryboardPrelayAudio(sb.id, {
          mode: opts.mode,
          customPrompt: spec.customPrompt,
          referenceCharacterNames: spec.referenceCharacterNames,
          speechRate,
          includeBgm,
          bgmStyle,
          syncDuration: opts.syncDuration,
          tailPadSec: spec.tailPadSec ?? opts.tailPadSec,
        })
        items.push(res)
      } catch (err: any) {
        errors.push({
          storyboard_id: sb.id,
          storyboard_number: sb.storyboardNumber,
          error: err?.message || '原声预录失败',
        })
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, () => worker()))
  items.sort((a, b) => a.storyboard_number - b.storyboard_number || a.storyboard_id - b.storyboard_id)
  errors.sort((a, b) => a.storyboard_number - b.storyboard_number || a.storyboard_id - b.storyboard_id)
  const totalDurationSec = Math.round(items.reduce((sum, it) => sum + it.duration_sec, 0) * 1000) / 1000

  // 自动拼接整集连播试听版 WAV，方便外部 Agent 与用户一键核听整集节奏
  let episodeAudioUrl: string | null = null
  let absEpisodeAudioPath: string | null = null
  const validWavs = items.map((it) => it.abs_audio_path).filter((p) => p && fs.existsSync(p))
  if (validWavs.length > 0) {
    try {
      const audioDir = path.join(STORAGE_ROOT, 'audio')
      await fsp.mkdir(audioDir, { recursive: true })
      const previewName = `prelay-ep${episodeId}-preview-${uuid().slice(0, 8)}.wav`
      const previewAbs = path.join(audioDir, previewName)
      if (validWavs.length === 1) {
        await fsp.copyFile(validWavs[0], previewAbs)
      } else if (ffmpegPath) {
        const listTmp = path.join(os.tmpdir(), `prelay-ep${episodeId}-concat-${uuid().slice(0, 8)}.txt`)
        try {
          await fsp.writeFile(
            listTmp,
            validWavs.map((p) => `file '${p.replace(/'/g, `'\\''`)}'`).join('\n') + '\n',
            'utf8',
          )
          await execFileAsync(ffmpegPath, [
            '-y', '-f', 'concat', '-safe', '0', '-i', listTmp,
            '-c:a', 'pcm_s16le', '-ar', '48000', '-ac', '2',
            previewAbs,
          ], { timeout: 90_000 })
        } finally {
          await fsp.rm(listTmp, { force: true }).catch(() => {})
        }
      }
      if (fs.existsSync(previewAbs)) {
        episodeAudioUrl = `static/audio/${previewName}`
        absEpisodeAudioPath = previewAbs
      }
    } catch {
      // 整集连播预览拼接失败不影响各分镜独立 WAV 交付
    }
  }

  return {
    episode_id: episodeId,
    count: items.length,
    total_duration_sec: totalDurationSec,
    speech_rate: speechRate,
    has_bgm: items.some(it => it.has_bgm) || includeBgm,
    ...(includeBgm ? { bgm_style: bgmStyle || 'auto' } : {}),
    episode_audio_url: episodeAudioUrl,
    abs_episode_audio_path: absEpisodeAudioPath,
    items,
    errors,
  }
}
