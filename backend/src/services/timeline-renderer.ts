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
import { recomputeTimelineMasterClock, type EpisodeTimelineSpec } from './timeline-types.js'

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
    let masterDur = 0

    for (let i = 0; i < N; i++) {
      const clip = timeline.videoClips[i]
      const p = probes[i]
      const inSec = Math.max(0, Math.min(clip.inSec, Math.max(0, p.durationSec - 0.3)))
      const outSec = Math.max(inSec + 0.3, Math.min(clip.outSec || p.durationSec, p.durationSec))
      const speed = Math.max(0.5, Math.min(2.0, clip.speed || 1.0))
      const effDur = (outSec - inSec) / speed
      masterDur += effDur

      // 视频轨：裁切 + 变速 + 统一画布 + 场次淡黑过渡
      const vSteps = [
        `[${i}:v]trim=start=${inSec.toFixed(3)}:end=${outSec.toFixed(3)}`,
        `setpts=(PTS-STARTPTS)/${speed.toFixed(4)}`,
        `scale=${canvas.width}:${canvas.height}:force_original_aspect_ratio=decrease`,
        `pad=${canvas.width}:${canvas.height}:(ow-iw)/2:(oh-ih)/2:black`,
        'setsar=1',
        `fps=${timeline.fps || 30}`,
        'format=yuv420p',
      ]
      if (clip.transitionIn === 'fade_black' && clip.transitionSec > 0.05) {
        const d = Math.min(0.5, clip.transitionSec, effDur / 3).toFixed(3)
        vSteps.push(`fade=t=in:st=0:d=${d}`)
      }
      // 最后一个镜头结尾加 0.35s 柔和淡出
      if (i === N - 1 && effDur > 1.2) {
        vSteps.push(`fade=t=out:st=${(effDur - 0.35).toFixed(3)}:d=0.35`)
      }
      filterParts.push(`${vSteps.join(',')}[v${i}]`)

      // 音频轨：裁切 + 变速 + 音量 + 防切点咔哒声微淡入淡出
      if (p.hasAudio && clip.volume > 0) {
        const fadeIn = Math.min(0.05, effDur / 4).toFixed(3)
        const fadeOut = Math.min(0.07, effDur / 4).toFixed(3)
        const fadeOutSt = Math.max(0, effDur - Number(fadeOut)).toFixed(3)
        filterParts.push(
          `[${i}:a]atrim=start=${inSec.toFixed(3)}:end=${outSec.toFixed(3)},asetpts=PTS-STARTPTS,` +
          `atempo=${speed.toFixed(4)},volume=${clip.volume.toFixed(3)},` +
          `aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,` +
          `afade=t=in:st=0:d=${fadeIn},afade=t=out:st=${fadeOutSt}:d=${fadeOut}[a${i}]`,
        )
      } else {
        filterParts.push(
          `anullsrc=channel_layout=stereo:sample_rate=48000,atrim=0:${effDur.toFixed(3)},asetpts=PTS-STARTPTS[a${i}]`,
        )
      }

      concatInputs.push(`[v${i}][a${i}]`)
    }

    filterParts.push(`${concatInputs.join('')}concat=n=${N}:v=1:a=1[vcat][adialog]`)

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

    // 烧录多预设 ASS 字幕
    let finalVideoLabel = 'vcat'
    if (timeline.burnSubtitles && timeline.subtitles.length > 0) {
      const cues = timeline.subtitles.map((s, idx) => ({
        index: idx + 1,
        startSec: s.startSec,
        endSec: s.endSec,
        speaker: s.speaker,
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
      filterParts.push(`[vcat]ass='${escapeFilterPath(assPath)}'[vsub]`)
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
