/**
 * 视频模型能力与内容驱动动态分镜时长服务
 *
 * 1. 按当前集锁定（或显式指定）的视频模型，解析真实支持的时长区间与参考图上限
 * 2. 按台词/旁白语速 + 子镜头数量 + 画面信息量，校验并校准分镜时长，彻底消除千篇一律的 9s
 */
import { eq } from 'drizzle-orm'
import { db, schema } from '../db/index.js'
import { getActiveConfig, getConfigById } from './ai.js'

export type VideoModelFamily = 'happywan' | 'wan3' | 'minimax-h3' | 'seedance-2-0' | 'seedance-2-5'

export const VIDEO_MODEL_PROMPT_SKILL_MAP: Record<VideoModelFamily, string> = {
  happywan: 'library/happywan-video-prompt',
  wan3: 'library/wan3-video-prompt',
  'minimax-h3': 'library/minimax-h3-video-prompt',
  'seedance-2-0': 'library/seedance-2-0-video-prompt',
  'seedance-2-5': 'library/seedance-2-5-video-prompt',
}

export interface VideoModelCapability {
  family: VideoModelFamily
  promptSkillId: string
  provider: string
  model: string
  label: string
  minDurationSec: number
  maxDurationSec: number
  recommendedMaxSec: number
  maxReferenceImages: number
  /** 是否支持 30-45s 长视频模型（可主动将同场景连续文戏合并为 14-22s 长镜） */
  supportsLongTakeMerge: boolean
  /** 长视频模型推荐的连贯长镜甜蜜区间（秒） */
  longTakeSweetSpotSec?: [number, number]
  /** 绑定 3D 白模预演（@白模预演）时的多切镜长段落黄金区间（秒） */
  clayPrevisSweetSpotSec?: [number, number]
  /** 3D 白模预演引擎单段推荐上限（秒） */
  clayPrevisMaxSec?: number
}

export function resolveVideoModelCapabilityBySpec(
  provider?: string | null,
  model?: string | null,
  name?: string | null,
): VideoModelCapability {
  const p = String(provider || '').trim().toLowerCase()
  const m = String(model || '').trim()
  const label = [name, m || p].filter(Boolean).join(' · ') || 'Default Video Model'

  if (/happywan/i.test(m)) {
    return {
      family: 'happywan',
      promptSkillId: VIDEO_MODEL_PROMPT_SKILL_MAP.happywan,
      provider: p || 'aliyun',
      model: m || 'happywan',
      label,
      minDurationSec: 2,
      maxDurationSec: 45,
      recommendedMaxSec: 35,
      maxReferenceImages: 50,
      supportsLongTakeMerge: true,
      longTakeSweetSpotSec: [14, 22],
      clayPrevisSweetSpotSec: [15, 45],
      clayPrevisMaxSec: 45,
    }
  }
  if (/(?:doubao-)?seedance-2-[56]/i.test(m)) {
    return {
      family: 'seedance-2-5',
      promptSkillId: VIDEO_MODEL_PROMPT_SKILL_MAP['seedance-2-5'],
      provider: p || 'openai',
      model: m,
      label,
      minDurationSec: 4,
      maxDurationSec: 30,
      recommendedMaxSec: 20,
      maxReferenceImages: 9,
      supportsLongTakeMerge: true,
      longTakeSweetSpotSec: [14, 20],
      clayPrevisSweetSpotSec: [15, 25],
      clayPrevisMaxSec: 30,
    }
  }
  if (/(?:doubao-)?seedance-2-0/i.test(m)) {
    return {
      family: 'seedance-2-0',
      promptSkillId: VIDEO_MODEL_PROMPT_SKILL_MAP['seedance-2-0'],
      provider: p || 'openai',
      model: m,
      label,
      minDurationSec: 4,
      maxDurationSec: 15,
      recommendedMaxSec: 15,
      maxReferenceImages: 9,
      supportsLongTakeMerge: false,
    }
  }
  if (p === 'minimax' || /^(?:minimax-?h3|hailuo)/i.test(m)) {
    return {
      family: 'minimax-h3',
      promptSkillId: VIDEO_MODEL_PROMPT_SKILL_MAP['minimax-h3'],
      provider: p || 'minimax',
      model: m || 'MiniMax-H3',
      label,
      minDurationSec: 4,
      maxDurationSec: 15,
      recommendedMaxSec: 15,
      maxReferenceImages: 9,
      supportsLongTakeMerge: false,
    }
  }
  if (p === 'aliyun' || /^wan3/i.test(m)) {
    return {
      family: 'wan3',
      promptSkillId: VIDEO_MODEL_PROMPT_SKILL_MAP.wan3,
      provider: p || 'aliyun',
      model: m || 'wan3.0-video',
      label,
      minDurationSec: 2,
      maxDurationSec: 30,
      recommendedMaxSec: 20,
      maxReferenceImages: 10,
      supportsLongTakeMerge: true,
      longTakeSweetSpotSec: [14, 20],
      clayPrevisSweetSpotSec: [15, 25],
      clayPrevisMaxSec: 30,
    }
  }
  return {
    family: 'seedance-2-0',
    promptSkillId: VIDEO_MODEL_PROMPT_SKILL_MAP['seedance-2-0'],
    provider: p || 'openai',
    model: m || 'seedance-2-0',
    label,
    minDurationSec: 4,
    maxDurationSec: 15,
    recommendedMaxSec: 15,
    maxReferenceImages: 9,
    supportsLongTakeMerge: false,
  }
}

export async function resolveEpisodeVideoCapability(
  episodeId: number,
  override?: { videoModel?: string | null; videoConfigId?: number | null },
): Promise<VideoModelCapability> {
  const [ep] = await db.select().from(schema.episodes).where(eq(schema.episodes.id, episodeId))
  const configId = override?.videoConfigId ?? ep?.videoConfigId ?? null
  const cfg = configId
    ? ((await getConfigById(configId)) ?? (await getActiveConfig('video')))
    : await getActiveConfig('video')
  const model = String(override?.videoModel || cfg?.model || '').trim()
  return resolveVideoModelCapabilityBySpec(cfg?.provider, model, cfg?.provider ? `${cfg.provider}/${model || 'default'}` : undefined)
}

/**
 * 统一解析当前生效的视频模型能力（兼容有/无 episodeId 场景，如全局导演助手、分镜拆解与提示词生成）
 */
export async function resolveActiveVideoCapability(opts?: {
  episodeId?: number | null
  videoModel?: string | null
  videoConfigId?: number | null
}): Promise<VideoModelCapability> {
  if (opts?.episodeId && opts.episodeId > 0) {
    return resolveEpisodeVideoCapability(opts.episodeId, {
      videoModel: opts.videoModel,
      videoConfigId: opts.videoConfigId,
    })
  }
  const cfg = opts?.videoConfigId
    ? ((await getConfigById(opts.videoConfigId)) ?? (await getActiveConfig('video')))
    : await getActiveConfig('video')
  const model = String(opts?.videoModel || cfg?.model || '').trim()
  return resolveVideoModelCapabilityBySpec(
    cfg?.provider,
    model,
    cfg?.provider ? `${cfg.provider}/${model || 'default'}` : undefined,
  )
}

export interface DialogueEstimate {
  speechSec: number
  cjkChars: number
  latinWords: number
  subShotCount: number
}

/** 估算分镜描述内的台词/旁白朗读时长与子镜头数量 */
export function estimateDialogueSpeechSeconds(description?: string | null): DialogueEstimate {
  const text = String(description || '').trim()
  if (!text) return { speechSec: 0, cjkChars: 0, latinWords: 0, subShotCount: 1 }

  const shotMatches = text.match(/【(?:镜头|子镜|分镜|画面)\s*\d+[^】]*】|\[(?:Shot|Panel|镜头|子镜)\s*\d+[^\]]*\]|\[\d+(?:\.\d+)?s\s*-\s*\d+(?:\.\d+)?s\]|(?:^|\n)\s*(?:Panel|Shot)\s*\d+\s*[:：]/gim)
  const subShotCount = shotMatches?.length
    ? Math.min(10, Math.max(1, shotMatches.length))
    : Math.min(4, Math.max(1, text.split(/\n+/).map(l => l.trim()).filter(Boolean).length))

  const spokenParts: string[] = []
  const quotePatterns = [
    /「([^」]+)」/g,
    /『([^』]+)』/g,
    /“([^”]+)”/g,
    /"([^"\n]{2,})"/g,
    /(?:旁白|画外音|Narrator|VO|Voiceover)\s*[:：]\s*([^\n]+)/gi,
  ]
  for (const re of quotePatterns) {
    let m: RegExpExecArray | null
    while ((m = re.exec(text)) !== null) {
      const seg = String(m[1] || '').trim()
      if (seg) spokenParts.push(seg)
    }
  }

  const spokenJoined = spokenParts.join(' ')
  const cjkChars = (spokenJoined.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) || []).length
  const latinWords = (spokenJoined.replace(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g, ' ').match(/[A-Za-z0-9']+/g) || []).length
  const speechSec = Math.round((cjkChars / 4.2 + latinWords / 2.6) * 10) / 10

  return { speechSec, cjkChars, latinWords, subShotCount }
}

/**
 * 结合视频模型能力边界与实际台词/子镜头数量校准单个分镜时长（秒）
 */
export function calibrateStoryboardDuration(input: {
  requestedDuration?: number | null
  description?: string | null
  capability: VideoModelCapability
  clayPrevisMode?: boolean
}): number {
  const { capability } = input
  const est = estimateDialogueSpeechSeconds(input.description)
  const actingHeadroom = est.speechSec > 0 ? 1.5 : 0
  const speechFloor = est.speechSec > 0 ? Math.ceil(est.speechSec + actingHeadroom) : 0
  const subShotFloor = est.subShotCount >= 5
    ? Math.min(18, est.subShotCount * 3)
    : est.subShotCount === 4 ? 10 : est.subShotCount === 3 ? 7 : 4
  const structuralFloor = est.subShotCount <= 2 && est.speechSec <= 2.5
    ? capability.minDurationSec
    : Math.max(capability.minDurationSec, subShotFloor)

  const useLongClayCeiling = Boolean(
    capability.supportsLongTakeMerge
    && (input.clayPrevisMode || est.subShotCount >= 4 || est.speechSec >= 13),
  )
  const effectiveRecMax = useLongClayCeiling
    ? (capability.clayPrevisMaxSec ?? Math.min(30, capability.maxDurationSec))
    : capability.recommendedMaxSec

  const minAllowed = Math.min(capability.maxDurationSec, Math.max(capability.minDurationSec, speechFloor, structuralFloor))

  const raw = Number(input.requestedDuration)
  if (Number.isFinite(raw) && raw > 0) {
    const rounded = Math.round(raw)
    return Math.min(capability.maxDurationSec, Math.max(minAllowed, rounded))
  }

  const natural = Math.round(Math.max(speechFloor, est.subShotCount * 2.4 + 1.2))
  return Math.min(effectiveRecMax, Math.max(minAllowed, natural))
}

/**
 * 批量分镜时长校准 + 反单调防全员 9s 保护：
 * 若模型偷懒给 >=70% 的分镜都写了完全相同的秒数（如全员 9s），按各镜台词量/子镜头数/描写密度重新拉开呼吸感节奏。
 */
export function diversifyUniformDurations<T extends { duration?: number | null; description?: string | null }>(
  items: T[],
  capability: VideoModelCapability,
  opts?: { clayPrevisMode?: boolean },
): T[] {
  if (!items.length) return items

  const calibrated = items.map(item => ({
    ...item,
    duration: calibrateStoryboardDuration({
      requestedDuration: item.duration,
      description: item.description,
      capability,
      clayPrevisMode: opts?.clayPrevisMode,
    }),
  }))

  if (calibrated.length < 4) return calibrated

  const freq = new Map<number, number>()
  for (const item of calibrated) {
    freq.set(item.duration, (freq.get(item.duration) || 0) + 1)
  }
  const maxFreq = Math.max(...freq.values())
  if (maxFreq / calibrated.length < 0.7) return calibrated

  // 触发反单调重算：依据每镜真实信息量拉开快慢长短节奏
  const recomputed = calibrated.map((item, idx) => {
    const est = estimateDialogueSpeechSeconds(item.description)
    const descLen = String(item.description || '').trim().length
    const actingHeadroom = est.speechSec > 0 ? 1.6 : 0
    const speechFloor = est.speechSec > 0 ? Math.ceil(est.speechSec + actingHeadroom) : 0
    const complexityBonus = Math.min(2.5, descLen / 180)
    const useLongClayCeiling = Boolean(
      capability.supportsLongTakeMerge
      && (opts?.clayPrevisMode || est.subShotCount >= 4 || est.speechSec >= 13),
    )
    const effectiveRecMax = useLongClayCeiling
      ? (capability.clayPrevisMaxSec ?? Math.min(30, capability.maxDurationSec))
      : capability.recommendedMaxSec
    let natural = Math.round((est.speechSec > 0 ? est.speechSec + 1.6 : 0) + est.subShotCount * 2.1 + complexityBonus)
    // 无台词短促反应镜允许下探到 4~6s
    if (est.speechSec === 0 && est.subShotCount <= 2) {
      natural = Math.min(natural, 6)
    }
    natural = Math.min(effectiveRecMax, Math.max(capability.minDurationSec, speechFloor, natural))
    return { item, est, speechFloor, natural, effectiveRecMax, idx }
  })

  // 相邻无台词强约束分镜若仍同秒，微调 ±1s 增强呼吸感
  for (let i = 1; i < recomputed.length; i++) {
    const prev = recomputed[i - 1]
    const curr = recomputed[i]
    if (curr.natural === prev.natural) {
      const floor = Math.max(capability.minDurationSec, curr.speechFloor)
      if (curr.natural - 1 >= floor && i % 2 === 1) {
        curr.natural -= 1
      } else if (curr.natural + 1 <= curr.effectiveRecMax) {
        curr.natural += 1
      }
    }
  }

  return recomputed.map(r => ({
    ...r.item,
    duration: r.natural,
  }))
}
