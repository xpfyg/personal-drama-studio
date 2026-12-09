/**
 * 多模态质检与联排拼图路由（/api/v1/qa）
 * 供 `pds qa assets` 与 `pds qa videos` 直接调用
 */
import { Hono } from 'hono'
import { success, badRequest } from '../utils/response.js'
import { inspectEpisodeAssets, inspectEpisodeStoryboards, inspectEpisodeVideos } from '../services/multimodal-qa.js'

const app = new Hono()

// POST /qa/episodes/:id/assets — 资产图与角色音色硬指标质检 + 生成高清资产总览拼图
app.post('/episodes/:id/assets', async (c) => {
  const episodeId = Number(c.req.param('id'))
  if (!Number.isSafeInteger(episodeId) || episodeId <= 0) return badRequest(c, '剧集编号无效')
  try {
    const report = await inspectEpisodeAssets(episodeId)
    return success(c, report)
  } catch (err: any) {
    return badRequest(c, err?.message || '资产质检失败')
  }
})

// POST /qa/episodes/:id/storyboards — 分镜故事板硬指标质检 + 多格故事板对比联排图
app.post('/episodes/:id/storyboards', async (c) => {
  const episodeId = Number(c.req.param('id'))
  if (!Number.isSafeInteger(episodeId) || episodeId <= 0) return badRequest(c, '剧集编号无效')
  const body = await c.req.json().catch(() => ({}))
  const storyboardIds = Array.isArray(body?.storyboard_ids)
    ? body.storyboard_ids.map(Number).filter((n: number) => Number.isInteger(n) && n > 0)
    : undefined
  const shotsPerSheet = body?.shots_per_sheet ? Number(body.shots_per_sheet) : undefined
  try {
    const report = await inspectEpisodeStoryboards(episodeId, { storyboardIds, shotsPerSheet })
    return success(c, report)
  } catch (err: any) {
    return badRequest(c, err?.message || '分镜故事板质检失败')
  }
})

// POST /qa/episodes/:id/videos — 分镜视频信号探针 + 分页对比联排图（参考图 vs 6帧抽帧）
app.post('/episodes/:id/videos', async (c) => {
  const episodeId = Number(c.req.param('id'))
  if (!Number.isSafeInteger(episodeId) || episodeId <= 0) return badRequest(c, '剧集编号无效')
  const body = await c.req.json().catch(() => ({}))
  const storyboardIds = Array.isArray(body?.storyboard_ids)
    ? body.storyboard_ids.map(Number).filter((n: number) => Number.isInteger(n) && n > 0)
    : undefined
  const shotsPerSheet = body?.shots_per_sheet ? Number(body.shots_per_sheet) : undefined
  try {
    const report = await inspectEpisodeVideos(episodeId, { storyboardIds, shotsPerSheet })
    return success(c, report)
  } catch (err: any) {
    return badRequest(c, err?.message || '分镜视频质检失败')
  }
})

export default app
