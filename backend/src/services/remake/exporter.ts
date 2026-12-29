/**
 * 复刻工作室 · 混合音轨合成导出 + 独立分段视频 + 完整资产包 ZIP 导出
 *
 * 核心混合音轨拼接逻辑：
 * - 对每一段已采纳的 Take：
 *   - 若 `audioTrackChoice === 'native'`（正脸开口说话且原生语音听审通过）：
 *     保留模型原生英文对嘴人声 + 底层按 bgmDuckDb 侧链混入原片去人声 BGM（若项目存在 bgmAudioPath）；
 *   - 若 `audioTrackChoice === 'external_dub'`（OS/画外音/动作段，或语音听审降级回退段）：
 *     精确裁取本集外部清晰译制音轨（dubbedAudioPath / dryVocalPath + bgmAudioPath）精准铺回；
 * - 每段同时输出带最终混合音轨的独立 `segXX_clip.mp4`，支持单段试听、下载与单独重抽后 1 秒重合成；
 * - 整集导出完成后自动提取成片最后一帧回写 `remake_episodes.last_frame_path`，无缝接力下一集连贯性！
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { asc, eq } from 'drizzle-orm'
import { db, schema } from '../../db/index.js'
import { DATA_ROOT, STORAGE_ROOT } from '../../utils/paths.js'
import { now } from '../../utils/response.js'
import {
  extractSegmentKeyframe,
  extractSourceAudio,
  runFfmpegArgs,
} from '../replace/ffmpeg-ops.js'
import { formatRemakePromptsMarkdown } from './prompt-builder.js'
import { resolveEpisodePropStateNotes } from './series-bible.js'
import {
  parseJsonSafe,
  parseRemakeSettings,
  type CompiledRemakeSlotInput,
  type RemakeAudioQaReport,
  type RemakeCompiledInputsPayload,
  type RemakeContinuityLedger,
  type RemakeDialogueLine,
  type RemakeDirectorMemory,
  type RemakeEpisodeContinuityLink,
  type RemakeLookAsset,
  type RemakeVisualQaReport,
} from './types.js'

function toAbsPath(rel: string): string {
  return path.isAbsolute(rel) ? rel : path.join(DATA_ROOT, rel.replace(/^\/+/, ''))
}

function toRelPath(abs: string): string {
  return path.relative(DATA_ROOT, abs).replace(/\\/g, '/')
}

function fmtSrtTs(sec: number): string {
  const safe = Math.max(0, Number(sec) || 0)
  const ms = Math.round(safe * 1000)
  const h = Math.floor(ms / 3_600_000)
  const m = Math.floor((ms % 3_600_000) / 60_000)
  const s = Math.floor((ms % 60_000) / 1000)
  const rem = ms % 1000
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(rem).padStart(3, '0')}`
}

function escapeSrtFilterPath(absPath: string): string {
  return absPath.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'")
}

/**
 * 为单段构建独立带混合音轨的 clip.mp4（既用于整集无损拼接，也作为独立分段成品供下载）
 */
async function buildStandaloneSegmentClip(opts: {
  normVideoAbs: string
  startSec: number
  durationSec: number
  audioChoice: 'native' | 'external_dub'
  episodeDubAudioAbs: string | null
  episodeBgmAudioAbs: string | null
  bgmDuckDb: number
  outClipAbs: string
}): Promise<void> {
  const tmpDir = path.dirname(opts.outClipAbs)
  await fsp.mkdir(tmpDir, { recursive: true })
  const stem = path.basename(opts.outClipAbs, '.mp4')
  const audioOutWav = path.join(tmpDir, `${stem}_mix.wav`)

  const nativeWav = path.join(tmpDir, `${stem}_native.wav`)
  const needNative = opts.audioChoice === 'native' || !opts.episodeDubAudioAbs || !fs.existsSync(opts.episodeDubAudioAbs)
  const hasNative = needNative
    ? await extractSourceAudio(opts.normVideoAbs, nativeWav).catch(() => false)
    : false

  try {
    if (opts.audioChoice === 'native' && hasNative) {
      if (opts.episodeBgmAudioAbs && fs.existsSync(opts.episodeBgmAudioAbs)) {
        const bgmGain = Math.pow(10, opts.bgmDuckDb / 20).toFixed(4)
        await runFfmpegArgs([
          '-y', '-hide_banner',
          '-i', nativeWav,
          '-ss', Math.max(0, opts.startSec).toFixed(3),
          '-t', Math.max(0.2, opts.durationSec).toFixed(3),
          '-i', opts.episodeBgmAudioAbs,
          '-filter_complex',
          `[0:a]aresample=48000,aformat=channel_layouts=stereo,apad=whole_dur=${opts.durationSec.toFixed(3)}[v];`
          + `[1:a]aresample=48000,aformat=channel_layouts=stereo,volume=${bgmGain},apad=whole_dur=${opts.durationSec.toFixed(3)}[b];`
          + `[b][v]sidechaincompress=threshold=0.03:ratio=4:attack=15:release=180[bduck];`
          + `[v][bduck]amix=inputs=2:duration=first:normalize=0,alimiter=limit=0.95[out]`,
          '-map', '[out]', '-t', opts.durationSec.toFixed(3),
          '-c:a', 'pcm_s16le', '-ar', '48000', '-ac', '2',
          audioOutWav,
        ])
      } else {
        await runFfmpegArgs([
          '-y', '-hide_banner',
          '-i', nativeWav,
          '-af', `aresample=48000,aformat=channel_layouts=stereo,apad=whole_dur=${opts.durationSec.toFixed(3)}`,
          '-t', opts.durationSec.toFixed(3),
          '-c:a', 'pcm_s16le', '-ar', '48000', '-ac', '2',
          audioOutWav,
        ])
      }
    } else if (opts.episodeDubAudioAbs && fs.existsSync(opts.episodeDubAudioAbs)) {
      await runFfmpegArgs([
        '-y', '-hide_banner',
        '-ss', Math.max(0, opts.startSec).toFixed(3),
        '-t', Math.max(0.2, opts.durationSec).toFixed(3),
        '-i', opts.episodeDubAudioAbs,
        '-af', `aresample=48000,aformat=channel_layouts=stereo,apad=whole_dur=${opts.durationSec.toFixed(3)}`,
        '-t', opts.durationSec.toFixed(3),
        '-c:a', 'pcm_s16le', '-ar', '48000', '-ac', '2',
        audioOutWav,
      ])
    } else if (hasNative) {
      await runFfmpegArgs([
        '-y', '-hide_banner',
        '-i', nativeWav,
        '-af', `aresample=48000,aformat=channel_layouts=stereo,apad=whole_dur=${opts.durationSec.toFixed(3)}`,
        '-t', opts.durationSec.toFixed(3),
        '-c:a', 'pcm_s16le', '-ar', '48000', '-ac', '2',
        audioOutWav,
      ])
    } else {
      // 无外部音轨且无原生音轨时补足标准静音轨保证拼接不断流
      await runFfmpegArgs([
        '-y', '-hide_banner',
        '-f', 'lavfi', '-i', `anullsrc=r=48000:cl=stereo`,
        '-t', Math.max(0.2, opts.durationSec).toFixed(3),
        '-c:a', 'pcm_s16le',
        audioOutWav,
      ])
    }

    await runFfmpegArgs([
      '-y', '-hide_banner',
      '-i', opts.normVideoAbs,
      '-i', audioOutWav,
      '-map', '0:v:0', '-map', '1:a:0',
      '-c:v', 'copy',
      '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2',
      '-shortest', '-movflags', '+faststart',
      opts.outClipAbs,
    ])
  } finally {
    await fsp.unlink(nativeWav).catch(() => {})
    await fsp.unlink(audioOutWav).catch(() => {})
  }
}

export async function exportRemakeEpisode(
  projectId: number,
  episodeId: number,
  opts: { burnSubtitles?: boolean } = {},
): Promise<{
  exportPath: string
  exportSrtPath: string
  promptsMdPath: string
  manifestPath: string
  segmentClips: Array<{ segmentIndex: number; clipPath: string; audioTrackChoice: string }>
}> {
  const [project] = await db.select().from(schema.remakeProjects).where(eq(schema.remakeProjects.id, projectId))
  const [episode] = await db.select().from(schema.remakeEpisodes).where(eq(schema.remakeEpisodes.id, episodeId))
  if (!project || !episode || episode.projectId !== projectId) throw new Error('剧集不存在')

  const settings = parseRemakeSettings(project.settingsJson)
  const burnSubs = opts.burnSubtitles ?? settings.burnSubtitles

  const segs = await db.select().from(schema.remakeSegments)
    .where(eq(schema.remakeSegments.episodeId, episodeId))
    .orderBy(asc(schema.remakeSegments.segmentIndex))
  if (!segs.length) throw new Error('本集尚无分段，请先执行多模态拉片')

  const takes = await db.select().from(schema.remakeTakes)
    .where(eq(schema.remakeTakes.episodeId, episodeId))
  const takeMap = new Map(takes.map(t => [t.id, t]))

  const exportDir = path.join(STORAGE_ROOT, 'remake', String(projectId), `ep_${episodeId}`, 'export')
  const clipsDir = path.join(exportDir, 'segments')
  await fsp.mkdir(clipsDir, { recursive: true })

  const dubAbs = episode.dubbedAudioPath && fs.existsSync(toAbsPath(episode.dubbedAudioPath))
    ? toAbsPath(episode.dubbedAudioPath)
    : null
  const bgmAbs = episode.bgmAudioPath && fs.existsSync(toAbsPath(episode.bgmAudioPath))
    ? toAbsPath(episode.bgmAudioPath)
    : null

  const segmentClips: Array<{ segmentIndex: number; clipPath: string; audioTrackChoice: string }> = []
  const concatLines: string[] = []
  const srtEntries: Array<{ startSec: number; endSec: number; text: string }> = []
  const manifestSegments: any[] = []

  for (const seg of segs) {
    const adopted = seg.adoptedTakeId ? takeMap.get(seg.adoptedTakeId) : null
    const videoRel = adopted?.normVideoPath || adopted?.rawVideoPath
    if (!adopted || !videoRel || !fs.existsSync(toAbsPath(videoRel))) {
      throw new Error(`第 ${seg.segmentIndex} 段尚未有已采纳的完成版本，请先渲染并采纳所有分段`)
    }

    const audioChoice: 'native' | 'external_dub' =
      project.audioStrategy === 'native_all'
        ? 'native'
        : (adopted.audioTrackChoice === 'native' || !dubAbs ? 'native' : 'external_dub')
    const pad = String(seg.segmentIndex).padStart(2, '0')
    const clipAbs = path.join(clipsDir, `seg${pad}_clip.mp4`)

    // 若该段 Take 本身是用「英文有声底片 / 保留原片BGM+音效」有声参考视频编辑生成的，模型原生音轨已内含原片 BGM，
    // 导出时不再二次叠加外部 episodeBgmAudioAbs（防止双层 BGM 重影）；静音编辑(-an)或纯分镜模式则照常铺底外部 BGM
    const takeHasEmbeddedSourceBgm =
      adopted.referenceModeActual === 'edit'
      && Boolean(adopted.refVideoPath && /_(?:with_audio|dubbed)\.mp4$/i.test(adopted.refVideoPath))

    await buildStandaloneSegmentClip({
      normVideoAbs: toAbsPath(videoRel),
      startSec: seg.startSec,
      durationSec: seg.durationSec,
      audioChoice,
      episodeDubAudioAbs: dubAbs,
      episodeBgmAudioAbs: takeHasEmbeddedSourceBgm ? null : bgmAbs,
      bgmDuckDb: settings.bgmDuckDb,
      outClipAbs: clipAbs,
    })

    const clipRel = toRelPath(clipAbs)
    segmentClips.push({ segmentIndex: seg.segmentIndex, clipPath: clipRel, audioTrackChoice: audioChoice })
    concatLines.push(`file '${clipAbs.replace(/'/g, "'\\''")}'`)

    const dlgs = parseJsonSafe<RemakeDialogueLine[]>(seg.dialogueLinesJson, [])
    for (const d of dlgs) {
      const txt = (audioChoice === 'native' && d.mode === 'spoken' && d.visibility !== 'offscreen')
        ? (d.isochronicText || d.targetText)
        : (d.targetText || d.isochronicText)
      if (txt?.trim()) {
        srtEntries.push({ startSec: d.startSec, endSec: d.endSec, text: txt.trim() })
      }
    }

    const vqa = parseJsonSafe<RemakeVisualQaReport | null>(adopted.visualQaJson, null)
    const aqa = parseJsonSafe<RemakeAudioQaReport | null>(adopted.audioQaJson, null)
    const compiledMeta = parseJsonSafe<RemakeCompiledInputsPayload | null>(seg.compiledInputsJson, null)
    manifestSegments.push({
      segmentIndex: seg.segmentIndex,
      startSec: seg.startSec,
      endSec: seg.endSec,
      durationSec: seg.durationSec,
      audioMode: seg.audioMode,
      audioTrackChoice: audioChoice,
      videoModelRequested: adopted.videoModelRequested,
      videoModelActual: adopted.videoModelActual,
      referenceModeActual: adopted.referenceModeActual,
      fallbackReason: adopted.fallbackReason || '',
      visualQa: vqa,
      audioQa: aqa,
      clipPath: clipRel,
      compiledPrompt: seg.compiledPrompt || '',
      promptOverride: seg.promptOverride || null,
      compiledInputs: compiledMeta?.inputs || [],
    })
  }

  // 写 SRT
  srtEntries.sort((a, b) => a.startSec - b.startSec)
  const srtAbs = path.join(exportDir, `ep${String(episode.episodeNo).padStart(2, '0')}_remake.srt`)
  const srtBody = srtEntries
    .map((e, i) => `${i + 1}\n${fmtSrtTs(e.startSec)} --> ${fmtSrtTs(Math.max(e.startSec + 0.15, e.endSec))}\n${e.text}\n`)
    .join('\n')
  await fsp.writeFile(srtAbs, srtBody, 'utf-8')

  // 无损拼接各段混合音轨视频
  const concatListAbs = path.join(exportDir, '_concat.txt')
  await fsp.writeFile(concatListAbs, concatLines.join('\n') + '\n', 'utf-8')
  const mergedNoSubAbs = path.join(exportDir, '_merged_tmp.mp4')
  await runFfmpegArgs([
    '-y', '-hide_banner',
    '-f', 'concat', '-safe', '0', '-i', concatListAbs,
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2',
    '-movflags', '+faststart',
    mergedNoSubAbs,
  ])

  const finalMp4Abs = path.join(exportDir, `ep${String(episode.episodeNo).padStart(2, '0')}_remake_${Date.now()}.mp4`)
  if (srtEntries.length && burnSubs) {
    await runFfmpegArgs([
      '-y', '-hide_banner',
      '-i', mergedNoSubAbs,
      '-vf', `subtitles='${escapeSrtFilterPath(srtAbs)}':force_style='FontName=Arial,FontSize=16,PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000,BorderStyle=1,Outline=1.5,MarginV=36'`,
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p',
      '-c:a', 'copy', '-movflags', '+faststart',
      finalMp4Abs,
    ])
  } else if (srtEntries.length) {
    await runFfmpegArgs([
      '-y', '-hide_banner',
      '-i', mergedNoSubAbs,
      '-i', srtAbs,
      '-map', '0:v:0', '-map', '0:a:0', '-map', '1:0',
      '-c:v', 'copy', '-c:a', 'copy', '-c:s', 'mov_text',
      '-metadata:s:s:0', 'language=eng',
      '-movflags', '+faststart',
      finalMp4Abs,
    ])
  } else {
    await fsp.rename(mergedNoSubAbs, finalMp4Abs)
  }
  await fsp.unlink(mergedNoSubAbs).catch(() => {})
  await fsp.unlink(concatListAbs).catch(() => {})

  // 提取成品最后一帧写入 lastFramePath 供下一集无缝视觉连贯接力
  const renderedLastFrameAbs = path.join(exportDir, `ep${String(episode.episodeNo).padStart(2, '0')}_rendered_last_frame.jpg`)
  await extractSegmentKeyframe(finalMp4Abs, renderedLastFrameAbs, Math.max(0.1, (episode.durationSec || 5) - 0.15)).catch(() => {})

  // 生成 prompts.md 与 manifest.json
  const chars = await db.select().from(schema.remakeCharacters).where(eq(schema.remakeCharacters.projectId, projectId))
  const scenes = await db.select().from(schema.remakeScenes).where(eq(schema.remakeScenes.projectId, projectId))
  const props = await db.select().from(schema.remakeProps).where(eq(schema.remakeProps.projectId, projectId))

  const continuityLink = parseJsonSafe<RemakeEpisodeContinuityLink | null>(episode.continuityLinkJson, null)
  const projectMemory = parseJsonSafe<RemakeDirectorMemory | null>(project.directorMemoryJson, null)
  const epLedger = parseJsonSafe<RemakeContinuityLedger | null>(episode.continuityLedgerJson, null)
  const promptsMd = formatRemakePromptsMarkdown({
    projectTitle: project.title,
    episodeNo: episode.episodeNo,
    episodeTitle: episode.title,
    targetLanguage: project.targetLanguage,
    videoModel: project.videoModel,
    directorModel: episode.directorModelUsed || project.directorModel || '',
    episodeGenreAndTone: episode.episodeGenreAndTone || '',
    continuityLink,
    characters: chars.map(c => ({
      charKey: c.charKey,
      name: c.name,
      looks: parseJsonSafe<RemakeLookAsset[]>(c.lookSheetsJson, []),
      voiceSamplePath: c.voiceSamplePath,
      firstEpisodeNo: c.firstEpisodeNo,
    })),
    scenes: scenes.map(s => ({
      sceneKey: s.sceneKey, name: s.name, masterImagePath: s.masterImagePath, firstEpisodeNo: s.firstEpisodeNo,
    })),
    props: props.map(p => ({
      propKey: p.propKey,
      name: p.name,
      category: p.category,
      stateNotes: resolveEpisodePropStateNotes({
        propKey: p.propKey,
        propName: p.name,
        fallbackNotes: p.stateNotes,
        episodeNo: episode.episodeNo,
        directorMemory: projectMemory,
        continuityLedger: epLedger,
      }),
      masterImagePath: p.masterImagePath,
      firstEpisodeNo: p.firstEpisodeNo,
    })),
    segments: manifestSegments.map(ms => ({
      segmentIndex: ms.segmentIndex,
      startSec: ms.startSec,
      endSec: ms.endSec,
      durationSec: ms.durationSec,
      audioMode: ms.audioMode,
      compiledPrompt: ms.compiledPrompt,
      promptOverride: ms.promptOverride,
      adoptedModel: ms.videoModelActual,
      fallbackReason: ms.fallbackReason,
      visualQaScore: ms.visualQa?.score ?? null,
      audioQaScore: ms.audioQa?.wordOverlapScore ?? null,
      inputs: (ms.compiledInputs || []) as CompiledRemakeSlotInput[],
    })),
  })
  const promptsMdAbs = path.join(exportDir, `ep${String(episode.episodeNo).padStart(2, '0')}_prompts.md`)
  await fsp.writeFile(promptsMdAbs, promptsMd, 'utf-8')

  const manifestObj = {
    studio: 'Tuotu Remake Studio (Video Edit)',
    projectId,
    projectTitle: project.title,
    episodeId,
    episodeNo: episode.episodeNo,
    episodeTitle: episode.title,
    durationSec: episode.durationSec,
    audioStrategy: project.audioStrategy,
    exportPath: toRelPath(finalMp4Abs),
    exportSrtPath: toRelPath(srtAbs),
    segments: manifestSegments,
    exportedAt: now(),
  }
  const manifestAbs = path.join(exportDir, `ep${String(episode.episodeNo).padStart(2, '0')}_manifest.json`)
  await fsp.writeFile(manifestAbs, JSON.stringify(manifestObj, null, 2), 'utf-8')

  const exportRel = toRelPath(finalMp4Abs)
  const srtRel = toRelPath(srtAbs)
  await db.update(schema.remakeEpisodes)
    .set({
      exportPath: exportRel,
      exportSrtPath: srtRel,
      lastFramePath: fs.existsSync(renderedLastFrameAbs) ? toRelPath(renderedLastFrameAbs) : episode.lastFramePath,
      status: 'exported',
      updatedAt: now(),
    })
    .where(eq(schema.remakeEpisodes.id, episodeId))

  return {
    exportPath: exportRel,
    exportSrtPath: srtRel,
    promptsMdPath: toRelPath(promptsMdAbs),
    manifestPath: toRelPath(manifestAbs),
    segmentClips,
  }
}
