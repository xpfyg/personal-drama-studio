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
          available_takes_count: qaReport[idx]?.availableTakes?.length || 1,
          dialogue_lines: qaReport[idx]?.expectedDialogue?.map(d => d.text) || [],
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

const saveEpisodeTimeline = createTool({
  id: 'save_episode_timeline',
  description: '微调并保存当前集的精剪时间线（可覆盖各镜头的入出点 in_sec/out_sec、倍速 speed、转场 transition_in、审片说明 qa_note、字幕样式与分段 BGM 轨），自动重算主时间轴和字幕对齐。',
  inputSchema: z.object({
    subtitle_preset: z.enum(['comic_cinema', 'drama_karaoke', 'clean_minimal']).optional(),
    burn_subtitles: z.boolean().optional(),
    enable_ducking: z.boolean().optional(),
    clip_overrides: z.array(z.object({
      storyboard_id: z.number(),
      in_sec: z.number().optional(),
      out_sec: z.number().optional(),
      speed: z.number().optional(),
      transition_in: z.enum(['cut', 'fade_black']).optional(),
      qa_note: z.string().optional(),
    })).optional(),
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

    if (input.clip_overrides?.length) {
      const overrideMap = new Map(input.clip_overrides.map(o => [o.storyboard_id, o]))
      spec.videoClips = spec.videoClips.map(clip => {
        const ov = overrideMap.get(clip.storyboardId)
        if (!ov) return clip
        return {
          ...clip,
          ...(typeof ov.in_sec === 'number' ? { inSec: ov.in_sec } : {}),
          ...(typeof ov.out_sec === 'number' ? { outSec: ov.out_sec } : {}),
          ...(typeof ov.speed === 'number' ? { speed: ov.speed } : {}),
          ...(ov.transition_in ? { transitionIn: ov.transition_in, transitionSec: ov.transition_in === 'fade_black' ? 0.25 : 0 } : {}),
          ...(ov.qa_note ? { qaNote: ov.qa_note } : {}),
        }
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
