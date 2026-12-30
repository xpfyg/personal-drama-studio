/**
 * 独立人物资产库服务（Cast Assets Library）
 *
 * 完整内置原 8766 演职员表资产可视化库能力并持久化入工作台 SQLite + static/cast-assets/：
 * - 按角色定位（女主/男主/女反/男反/女配/男配/自定义）分类管理
 * - 角色中英文名、剧集、年龄段、性别、变体分组、标签、外貌、服装、备注、收藏、特写焦点位
 * - 原生扩展「默认音色样本（voice_audio_path）」供视觉替换 & 原创短剧一键带入形象 + 音色
 * - 选角阵容（cast_lineups）管理
 * - 支持一键从本地演职员表目录（含可选 cast_metadata.json）同步导入
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { asc, desc, eq } from 'drizzle-orm'
import sharp from 'sharp'
import { db, schema } from '../db/index.js'
import { DATA_ROOT, STORAGE_ROOT } from '../utils/paths.js'
import { now } from '../utils/response.js'
import { generateImageThumb } from '../utils/storage.js'
import {
  type ArkAssetBindingSummary,
  computeArkQuotaSummary,
  getArkAssetByLocalImage,
  getArkAssetForCastAsset,
  getArkAssetMapByCastAssetIds,
  getRedactedVolcengineArkAssetConfig,
} from './volcengine-ark-assets.js'

export const ROLE_ORDER = ['女主', '男主', '女反', '男反', '女配', '男配', '场景', '道具'] as const
const FEMALE_ROLES = new Set(['女主', '女反', '女配'])
const MALE_ROLES = new Set(['男主', '男反', '男配'])
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp'])

export const DEFAULT_LOCAL_CAST_DIR = process.env.TUOTU_CAST_ASSETS_DIR || path.join(os.homedir(), 'Downloads', '演职员表')
export const DEFAULT_LOCAL_CAST_META = process.env.TUOTU_CAST_ASSETS_META || path.join(DEFAULT_LOCAL_CAST_DIR, 'cast_metadata.json')

function toAbsPath(rel: string): string {
  if (path.isAbsolute(rel)) return rel
  return path.join(DATA_ROOT, rel.replace(/^\/+/, ''))
}

function toRelPath(abs: string): string {
  return path.relative(DATA_ROOT, abs).replace(/\\/g, '/')
}

function parseJsonArray<T>(raw?: string | null): T[] {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? (parsed as T[]) : []
  } catch {
    return []
  }
}

export function formatCastAsset(
  row: typeof schema.castAssets.$inferSelect,
  arkAsset?: ArkAssetBindingSummary | null,
) {
  const resolvedArk = arkAsset !== undefined
    ? (arkAsset ?? getArkAssetByLocalImage(row.imagePath))
    : (getArkAssetForCastAsset(row.id) ?? getArkAssetByLocalImage(row.imagePath))
  return {
    id: row.id,
    source_key: row.sourceKey || '',
    role: row.role || '未分类',
    name: row.name,
    en_name: row.enName || '',
    series: row.series || '通用',
    age_range: row.ageRange || '未知',
    gender: row.gender || '未知',
    variant_group: row.variantGroup || '',
    variant_label: row.variantLabel || '',
    tags: parseJsonArray<string>(row.tagsJson),
    appearance: row.appearance || '',
    outfit: row.outfit || '',
    notes: row.notes || '',
    favorite: Boolean(row.favorite),
    headshot_pos: row.headshotPos || '79% 18%',
    image_path: row.imagePath,
    image_url: row.imagePath ? `/${row.imagePath.replace(/^\/+/, '')}` : '',
    voice_audio_path: row.voiceAudioPath || null,
    voice_audio_url: row.voiceAudioPath ? `/${row.voiceAudioPath.replace(/^\/+/, '')}` : null,
    width: row.width || 0,
    height: row.height || 0,
    size_bytes: row.sizeBytes || 0,
    ext: row.ext || 'PNG',
    source_abs_path: row.sourceAbsPath || '',
    ark_asset: resolvedArk,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  }
}

export function formatCastLineup(row: typeof schema.castLineups.$inferSelect) {
  return {
    id: row.id,
    slug: row.slug || `lineup-${row.id}`,
    name: row.name,
    description: row.description || '',
    asset_ids: parseJsonArray<number>(row.assetIdsJson).map(Number).filter(n => Number.isInteger(n) && n > 0),
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  }
}

function guessInfoFromFilename(role: string, filename: string) {
  const stem = path.basename(filename, path.extname(filename))
  let clean = stem.replace(/\s*\(\d+\)\s*$/, '')
  clean = clean.replace(/(四视图肖像|四视图定妆照|四视图|定妆照)$/, '').trim()
  let series = '通用'
  for (const kw of ['亿万富翁', '亿万', '拳王', '死亡快递', '死亡', '温特斯', '继承人', '黑道']) {
    if (clean.startsWith(kw)) {
      series = kw === '亿万富翁' ? '亿万' : (kw === '死亡' ? '死亡快递' : kw)
      const rest = clean.slice(kw.length).trim()
      if (rest) clean = rest
      break
    }
  }
  const gender = FEMALE_ROLES.has(role) ? '女' : (MALE_ROLES.has(role) ? '男' : '未知')
  return {
    name: clean || stem,
    enName: '',
    series,
    ageRange: '未知',
    gender,
    variantGroup: '',
    variantLabel: '',
    tags: [] as string[],
    appearance: '',
    outfit: '',
    notes: '',
    favorite: false,
    headshotPos: '79% 18%',
  }
}

async function copyImageIntoCastStorage(srcAbs: string, sourceKey: string): Promise<{
  imagePath: string
  width: number
  height: number
  sizeBytes: number
  ext: string
}> {
  const destDir = path.join(STORAGE_ROOT, 'cast-assets')
  await fsp.mkdir(destDir, { recursive: true })
  const extRaw = path.extname(srcAbs).toLowerCase() || '.png'
  const hash = crypto.createHash('sha1').update(sourceKey).digest('hex').slice(0, 12)
  const destName = `cast_${hash}${extRaw}`
  const destAbs = path.join(destDir, destName)
  await fsp.copyFile(srcAbs, destAbs)
  const st = await fsp.stat(destAbs)
  let width = 0
  let height = 0
  try {
    const meta = await sharp(destAbs).metadata()
    width = meta.width || 0
    height = meta.height || 0
  } catch {}
  const rel = toRelPath(destAbs)
  await generateImageThumb(rel).catch(() => {})
  return {
    imagePath: rel,
    width,
    height,
    sizeBytes: st.size,
    ext: extRaw.replace(/^\./, '').toUpperCase(),
  }
}

export async function saveUploadedCastImageBuffer(buf: Buffer, origFilename: string): Promise<{
  imagePath: string
  width: number
  height: number
  sizeBytes: number
  ext: string
}> {
  const destDir = path.join(STORAGE_ROOT, 'cast-assets')
  await fsp.mkdir(destDir, { recursive: true })
  const extRaw = path.extname(origFilename).toLowerCase() || '.png'
  const safeExt = IMAGE_EXTS.has(extRaw) ? extRaw : '.png'
  const hash = crypto.createHash('sha1').update(buf).update(String(Date.now())).digest('hex').slice(0, 14)
  const destAbs = path.join(destDir, `cast_${hash}${safeExt}`)
  await fsp.writeFile(destAbs, buf)
  let width = 0
  let height = 0
  try {
    const meta = await sharp(destAbs).metadata()
    width = meta.width || 0
    height = meta.height || 0
  } catch {}
  const rel = toRelPath(destAbs)
  await generateImageThumb(rel).catch(() => {})
  return {
    imagePath: rel,
    width,
    height,
    sizeBytes: buf.length,
    ext: safeExt.replace(/^\./, '').toUpperCase(),
  }
}

/**
 * 从本地演职员表目录及可选 cast_metadata.json 同步导入资产库。
 * - 按 source_key 幂等 Upsert：已有条目更新图片元数据但保留用户在工作台编辑过的字段（除非 forceOverwrite=true）。
 */
export async function syncCastAssetsFromLocalDir(opts?: {
  sourceDir?: string
  metadataFile?: string
  forceOverwrite?: boolean
}): Promise<{ imported: number; updated: number; skipped: number; lineupsImported: number; sourceDir: string }> {
  const sourceDir = path.resolve(opts?.sourceDir || DEFAULT_LOCAL_CAST_DIR)
  const metadataFile = opts?.metadataFile
    ? path.resolve(opts.metadataFile)
    : DEFAULT_LOCAL_CAST_META

  if (!fs.existsSync(sourceDir) || !fs.statSync(sourceDir).isDirectory()) {
    return { imported: 0, updated: 0, skipped: 0, lineupsImported: 0, sourceDir }
  }

  let savedMeta: { characters?: Record<string, any>; lineups?: any[] } = {}
  if (fs.existsSync(metadataFile)) {
    try {
      savedMeta = JSON.parse(await fsp.readFile(metadataFile, 'utf8'))
    } catch {}
  }
  const charMetaMap = savedMeta.characters && typeof savedMeta.characters === 'object' ? savedMeta.characters : {}

  const entries: Array<{ role: string; fileAbs: string; filename: string; sourceKey: string }> = []
  const dirItems = await fsp.readdir(sourceDir, { withFileTypes: true })
  const subdirs = dirItems.filter(d => d.isDirectory() && !d.name.startsWith('.'))
  subdirs.sort((a, b) => {
    const ia = ROLE_ORDER.indexOf(a.name as any)
    const ib = ROLE_ORDER.indexOf(b.name as any)
    return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib) || a.name.localeCompare(b.name)
  })

  for (const sub of subdirs) {
    const subPath = path.join(sourceDir, sub.name)
    const files = (await fsp.readdir(subPath, { withFileTypes: true }))
      .filter(f => f.isFile() && !f.name.startsWith('.') && f.name.toLowerCase() !== 'thumbs.db')
      .filter(f => IMAGE_EXTS.has(path.extname(f.name).toLowerCase()))
      .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()))
    for (const f of files) {
      entries.push({
        role: sub.name,
        fileAbs: path.join(subPath, f.name),
        filename: f.name,
        sourceKey: `${sub.name}/${f.name}`,
      })
    }
  }

  // 根目录散落图片归入「未分类」
  const rootFiles = dirItems
    .filter(f => f.isFile() && !f.name.startsWith('.') && IMAGE_EXTS.has(path.extname(f.name).toLowerCase()))
    .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()))
  for (const f of rootFiles) {
    entries.push({
      role: '未分类',
      fileAbs: path.join(sourceDir, f.name),
      filename: f.name,
      sourceKey: f.name,
    })
  }

  const existingRows = await db.select().from(schema.castAssets)
  const existingByKey = new Map(existingRows.filter(r => r.sourceKey).map(r => [r.sourceKey!, r]))

  let imported = 0
  let updated = 0
  let skipped = 0
  const ts = now()
  const keyToAssetId = new Map<string, number>()
  for (const r of existingRows) {
    if (r.sourceKey) keyToAssetId.set(r.sourceKey, r.id)
  }

  for (const item of entries) {
    const existing = existingByKey.get(item.sourceKey)
    const defaults = guessInfoFromFilename(item.role, item.filename)
    const meta = charMetaMap[item.sourceKey] || {}
    const merged = { ...defaults, ...meta }

    if (existing && !opts?.forceOverwrite) {
      // 若本地文件仍存在则跳过，避免覆盖用户手工修改的元数据
      if (existing.imagePath && fs.existsSync(toAbsPath(existing.imagePath))) {
        skipped += 1
        continue
      }
    }

    const copied = await copyImageIntoCastStorage(item.fileAbs, item.sourceKey)
    if (existing) {
      await db.update(schema.castAssets).set({
        role: item.role,
        name: String(merged.name || defaults.name),
        enName: String(merged.enName || ''),
        series: String(merged.series || '通用'),
        ageRange: String(merged.ageRange || '未知'),
        gender: String(merged.gender || defaults.gender),
        variantGroup: String(merged.variantGroup || ''),
        variantLabel: String(merged.variantLabel || ''),
        tagsJson: JSON.stringify(Array.isArray(merged.tags) ? merged.tags.map(String) : []),
        appearance: String(merged.appearance || ''),
        outfit: String(merged.outfit || ''),
        notes: String(merged.notes || ''),
        favorite: Boolean(merged.favorite),
        headshotPos: String(merged.headshotPos || '79% 18%'),
        imagePath: copied.imagePath,
        width: copied.width,
        height: copied.height,
        sizeBytes: copied.sizeBytes,
        ext: copied.ext,
        sourceAbsPath: item.fileAbs,
        updatedAt: ts,
      }).where(eq(schema.castAssets.id, existing.id))
      keyToAssetId.set(item.sourceKey, existing.id)
      updated += 1
    } else {
      const inserted = db.insert(schema.castAssets).values({
        sourceKey: item.sourceKey,
        role: item.role,
        name: String(merged.name || defaults.name),
        enName: String(merged.enName || ''),
        series: String(merged.series || '通用'),
        ageRange: String(merged.ageRange || '未知'),
        gender: String(merged.gender || defaults.gender),
        variantGroup: String(merged.variantGroup || ''),
        variantLabel: String(merged.variantLabel || ''),
        tagsJson: JSON.stringify(Array.isArray(merged.tags) ? merged.tags.map(String) : []),
        appearance: String(merged.appearance || ''),
        outfit: String(merged.outfit || ''),
        notes: String(merged.notes || ''),
        favorite: Boolean(merged.favorite),
        headshotPos: String(merged.headshotPos || '79% 18%'),
        imagePath: copied.imagePath,
        width: copied.width,
        height: copied.height,
        sizeBytes: copied.sizeBytes,
        ext: copied.ext,
        sourceAbsPath: item.fileAbs,
        createdAt: ts,
        updatedAt: ts,
      }).returning().get()
      keyToAssetId.set(item.sourceKey, inserted.id)
      imported += 1
    }
  }

  // 同步预置选角阵容
  let lineupsImported = 0
  if (Array.isArray(savedMeta.lineups) && savedMeta.lineups.length) {
    const existingLineups = await db.select().from(schema.castLineups)
    const slugSet = new Set(existingLineups.map(l => l.slug).filter(Boolean))
    for (const lp of savedMeta.lineups) {
      const slug = String(lp?.id || '').trim()
      const name = String(lp?.name || '').trim()
      if (!name) continue
      if (slug && slugSet.has(slug) && !opts?.forceOverwrite) continue
      const ids = (Array.isArray(lp?.ids) ? lp.ids : [])
        .map((k: string) => keyToAssetId.get(String(k)))
        .filter((id: number | undefined): id is number => Boolean(id))
      if (!ids.length) continue
      if (slug && slugSet.has(slug)) {
        await db.update(schema.castLineups).set({
          name,
          description: String(lp?.desc || ''),
          assetIdsJson: JSON.stringify(ids),
          updatedAt: ts,
        }).where(eq(schema.castLineups.slug, slug))
      } else {
        db.insert(schema.castLineups).values({
          slug: slug || `lineup-${Date.now()}-${lineupsImported}`,
          name,
          description: String(lp?.desc || ''),
          assetIdsJson: JSON.stringify(ids),
          createdAt: ts,
          updatedAt: ts,
        }).run()
      }
      lineupsImported += 1
    }
  }

  return { imported, updated, skipped, lineupsImported, sourceDir }
}

/**
 * 首次启动或资产库为空时，若本机存在默认演职员表目录，自动静默导入一次。
 */
let autoSeeded = false
export async function ensureDefaultCastAssetsSeeded() {
  if (autoSeeded) return
  autoSeeded = true
  try {
    const countRow = await db.select({ id: schema.castAssets.id }).from(schema.castAssets).limit(1)
    if (countRow.length > 0) return
    if (!fs.existsSync(DEFAULT_LOCAL_CAST_DIR)) return
    const res = await syncCastAssetsFromLocalDir()
    if (res.imported > 0) {
      console.log(`🎭 独立人物资产库已自动导入 ${res.imported} 位角色与 ${res.lineupsImported} 个选角阵容（来源：${res.sourceDir}）`)
    }
  } catch (err: any) {
    console.warn('[CastAssets] auto-seed skipped:', err?.message || err)
  }
}

export async function listCastAssetsAndLineups() {
  await ensureDefaultCastAssetsSeeded()
  const rows = await db.select().from(schema.castAssets).orderBy(asc(schema.castAssets.id))
  const sorted = [...rows].sort((a, b) => {
    const ia = ROLE_ORDER.indexOf(a.role as any)
    const ib = ROLE_ORDER.indexOf(b.role as any)
    if (ia !== ib) return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib)
    return a.name.localeCompare(b.name, 'zh-Hans-CN')
  })
  const lineups = await db.select().from(schema.castLineups).orderBy(desc(schema.castLineups.id))
  const roles = Array.from(new Set([
    ...ROLE_ORDER.filter(r => sorted.some(s => s.role === r)),
    ...sorted.map(s => s.role).filter(r => !ROLE_ORDER.includes(r as any)),
  ]))
  const arkMap = getArkAssetMapByCastAssetIds(sorted.map(s => s.id))
  const allArkRows = db.select().from(schema.volcengineArkAssets).all()
  const arkConfig = getRedactedVolcengineArkAssetConfig()
  const arkSummary = computeArkQuotaSummary(allArkRows, arkConfig.quota_limit)
  return {
    roles: roles.length ? roles : [...ROLE_ORDER],
    characters: sorted.map(row => formatCastAsset(row, arkMap.get(row.id) ?? null)),
    lineups: lineups.map(formatCastLineup),
    default_source_dir: fs.existsSync(DEFAULT_LOCAL_CAST_DIR) ? DEFAULT_LOCAL_CAST_DIR : '',
    ark_config: arkConfig,
    ark_summary: arkSummary,
  }
}
