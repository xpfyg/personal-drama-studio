/**
 * FFmpeg NLE 声明式精剪渲染引擎
 * 根据 EpisodeTimelineSpec 执行：
 * 1. 每镜独立入出点裁切（trim/atrim）+ 变速（setpts/atempo）+ 防爆音微淡入淡出 + 场次淡黑转场
 * 2. 多段情绪 BGM 循环对齐、淡入淡出与 FFmpeg sidechaincompress 人声侧链自动闪避（说话压低、停顿回升）
 * 3. 多预设 ASS 精准时间轴字幕烧录（美漫厚黑描边 / 短剧逐词高光卡拉OK / 极简影视）
 */
import fs from 'node:fs'
import path from 'node:path'
import { v4 as uuid } from 'uuid'
import { eq } from 'drizzle-orm'
import { db, getInsertId, schema } from '../db/index.js'
import { DATA_ROOT, STORAGE_ROOT } from '../utils/paths.js'
import { now } from '../utils/response.js'
import { ffmpeg, checkFfmpegSuite } from '../utils/ffmpeg.js'
import { extractVideoPoster } from '../utils/video-poster.js'
import { logTaskError, logTaskStart, logTaskSuccess } from '../utils/task-logger.js'
import { probeClipStream, resolveTargetCanvas } from './ffmpeg-merge.js'
import { formatAss } from './subtitle.js'
import {
  XFADE_TRANSITION_MAP,
  recomputeTimelineMasterClock,
  type ClipKeyframe,
  type EpisodeTimelineSpec,
} from './timeline-types.js'

/** 将分段线性关键帧编译为 FFmpeg av_expr 表达式（兼容 zoompan 的 in 与 eq 的 t） */
function buildPiecewiseLinearExpr(
  varName: string,
  points: Array<{ pos: number; val: number }>,
): string {
  if (!points.length) return '1'
  if (points.length === 1) return points[0].val.toFixed(4)
  const first = points[0]
  const last = points[points.length - 1]
  let expr = last.val.toFixed(4)
  for (let i = points.length - 2; i >= 0; i--) {
    const p0 = points[i]
    const p1 = points[i + 1]
    const span = Math.max(0.0001, p1.pos - p0.pos)
    const dv = p1.val - p0.val
    const segExpr = Math.abs(dv) < 0.0001
      ? p0.val.toFixed(4)
      : `(${p0.val.toFixed(4)}+(${dv.toFixed(4)})*(${varName}-${p0.pos.toFixed(4)})/${span.toFixed(4)})`
    expr = `if(lt(${varName},${p1.pos.toFixed(4)}),${segExpr},${expr})`
  }
  if (first.pos > 0.0001) {
    expr = `if(lt(${varName},${first.pos.toFixed(4)}),${first.val.toFixed(4)},${expr})`
  }
  return expr
}

function hasActiveKeyframes(keyframes?: ClipKeyframe[] | null): boolean {
  if (!Array.isArray(keyframes) || keyframes.length === 0) return false
  if (keyframes.length >= 2) return true
  const k = keyframes[0]
  return Math.abs((k.scale ?? 1) - 1) > 0.005
    || Math.abs(k.x ?? 0) > 0.2
    || Math.abs(k.y ?? 0) > 0.2
    || (k.opacity !== undefined && k.opacity < 0.995)
}

function toAbsPath(relativePath: string): string {
  if (path.isAbsolute(relativePath)) return relativePath
  if (relativePath.startsWith('static/')) return path.join(DATA_ROOT, relativePath)
  return path.join(STORAGE_ROOT, relativePath)
}

function escapeFilterPath(p: string): string {
  return p
    .replace(/\\/g, '/')
    .replace(/:/g, '\\:')
    .replace(/'/g, "'\\\\\\''")
}

function getVideoDuration(filePath: string): Promise<number> {
  return new Promise((resolve) => {
    ffmpeg.ffprobe(filePath, (err, metadata) => {
      if (err || !metadata?.format?.duration) return resolve(0)
      resolve(Math.round(metadata.format.duration))
    })
  })
}

export async function renderEpisodeTimeline(
  episodeId: number,
  dramaId: number,
  customTimeline?: EpisodeTimelineSpec,
): Promise<number> {
  const [drama] = await db.select().from(schema.dramas).where(eq(schema.dramas.id, dramaId))
  const [episode] = await db.select().from(schema.episodes).where(eq(schema.episodes.id, episodeId))
  if (!episode) throw new Error('剧集不存在')

  let rawSpec = customTimeline
  if (!rawSpec) {
    const [saved] = await db.select().from(schema.episodeTimelines)
      .where(eq(schema.episodeTimelines.episodeId, episodeId))
    if (!saved) throw new Error('当前剧集尚未生成精剪时间线，请先运行 AI 智能精剪或探针分析')
    rawSpec = JSON.parse(saved.timelineJson)
  }

  const timeline = recomputeTimelineMasterClock(rawSpec!)
  if (!timeline.videoClips.length) throw new Error('时间线中没有可渲染的视频片段')

  const suite = await checkFfmpegSuite()
  if (!suite.ffmpeg || !suite.ffprobe) {
    throw new Error('本机 FFmpeg / FFprobe 不可用，无法执行精剪渲染')
  }

  for (const clip of timeline.videoClips) {
    if (!fs.existsSync(toAbsPath(clip.videoUrl))) {
      throw new Error(`分镜 #${clip.storyboardNumber} 视频文件不存在：${clip.videoUrl}`)
    }
  }

  const ts = now()
  const titleLabel = `Episode ${episode.episodeNumber || episodeId} Smart Cut`
  const res = await db.insert(schema.videoMerges).values({
    episodeId,
    dramaId,
    title: titleLabel,
    provider: 'ffmpeg-nle',
    model: 'timeline-editor-v1',
    status: 'processing',
    scenes: JSON.stringify(timeline.videoClips.map(c => c.videoUrl)),
    timelineJson: JSON.stringify(timeline),
    createdAt: ts,
  })
  const mergeId = getInsertId(res)

  logTaskStart('TimelineRender', 'episode-render', {
    mergeId,
    episodeId,
    clips: timeline.videoClips.length,
    bgmCount: timeline.bgmClips.length,
    subtitles: timeline.subtitles.length,
    burnSubtitles: timeline.burnSubtitles,
    preset: timeline.subtitlePreset,
  })

  doRender(mergeId, episodeId, timeline, {
    aspectRatio: drama?.aspectRatio,
    resolution: episode.resolution,
    title: `${drama?.title || 'Drama'} EP${episode.episodeNumber || episodeId}`,
  }).catch(async (err) => {
    logTaskError('TimelineRender', 'episode-render', { mergeId, episodeId, error: err?.message })
    console.error('[TimelineRender] Failed:', err)
    await db.update(schema.videoMerges)
      .set({ status: 'failed', errorMsg: String(err?.message || err) })
      .where(eq(schema.videoMerges.id, mergeId))
  })

  return mergeId
}

async function doRender(
  mergeId: number,
  episodeId: number,
  timeline: EpisodeTimelineSpec,
  meta: { aspectRatio?: string | null; resolution?: string | null; title: string },
): Promise<void> {
  const tempDir = path.join(STORAGE_ROOT, 'temp')
  const outputDir = path.join(STORAGE_ROOT, 'merged')
  fs.mkdirSync(tempDir, { recursive: true })
  fs.mkdirSync(outputDir, { recursive: true })

  const outputFilename = `${uuid()}.mp4`
  const outputPath = path.join(outputDir, outputFilename)
  const tempFilesToClean: string[] = []

  try {
    const probes = await Promise.all(
      timeline.videoClips.map(c => probeClipStream(toAbsPath(c.videoUrl), c.sourceDurationSec || 5)),
    )
    const canvas = resolveTargetCanvas(meta.aspectRatio, meta.resolution, probes[0])
    const filterParts: string[] = []
    const concatInputs: string[] = []

    const N = timeline.videoClips.length
    const fps = timeline.fps || 30
    const hasAudioOverlap = timeline.videoClips.some(
      c => (c.audioLeadInSec || 0) > 0.02 || (c.audioTailOutSec || 0) > 0.02,
    )
    const hasAnyXfade = timeline.videoClips.some(
      (c, idx) => idx > 0 && Boolean(XFADE_TRANSITION_MAP[c.transitionIn]),
    )
    const separateAudioTrack = hasAudioOverlap || hasAnyXfade

    // 先预计算每镜精确主时钟区间，供 J-Cut / L-Cut 声画分离与零漂移 xfade 定位使用
    const clipTimings = timeline.videoClips.map((clip, i) => {
      const p = probes[i]
      const inSec = Math.max(0, Math.min(clip.inSec, Math.max(0, p.durationSec - 0.3)))
      const outSec = Math.max(inSec + 0.3, Math.min(clip.outSec || p.durationSec, p.durationSec))
      const speed = Math.max(0.5, Math.min(2.0, clip.speed || 1.0))
      const freezeTailSec = Math.max(0, Math.min(5.0, clip.freezeTailSec || 0))
      const playDur = (outSec - inSec) / speed
      const effDur = playDur + freezeTailSec
      return { inSec, outSec, speed, freezeTailSec, playDur, effDur, startSec: 0, endSec: 0 }
    })
    let masterDur = 0
    for (const t of clipTimings) {
      t.startSec = masterDur
      masterDur += t.effDur
      t.endSec = masterDur
    }

    // 预计算每个边界的 xfade 时长（零漂移：在上一镜尾部克隆延长 d 秒后，于精确 startSec 处交叉溶解）
    const xfadeDurAt: number[] = clipTimings.map((_, i) => {
      if (i === 0) return 0
      const clip = timeline.videoClips[i]
      if (!XFADE_TRANSITION_MAP[clip.transitionIn]) return 0
      const rawD = Math.max(0.08, Math.min(0.6, clip.transitionSec || 0.3))
      return Math.min(rawD, clipTimings[i - 1].effDur * 0.45, clipTimings[i].effDur * 0.45)
    })

    const dialogOverlapLabels: string[] = []
    const videoOnlyConcatInputs: string[] = []

    for (let i = 0; i < N; i++) {
      const clip = timeline.videoClips[i]
      const p = probes[i]
      const { inSec, outSec, speed, freezeTailSec, playDur, effDur, startSec: clipStart } = clipTimings[i]

      // 视频轨：裁切 → 倒放 → 变速 → 镜像 → 去频闪 → 统一画布 → 片尾定格 → 调色 → 关键帧 → 转场与微特效
      const vSteps = [
        `[${i}:v]trim=start=${inSec.toFixed(3)}:end=${outSec.toFixed(3)}`,
        'setpts=PTS-STARTPTS',
      ]
      if (clip.reverse) {
        vSteps.push('reverse', 'setpts=PTS-STARTPTS')
      }
      vSteps.push(`setpts=(PTS-STARTPTS)/${speed.toFixed(4)}`)
      if (clip.mirror) {
        vSteps.push('hflip')
      }
      if (clip.deflicker) {
        vSteps.push('deflicker=mode=pm:size=5')
      }
      vSteps.push(
        `scale=${canvas.width}:${canvas.height}:force_original_aspect_ratio=decrease`,
        `pad=${canvas.width}:${canvas.height}:(ow-iw)/2:(oh-ih)/2:black`,
        'setsar=1',
        `fps=${fps}`,
      )
      if (freezeTailSec > 0.02) {
        vSteps.push(`tpad=stop_mode=clone:stop_duration=${freezeTailSec.toFixed(3)}`)
      }

      // 单镜调色（亮度/对比度/饱和度/色温）
      const bright = Math.max(-0.35, Math.min(0.35, clip.brightness ?? 0))
      const cont = Math.max(0.6, Math.min(1.6, clip.contrast ?? 1))
      const sat = Math.max(0, Math.min(2.0, clip.saturation ?? 1))
      if (Math.abs(bright) >= 0.005 || Math.abs(cont - 1) >= 0.005 || Math.abs(sat - 1) >= 0.005) {
        vSteps.push(`eq=brightness=${bright.toFixed(3)}:contrast=${cont.toFixed(3)}:saturation=${sat.toFixed(3)}`)
      }
      const tempK = Math.round(Math.max(3500, Math.min(9500, clip.temperature ?? 6500)))
      if (Math.abs(tempK - 6500) >= 100) {
        vSteps.push(`colortemperature=temperature=${tempK}`)
      }

      // 多点自由关键帧变换（缩放 + X/Y 平移 + 不透明度）
      const useKeyframes = hasActiveKeyframes(clip.keyframes)
      let keyframeUsedZoompan = false
      if (useKeyframes && clip.keyframes) {
        const kfs = clip.keyframes
        const totalFrames = Math.max(2, Math.round(effDur * fps))
        const hasMotion = kfs.some(k => Math.abs((k.scale ?? 1) - 1) > 0.005 || Math.abs(k.x ?? 0) > 0.2 || Math.abs(k.y ?? 0) > 0.2)
        if (hasMotion) {
          const zExpr = buildPiecewiseLinearExpr('in', kfs.map(k => ({ pos: k.offset * totalFrames, val: Math.max(1.0, Math.min(2.4, k.scale ?? 1)) })))
          const panXExpr = buildPiecewiseLinearExpr('in', kfs.map(k => ({ pos: k.offset * totalFrames, val: Math.max(-50, Math.min(50, k.x ?? 0)) })))
          const panYExpr = buildPiecewiseLinearExpr('in', kfs.map(k => ({ pos: k.offset * totalFrames, val: Math.max(-50, Math.min(50, k.y ?? 0)) })))
          vSteps.push(
            `zoompan=z='${zExpr}':x='(iw-iw/zoom)/2*(1-(${panXExpr})/50)':y='(ih-ih/zoom)/2*(1-(${panYExpr})/50)':d=1:s=${canvas.width}x${canvas.height}:fps=${fps}`,
          )
          keyframeUsedZoompan = true
        }
        const hasOpacity = kfs.some(k => (k.opacity ?? 1) < 0.995)
        if (hasOpacity) {
          const alphaExpr = buildPiecewiseLinearExpr('t', kfs.map(k => ({ pos: k.offset * effDur, val: Math.max(0, Math.min(1, k.opacity ?? 1)) })))
          vSteps.push(
            `eq=eval=frame:contrast='${alphaExpr}':brightness='-0.5*(1-(${alphaExpr}))':saturation='${alphaExpr}'`,
          )
        }
      }

      const transDur = Math.min(0.55, clip.transitionSec || 0.28, effDur / 3)
      if (clip.transitionIn === 'fade_black' && transDur > 0.05) {
        vSteps.push(`fade=t=in:st=0:d=${transDur.toFixed(3)}:color=black`)
      } else if (clip.transitionIn === 'flash_white' && transDur > 0.05) {
        vSteps.push(`fade=t=in:st=0:d=${transDur.toFixed(3)}:color=white`)
      } else if (clip.transitionIn === 'blur_in' && transDur > 0.05) {
        vSteps.push(`gblur=sigma=10:enable='lt(t,${transDur.toFixed(3)})'`)
      } else if (clip.transitionIn === 'zoom_in' && transDur > 0.05 && !keyframeUsedZoompan) {
        const transFrames = Math.max(2, Math.round(transDur * fps))
        vSteps.push(
          `zoompan=z='if(lt(in,${transFrames}),1.18-0.18*in/${transFrames},1)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=${canvas.width}x${canvas.height}:fps=${fps}`,
        )
      }

      const intensity = Math.max(0.2, Math.min(1.5, clip.effectIntensity ?? 1.0))
      if (clip.videoEffect === 'shake') {
        const padX = Math.max(8, Math.round(canvas.width * 0.028 * intensity))
        const padY = Math.max(8, Math.round(canvas.height * 0.028 * intensity))
        const ampX = Math.max(4, Math.round(padX * 0.78))
        const ampY = Math.max(4, Math.round(padY * 0.78))
        vSteps.push(
          `scale=${canvas.width + padX * 2}:${canvas.height + padY * 2}`,
          `crop=${canvas.width}:${canvas.height}:x='${padX}+round(${ampX}*sin(t*36))':y='${padY}+round(${ampY}*cos(t*29))'`,
        )
      } else if (clip.videoEffect === 'pulse_zoom' && !keyframeUsedZoompan) {
        const amp = (0.045 * intensity).toFixed(4)
        vSteps.push(
          `zoompan=z='1+${amp}*abs(sin(in*0.18))':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=${canvas.width}x${canvas.height}:fps=${fps}`,
        )
      } else if (clip.videoEffect === 'slow_push' && !keyframeUsedZoompan) {
        const totalFrames = Math.max(10, Math.round(effDur * fps))
        const gain = (0.08 * intensity).toFixed(4)
        vSteps.push(
          `zoompan=z='1+${gain}*in/${totalFrames}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=${canvas.width}x${canvas.height}:fps=${fps}`,
        )
      } else if (clip.videoEffect === 'vignette_dark') {
        const angle = (Math.PI / 4 * Math.min(1.4, intensity)).toFixed(3)
        vSteps.push(`vignette=${angle}`)
      }

      // 最后一个镜头结尾加 0.35s 柔和淡出
      if (i === N - 1 && effDur > 1.2) {
        vSteps.push(`fade=t=out:st=${(effDur - 0.35).toFixed(3)}:d=0.35`)
      }
      // 若下一镜启用了双镜 xfade 转场，本镜尾部无缝克隆延长 d 秒以保证主时钟零漂移
      const outgoingXfadeDur = i + 1 < N ? xfadeDurAt[i + 1] : 0
      if (outgoingXfadeDur > 0.05) {
        vSteps.push(`tpad=stop_mode=clone:stop_duration=${outgoingXfadeDur.toFixed(3)}`)
      }
      vSteps.push(`fps=${fps}`, 'setsar=1', 'format=yuv420p')
      if (hasAnyXfade) {
        vSteps.push('settb=AVTB', 'setpts=PTS-STARTPTS')
      }
      filterParts.push(`${vSteps.join(',')}[v${i}]`)

      if (!separateAudioTrack) {
        // 标准串行音频轨：裁切 + 倒放 + 变速 + 音量 + 片尾定格静音补齐 + 防切点咔哒声微淡入淡出
        if (p.hasAudio && clip.volume > 0) {
          const fadeIn = Math.min(0.05, playDur / 4).toFixed(3)
          const fadeOut = Math.min(0.07, playDur / 4).toFixed(3)
          const fadeOutSt = Math.max(0, playDur - Number(fadeOut)).toFixed(3)
          const revStep = clip.reverse ? 'areverse,asetpts=PTS-STARTPTS,' : ''
          const padStep = freezeTailSec > 0.02
            ? `,apad=whole_dur=${effDur.toFixed(3)},atrim=0:${effDur.toFixed(3)}`
            : ''
          filterParts.push(
            `[${i}:a]atrim=start=${inSec.toFixed(3)}:end=${outSec.toFixed(3)},asetpts=PTS-STARTPTS,` +
            revStep +
            `atempo=${speed.toFixed(4)},volume=${clip.volume.toFixed(3)},` +
            `aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,` +
            `afade=t=in:st=0:d=${fadeIn},afade=t=out:st=${fadeOutSt}:d=${fadeOut}${padStep}[a${i}]`,
          )
        } else {
          filterParts.push(
            `anullsrc=channel_layout=stereo:sample_rate=48000,atrim=0:${effDur.toFixed(3)},asetpts=PTS-STARTPTS[a${i}]`,
          )
        }
        concatInputs.push(`[v${i}][a${i}]`)
      } else {
        // 声画分离（J-Cut / L-Cut 或双镜 xfade）模式：视频按组 concat/xfade，音频按精确主时钟定位后 amix 混音
        videoOnlyConcatInputs.push(`[v${i}]`)
        if (p.hasAudio && clip.volume > 0) {
          const leadSrc = clip.reverse ? 0 : (clip.audioLeadInSec || 0) * speed
          const tailSrc = clip.reverse ? 0 : (clip.audioTailOutSec || 0) * speed
          const rawAudioIn = Math.max(0, inSec - leadSrc)
          const audioOutSec = Math.min(p.durationSec, outSec + tailSrc)
          const actualLeadTimeline = (inSec - rawAudioIn) / speed
          const audioTimelineStart = Math.max(0, clipStart - actualLeadTimeline)
          const clampShiftSrc = Math.max(0, (actualLeadTimeline - clipStart) * speed)
          const audioInSec = Math.min(audioOutSec - 0.1, rawAudioIn + clampShiftSrc)
          const audioDur = Math.max(0.1, (audioOutSec - audioInSec) / speed)
          const fadeIn = Math.min(0.06, audioDur / 4).toFixed(3)
          const fadeOut = Math.min(0.08, audioDur / 4).toFixed(3)
          const fadeOutSt = Math.max(0, audioDur - Number(fadeOut)).toFixed(3)
          const delayMs = Math.round(audioTimelineStart * 1000)
          const revStep = clip.reverse ? 'areverse,asetpts=PTS-STARTPTS,' : ''

          filterParts.push(
            `[${i}:a]atrim=start=${audioInSec.toFixed(3)}:end=${audioOutSec.toFixed(3)},asetpts=PTS-STARTPTS,` +
            revStep +
            `atempo=${speed.toFixed(4)},volume=${clip.volume.toFixed(3)},` +
            `aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,` +
            `afade=t=in:st=0:d=${fadeIn},afade=t=out:st=${fadeOutSt}:d=${fadeOut},` +
            `adelay=${delayMs}|${delayMs},apad=whole_dur=${masterDur.toFixed(3)},atrim=0:${masterDur.toFixed(3)}[adlg${i}]`,
          )
          dialogOverlapLabels.push(`[adlg${i}]`)
        }
      }
    }

    if (!separateAudioTrack) {
      filterParts.push(`${concatInputs.join('')}concat=n=${N}:v=1:a=1[vcat][adialog]`)
    } else {
      if (!hasAnyXfade) {
        filterParts.push(`${videoOnlyConcatInputs.join('')}concat=n=${N}:v=1:a=0[vcat]`)
      } else {
        // 按 xfade 边界将连续非 xfade 片段分组 concat，再仅在 xfade 边界执行双镜交叉溶解（高效且零漂移）
        const groups: Array<{ startIdx: number; indices: number[]; xfadeInName?: string; xfadeDur: number }> = []
        for (let i = 0; i < N; i++) {
          const xfName = i > 0 ? XFADE_TRANSITION_MAP[timeline.videoClips[i].transitionIn] : undefined
          if (i === 0 || xfName) {
            groups.push({ startIdx: i, indices: [i], xfadeInName: xfName, xfadeDur: xfadeDurAt[i] })
          } else {
            groups[groups.length - 1].indices.push(i)
          }
        }
        const groupLabels: string[] = []
        groups.forEach((g, gi) => {
          if (g.indices.length === 1) {
            groupLabels.push(`[v${g.indices[0]}]`)
          } else {
            const lbl = `vg${gi}`
            filterParts.push(`${g.indices.map(idx => `[v${idx}]`).join('')}concat=n=${g.indices.length}:v=1:a=0,settb=AVTB,setpts=PTS-STARTPTS[${lbl}]`)
            groupLabels.push(`[${lbl}]`)
          }
        })
        let accLabel = groupLabels[0]
        for (let gi = 1; gi < groups.length; gi++) {
          const g = groups[gi]
          const outLbl = gi === groups.length - 1 ? 'vcat' : `vxf${gi}`
          const offsetSec = clipTimings[g.startIdx].startSec
          filterParts.push(
            `${accLabel}${groupLabels[gi]}xfade=transition=${g.xfadeInName || 'fade'}:duration=${g.xfadeDur.toFixed(3)}:offset=${offsetSec.toFixed(3)},settb=AVTB[${outLbl}]`,
          )
          accLabel = `[${outLbl}]`
        }
      }

      if (dialogOverlapLabels.length === 0) {
        filterParts.push(
          `anullsrc=channel_layout=stereo:sample_rate=48000,atrim=0:${masterDur.toFixed(3)},asetpts=PTS-STARTPTS[adialog]`,
        )
      } else if (dialogOverlapLabels.length === 1) {
        filterParts.push(`${dialogOverlapLabels[0]}anull[adialog]`)
      } else {
        filterParts.push(
          `${dialogOverlapLabels.join('')}amix=inputs=${dialogOverlapLabels.length}:duration=first:dropout_transition=0:normalize=0,alimiter=limit=0.95[adialog]`,
        )
      }
    }

    // BGM 多段情绪混音 + 人声侧链闪避（sidechaincompress）
    const validBgms = timeline.bgmClips.filter(b => b.audioUrl && fs.existsSync(toAbsPath(b.audioUrl)))
    let finalAudioLabel = 'adialog'

    if (validBgms.length > 0 && masterDur > 0.5) {
      const bgmLabels: string[] = []
      validBgms.forEach((b, idx) => {
        const inputIdx = N + idx
        const start = Math.max(0, Math.min(b.timelineStartSec, masterDur - 0.3))
        const end = Math.max(start + 0.3, Math.min(b.timelineEndSec, masterDur))
        const segDur = end - start
        const fadeIn = Math.min(segDur / 2, b.fadeInSec ?? 1.2)
        const fadeOut = Math.min(segDur / 2, b.fadeOutSec ?? 1.6)
        const fadeOutSt = Math.max(0, segDur - fadeOut)
        const delayMs = Math.round(start * 1000)

        filterParts.push(
          `[${inputIdx}:a]atrim=start=${(b.sourceOffsetSec || 0).toFixed(3)}:duration=${segDur.toFixed(3)},` +
          `asetpts=PTS-STARTPTS,aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,` +
          `volume=${(b.volume ?? 0.3).toFixed(3)},` +
          `afade=t=in:st=0:d=${fadeIn.toFixed(3)},afade=t=out:st=${fadeOutSt.toFixed(3)}:d=${fadeOut.toFixed(3)},` +
          `adelay=${delayMs}|${delayMs},apad=whole_dur=${masterDur.toFixed(3)},atrim=0:${masterDur.toFixed(3)}[bgm${idx}]`,
        )
        bgmLabels.push(`[bgm${idx}]`)
      })

      let bgmMixLabel = 'bgm0'
      if (bgmLabels.length > 1) {
        // normalize=0 避免多段 BGM 相加时音量被 FFmpeg 自动除以段数
        filterParts.push(
          `${bgmLabels.join('')}amix=inputs=${bgmLabels.length}:duration=first:dropout_transition=0:normalize=0[bgmmix]`,
        )
        bgmMixLabel = 'bgmmix'
      }

      if (timeline.ducking?.enabled !== false) {
        const th = Math.max(0.01, Math.min(0.2, timeline.ducking?.threshold ?? 0.035)).toFixed(4)
        const ratio = Math.max(2, Math.min(12, timeline.ducking?.ratio ?? 6)).toFixed(1)
        const attack = Math.max(10, Math.min(300, timeline.ducking?.attackMs ?? 60))
        const release = Math.max(100, Math.min(1500, timeline.ducking?.releaseMs ?? 500))
        filterParts.push('[adialog]asplit=2[avoice][asc]')
        filterParts.push(
          `[${bgmMixLabel}][asc]sidechaincompress=threshold=${th}:ratio=${ratio}:attack=${attack}:release=${release}:makeup=1[bgmducked]`,
        )
        filterParts.push(
          '[avoice][bgmducked]amix=inputs=2:duration=first:dropout_transition=0:normalize=0,alimiter=limit=0.95[outa]',
        )
      } else {
        filterParts.push(
          `[adialog][${bgmMixLabel}]amix=inputs=2:duration=first:dropout_transition=0:normalize=0,alimiter=limit=0.95[outa]`,
        )
      }
      finalAudioLabel = 'outa'
    }

    // SFX 音效轨混音（按入点精确定位，不参与 BGM 人声闪避，柔和限制峰值）
    const validSfx = (timeline.sfxClips || []).filter(s => s.audioUrl && fs.existsSync(toAbsPath(s.audioUrl)))
    const sfxSourceDurs = await Promise.all(
      validSfx.map(s => getVideoDuration(toAbsPath(s.audioUrl))),
    )
    if (validSfx.length > 0 && masterDur > 0.3) {
      const sfxLabels: string[] = []
      validSfx.forEach((s, idx) => {
        const inputIdx = N + validBgms.length + idx
        const start = Math.max(0, Math.min(s.timelineStartSec, masterDur - 0.15))
        const end = Math.max(start + 0.15, Math.min(s.timelineEndSec, masterDur))
        const segDur = end - start
        const fadeIn = Math.min(segDur / 2, s.fadeInSec ?? 0.04)
        const fadeOut = Math.min(segDur / 2, s.fadeOutSec ?? 0.22)
        const fadeOutSt = Math.max(0, segDur - fadeOut)
        const delayMs = Math.round(start * 1000)

        filterParts.push(
          `[${inputIdx}:a]atrim=start=${(s.sourceOffsetSec || 0).toFixed(3)}:duration=${segDur.toFixed(3)},` +
          `asetpts=PTS-STARTPTS,aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,` +
          `volume=${(s.volume ?? 0.38).toFixed(3)},` +
          `afade=t=in:st=0:d=${fadeIn.toFixed(3)},afade=t=out:st=${fadeOutSt.toFixed(3)}:d=${fadeOut.toFixed(3)},` +
          `adelay=${delayMs}|${delayMs},apad=whole_dur=${masterDur.toFixed(3)},atrim=0:${masterDur.toFixed(3)}[sfx${idx}]`,
        )
        sfxLabels.push(`[sfx${idx}]`)
      })

      let sfxMixLabel = 'sfx0'
      if (sfxLabels.length > 1) {
        filterParts.push(
          `${sfxLabels.join('')}amix=inputs=${sfxLabels.length}:duration=first:dropout_transition=0:normalize=0[sfxmix]`,
        )
        sfxMixLabel = 'sfxmix'
      }
      filterParts.push(
        `[${finalAudioLabel}][${sfxMixLabel}]amix=inputs=2:duration=first:dropout_transition=0:normalize=0,alimiter=limit=0.95[outasfx]`,
      )
      finalAudioLabel = 'outasfx'
    }

    // 全局音频响度标准化（EBU R128 -16 LUFS，消除不同分镜/配乐音量忽大忽小）
    if (timeline.loudnorm !== false && masterDur > 0.5) {
      filterParts.push(`[${finalAudioLabel}]loudnorm=I=-16:TP=-1.5:LRA=11[aloud]`)
      finalAudioLabel = 'aloud'
    }

    // 全局画面微锐化（在烧录 ASS 字幕前执行，避免把字幕锐化出白边）
    let finalVideoLabel = 'vcat'
    const sharpenVal = Math.max(0, Math.min(1.2, Number(timeline.sharpen) || 0))
    if (sharpenVal > 0.04) {
      filterParts.push(`[${finalVideoLabel}]unsharp=5:5:${sharpenVal.toFixed(2)}:5:5:0.0[vsharp]`)
      finalVideoLabel = 'vsharp'
    }

    // 烧录多预设 ASS 字幕
    if (timeline.burnSubtitles && timeline.subtitles.length > 0) {
      const cues = timeline.subtitles.map((s, idx) => ({
        index: idx + 1,
        startSec: s.startSec,
        endSec: s.endSec,
        speaker: s.speaker,
        track: s.track,
        text: s.text,
      }))
      const assPath = path.join(tempDir, `${uuid()}.ass`)
      tempFilesToClean.push(assPath)
      fs.writeFileSync(
        assPath,
        formatAss(cues, {
          width: canvas.width,
          height: canvas.height,
          title: meta.title,
          preset: timeline.subtitlePreset,
        }),
        'utf-8',
      )
      filterParts.push(`[${finalVideoLabel}]ass='${escapeFilterPath(assPath)}'[vsub]`)
      finalVideoLabel = 'vsub'
    }

    await new Promise<void>((resolve, reject) => {
      let cmd = ffmpeg()
      for (const p of probes) {
        cmd = cmd.input(p.filePath)
      }
      for (const b of validBgms) {
        cmd = cmd.input(toAbsPath(b.audioUrl)).inputOptions(['-stream_loop', '-1'])
      }
      validSfx.forEach((s, idx) => {
        const segDur = Math.max(0.15, (s.timelineEndSec || 0) - (s.timelineStartSec || 0))
        const srcDur = sfxSourceDurs[idx] || 0
        if (srcDur > 0 && segDur > srcDur + 0.25) {
          cmd = cmd.input(toAbsPath(s.audioUrl)).inputOptions(['-stream_loop', '-1'])
        } else {
          cmd = cmd.input(toAbsPath(s.audioUrl))
        }
      })
      cmd
        .complexFilter(filterParts.join(';'))
        .outputOptions([
          '-map', `[${finalVideoLabel}]`,
          '-map', `[${finalAudioLabel}]`,
          '-c:v', 'libx264',
          '-preset', 'medium',
          '-crf', '22',
          '-c:a', 'aac',
          '-ar', '48000',
          '-b:a', '192k',
          '-movflags', '+faststart',
        ])
        .output(outputPath)
        .on('end', () => resolve())
        .on('error', reject)
        .run()
    })
  } finally {
    for (const f of tempFilesToClean) {
      try { if (fs.existsSync(f)) fs.unlinkSync(f) } catch {}
    }
  }

  const duration = await getVideoDuration(outputPath)
  const mergedRelative = `static/merged/${outputFilename}`
  await extractVideoPoster(mergedRelative)

  const ts = now()
  await db.update(schema.videoMerges)
    .set({
      status: 'completed',
      mergedUrl: mergedRelative,
      duration,
      completedAt: ts,
    })
    .where(eq(schema.videoMerges.id, mergeId))

  await db.update(schema.episodes)
    .set({ videoUrl: mergedRelative, duration, updatedAt: ts })
    .where(eq(schema.episodes.id, episodeId))

  logTaskSuccess('TimelineRender', 'episode-render', { mergeId, episodeId, duration, mergedUrl: mergedRelative })
}

/** 等待指定 mergeId 渲染完成（供 video_editor Agent 同步拿成片结果用） */
export async function awaitRenderCompletion(mergeId: number, timeoutMs = 180_000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const [row] = await db.select().from(schema.videoMerges).where(eq(schema.videoMerges.id, mergeId))
    if (!row) throw new Error('渲染任务不存在')
    if (row.status === 'completed') return row
    if (row.status === 'failed') throw new Error(row.errorMsg || '时间线渲染失败')
    await new Promise(r => setTimeout(r, 1000))
  }
  throw new Error('时间线渲染超时')
}
