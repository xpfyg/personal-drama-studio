/**
 * 独立人物资产库（Cast Assets Library）HTTP 路由
 *
 * 挂载路径：/api/v1/cast-assets
 * 完整承接并升级 8766 演职员表资产库，持久化存储于工作台 SQLite + static/cast-assets/
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { db, schema } from '../db/index.js'
import {
  DEFAULT_LOCAL_CAST_DIR,
  formatCastAsset,
  formatCastLineup,
  listCastAssetsAndLineups,
  saveUploadedCastImageBuffer,
  syncCastAssetsFromLocalDir,
} from '../services/cast-assets.js'
import { DATA_ROOT, STORAGE_ROOT } from '../utils/paths.js'
import { badRequest, created, notFound, now, success } from '../utils/response.js'
import { AudioUploadError, saveAudioUpload } from '../utils/audio-upload.js'
import {
  bindArkAssetToCastAsset,
  createRemoteAssetGroup,
  deleteArkAssetAndFreeQuota,
  deleteRemoteAssetGroup,
  detachCastAssetArkBindings,
  getArkAssetForCastAsset,
  getRedactedVolcengineArkAssetConfig,
  listLocalMirroredArkAssets,
  listRemoteAssetGroups,
  saveVolcengineArkAssetConfig,
  syncAllArkAssets,
  syncArkAssetStatus,
  testVolcengineArkConnection,
  uploadCastAssetToArk,
} from '../services/volcengine-ark-assets.js'

const app = new Hono()

function toAbsPath(rel: string): string {
  if (path.isAbsolute(rel)) return rel
  return path.join(DATA_ROOT, rel.replace(/^\/+/, ''))
}

function toRelPath(abs: string): string {
  return path.relative(DATA_ROOT, abs).replace(/\\/g, '/')
}

// GET /api/v1/cast-assets — 列表（含所有角色、分类角色与选角阵容）
app.get('/', async (c) => {
  const data = await listCastAssetsAndLineups()
  return success(c, data)
})

// GET /api/v1/cast-assets/export — 导出完整 JSON 数据库
app.get('/export', async (c) => {
  const data = await listCastAssetsAndLineups()
  c.header('Content-Disposition', 'attachment; filename="cast_assets_database.json"')
  return c.json(data)
})

// ─── 火山方舟（Volcengine Ark）私域素材库配置、上传、关联、状态同步与删云释额度 ───

app.get('/ark/config', (c) => {
  const mirrored = listLocalMirroredArkAssets()
  return success(c, {
    ...mirrored.config,
    summary: mirrored.summary,
  })
})

app.put('/ark/config', async (c) => {
  const body = await c.req.json().catch(() => ({}))
  const saved = saveVolcengineArkAssetConfig(body)
  return success(c, saved)
})

app.post('/ark/test', async (c) => {
  const body = await c.req.json().catch(() => ({}))
  try {
    const res = await testVolcengineArkConnection(Object.keys(body || {}).length ? body : undefined)
    return success(c, res)
  } catch (err: any) {
    return badRequest(c, err?.message || '火山方舟素材库连通性测试失败')
  }
})

app.get('/ark/groups', async (c) => {
  try {
    const groups = await listRemoteAssetGroups()
    return success(c, { groups, config: getRedactedVolcengineArkAssetConfig() })
  } catch (err: any) {
    return badRequest(c, err?.message || '获取火山方舟素材组失败')
  }
})

app.post('/ark/groups', async (c) => {
  const body = await c.req.json().catch(() => ({}))
  try {
    const group = await createRemoteAssetGroup({
      name: String(body?.name || '').trim(),
      description: typeof body?.description === 'string' ? body.description : undefined,
      groupType: typeof body?.group_type === 'string' ? body.group_type : undefined,
      projectName: typeof body?.project_name === 'string' ? body.project_name : undefined,
    })
    if (body?.set_default !== false) {
      saveVolcengineArkAssetConfig({ default_group_id: group.id, default_group_name: group.name })
    }
    return created(c, { group, config: getRedactedVolcengineArkAssetConfig() })
  } catch (err: any) {
    return badRequest(c, err?.message || '创建火山方舟素材组失败')
  }
})

app.delete('/ark/groups/:groupId', async (c) => {
  const groupId = c.req.param('groupId')
  try {
    const res = await deleteRemoteAssetGroup(groupId)
    return success(c, res)
  } catch (err: any) {
    return badRequest(c, err?.message || '删除火山方舟素材组失败')
  }
})

app.get('/ark/assets', (c) => {
  const includeDeleted = c.req.query('include_deleted') === '1'
  return success(c, listLocalMirroredArkAssets({ includeDeleted }))
})

app.post('/ark/sync', async (c) => {
  const body = await c.req.json().catch(() => ({}))
  try {
    const res = await syncAllArkAssets({
      groupId: typeof body?.group_id === 'string' && body.group_id.trim() ? body.group_id.trim() : undefined,
    })
    return success(c, res)
  } catch (err: any) {
    return badRequest(c, err?.message || '同步火山方舟云端素材失败')
  }
})

app.post('/ark/assets/:arkAssetId/sync', async (c) => {
  const arkAssetId = c.req.param('arkAssetId')
  try {
    const item = await syncArkAssetStatus(arkAssetId)
    return success(c, {
      ark_asset: item,
      summary: listLocalMirroredArkAssets().summary,
    })
  } catch (err: any) {
    return badRequest(c, err?.message || '同步素材状态失败')
  }
})

app.post('/ark/upload', async (c) => {
  const body = await c.req.json().catch(() => ({}))
  const castAssetId = Number(body?.cast_asset_id)
  if (!Number.isSafeInteger(castAssetId) || castAssetId <= 0) {
    return badRequest(c, 'cast_asset_id 无效')
  }
  try {
    const arkAsset = await uploadCastAssetToArk(castAssetId, {
      groupId: typeof body?.group_id === 'string' ? body.group_id : undefined,
      name: typeof body?.name === 'string' ? body.name : undefined,
      replaceExisting: Boolean(body?.replace_existing),
    })
    const [castRow] = await db.select().from(schema.castAssets).where(eq(schema.castAssets.id, castAssetId))
    return created(c, {
      ark_asset: arkAsset,
      character: castRow ? formatCastAsset(castRow, arkAsset) : null,
      summary: listLocalMirroredArkAssets().summary,
    })
  } catch (err: any) {
    return badRequest(c, err?.message || '上传角色至火山方舟素材库失败')
  }
})

app.post('/ark/assets/:arkAssetId/bind', async (c) => {
  const arkAssetId = c.req.param('arkAssetId')
  const body = await c.req.json().catch(() => ({}))
  const rawId = body?.cast_asset_id
  const castAssetId = rawId === null || rawId === '' || rawId === undefined
    ? null
    : Number(rawId)
  if (castAssetId !== null && (!Number.isSafeInteger(castAssetId) || castAssetId <= 0)) {
    return badRequest(c, 'cast_asset_id 无效')
  }
  try {
    const arkAsset = bindArkAssetToCastAsset(arkAssetId, castAssetId)
    const castRow = castAssetId
      ? db.select().from(schema.castAssets).where(eq(schema.castAssets.id, castAssetId)).get()
      : null
    return success(c, {
      ark_asset: arkAsset,
      character: castRow ? formatCastAsset(castRow, arkAsset) : null,
      summary: listLocalMirroredArkAssets().summary,
    })
  } catch (err: any) {
    return badRequest(c, err?.message || '关联字节资产失败')
  }
})

app.delete('/ark/assets/:arkAssetId', async (c) => {
  const arkAssetId = c.req.param('arkAssetId')
  const localOnly = c.req.query('local_only') === '1'
  try {
    const res = await deleteArkAssetAndFreeQuota(arkAssetId, { localOnly })
    const castRow = res.cast_asset_id
      ? db.select().from(schema.castAssets).where(eq(schema.castAssets.id, res.cast_asset_id)).get()
      : null
    return success(c, {
      ...res,
      character: castRow ? formatCastAsset(castRow, getArkAssetForCastAsset(castRow.id)) : null,
      summary: listLocalMirroredArkAssets().summary,
    })
  } catch (err: any) {
    return badRequest(c, err?.message || '删除火山方舟云端资产失败')
  }
})

// POST /api/v1/cast-assets/import-dir — 从本地演职员表目录同步/导入
app.post('/import-dir', async (c) => {
  const body = await c.req.json().catch(() => ({}))
  const sourceDir = typeof body?.source_dir === 'string' && body.source_dir.trim()
    ? body.source_dir.trim()
    : DEFAULT_LOCAL_CAST_DIR
  const metadataFile = typeof body?.metadata_file === 'string' && body.metadata_file.trim()
    ? body.metadata_file.trim()
    : undefined
  const forceOverwrite = Boolean(body?.force_overwrite)

  if (!fs.existsSync(sourceDir)) {
    return badRequest(c, `本地资产目录不存在: ${sourceDir}`)
  }
  const result = await syncCastAssetsFromLocalDir({ sourceDir, metadataFile, forceOverwrite })
  const latest = await listCastAssetsAndLineups()
  return success(c, { ...result, ...latest })
})

// POST /api/v1/cast-assets — 上传/新建人物资产（支持 multipart 上传或 JSON image_path/data_url）
app.post('/', async (c) => {
  const ct = String(c.req.header('content-type') || '').toLowerCase()
  let role = '未分类'
  let name = ''
  let enName = ''
  let series = '通用'
  let ageRange = '未知'
  let gender = '未知'
  let variantGroup = ''
  let variantLabel = ''
  let tags: string[] = []
  let appearance = ''
  let outfit = ''
  let notes = ''
  let favorite = false
  let headshotPos = '79% 18%'
  let voiceAudioPath: string | null = null
  let savedImg: { imagePath: string; width: number; height: number; sizeBytes: number; ext: string } | null = null

  if (ct.includes('multipart/form-data')) {
    const form = await c.req.parseBody()
    const file = form['file']
    if (!file || !(file instanceof File)) {
      return badRequest(c, '请上传人物参考图（PNG/JPG/WEBP）')
    }
    const buf = Buffer.from(await file.arrayBuffer())
    if (!buf.length) return badRequest(c, '图片内容为空')
    savedImg = await saveUploadedCastImageBuffer(buf, file.name)
    role = String(form['role'] || '未分类').trim() || '未分类'
    name = String(form['name'] || path.basename(file.name, path.extname(file.name))).trim()
    enName = String(form['en_name'] || '').trim()
    series = String(form['series'] || '通用').trim() || '通用'
    ageRange = String(form['age_range'] || '未知').trim() || '未知'
    gender = String(form['gender'] || '未知').trim() || '未知'
    variantGroup = String(form['variant_group'] || '').trim()
    variantLabel = String(form['variant_label'] || '').trim()
    appearance = String(form['appearance'] || '').trim()
    outfit = String(form['outfit'] || '').trim()
    notes = String(form['notes'] || '').trim()
    headshotPos = String(form['headshot_pos'] || '79% 18%').trim() || '79% 18%'
    favorite = String(form['favorite'] || '') === 'true'
    const rawTags = String(form['tags'] || '').trim()
    if (rawTags) {
      try {
        const parsed = JSON.parse(rawTags)
        tags = Array.isArray(parsed) ? parsed.map(String).filter(Boolean) : rawTags.split(/[,，、]/).map(s => s.trim()).filter(Boolean)
      } catch {
        tags = rawTags.split(/[,，、]/).map(s => s.trim()).filter(Boolean)
      }
    }
    const voiceFile = form['voice_file']
    if (voiceFile && voiceFile instanceof File) {
      try {
        const uploaded = await saveAudioUpload(voiceFile)
        voiceAudioPath = uploaded.path
      } catch (err) {
        if (err instanceof AudioUploadError) return badRequest(c, err.message)
      }
    }
  } else {
    const body = await c.req.json().catch(() => ({}))
    role = String(body.role || '未分类').trim() || '未分类'
    name = String(body.name || '').trim()
    enName = String(body.en_name ?? body.enName ?? '').trim()
    series = String(body.series || '通用').trim() || '通用'
    ageRange = String(body.age_range ?? body.ageRange ?? '未知').trim() || '未知'
    gender = String(body.gender || '未知').trim() || '未知'
    variantGroup = String(body.variant_group ?? body.variantGroup ?? '').trim()
    variantLabel = String(body.variant_label ?? body.variantLabel ?? '').trim()
    tags = Array.isArray(body.tags) ? body.tags.map(String).filter(Boolean) : []
    appearance = String(body.appearance || '').trim()
    outfit = String(body.outfit || '').trim()
    notes = String(body.notes || '').trim()
    favorite = Boolean(body.favorite)
    headshotPos = String(body.headshot_pos ?? body.headshotPos ?? '79% 18%').trim() || '79% 18%'
    voiceAudioPath = typeof body.voice_audio_path === 'string' && body.voice_audio_path.trim()
      ? body.voice_audio_path.trim()
      : null

    if (typeof body.data_url === 'string' && body.data_url.trim()) {
      const b64 = body.data_url.includes(',') ? body.data_url.split(',', 2)[1] : body.data_url
      const buf = Buffer.from(b64, 'base64')
      const fname = String(body.filename || `${name || 'cast'}.png`)
      savedImg = await saveUploadedCastImageBuffer(buf, fname)
    } else if (typeof body.image_path === 'string' && body.image_path.trim()) {
      const srcAbs = toAbsPath(body.image_path.trim())
      if (!fs.existsSync(srcAbs)) return badRequest(c, '图片文件不存在')
      const buf = await fsp.readFile(srcAbs)
      savedImg = await saveUploadedCastImageBuffer(buf, path.basename(srcAbs))
    } else {
      return badRequest(c, '请提供图片文件或 image_path / data_url')
    }
    if (!name) name = path.basename(String(body.filename || '新角色'), path.extname(String(body.filename || '.png')))
  }

  const ts = now()
  const sourceKey = `upload_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
  const inserted = db.insert(schema.castAssets).values({
    sourceKey,
    role,
    name: name || '新角色',
    enName,
    series,
    ageRange,
    gender,
    variantGroup,
    variantLabel,
    tagsJson: JSON.stringify(tags),
    appearance,
    outfit,
    notes,
    favorite,
    headshotPos,
    imagePath: savedImg!.imagePath,
    voiceAudioPath,
    width: savedImg!.width,
    height: savedImg!.height,
    sizeBytes: savedImg!.sizeBytes,
    ext: savedImg!.ext,
    createdAt: ts,
    updatedAt: ts,
  }).returning().get()

  return created(c, formatCastAsset(inserted))
})

// PATCH /api/v1/cast-assets/:id — 编辑人物元数据 / 分类 / 收藏 / 音色路径
app.patch('/:id', async (c) => {
  const id = Number(c.req.param('id'))
  const [row] = await db.select().from(schema.castAssets).where(eq(schema.castAssets.id, id))
  if (!row) return notFound(c, '资产不存在')
  const body = await c.req.json().catch(() => ({}))

  const updates: Record<string, any> = { updatedAt: now() }
  if (typeof body.role === 'string' && body.role.trim()) updates.role = body.role.trim().slice(0, 32)
  if (typeof body.name === 'string' && body.name.trim()) updates.name = body.name.trim().slice(0, 80)
  if (typeof body.en_name === 'string') updates.enName = body.en_name.trim().slice(0, 80)
  if (typeof body.series === 'string') updates.series = body.series.trim().slice(0, 60) || '通用'
  if (typeof body.age_range === 'string') updates.ageRange = body.age_range.trim().slice(0, 40)
  if (typeof body.gender === 'string') updates.gender = body.gender.trim().slice(0, 20)
  if (typeof body.variant_group === 'string') updates.variantGroup = body.variant_group.trim().slice(0, 60)
  if (typeof body.variant_label === 'string') updates.variantLabel = body.variant_label.trim().slice(0, 60)
  if (Array.isArray(body.tags)) {
    updates.tagsJson = JSON.stringify(body.tags.map((t: any) => String(t || '').trim()).filter(Boolean).slice(0, 20))
  }
  if (typeof body.appearance === 'string') updates.appearance = body.appearance.trim()
  if (typeof body.outfit === 'string') updates.outfit = body.outfit.trim()
  if (typeof body.notes === 'string') updates.notes = body.notes.trim()
  if (typeof body.favorite === 'boolean') updates.favorite = body.favorite
  if (typeof body.headshot_pos === 'string' && body.headshot_pos.trim()) {
    updates.headshotPos = body.headshot_pos.trim().slice(0, 40)
  }
  if (body.voice_audio_path === null) {
    updates.voiceAudioPath = null
  } else if (typeof body.voice_audio_path === 'string' && body.voice_audio_path.trim()) {
    updates.voiceAudioPath = body.voice_audio_path.trim()
  }

  await db.update(schema.castAssets).set(updates).where(eq(schema.castAssets.id, id))
  const [updated] = await db.select().from(schema.castAssets).where(eq(schema.castAssets.id, id))
  return success(c, formatCastAsset(updated))
})

// POST /api/v1/cast-assets/:id/voice — 为资产绑定默认音色参考样本（MP3/WAV/M4A/AAC）
app.post('/:id/voice', async (c) => {
  const id = Number(c.req.param('id'))
  const [row] = await db.select().from(schema.castAssets).where(eq(schema.castAssets.id, id))
  if (!row) return notFound(c, '资产不存在')
  try {
    const form = await c.req.parseBody()
    const file = form['file']
    if (!file || !(file instanceof File)) return badRequest(c, '请上传音频文件（MP3/WAV/M4A/AAC）')
    const uploaded = await saveAudioUpload(file)
    const voiceDir = path.join(STORAGE_ROOT, 'cast-assets', 'voices')
    await fsp.mkdir(voiceDir, { recursive: true })
    const ext = path.extname(uploaded.path) || '.mp3'
    const destAbs = path.join(voiceDir, `cast_${id}_voice_${Date.now()}${ext}`)
    await fsp.copyFile(toAbsPath(uploaded.path), destAbs)
    const rel = toRelPath(destAbs)
    await db.update(schema.castAssets)
      .set({ voiceAudioPath: rel, updatedAt: now() })
      .where(eq(schema.castAssets.id, id))
    const [updated] = await db.select().from(schema.castAssets).where(eq(schema.castAssets.id, id))
    return success(c, formatCastAsset(updated))
  } catch (err: any) {
    if (err instanceof AudioUploadError) return badRequest(c, err.message)
    return badRequest(c, err?.message || '上传音色失败')
  }
})

// DELETE /api/v1/cast-assets/:id — 删除人物资产（并从选角阵容移除，默认解除字节资产关联不误删远端）
app.delete('/:id', async (c) => {
  const id = Number(c.req.param('id'))
  const [row] = await db.select().from(schema.castAssets).where(eq(schema.castAssets.id, id))
  if (!row) return notFound(c, '资产不存在')
  const deleteRemote = c.req.query('delete_remote') === '1'
  if (deleteRemote) {
    const linked = getArkAssetForCastAsset(id)
    if (linked) {
      await deleteArkAssetAndFreeQuota(linked.ark_asset_id).catch(() => {})
    }
  }
  detachCastAssetArkBindings(id)
  await db.delete(schema.castAssets).where(eq(schema.castAssets.id, id))
  const lineups = await db.select().from(schema.castLineups)
  for (const lp of lineups) {
    try {
      const ids = JSON.parse(lp.assetIdsJson || '[]')
      if (Array.isArray(ids) && ids.includes(id)) {
        const next = ids.filter((x: number) => Number(x) !== id)
        await db.update(schema.castLineups)
          .set({ assetIdsJson: JSON.stringify(next), updatedAt: now() })
          .where(eq(schema.castLineups.id, lp.id))
      }
    } catch {}
  }
  return success(c, { deleted: true })
})

// ─── 选角阵容（Lineups）CRUD ───

app.post('/lineups', async (c) => {
  const body = await c.req.json().catch(() => ({}))
  const name = String(body.name || '').trim()
  if (!name) return badRequest(c, '阵容名称不能为空')
  const assetIds = Array.isArray(body.asset_ids)
    ? body.asset_ids.map(Number).filter((n: number) => Number.isInteger(n) && n > 0)
    : []
  const ts = now()
  const inserted = db.insert(schema.castLineups).values({
    slug: `lineup-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    name: name.slice(0, 80),
    description: String(body.description || '').trim().slice(0, 240),
    assetIdsJson: JSON.stringify(Array.from(new Set(assetIds))),
    createdAt: ts,
    updatedAt: ts,
  }).returning().get()
  return created(c, formatCastLineup(inserted))
})

app.patch('/lineups/:lid', async (c) => {
  const lid = Number(c.req.param('lid'))
  const [row] = await db.select().from(schema.castLineups).where(eq(schema.castLineups.id, lid))
  if (!row) return notFound(c, '阵容不存在')
  const body = await c.req.json().catch(() => ({}))
  const updates: Record<string, any> = { updatedAt: now() }
  if (typeof body.name === 'string' && body.name.trim()) updates.name = body.name.trim().slice(0, 80)
  if (typeof body.description === 'string') updates.description = body.description.trim().slice(0, 240)
  if (Array.isArray(body.asset_ids)) {
    const clean = Array.from(new Set(body.asset_ids.map(Number).filter((n: number) => Number.isInteger(n) && n > 0)))
    updates.assetIdsJson = JSON.stringify(clean)
  }
  await db.update(schema.castLineups).set(updates).where(eq(schema.castLineups.id, lid))
  const [updated] = await db.select().from(schema.castLineups).where(eq(schema.castLineups.id, lid))
  return success(c, formatCastLineup(updated))
})

app.delete('/lineups/:lid', async (c) => {
  const lid = Number(c.req.param('lid'))
  await db.delete(schema.castLineups).where(eq(schema.castLineups.id, lid))
  return success(c, { deleted: true })
})

export default app
