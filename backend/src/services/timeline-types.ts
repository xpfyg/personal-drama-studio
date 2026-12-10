/**
 * 声明式剧集精剪时间线（EpisodeTimelineSpec）数据结构与主时间轴重算工具
 * 作为 Agent、REST API 与 Vue 3 多轨时间线 UI 共享的单一事实来源（EDL JSON）
 */

export type SubtitlePresetId = 'comic_cinema' | 'drama_karaoke' | 'clean_minimal'

export type ClipTransitionType = 'cut' | 'fade_black'

export type ClipQaVerdict = 'usable' | 'trimmed_rescued' | 'bad_take'

export interface TimelineVideoClip {
  id: string
  storyboardId: number
  storyboardNumber: number
  title?: string
  location?: string
  takeTaskId?: number | null
  videoUrl: string
  sourceDurationSec: number
  inSec: number
  outSec: number
  speed: number // 0.5 ~ 2.0
  volume: number // 0 ~ 1.5
  transitionIn: ClipTransitionType
  transitionSec: number // 0 ~ 0.6
  timelineStartSec: number
  timelineEndSec: number
  qaVerdict?: ClipQaVerdict
  qaNote?: string
}

export interface TimelineSubtitleItem {
  id: string
  storyboardId?: number
  speaker?: string
  text: string
  /** 若为 true，表示用户在字幕轨手工拖拽定位，不随视频入出点自动覆写 */
  detached?: boolean
  /** 相对源视频素材的起止时间（用于调入出点/倍速时自动重算主时间轴） */
  clipSourceStartSec?: number
  clipSourceEndSec?: number
  /** 主时间轴上的精确起止时间（渲染 ASS 时直接使用） */
  startSec: number
  endSec: number
}

export interface TimelineBgmClip {
  id: string
  bgmId?: number
  title: string
  mood: string
  audioUrl: string
  timelineStartSec: number
  timelineEndSec: number
  sourceOffsetSec: number
  volume: number // 0 ~ 1.0 (default ~0.30)
  fadeInSec: number
  fadeOutSec: number
}

export interface TimelineSfxClip {
  id: string
  sfxId?: number
  title: string
  category: string
  audioUrl: string
  timelineStartSec: number
  timelineEndSec: number
  sourceOffsetSec: number
  volume: number // 0 ~ 1.2 (default ~0.38)
  fadeInSec: number
  fadeOutSec: number
}

export interface TimelineDuckingConfig {
  enabled: boolean
  threshold: number // 线性幅度阈值 0.01 ~ 0.2 (default 0.035)
  ratio: number // 压缩比 2 ~ 12 (default 6)
  attackMs: number // 启动毫秒 (default 60)
  releaseMs: number // 恢复毫秒 (default 500)
}

export interface EpisodeTimelineSpec {
  version: 1
  episodeId: number
  fps: number
  burnSubtitles: boolean
  subtitlePreset: SubtitlePresetId
  ducking: TimelineDuckingConfig
  rawDurationSec: number
  totalDurationSec: number
  videoClips: TimelineVideoClip[]
  subtitles: TimelineSubtitleItem[]
  bgmClips: TimelineBgmClip[]
  sfxClips?: TimelineSfxClip[]
}

export interface ClipQaReportItem {
  storyboardId: number
  storyboardNumber: number
  location: string
  videoUrl: string
  sourceDurationSec: number
  hasAudio: boolean
  expectedDialogue: { speaker?: string; text: string }[]
  vocalBursts: { start: number; end: number }[]
  freezeWindows: { start: number; end: number }[]
  internalSceneCuts: number[]
  orphanTailCutSec: number | null
  asrSource: 'cloud_asr' | 'acoustic_envelope' | 'none'
  vlmVisualScore?: number | null
  vlmNote?: string | null
  recommendedInSec: number
  recommendedOutSec: number
  recommendedSpeed: number
  qaVerdict: ClipQaVerdict
  qaNote: string
  availableTakes: { taskId: number; videoUrl: string; createdAt: string; isCurrent: boolean }[]
  subtitlesDraft: {
    speaker?: string
    text: string
    clipSourceStartSec: number
    clipSourceEndSec: number
  }[]
}

export const DEFAULT_DUCKING_CONFIG: TimelineDuckingConfig = {
  enabled: true,
  threshold: 0.035,
  ratio: 6,
  attackMs: 60,
  releaseMs: 500,
}

export function clamp(val: number, min: number, max: number): number {
  if (!Number.isFinite(val)) return min
  return Math.max(min, Math.min(max, val))
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000
}

/**
 * 规范化并重算整条时间线的主时钟：
 * - 校验每段视频的 inSec / outSec / speed
 * - 依次计算每段视频的 [timelineStartSec, timelineEndSec]
 * - 将关联分镜且带 clipSourceStartSec/EndSec 的字幕自动映射回主时间轴，防止裁切或变速后字幕漂移
 * - 钳制 BGM 片段在 [0, totalDurationSec] 范围内
 */
export function recomputeTimelineMasterClock(input: EpisodeTimelineSpec): EpisodeTimelineSpec {
  const clips: TimelineVideoClip[] = []
  let cursor = 0
  let rawTotal = 0
  const countedSources = new Set<string>()

  for (let i = 0; i < (input.videoClips || []).length; i++) {
    const c = input.videoClips[i]
    const srcDur = Math.max(0.5, Number(c.sourceDurationSec) || 5)
    const sourceKey = c.storyboardId ? `sb:${c.storyboardId}` : `url:${c.videoUrl}`
    if (!countedSources.has(sourceKey)) {
      countedSources.add(sourceKey)
      rawTotal += srcDur
    }

    const inSec = round3(clamp(Number(c.inSec) || 0, 0, Math.max(0, srcDur - 0.3)))
    const rawOut = Number(c.outSec) > 0 ? Number(c.outSec) : srcDur
    const outSec = round3(clamp(rawOut, inSec + 0.3, srcDur))
    const speed = round3(clamp(Number(c.speed) || 1.0, 0.5, 2.0))
    const effDur = (outSec - inSec) / speed

    const start = round3(cursor)
    const end = round3(cursor + effDur)
    cursor = end

    clips.push({
      ...c,
      id: c.id || `clip-sb-${c.storyboardId}-${i}`,
      sourceDurationSec: round3(srcDur),
      inSec,
      outSec,
      speed,
      volume: round3(clamp(c.volume === undefined ? 1.0 : Number(c.volume), 0, 1.5)),
      transitionIn: c.transitionIn === 'fade_black' ? 'fade_black' : 'cut',
      transitionSec: round3(clamp(Number(c.transitionSec) || 0, 0, 0.6)),
      timelineStartSec: start,
      timelineEndSec: end,
    })
  }

  const totalDurationSec = round3(cursor)
  const clipsBySb = new Map<number, TimelineVideoClip[]>()
  for (const clip of clips) {
    const list = clipsBySb.get(clip.storyboardId) || []
    list.push(clip)
    clipsBySb.set(clip.storyboardId, list)
  }

  const subtitles: TimelineSubtitleItem[] = []
  for (let i = 0; i < (input.subtitles || []).length; i++) {
    const sub = input.subtitles[i]
    if (!sub?.text?.trim()) continue

    if (
      !sub.detached &&
      sub.storyboardId &&
      typeof sub.clipSourceStartSec === 'number' &&
      typeof sub.clipSourceEndSec === 'number'
    ) {
      const matchingClips = clipsBySb.get(sub.storyboardId) || []
      if (!matchingClips.length) continue
      // 匹配同一分镜分割后的所有子片段（若落入被抠掉的中段废帧区间则自动过滤）
      for (const clip of matchingClips) {
        const overlapStart = Math.max(sub.clipSourceStartSec, clip.inSec)
        const overlapEnd = Math.min(sub.clipSourceEndSec, clip.outSec)
        if (overlapEnd - overlapStart < 0.12) continue
        const mappedStart = round3(clamp(
          clip.timelineStartSec + (overlapStart - clip.inSec) / clip.speed,
          0,
          Math.max(0, totalDurationSec - 0.1),
        ))
        const mappedEnd = round3(clamp(
          clip.timelineStartSec + (overlapEnd - clip.inSec) / clip.speed,
          mappedStart + 0.18,
          totalDurationSec,
        ))
        subtitles.push({
          ...sub,
          id: matchingClips.length > 1 ? `${sub.id || `sub-${i + 1}`}-${clip.id}` : (sub.id || `sub-${i + 1}`),
          text: sub.text.trim(),
          startSec: mappedStart,
          endSec: mappedEnd,
        })
      }
      continue
    }

    const startSec = round3(clamp(Number(sub.startSec) || 0, 0, Math.max(0, totalDurationSec - 0.1)))
    const endSec = round3(clamp(Number(sub.endSec) || startSec + 1.0, startSec + 0.18, totalDurationSec))

    subtitles.push({
      ...sub,
      id: sub.id || `sub-${i + 1}`,
      text: sub.text.trim(),
      startSec,
      endSec,
    })
  }
  subtitles.sort((a, b) => a.startSec - b.startSec)

  const bgmClips: TimelineBgmClip[] = []
  for (let i = 0; i < (input.bgmClips || []).length; i++) {
    const b = input.bgmClips[i]
    if (!b?.audioUrl) continue
    const startSec = round3(clamp(Number(b.timelineStartSec) || 0, 0, Math.max(0, totalDurationSec - 0.3)))
    const rawEnd = Number(b.timelineEndSec) > startSec ? Number(b.timelineEndSec) : totalDurationSec
    const endSec = round3(clamp(rawEnd, startSec + 0.3, totalDurationSec))
    const segDur = endSec - startSec
    bgmClips.push({
      ...b,
      id: b.id || `bgm-${i + 1}`,
      timelineStartSec: startSec,
      timelineEndSec: endSec,
      sourceOffsetSec: round3(Math.max(0, Number(b.sourceOffsetSec) || 0)),
      volume: round3(clamp(b.volume === undefined ? 0.3 : Number(b.volume), 0, 1.0)),
      fadeInSec: round3(clamp(b.fadeInSec === undefined ? 1.2 : Number(b.fadeInSec), 0, segDur / 2)),
      fadeOutSec: round3(clamp(b.fadeOutSec === undefined ? 1.6 : Number(b.fadeOutSec), 0, segDur / 2)),
    })
  }

  const sfxClips: TimelineSfxClip[] = []
  for (let i = 0; i < (input.sfxClips || []).length; i++) {
    const s = input.sfxClips![i]
    if (!s?.audioUrl) continue
    const startSec = round3(clamp(Number(s.timelineStartSec) || 0, 0, Math.max(0, totalDurationSec - 0.15)))
    const rawEnd = Number(s.timelineEndSec) > startSec ? Number(s.timelineEndSec) : Math.min(totalDurationSec, startSec + 2.0)
    const endSec = round3(clamp(rawEnd, startSec + 0.15, totalDurationSec))
    const segDur = endSec - startSec
    sfxClips.push({
      ...s,
      id: s.id || `sfx-${i + 1}`,
      timelineStartSec: startSec,
      timelineEndSec: endSec,
      sourceOffsetSec: round3(Math.max(0, Number(s.sourceOffsetSec) || 0)),
      volume: round3(clamp(s.volume === undefined ? 0.38 : Number(s.volume), 0, 1.2)),
      fadeInSec: round3(clamp(s.fadeInSec === undefined ? 0.04 : Number(s.fadeInSec), 0, segDur / 2)),
      fadeOutSec: round3(clamp(s.fadeOutSec === undefined ? 0.22 : Number(s.fadeOutSec), 0, segDur / 2)),
    })
  }
  sfxClips.sort((a, b) => a.timelineStartSec - b.timelineStartSec)

  const preset: SubtitlePresetId =
    input.subtitlePreset === 'drama_karaoke' || input.subtitlePreset === 'clean_minimal'
      ? input.subtitlePreset
      : 'comic_cinema'

  return {
    version: 1,
    episodeId: input.episodeId,
    fps: input.fps || 30,
    burnSubtitles: input.burnSubtitles !== false,
    subtitlePreset: preset,
    ducking: {
      ...DEFAULT_DUCKING_CONFIG,
      ...(input.ducking || {}),
    },
    rawDurationSec: round3(rawTotal),
    totalDurationSec,
    videoClips: clips,
    subtitles,
    bgmClips,
    sfxClips,
  }
}
