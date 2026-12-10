/**
 * 跨剧复用角色音色库 REST API（/api/v1/voice-library）
 */
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { AUDIO_MAX_BYTES, AudioUploadError } from '../utils/audio-upload.js'
import { badRequest, success } from '../utils/response.js'
import {
  bindVoiceTrackToCharacter,
  deleteVoiceTrack,
  importLocalVoiceFile,
  listVoiceTracksWithUsage,
  syncCuratedCharacterVoices,
  unbindVoiceTrackFromCharacter,
  updateVoiceTrack,
  uploadVoiceTrack,
} from '../services/voice-library.js'

const app = new Hono()

// GET /voice-library — 获取音色库列表（含每个音色被哪些剧的哪些角色使用）
app.get('/', async (c) => {
  const tracks = await listVoiceTracksWithUsage()
  return success(c, tracks)
})

// POST /voice-library/upload — 直接上传音色到音色库（支持自动识别性别/语种/标签）
app.post('/upload', bodyLimit({
  maxSize: AUDIO_MAX_BYTES + 64 * 1024,
  onError: c => badRequest(c, '音频文件大小不能超过 20MB'),
}), async (c) => {
  try {
    const body = await c.req.parseBody()
    const created = await uploadVoiceTrack(body.file, {
      title: typeof body.title === 'string' ? body.title : undefined,
      gender: typeof body.gender === 'string' ? body.gender : undefined,
      language: typeof body.language === 'string' ? body.language : undefined,
      tags: typeof body.tags === 'string' ? body.tags : undefined,
      sampleText: typeof body.sample_text === 'string' ? body.sample_text : undefined,
    })
    return success(c, created)
  } catch (err: any) {
    if (err instanceof AudioUploadError) return badRequest(c, err.message)
    return badRequest(c, err?.message || '上传音色失败')
  }
})

// POST /voice-library/import-local — 从本机路径导入音色文件
app.post('/import-local', async (c) => {
  const body = await c.req.json().catch(() => ({}))
  try {
    const created = await importLocalVoiceFile({
      filePath: String(body?.file_path || ''),
      title: typeof body?.title === 'string' ? body.title : undefined,
      gender: typeof body?.gender === 'string' ? body.gender : undefined,
      language: typeof body?.language === 'string' ? body.language : undefined,
      tags: typeof body?.tags === 'string' ? body.tags : undefined,
    })
    return success(c, created)
  } catch (err: any) {
    if (err instanceof AudioUploadError) return badRequest(c, err.message)
    return badRequest(c, err?.message || '导入本地音色失败')
  }
})

// POST /voice-library/sync-curated — 同步免费开源角色参考音色并自动回填已有角色音色
app.post('/sync-curated', async (c) => {
  const body = await c.req.json().catch(() => ({}))
  try {
    const res = await syncCuratedCharacterVoices({
      onlyMissing: body?.only_missing !== false,
      slugs: Array.isArray(body?.slugs) ? body.slugs.map(String) : undefined,
    })
    return success(c, res)
  } catch (err: any) {
    return badRequest(c, err?.message || '同步免费常用音色库失败')
  }
})

// POST /voice-library/:id/bind — 将该音色绑定到指定角色（支持一音绑多剧多角色）
app.post('/:id/bind', async (c) => {
  const voiceId = Number(c.req.param('id'))
  if (!Number.isSafeInteger(voiceId) || voiceId <= 0) return badRequest(c, '音色 ID 无效')
  const body = await c.req.json().catch(() => ({}))
  const characterId = Number(body?.character_id)
  if (!Number.isSafeInteger(characterId) || characterId <= 0) return badRequest(c, 'character_id 无效')
  try {
    const res = await bindVoiceTrackToCharacter(voiceId, characterId)
    return success(c, res)
  } catch (err: any) {
    return badRequest(c, err?.message || '绑定角色音色失败')
  }
})

// POST /voice-library/:id/unbind — 解除指定角色对该音色的绑定
app.post('/:id/unbind', async (c) => {
  const voiceId = Number(c.req.param('id'))
  if (!Number.isSafeInteger(voiceId) || voiceId <= 0) return badRequest(c, '音色 ID 无效')
  const body = await c.req.json().catch(() => ({}))
  const characterId = Number(body?.character_id)
  if (!Number.isSafeInteger(characterId) || characterId <= 0) return badRequest(c, 'character_id 无效')
  try {
    const res = await unbindVoiceTrackFromCharacter(voiceId, characterId)
    return success(c, res)
  } catch (err: any) {
    return badRequest(c, err?.message || '解除绑定失败')
  }
})

// PATCH /voice-library/:id — 编辑音色标题、性别、语种与标签
app.patch('/:id', async (c) => {
  const id = Number(c.req.param('id'))
  if (!Number.isSafeInteger(id) || id <= 0) return badRequest(c, '音色 ID 无效')
  const body = await c.req.json().catch(() => ({}))
  try {
    const updated = await updateVoiceTrack(id, {
      title: typeof body?.title === 'string' ? body.title : undefined,
      gender: typeof body?.gender === 'string' ? body.gender : undefined,
      language: typeof body?.language === 'string' ? body.language : undefined,
      tags: typeof body?.tags === 'string' ? body.tags : undefined,
      sampleText: typeof body?.sample_text === 'string' ? body.sample_text : undefined,
    })
    return success(c, updated)
  } catch (err: any) {
    return badRequest(c, err?.message || '更新音色失败')
  }
})

// DELETE /voice-library/:id — 删除音色库条目
app.delete('/:id', async (c) => {
  const id = Number(c.req.param('id'))
  if (!Number.isSafeInteger(id) || id <= 0) return badRequest(c, '音色 ID 无效')
  try {
    const res = await deleteVoiceTrack(id)
    return success(c, res)
  } catch (err: any) {
    return badRequest(c, err?.message || '删除音色失败')
  }
})

export default app
