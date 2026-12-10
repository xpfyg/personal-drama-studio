/**
 * 剧集精剪时间线与配乐库 REST API（/api/v1/timeline）
 * 供前端 Vue 3 多轨时间线工作台与外部 Agent 直接调用
 */
import { Hono } from 'hono'
import { eq } from 'drizzle-orm'
import { db, schema } from '../db/index.js'
import { success, badRequest, notFound, now } from '../utils/response.js'
import { buildSmartEpisodeTimeline } from '../services/clip-qa-probe.js'
import {
  deleteBgmTrack,
  generateBgmTrack,
  importLocalBgmFile,
  listBgmTracks,
  syncCuratedShortDramaBgms,
  updateBgmTrack,
  uploadBgmTrack,
} from '../services/bgm-library.js'
import {
  deleteSfxTrack,
  importLocalSfxFile,
  listSfxTracks,
  syncCuratedShortDramaSfx,
  updateSfxTrack,
  uploadSfxTrack,
} from '../services/sfx-library.js'
import { VolcengineModelNotOpenError } from '../services/volcengine-ark-audio.js'
import { renderEpisodeTimeline } from '../services/timeline-renderer.js'
import { recomputeTimelineMasterClock, type EpisodeTimelineSpec, type SubtitlePresetId } from '../services/timeline-types.js'
import { AudioUploadError } from '../utils/audio-upload.js'

const app = new Hono()

async function saveTimelineRow(
  episodeId: number,
  dramaId: number,
  timeline: EpisodeTimelineSpec,
  qaReport?: any[] | null,
) {
  const ts = now()
  const [existing] = await db.select().from(schema.episodeTimelines)
    .where(eq(schema.episodeTimelines.episodeId, episodeId))
  if (existing) {
    await db.update(schema.episodeTimelines)
      .set({
        timelineJson: JSON.stringify(timeline),
        ...(qaReport !== undefined ? { qaReportJson: qaReport ? JSON.stringify(qaReport) : null } : {}),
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

// GET /episodes/:id — 获取当前集已保存的精剪时间线（若尚未生成则返回 null + 可用曲库）
app.get('/episodes/:id', async (c) => {
  const episodeId = Number(c.req.param('id'))
  if (!Number.isSafeInteger(episodeId) || episodeId <= 0) return badRequest(c, '剧集编号无效')

  const [ep] = await db.select().from(schema.episodes).where(eq(schema.episodes.id, episodeId))
  if (!ep) return notFound(c, '剧集不存在')

  const [saved] = await db.select().from(schema.episodeTimelines)
    .where(eq(schema.episodeTimelines.episodeId, episodeId))
  const [bgmTracks, sfxTracks] = await Promise.all([listBgmTracks(), listSfxTracks()])

  return success(c, {
    timeline: saved ? JSON.parse(saved.timelineJson) : null,
    qa_report: saved?.qaReportJson ? JSON.parse(saved.qaReportJson) : [],
    bgm_tracks: bgmTracks,
    sfx_tracks: sfxTracks,
  })
})

// POST /episodes/:id/analyze — 运行三层探针分析并生成/覆盖保存智能精剪时间线
app.post('/episodes/:id/analyze', async (c) => {
  const episodeId = Number(c.req.param('id'))
  if (!Number.isSafeInteger(episodeId) || episodeId <= 0) return badRequest(c, '剧集编号无效')

  const [ep] = await db.select().from(schema.episodes).where(eq(schema.episodes.id, episodeId))
  if (!ep) return notFound(c, '剧集不存在')

  const body = await c.req.json().catch(() => ({}))
  const preset = body?.subtitle_preset as SubtitlePresetId | undefined

  try {
    const { timeline, qaReport } = await buildSmartEpisodeTimeline(episodeId, {
      subtitlePreset: preset,
      enableCloudProbe: body?.enable_cloud_probe !== false,
    })
    await saveTimelineRow(episodeId, ep.dramaId, timeline, qaReport)
    const [bgmTracks, sfxTracks] = await Promise.all([listBgmTracks(), listSfxTracks()])
    return success(c, {
      timeline,
      qa_report: qaReport,
      bgm_tracks: bgmTracks,
      sfx_tracks: sfxTracks,
    })
  } catch (err: any) {
    return badRequest(c, err?.message || '智能精剪分析失败')
  }
})

// PUT /episodes/:id — 保存前端或外部 Agent 编辑后的时间线 JSON（自动重算主时间轴）
app.put('/episodes/:id', async (c) => {
  const episodeId = Number(c.req.param('id'))
  if (!Number.isSafeInteger(episodeId) || episodeId <= 0) return badRequest(c, '剧集编号无效')

  const [ep] = await db.select().from(schema.episodes).where(eq(schema.episodes.id, episodeId))
  if (!ep) return notFound(c, '剧集不存在')

  const body = await c.req.json().catch(() => null)
  const rawTimeline = body?.timeline ?? body
  if (!rawTimeline || !Array.isArray(rawTimeline.videoClips)) {
    return badRequest(c, '无效的时间线数据（缺少 videoClips）')
  }

  const normalized = recomputeTimelineMasterClock({
    ...rawTimeline,
    episodeId,
  })
  await saveTimelineRow(episodeId, ep.dramaId, normalized)
  return success(c, { timeline: normalized })
})

// POST /episodes/:id/render — 使用 FFmpeg NLE 渲染精剪成片
app.post('/episodes/:id/render', async (c) => {
  const episodeId = Number(c.req.param('id'))
  if (!Number.isSafeInteger(episodeId) || episodeId <= 0) return badRequest(c, '剧集编号无效')

  const [ep] = await db.select().from(schema.episodes).where(eq(schema.episodes.id, episodeId))
  if (!ep) return notFound(c, '剧集不存在')

  const body = await c.req.json().catch(() => ({}))
  let customTimeline: EpisodeTimelineSpec | undefined
  if (body?.timeline && Array.isArray(body.timeline.videoClips)) {
    customTimeline = recomputeTimelineMasterClock({ ...body.timeline, episodeId })
    await saveTimelineRow(episodeId, ep.dramaId, customTimeline)
  }

  try {
    const mergeId = await renderEpisodeTimeline(episodeId, ep.dramaId, customTimeline)
    return success(c, { merge_id: mergeId, status: 'processing' })
  } catch (err: any) {
    return badRequest(c, err?.message || '精剪成片渲染失败')
  }
})

// GET /bgm — 获取配乐库列表
app.get('/bgm', async (c) => {
  const tracks = await listBgmTracks()
  return success(c, tracks)
})

// POST /bgm/upload — 上传自定义配乐并打情绪标签
app.post('/bgm/upload', async (c) => {
  try {
    const body = await c.req.parseBody()
    const created = await uploadBgmTrack(body.file, {
      title: typeof body.title === 'string' ? body.title : undefined,
      mood: typeof body.mood === 'string' ? body.mood : undefined,
      tags: typeof body.tags === 'string' ? body.tags : undefined,
      bpm: typeof body.bpm === 'string' && body.bpm.trim() ? Number(body.bpm) : undefined,
    })
    return success(c, created)
  } catch (err: any) {
    if (err instanceof AudioUploadError) return badRequest(c, err.message)
    return badRequest(c, err?.message || '上传配乐失败')
  }
})

// POST /bgm/import-local — 从本机路径导入本地音频（如汽水音乐客户端导出音频）
app.post('/bgm/import-local', async (c) => {
  const body = await c.req.json().catch(() => ({}))
  try {
    const created = await importLocalBgmFile({
      filePath: String(body?.file_path || ''),
      title: typeof body?.title === 'string' ? body.title : undefined,
      mood: typeof body?.mood === 'string' ? body.mood : undefined,
      tags: typeof body?.tags === 'string' ? body.tags : undefined,
      bpm: body?.bpm != null ? Number(body.bpm) : undefined,
    })
    return success(c, created)
  } catch (err: any) {
    if (err instanceof AudioUploadError) return badRequest(c, err.message)
    return badRequest(c, err?.message || '导入本地配乐失败')
  }
})

// POST /bgm/sync-curated — 同步抖音/汽水短剧同款高频公版纯音乐精选曲库
app.post('/bgm/sync-curated', async (c) => {
  const body = await c.req.json().catch(() => ({}))
  try {
    const res = await syncCuratedShortDramaBgms({
      onlyMissing: body?.only_missing !== false,
      slugs: Array.isArray(body?.slugs) ? body.slugs.map(String) : undefined,
    })
    return success(c, res)
  } catch (err: any) {
    return badRequest(c, err?.message || '同步精选短剧配乐库失败')
  }
})

// PATCH /bgm/:id — 编辑配乐标题、情绪分类、场景标签与 BPM
app.patch('/bgm/:id', async (c) => {
  const id = Number(c.req.param('id'))
  if (!Number.isSafeInteger(id) || id <= 0) return badRequest(c, '配乐 ID 无效')
  const body = await c.req.json().catch(() => ({}))
  try {
    const updated = await updateBgmTrack(id, {
      title: typeof body?.title === 'string' ? body.title : undefined,
      mood: typeof body?.mood === 'string' ? body.mood : undefined,
      tags: typeof body?.tags === 'string' ? body.tags : undefined,
      bpm: body?.bpm != null ? Number(body.bpm) : undefined,
    })
    return success(c, updated)
  } catch (err: any) {
    return badRequest(c, err?.message || '更新配乐失败')
  }
})

// DELETE /bgm/:id — 删除工作台配乐曲目
app.delete('/bgm/:id', async (c) => {
  const id = Number(c.req.param('id'))
  if (!Number.isSafeInteger(id) || id <= 0) return badRequest(c, '配乐 ID 无效')
  try {
    const res = await deleteBgmTrack(id)
    return success(c, res)
  } catch (err: any) {
    return badRequest(c, err?.message || '删除配乐失败')
  }
})

// ==================== 音效库 REST API (/api/v1/timeline/sfx) ====================

// GET /sfx — 获取音效库列表
app.get('/sfx', async (c) => {
  const tracks = await listSfxTracks()
  return success(c, tracks)
})

// POST /sfx/upload — 上传自定义音效（支持自动智能打分类与场景标签）
app.post('/sfx/upload', async (c) => {
  try {
    const body = await c.req.parseBody()
    const created = await uploadSfxTrack(body.file, {
      title: typeof body.title === 'string' ? body.title : undefined,
      category: typeof body.category === 'string' ? body.category : undefined,
      tags: typeof body.tags === 'string' ? body.tags : undefined,
    })
    return success(c, created)
  } catch (err: any) {
    if (err instanceof AudioUploadError) return badRequest(c, err.message)
    return badRequest(c, err?.message || '上传音效失败')
  }
})

// POST /sfx/import-local — 从本机路径导入本地音效文件
app.post('/sfx/import-local', async (c) => {
  const body = await c.req.json().catch(() => ({}))
  try {
    const created = await importLocalSfxFile({
      filePath: String(body?.file_path || ''),
      title: typeof body?.title === 'string' ? body.title : undefined,
      category: typeof body?.category === 'string' ? body.category : undefined,
      tags: typeof body?.tags === 'string' ? body.tags : undefined,
    })
    return success(c, created)
  } catch (err: any) {
    if (err instanceof AudioUploadError) return badRequest(c, err.message)
    return badRequest(c, err?.message || '导入本地音效失败')
  }
})

// POST /sfx/sync-curated — 同步 36 首免费常用短剧真实拟音与转场音效
app.post('/sfx/sync-curated', async (c) => {
  const body = await c.req.json().catch(() => ({}))
  try {
    const res = await syncCuratedShortDramaSfx({
      onlyMissing: body?.only_missing !== false,
      slugs: Array.isArray(body?.slugs) ? body.slugs.map(String) : undefined,
    })
    return success(c, res)
  } catch (err: any) {
    return badRequest(c, err?.message || '同步常用音效库失败')
  }
})

// PATCH /sfx/:id — 编辑音效标题、分类与标签
app.patch('/sfx/:id', async (c) => {
  const id = Number(c.req.param('id'))
  if (!Number.isSafeInteger(id) || id <= 0) return badRequest(c, '音效 ID 无效')
  const body = await c.req.json().catch(() => ({}))
  try {
    const updated = await updateSfxTrack(id, {
      title: typeof body?.title === 'string' ? body.title : undefined,
      category: typeof body?.category === 'string' ? body.category : undefined,
      tags: typeof body?.tags === 'string' ? body.tags : undefined,
    })
    return success(c, updated)
  } catch (err: any) {
    return badRequest(c, err?.message || '更新音效失败')
  }
})

// DELETE /sfx/:id — 删除工作台音效条目
app.delete('/sfx/:id', async (c) => {
  const id = Number(c.req.param('id'))
  if (!Number.isSafeInteger(id) || id <= 0) return badRequest(c, '音效 ID 无效')
  try {
    const res = await deleteSfxTrack(id)
    return success(c, res)
  } catch (err: any) {
    return badRequest(c, err?.message || '删除音效失败')
  }
})

// POST /bgm/generate — 调用真实 AI 音乐模型生成情绪配乐并自动沉淀入库（无本地合成兜底）
app.post('/bgm/generate', async (c) => {
  const body = await c.req.json().catch(() => ({}))
  try {
    const created = await generateBgmTrack({
      title: body?.title,
      mood: body?.mood,
      prompt: body?.prompt,
      durationSec: body?.duration_sec,
      bpm: body?.bpm,
      configId: body?.config_id != null ? Number(body.config_id) : undefined,
      model: typeof body?.model === 'string' ? body.model : undefined,
    })
    return success(c, created)
  } catch (err: any) {
    if (err instanceof VolcengineModelNotOpenError) {
      return c.json({
        code: 400,
        error_code: err.code,
        activation_url: err.activationUrl,
        model: err.model,
        message: err.message,
      }, 400)
    }
    return badRequest(c, err?.message || '生成配乐失败')
  }
})

export default app
