/**
 * 智能精剪师（video_editor）Agent 工具集
 * 模块级单例 — episodeId / dramaId 通过 RequestContext 按请求注入
 */
import { createTool } from '@mastra/core/tools'
import { z } from 'zod'
import { and, eq } from 'drizzle-orm'
import { db, schema } from '../../db/index.js'
import { now } from '../../utils/response.js'
import { getDramaId, getEpisodeId } from '../context.js'
import { buildSmartEpisodeTimeline } from '../../services/clip-qa-probe.js'
import { generateBgmTrack, inferMoodFromSceneText, listBgmTracks } from '../../services/bgm-library.js'
import { listSfxTracks } from '../../services/sfx-library.js'
import { awaitRenderCompletion, renderEpisodeTimeline } from '../../services/timeline-renderer.js'
import {
  recomputeTimelineMasterClock,
  type EpisodeTimelineSpec,
  type SubtitlePresetId,
} from '../../services/timeline-types.js'

async function upsertEpisodeTimeline(
  episodeId: number,
  dramaId: number,
  timeline: EpisodeTimelineSpec,
  qaReport?: any[],
) {
  const ts = now()
  const [existing] = await db.select().from(schema.episodeTimelines)
    .where(eq(schema.episodeTimelines.episodeId, episodeId))
  if (existing) {
    await db.update(schema.episodeTimelines)
      .set({
        timelineJson: JSON.stringify(timeline),
        ...(qaReport ? { qaReportJson: JSON.stringify(qaReport) } : {}),
        subtitlePreset: timeline.subtitlePreset,
        burnSubtitles: timeline.burnSubtitles,
        enableDucking: timeline.ducking.enabled,
        updatedAt: ts,
      })
      .where(eq(schema.episodeTimelines.id, existing.id))
  } else {
    await db.insert(schema.episodeTimelines).values({
      episodeId,
      dramaId,
      timelineJson: JSON.stringify(timeline),
      qaReportJson: qaReport ? JSON.stringify(qaReport) : null,
      subtitlePreset: timeline.subtitlePreset,
      burnSubtitles: timeline.burnSubtitles,
      enableDucking: timeline.ducking.enabled,
      createdAt: ts,
      updatedAt: ts,
    })
  }
}

const analyzeEpisodeClips = createTool({
  id: 'analyze_episode_clips',
  description: '运行三层审片探针（音频发声窗 + FFmpeg静止/切镜信号 + 可选视觉审片），为当前集所有已生成分镜生成智能初剪时间线与审片报告。',
  inputSchema: z.object({
    subtitle_preset: z.enum(['comic_cinema', 'drama_karaoke', 'clean_minimal']).optional(),
  }),
  execute: async (input, context) => {
    const episodeId = getEpisodeId(context?.requestContext)
    const dramaId = getDramaId(context?.requestContext)
    if (!episodeId || !dramaId) return { error: 'Missing episodeId or dramaId in request context' }

    const { timeline, qaReport } = await buildSmartEpisodeTimeline(episodeId, {
      subtitlePreset: input.subtitle_preset as SubtitlePresetId | undefined,
    })
    await upsertEpisodeTimeline(episodeId, dramaId, timeline, qaReport)

    const bgms = await listBgmTracks()
    const sfxs = await listSfxTracks()
    const sbs = await db.select().from(schema.storyboards)
      .where(eq(schema.storyboards.episodeId, episodeId))
    const sbById = new Map(sbs.map(s => [s.id, s]))

    return {
      episode_id: episodeId,
      raw_duration_sec: timeline.rawDurationSec,
      smart_cut_duration_sec: timeline.totalDurationSec,
      saved_seconds: Number((timeline.rawDurationSec - timeline.totalDurationSec).toFixed(2)),
      subtitle_preset: timeline.subtitlePreset,
      subtitle_count: timeline.subtitles.length,
      clips: timeline.videoClips.map((c, idx) => {
        const sb = sbById.get(c.storyboardId)
        const qr = qaReport[idx]
        const bgmHint = sb?.bgmPrompt || ''
        const sceneCtx = [sb?.title, sb?.location, sb?.atmosphere, sb?.description, sb?.result].filter(Boolean).join(' ')
        return {
          storyboard_id: c.storyboardId,
          shot_number: c.storyboardNumber,
          title: sb?.title || c.title || '',
          location: c.location,
          atmosphere: sb?.atmosphere || '',
          bgm_prompt: bgmHint,
          sound_effect: sb?.soundEffect || '',
          inferred_mood: inferMoodFromSceneText(`${bgmHint} ${bgmHint} ${sceneCtx}`),
          source_duration_sec: c.sourceDurationSec,
          in_sec: c.inSec,
          out_sec: c.outSec,
          speed: c.speed,
          transition_in: c.transitionIn,
          qa_verdict: c.qaVerdict,
          qa_note: c.qaNote,
          // 完整拉片探针时间戳信号（供精剪师做精确气口、删伪切镜与 J/L-Cut 决策）
          vocal_bursts: qr?.vocalBursts || [],
          freeze_windows: qr?.freezeWindows || [],
          internal_scene_cuts: qr?.internalSceneCuts || [],
          orphan_tail_cut_sec: qr?.orphanTailCutSec ?? null,
          asr_source: qr?.asrSource || 'none',
          vlm_visual_score: qr?.vlmVisualScore ?? null,
          vlm_note: qr?.vlmNote ?? null,
          available_takes_count: qr?.availableTakes?.length || 1,
          available_takes: (qr?.availableTakes || []).map(t => ({
            task_id: t.taskId,
            created_at: t.createdAt,
            is_current: t.isCurrent,
          })),
          dialogue_lines: qr?.expectedDialogue?.map(d => d.text) || [],
        }
      }),
      draft_bgm_clips: timeline.bgmClips.map(b => ({
        bgm_id: b.bgmId,
        title: b.title,
        mood: b.mood,
        start_sec: b.timelineStartSec,
        end_sec: b.timelineEndSec,
        volume: b.volume,
      })),
      draft_sfx_clips: (timeline.sfxClips || []).map(s => ({
        sfx_id: s.sfxId,
        title: s.title,
        category: s.category,
        start_sec: s.timelineStartSec,
        end_sec: s.timelineEndSec,
        volume: s.volume,
      })),
      available_bgm_library: bgms.map(b => ({
        id: b.id,
        title: b.title,
        mood: b.mood,
        tags: b.tags,
        bpm: b.bpm,
        duration_sec: b.durationSec,
        source: b.source,
        prompt: b.prompt,
      })),
      available_sfx_library: sfxs.map(s => ({
        id: s.id,
        title: s.title,
        category: s.category,
        tags: s.tags,
        duration_sec: s.durationSec,
        source: s.source,
      })),
    }
  },
})

const switchOrRegenerateTake = createTool({
  id: 'switch_or_regenerate_take',
  description: '当某个分镜被判定为 bad_take（整条废片）且存在其他历史 Take 时，将其切换为指定备选 task_id 的视频素材。',
  inputSchema: z.object({
    storyboard_id: z.number(),
    task_id: z.number(),
  }),
  execute: async (input, context) => {
    const episodeId = getEpisodeId(context?.requestContext)
    if (!episodeId) return { error: 'Missing episodeId in request context' }

    const [task] = await db.select().from(schema.sysTask)
      .where(and(eq(schema.sysTask.id, input.task_id), eq(schema.sysTask.storyboardId, input.storyboard_id)))
    if (!task || !task.localPath) return { error: `未找到分镜 ${input.storyboard_id} 对应的历史 Take #${input.task_id}` }

    await db.update(schema.storyboards)
      .set({ videoUrl: task.localPath, updatedAt: now() })
      .where(eq(schema.storyboards.id, input.storyboard_id))

    return { ok: true, storyboard_id: input.storyboard_id, switched_video_url: task.localPath }
  },
})

const listOrGenerateBgm = createTool({
  id: 'list_or_generate_bgm',
  description: '查看当前曲库全部情绪配乐；若曲库缺少特定氛围配乐，可传入 generate_mood 与 generate_prompt 自动生成新配乐并沉淀入库。',
  inputSchema: z.object({
    generate_mood: z.string().optional(),
    generate_title: z.string().optional(),
    generate_prompt: z.string().optional(),
  }),
  execute: async (input) => {
    let generated: any = null
    if (input.generate_mood || input.generate_prompt) {
      generated = await generateBgmTrack({
        mood: input.generate_mood || 'dark_suspense',
        title: input.generate_title,
        prompt: input.generate_prompt,
      })
    }
    const all = await listBgmTracks()
    return {
      generated: generated ? { id: generated.id, title: generated.title, mood: generated.mood, audio_url: generated.audioUrl } : null,
      library: all.map(b => ({
        id: b.id,
        title: b.title,
        mood: b.mood,
        tags: b.tags,
        bpm: b.bpm,
        duration_sec: b.durationSec,
        source: b.source,
        prompt: b.prompt,
      })),
    }
  },
})

const transitionEnum = z.enum([
  'cut', 'fade_black', 'flash_white', 'blur_in', 'zoom_in',
  'dissolve', 'wipe_left', 'wipe_right', 'slide_left', 'slide_right', 'circle_open',
])

const keyframeSchema = z.object({
  offset: z.number().min(0).max(1),
  scale: z.number().min(1).max(2.4),
  x: z.number().min(-50).max(50).optional(),
  y: z.number().min(-50).max(50).optional(),
  opacity: z.number().min(0).max(1).optional(),
})

const clipEditSchema = z.object({
  storyboard_id: z.number(),
  in_sec: z.number().optional(),
  out_sec: z.number().optional(),
  speed: z.number().optional(),
  volume: z.number().optional(),
  reverse: z.boolean().optional().describe('是否倒放本镜视频与原声'),
  mirror: z.boolean().optional().describe('是否水平镜像翻转（救 AIGC 左右跳轴）'),
  freeze_tail_sec: z.number().optional().describe('片尾定格延长秒数（0~5s，专救压轴钩子收太急）'),
  keyframes: z.array(keyframeSchema).optional().describe('多点自由关键帧变换（offset 0~1, scale 1.0~2.4, x/y -50~50, opacity 0~1）'),
  brightness: z.number().optional().describe('亮度微调 -0.35~0.35'),
  contrast: z.number().optional().describe('对比度 0.6~1.6'),
  saturation: z.number().optional().describe('饱和度 0~2.0'),
  temperature: z.number().optional().describe('色温 3500~9500K（默认 6500）'),
  deflicker: z.boolean().optional().describe('AIGC 帧间去频闪稳光'),
  audio_lead_in_sec: z.number().optional().describe('J-Cut：原声提前进入上一镜的秒数（0~1.5s）'),
  audio_tail_out_sec: z.number().optional().describe('L-Cut：原声延续覆盖下一镜的秒数（0~2.0s，常用于删跳切废画面但保留连续人声）'),
  transition_in: transitionEnum.optional(),
  transition_sec: z.number().optional(),
  video_effect: z.enum(['none', 'shake', 'pulse_zoom', 'slow_push', 'vignette_dark']).optional(),
  effect_intensity: z.number().optional(),
  qa_note: z.string().optional(),
})

const saveEpisodeTimeline = createTool({
  id: 'save_episode_timeline',
  description: '微调并保存当前集的精剪时间线（支持入出点、倍速、视频倒放、水平镜像救跳轴、片尾定格延长、多点关键帧运镜、调色去频闪、J-Cut/L-Cut 声画分离、11种语义转场与双镜xfade叠化、画面微特效、片段重排/拆镜插过渡镜、分段 BGM 与抽空、SFX 卡点、响度标准化与微锐化），自动重算主时间轴和字幕对齐。',
  inputSchema: z.object({
    subtitle_preset: z.enum(['comic_cinema', 'drama_karaoke', 'clean_minimal']).optional(),
    burn_subtitles: z.boolean().optional(),
    enable_ducking: z.boolean().optional(),
    loudnorm: z.boolean().optional(),
    sharpen: z.number().optional(),
    clip_overrides: z.array(clipEditSchema).optional(),
    clip_sequence: z.array(clipEditSchema).optional().describe('可选：按新顺序重组整集视频轨（支持倒叙 Cold Open、调换压轴顺序、或将同一分镜拆成两段并在中间插入过渡/反应镜）'),
    bgm_segments: z.array(z.object({
      bgm_id: z.number(),
      start_sec: z.number(),
      end_sec: z.number(),
      volume: z.number().optional(),
      fade_in_sec: z.number().optional(),
      fade_out_sec: z.number().optional(),
    })).optional(),
    sfx_segments: z.array(z.object({
      sfx_id: z.number(),
      start_sec: z.number(),
      end_sec: z.number().optional(),
      volume: z.number().optional(),
      fade_in_sec: z.number().optional(),
      fade_out_sec: z.number().optional(),
    })).optional(),
  }),
  execute: async (input, context) => {
    const episodeId = getEpisodeId(context?.requestContext)
    const dramaId = getDramaId(context?.requestContext)
    if (!episodeId || !dramaId) return { error: 'Missing episodeId or dramaId in request context' }

    const [saved] = await db.select().from(schema.episodeTimelines)
      .where(eq(schema.episodeTimelines.episodeId, episodeId))
    let spec: EpisodeTimelineSpec
    if (saved) {
      spec = JSON.parse(saved.timelineJson)
    } else {
      const built = await buildSmartEpisodeTimeline(episodeId)
      spec = built.timeline
    }

    if (input.subtitle_preset) spec.subtitlePreset = input.subtitle_preset
    if (typeof input.burn_subtitles === 'boolean') spec.burnSubtitles = input.burn_subtitles
    if (typeof input.enable_ducking === 'boolean') spec.ducking = { ...spec.ducking, enabled: input.enable_ducking }
    if (typeof input.loudnorm === 'boolean') spec.loudnorm = input.loudnorm
    if (typeof input.sharpen === 'number') spec.sharpen = input.sharpen

    const applyClipPatch = (base: EpisodeTimelineSpec['videoClips'][number], ov: z.infer<typeof clipEditSchema>, idx?: number) => ({
      ...base,
      ...(typeof idx === 'number' ? { id: `clip-sb-${base.storyboardId}-${idx}` } : {}),
      ...(typeof ov.in_sec === 'number' ? { inSec: ov.in_sec } : {}),
      ...(typeof ov.out_sec === 'number' ? { outSec: ov.out_sec } : {}),
      ...(typeof ov.speed === 'number' ? { speed: ov.speed } : {}),
      ...(typeof ov.volume === 'number' ? { volume: ov.volume } : {}),
      ...(typeof ov.reverse === 'boolean' ? { reverse: ov.reverse } : {}),
      ...(typeof ov.mirror === 'boolean' ? { mirror: ov.mirror } : {}),
      ...(typeof ov.freeze_tail_sec === 'number' ? { freezeTailSec: ov.freeze_tail_sec } : {}),
      ...(Array.isArray(ov.keyframes) ? { keyframes: ov.keyframes.map(k => ({ offset: k.offset, scale: k.scale, x: k.x ?? 0, y: k.y ?? 0, opacity: k.opacity ?? 1 })) } : {}),
      ...(typeof ov.brightness === 'number' ? { brightness: ov.brightness } : {}),
      ...(typeof ov.contrast === 'number' ? { contrast: ov.contrast } : {}),
      ...(typeof ov.saturation === 'number' ? { saturation: ov.saturation } : {}),
      ...(typeof ov.temperature === 'number' ? { temperature: ov.temperature } : {}),
      ...(typeof ov.deflicker === 'boolean' ? { deflicker: ov.deflicker } : {}),
      ...(typeof ov.audio_lead_in_sec === 'number' ? { audioLeadInSec: ov.audio_lead_in_sec } : {}),
      ...(typeof ov.audio_tail_out_sec === 'number' ? { audioTailOutSec: ov.audio_tail_out_sec } : {}),
      ...(ov.transition_in
        ? {
            transitionIn: ov.transition_in,
            transitionSec: ov.transition_in === 'cut' ? 0 : (typeof ov.transition_sec === 'number' ? ov.transition_sec : 0.28),
          }
        : typeof ov.transition_sec === 'number'
          ? { transitionSec: ov.transition_sec }
          : {}),
      ...(ov.video_effect ? { videoEffect: ov.video_effect } : {}),
      ...(typeof ov.effect_intensity === 'number' ? { effectIntensity: ov.effect_intensity } : {}),
      ...(ov.qa_note ? { qaNote: ov.qa_note } : {}),
    })

    if (input.clip_sequence?.length) {
      const baseBySb = new Map<number, EpisodeTimelineSpec['videoClips'][number]>()
      for (const clip of spec.videoClips) {
        if (!baseBySb.has(clip.storyboardId)) baseBySb.set(clip.storyboardId, clip)
      }
      const rebuilt = input.clip_sequence
        .map((item, idx) => {
          const base = baseBySb.get(item.storyboard_id)
          if (!base) return null
          return applyClipPatch(base, item, idx)
        })
        .filter(Boolean) as EpisodeTimelineSpec['videoClips']
      if (rebuilt.length > 0) {
        spec.videoClips = rebuilt
      }
    } else if (input.clip_overrides?.length) {
      const overrideMap = new Map(input.clip_overrides.map(o => [o.storyboard_id, o]))
      spec.videoClips = spec.videoClips.map(clip => {
        const ov = overrideMap.get(clip.storyboardId)
        return ov ? applyClipPatch(clip, ov) : clip
      })
    }

    if (input.bgm_segments?.length) {
      const allBgm = await listBgmTracks()
      const bgmById = new Map(allBgm.map(b => [b.id, b]))
      spec.bgmClips = input.bgm_segments
        .map((seg, idx) => {
          const track = bgmById.get(seg.bgm_id)
          if (!track) return null
          return {
            id: `bgm-${idx + 1}`,
            bgmId: track.id,
            title: track.title,
            mood: track.mood,
            audioUrl: track.audioUrl,
            timelineStartSec: seg.start_sec,
            timelineEndSec: seg.end_sec,
            sourceOffsetSec: 0,
            volume: seg.volume ?? 0.30,
            fadeInSec: seg.fade_in_sec ?? 1.2,
            fadeOutSec: seg.fade_out_sec ?? 1.6,
          }
        })
        .filter(Boolean) as any[]
    }

    if (input.sfx_segments) {
      const allSfx = await listSfxTracks()
      const sfxById = new Map(allSfx.map(s => [s.id, s]))
      spec.sfxClips = input.sfx_segments
        .map((seg, idx) => {
          const track = sfxById.get(seg.sfx_id)
          if (!track) return null
          const dur = Math.max(0.35, Number(track.durationSec) || 2.0)
          return {
            id: `sfx-${idx + 1}`,
            sfxId: track.id,
            title: track.title,
            category: track.category,
            audioUrl: track.audioUrl,
            timelineStartSec: seg.start_sec,
            timelineEndSec: seg.end_sec ?? (seg.start_sec + dur),
            sourceOffsetSec: 0,
            volume: seg.volume ?? 0.38,
            fadeInSec: seg.fade_in_sec ?? 0.04,
            fadeOutSec: seg.fade_out_sec ?? 0.22,
          }
        })
        .filter(Boolean) as any[]
    }

    const normalized = recomputeTimelineMasterClock(spec)
    await upsertEpisodeTimeline(episodeId, dramaId, normalized)

    return {
      ok: true,
      raw_duration_sec: normalized.rawDurationSec,
      total_duration_sec: normalized.totalDurationSec,
      saved_seconds: Number((normalized.rawDurationSec - normalized.totalDurationSec).toFixed(2)),
      subtitle_count: normalized.subtitles.length,
      bgm_count: normalized.bgmClips.length,
      sfx_count: normalized.sfxClips?.length || 0,
      subtitle_preset: normalized.subtitlePreset,
    }
  },
})

const renderEpisodeTimelineTool = createTool({
  id: 'render_episode_timeline',
  description: '使用 FFmpeg NLE 引擎将已保存的精剪时间线（含掐头去尾、变速、转场、烧录字幕与人声闪避配乐）渲染输出为最终成片 MP4，并等待渲染完成。',
  inputSchema: z.object({}),
  execute: async (_input, context) => {
    const episodeId = getEpisodeId(context?.requestContext)
    const dramaId = getDramaId(context?.requestContext)
    if (!episodeId || !dramaId) return { error: 'Missing episodeId or dramaId in request context' }

    const [saved] = await db.select().from(schema.episodeTimelines)
      .where(eq(schema.episodeTimelines.episodeId, episodeId))
    const timeline: EpisodeTimelineSpec | undefined = saved ? JSON.parse(saved.timelineJson) : undefined

    const mergeId = await renderEpisodeTimeline(episodeId, dramaId, timeline)
    const done = await awaitRenderCompletion(mergeId, 180_000)

    return {
      ok: true,
      merge_id: done.id,
      merged_url: done.mergedUrl,
      final_duration_sec: done.duration,
      raw_duration_sec: timeline?.rawDurationSec ?? done.duration,
    }
  },
})

export const editorTools = {
  analyzeEpisodeClips,
  switchOrRegenerateTake,
  listOrGenerateBgm,
  saveEpisodeTimeline,
  renderEpisodeTimeline: renderEpisodeTimelineTool,
}
