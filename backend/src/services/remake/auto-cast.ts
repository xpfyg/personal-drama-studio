/**
 * 复刻工作室 · 自动选角（Auto-Casting）与同人脸多造型三视图入库引擎
 *
 * 核心能力：
 * 1. 智能风格选角（先用现成，不凑合）：
 *    - 解析项目目标本土化画风（欧美写实 / 东亚 / 拉美 / 中东 / 漫剧二次元等）、角色性别、角色定位与年龄气质；
 *    - 在全局独立资产库（cast_assets）中严格按「风格匹配 + 性别一致 + 同剧不撞脸 + 角色/年龄契合」筛选现成演员；
 * 2. 无合适现成角色 → 参考图生图生成标准角色三视图并录入资产库：
 *    - 自动提取/复用该角色的原片参考帧，调用已启用的参考图生图模型（generateImage）按项目目标风格与本角色主剧情服装，
 *      生成 16:9 标准影视角色三视图（左侧正/侧/背全身三视图 + 右上正面高清五官特写），自动录入全局 cast_assets 并绑定到全剧角色；
 * 3. 全剧多造型换装（衣服严格符合每场剧情，人脸 100% 保持一致）：
 *    - 遍历角色全剧所有剧情造型（look_sheets）：
 *      a) 优先在同演员 variantGroup 下匹配服装与状态完全吻合的现成造型变体（零额外生图成本）；
 *      b) 若无匹配穿搭（或新场景换装/战损），以「图1=演员基础三视图锁死人脸 + 图2=该场原片服装参考帧」调用参考图生图模型，
 *         生成同人脸剧情换装三视图，同时写入「全剧资产圣经（remake_characters.look_sheets_json）」并录入「独立资产库（cast_assets）」同变体组！
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { asc, eq } from 'drizzle-orm'
import { db, schema } from '../../db/index.js'
import { DATA_ROOT, STORAGE_ROOT } from '../../utils/paths.js'
import { now } from '../../utils/response.js'
import { generateImageThumb } from '../../utils/storage.js'
import { saveUploadedCastImageBuffer } from '../cast-assets.js'
import { generateImage } from '../generation.js'
import { extractSegmentKeyframe } from '../replace/ffmpeg-ops.js'
import { isRemakeJobActive, startRemakeJobToken, updateRemakeProjectJob } from './job-control.js'
import {
  parseJsonSafe,
  slugifyAssetKey,
  type RemakeDirectorMemory,
  type RemakeLookAsset,
  type RemakeSegmentCharacterBinding,
} from './types.js'

export type RemakeStyleRegion = 'western' | 'east_asian' | 'latin' | 'middle_east' | 'global'
export type RemakeVisualMedium = 'live_action' | 'anime_3d'
export type RemakeStyleEra = 'modern' | 'ancient' | 'scifi'

export interface RemakeTargetStyleProfile {
  region: RemakeStyleRegion
  medium: RemakeVisualMedium
  era: RemakeStyleEra
  localeLabel: string
  styleTags: string[]
}

export const MIN_AUTO_CAST_MATCH_SCORE = 38

function toAbsPath(rel: string): string {
  return path.isAbsolute(rel) ? rel : path.join(DATA_ROOT, rel.replace(/^\/+/, ''))
}

function toRelPath(abs: string): string {
  return path.relative(DATA_ROOT, abs).replace(/\\/g, '/')
}

export async function waitForRemakeImageTask(
  taskId: number,
  timeoutMs = 180_000,
  isCancelled?: () => boolean,
): Promise<string> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (isCancelled?.()) throw new Error('任务已被取消')
    const [task] = await db.select().from(schema.sysTask).where(eq(schema.sysTask.id, taskId))
    if (!task) throw new Error(`生图任务 #${taskId} 记录丢失`)
    if (task.status === 'completed') {
      if (!task.localPath || !fs.existsSync(toAbsPath(task.localPath))) {
        throw new Error(`生图任务 #${taskId} 完成但图片未落盘`)
      }
      return task.localPath
    }
    if (task.status === 'failed') {
      throw new Error(task.errorMsg || `生图任务 #${taskId} 失败`)
    }
    await new Promise(r => setTimeout(r, 1500))
  }
  throw new Error(`生图任务 #${taskId} 超时`)
}

export async function copyRemakeAssetFile(
  srcRel: string,
  projectId: number,
  subDir: string,
  fileStem: string,
): Promise<string> {
  const srcAbs = toAbsPath(srcRel)
  const destDir = path.join(STORAGE_ROOT, 'remake', String(projectId), subDir)
  await fsp.mkdir(destDir, { recursive: true })
  const ext = path.extname(srcAbs) || '.png'
  const destAbs = path.join(destDir, `${fileStem}${ext}`)
  await fsp.copyFile(srcAbs, destAbs)
  const rel = toRelPath(destAbs)
  await generateImageThumb(rel).catch(() => {})
  return rel
}

/**
 * 解析复刻项目的目标本土化风格画像（地区族群 + 真人/漫剧媒介 + 时代风格）
 */
export function extractTargetStyleProfile(
  targetLocale?: string | null,
  targetLanguage?: string | null,
  sceneStyle?: string | null,
): RemakeTargetStyleProfile {
  const combined = `${targetLocale || ''} ${targetLanguage || ''} ${sceneStyle || ''}`.toLowerCase()

  let medium: RemakeVisualMedium = 'live_action'
  if (/(动漫|二次元|漫剧|国漫|日漫|美漫|卡通|3d动画|3d漫|cg动画|anime|cartoon|manga|cel.?shad|pixar|2d动画)/i.test(combined)) {
    medium = 'anime_3d'
  }

  let era: RemakeStyleEra = 'modern'
  if (/(古装|古风|仙侠|武侠|民国|宫廷|中世纪|维多利亚|historical|medieval|victorian|period drama|ancient)/i.test(combined)) {
    era = 'ancient'
  } else if (/(科幻|赛博|末世机甲|未来都市|cyberpunk|sci-?fi|futuristic)/i.test(combined)) {
    era = 'scifi'
  }

  let region: RemakeStyleRegion = 'western'
  if (/(拉美|拉丁|墨西哥|巴西|西班牙|葡语|latin|hispanic|spanish|brazil|mexican)/i.test(combined)) {
    region = 'latin'
  } else if (/(中东|阿拉伯|迪拜|土耳其|arabic|middle.?east|persian|turkish)/i.test(combined)) {
    region = 'middle_east'
  } else if (/(中式|东方|东亚|国风|华语|日系|日剧|韩系|韩剧|日本|韩国|东南亚|泰剧|印尼|asian|chinese|japanese|korean|thai|indonesian)/i.test(combined)) {
    region = 'east_asian'
  } else if (/(欧美|美国|北美|欧洲|英国|美剧|好莱坞|白人|金发|english|western|american|european|hollywood|caucasian)/i.test(combined)) {
    region = 'western'
  } else if (!combined.trim()) {
    region = 'western'
  } else {
    region = 'global'
  }

  const styleTags: string[] = []
  if (region === 'western') styleTags.push('欧美')
  else if (region === 'east_asian') styleTags.push('东亚')
  else if (region === 'latin') styleTags.push('拉美')
  else if (region === 'middle_east') styleTags.push('中东')
  styleTags.push(medium === 'anime_3d' ? '漫剧二次元' : '写实真人')
  if (era === 'ancient') styleTags.push('古装')
  else if (era === 'scifi') styleTags.push('科幻')

  return {
    region,
    medium,
    era,
    localeLabel: String(targetLocale || '').trim() || '欧美写实电影质感短剧',
    styleTags,
  }
}

function normalizeGenderCode(raw?: string | null, role?: string | null): 'male' | 'female' | 'unknown' {
  const s = String(raw || '').trim().toLowerCase()
  if (['female', 'f', '女', '女性', 'woman', 'girl'].includes(s) || /^女/.test(s)) return 'female'
  if (['male', 'm', '男', '男性', 'man', 'boy'].includes(s) || /^男/.test(s)) return 'male'
  const r = String(role || '').trim()
  if (['女主', '女反', '女配'].includes(r)) return 'female'
  if (['男主', '男反', '男配'].includes(r)) return 'male'
  return 'unknown'
}

export function inferCastRoleForRemakeCharacter(
  char: { gender?: string | null; name?: string | null; originalVisualLocator?: string | null; firstEpisodeNo?: number | null },
  charMemory?: RemakeDirectorMemory['characterMemories'][number] | null,
): string {
  const g = normalizeGenderCode(char.gender)
  const text = `${charMemory?.rolePosition || ''} ${charMemory?.relationships || ''} ${char.originalVisualLocator || ''} ${char.name || ''}`.toLowerCase()
  const isAntagonist = /(反派|恶毒|假千金|绿茶|情敌|宿敌|反一|女反|男反|阴险|嫉妒|霸凌|陷害|villain|antagonist|rival)/i.test(text)
  const isLead = /(女主|男主|主角|一号|核心主角|真千金|总裁|霸总|lead|protagonist|heroine|hero\b)/i.test(text)
  const isSupporting = /(配角|父亲|母亲|爸爸|妈妈|长兄|哥哥|姐姐|弟弟|妹妹|管家|医生|保镖|助理|闺蜜|警官|路人|女配|男配|supporting|father|mother|doctor|butler)/i.test(text)

  if (g === 'female') {
    if (isAntagonist) return '女反'
    if (isLead && !isSupporting) return '女主'
    return '女配'
  }
  if (g === 'male') {
    if (isAntagonist) return '男反'
    if (isLead && !isSupporting) return '男主'
    return '男配'
  }
  return '未分类'
}

export function inferAgeRangeForRemakeCharacter(
  char: { originalVisualLocator?: string | null; name?: string | null },
  charMemory?: RemakeDirectorMemory['characterMemories'][number] | null,
): string {
  const text = `${charMemory?.rolePosition || ''} ${charMemory?.originalVisualFingerprint || ''} ${char.originalVisualLocator || ''} ${char.name || ''}`.toLowerCase()
  if (/(老年|60|70|老太|老爷爷|资深管家|白发长辈|elderly|60s|70s)/i.test(text)) return '60s'
  if (/(中年|父亲|母亲|爸爸|妈妈|叔叔|阿姨|伯父|40|50|豪门父|豪门母|middle.?aged|40s|50s)/i.test(text)) return '40s-50s'
  if (/(少女|高中|学生|校园|18|19|青涩|teen|18-22)/i.test(text)) return '18-22'
  if (/(长兄|哥哥|总裁|熟男|御姐|30|28|35|mature|30s)/i.test(text)) return '26-35'
  if (/(年轻|青年|千金|女大|20|22|25|young|20s)/i.test(text)) return '20s'
  return '20s-30s'
}

function parseAgeMidpoint(raw?: string | null): number | null {
  const s = String(raw || '').trim().toLowerCase()
  if (!s || s === '未知') return null
  const rangeMatch = s.match(/(\d{2})\s*[-~–]\s*(\d{2})/)
  if (rangeMatch) return (Number(rangeMatch[1]) + Number(rangeMatch[2])) / 2
  const decadeMatch = s.match(/(\d{2})s/)
  if (decadeMatch) return Number(decadeMatch[1]) + 4
  const singleMatch = s.match(/\b(\d{2})\b/)
  if (singleMatch) return Number(singleMatch[1])
  if (/(老年|老人|爷爷|奶奶)/.test(s)) return 65
  if (/(中年|父亲|母亲|长辈)/.test(s)) return 48
  if (/(少女|少年|校园)/.test(s)) return 20
  if (/(年轻|青年)/.test(s)) return 24
  return null
}

function inferCastAssetStyle(asset: {
  name?: string | null
  enName?: string | null
  series?: string | null
  tagsJson?: string | null
  appearance?: string | null
  outfit?: string | null
  notes?: string | null
}): { region: RemakeStyleRegion; medium: RemakeVisualMedium; era: RemakeStyleEra } {
  const tags = parseJsonSafe<string[]>(asset.tagsJson, []).join(' ')
  const text = `${asset.name || ''} ${asset.enName || ''} ${asset.series || ''} ${tags} ${asset.appearance || ''} ${asset.outfit || ''} ${asset.notes || ''}`.toLowerCase()

  const medium: RemakeVisualMedium = /(动漫|二次元|漫剧|卡通|3d模型|手绘|anime|cartoon|manga)/i.test(text)
    ? 'anime_3d'
    : 'live_action'

  let era: RemakeStyleEra = 'modern'
  if (/(古装|汉服|长袍|旗袍|民国|宫廷|铠甲|古风|medieval|victorian)/i.test(text)) era = 'ancient'
  else if (/(机甲|宇航服|赛博|未来战甲|cyberpunk|sci-?fi)/i.test(text)) era = 'scifi'

  let region: RemakeStyleRegion = 'global'
  if (/(亚裔|东方面孔|东亚|中国|中式|汉服|日系|韩系|asian|chinese|japanese|korean)/i.test(text)) {
    region = 'east_asian'
  } else if (/(拉丁裔|拉美|西班牙|墨西哥|latin|hispanic)/i.test(text)) {
    region = 'latin'
  } else if (/(中东|阿拉伯|arabic|middle.?east)/i.test(text)) {
    region = 'middle_east'
  } else if (/(欧美|金发|棕发|绿眸|蓝眸|灰眸|祖母绿眸|白皙欧美|高鼻深目|西方|western|caucasian)/i.test(text) || /^[a-z][a-z\s.'-]+$/i.test(String(asset.enName || '').trim())) {
    region = 'western'
  }
  return { region, medium, era }
}

/**
 * 提取服装/造型核心语义词，用于判断两套服装描述是否本质上是同一套穿搭，或资产库某变体是否匹配剧情服装
 */
const OUTFIT_SEMANTIC_BUCKETS: Array<{ key: string; re: RegExp }> = [
  { key: 'surf_swim', re: /(冲浪|防晒服|泳衣|泳装|比基尼|潜水|海滩|surf|rashguard|swim|bikini|wetsuit)/i },
  { key: 'sleepwear', re: /(睡衣|睡裙|睡袍|浴袍|家居服|居家|毛毯|披毯|pajama|nightgown|robe|bathrobe|loungewear)/i },
  { key: 'gown_dress', re: /(晚礼服|礼服|长裙|连衣裙|吊带裙|一步裙|名媛|小香风|裙装|gown|dress|cocktail)/i },
  { key: 'suit_formal', re: /(西装|西服|正装|西裤|领带|衬衫|职场|商务|套装|suit|blazer|tuxedo|formal)/i },
  { key: 'doctor_uniform', re: /(白大褂|医生|护士|病号服|医院|手术服|lab.?coat|doctor|hospital|scrubs)/i },
  { key: 'workwear_jacket', re: /(工装|安全帽|头盔|夹克|皮衣|机车|牛仔|卫衣|帆布|jacket|leather|denim|hoodie|workwear)/i },
  { key: 'casual_tee', re: /(t恤|短袖|polo|休闲|卫衣|毛衣|针织|t-?shirt|tee|casual|sweater|knit)/i },
  { key: 'ancient_costume', re: /(古装|汉服|锦袍|旗袍|铠甲|道袍|robe|hanfu|armor)/i },
  { key: 'damaged_wet', re: /(战损|受伤|撕裂|破损|血渍|血迹|渗血|擦伤|淤青|绷带|湿透|湿身|淋湿|泥泞|damaged|torn|blood|injured|wet|soaked|bandage)/i },
]

export function extractOutfitFeatureKeys(text?: string | null): Set<string> {
  const s = String(text || '')
  const out = new Set<string>()
  for (const b of OUTFIT_SEMANTIC_BUCKETS) {
    if (b.re.test(s)) out.add(b.key)
  }
  return out
}

const COLOR_TOKENS_RE = /(黑色|纯黑|炭黑|白色|米白|象牙白|红色|酒红|深红|蓝色|深蓝|藏青|浅蓝|天蓝|孔雀蓝|绿色|墨绿|浅绿|黄色|金色|香槟|粉色|浅粉|紫色|灰色|深灰|浅灰|棕色|驼色|卡其|米色|black|white|red|blue|navy|green|yellow|gold|pink|purple|gray|grey|brown|beige|khaki)/gi

function extractColorTokens(text?: string | null): Set<string> {
  const hits = String(text || '').match(COLOR_TOKENS_RE) || []
  return new Set(hits.map(h => h.toLowerCase()))
}

/**
 * 判断一套已有造型描述与新观测造型描述是否属于「同一套衣服」
 * （用于拉片防重复建造型，同时绝不把换了衣服/加了战损的两个不同穿搭误判为同一套）
 */
export function isEquivalentOutfitDescription(
  a: { label?: string; outfitDesc?: string },
  b: { label?: string; outfitDesc?: string },
): boolean {
  const textA = `${a.label || ''} ${a.outfitDesc || ''}`.trim()
  const textB = `${b.label || ''} ${b.outfitDesc || ''}`.trim()
  if (!textA || !textB) return false
  if (textA.toLowerCase() === textB.toLowerCase()) return true

  const featA = extractOutfitFeatureKeys(textA)
  const featB = extractOutfitFeatureKeys(textB)
  // 战损/湿身状态必须一致，否则绝对不是同一套造型！
  if (featA.has('damaged_wet') !== featB.has('damaged_wet')) return false

  const coreA = new Set([...featA].filter(k => k !== 'damaged_wet'))
  const coreB = new Set([...featB].filter(k => k !== 'damaged_wet'))
  if (coreA.size > 0 && coreB.size > 0) {
    const overlap = [...coreA].filter(k => coreB.has(k))
    if (overlap.length === 0) return false
    // 同服装品类但主色调完全冲突（如红礼服 vs 黑礼服），仍判定为不同服装
    const colA = extractColorTokens(textA)
    const colB = extractColorTokens(textB)
    if (colA.size > 0 && colB.size > 0 && ![...colA].some(c => colB.has(c))) {
      return false
    }
    return overlap.length / Math.max(coreA.size, coreB.size) >= 0.5
  }
  return false
}

export interface CastAssetCandidateRow {
  id: number
  role: string
  name: string
  enName: string | null
  series: string | null
  ageRange: string | null
  gender: string | null
  variantGroup: string | null
  variantLabel: string | null
  tagsJson: string | null
  appearance: string | null
  outfit: string | null
  notes: string | null
  imagePath: string
  voiceAudioPath: string | null
}

export function buildActorIdentityKey(asset: {
  id: number
  variantGroup?: string | null
  name?: string | null
  enName?: string | null
}): string {
  const vg = String(asset.variantGroup || '').trim().toLowerCase()
  if (vg) return `vg:${vg}`
  const en = String(asset.enName || '').trim().toLowerCase()
  if (en) return `en:${en}`
  const nm = String(asset.name || '').trim().toLowerCase()
  if (nm) return `nm:${nm}`
  return `id:${asset.id}`
}

/**
 * 选角评分引擎：判断资产库里是否有合适风格、性别、角色气质且本剧未撞脸的现成角色
 */
export function matchExistingCastAsset(opts: {
  projectTitle: string
  glossaryText?: string | null
  styleProfile: RemakeTargetStyleProfile
  character: {
    id: number
    charKey: string
    name: string
    gender: string | null
    originalVisualLocator: string | null
    firstEpisodeNo: number
    lookSheets: RemakeLookAsset[]
  }
  charMemory?: RemakeDirectorMemory['characterMemories'][number] | null
  candidates: CastAssetCandidateRow[]
  usedActorKeys: Set<string>
  requireFileExists?: boolean
}): { asset: CastAssetCandidateRow; score: number; reason: string } | null {
  const { character, charMemory, styleProfile, candidates, usedActorKeys } = opts
  const charGender = normalizeGenderCode(character.gender)
  const charRole = inferCastRoleForRemakeCharacter(character, charMemory)
  const charAgeMid = parseAgeMidpoint(inferAgeRangeForRemakeCharacter(character, charMemory))
  const charNameLower = character.name.trim().toLowerCase()
  const charKeyLower = character.charKey.trim().toLowerCase().replace(/^char_/, '')
  const projTitleLower = opts.projectTitle.trim().toLowerCase()
  const charLookText = character.lookSheets.map(l => `${l.label} ${l.outfitDesc}`).join(' ')
  const charDescText = `${character.originalVisualLocator || ''} ${charMemory?.rolePosition || ''} ${charMemory?.relationships || ''} ${charLookText}`.toLowerCase()

  // 提取术语表中该英文名对应的中文原名别名（如 "沈念 = Ava" → 沈念）
  const aliases = new Set<string>([charNameLower, charKeyLower].filter(Boolean))
  for (const line of String(opts.glossaryText || '').split(/\r?\n/)) {
    const parts = line.split(/=|＝|->|→|:/)
    if (parts.length < 2) continue
    const left = parts[0].trim().toLowerCase()
    const right = parts.slice(1).join('=').trim().toLowerCase()
    if (right === charNameLower || right === charKeyLower || left === charNameLower) {
      if (left) aliases.add(left)
      if (right) aliases.add(right)
    }
  }

  let best: { asset: CastAssetCandidateRow; score: number; reason: string } | null = null

  for (const asset of candidates) {
    // 1) 硬过滤：排除场景/道具、缺失图、已在本剧占用的人脸
    if (asset.role === '场景' || asset.role === '道具') continue
    if (!asset.imagePath) continue
    if (opts.requireFileExists !== false && !fs.existsSync(toAbsPath(asset.imagePath))) continue

    const actorKey = buildActorIdentityKey(asset)
    if (usedActorKeys.has(actorKey)) continue

    // 2) 硬过滤：性别不符直接排除
    const assetGender = normalizeGenderCode(asset.gender, asset.role)
    if (charGender !== 'unknown' && assetGender !== 'unknown' && charGender !== assetGender) {
      continue
    }

    // 3) 硬过滤：风格与媒介严格匹配（不合适风格绝不硬凑，交给参考图生图生成！）
    const assetStyle = inferCastAssetStyle(asset)
    if (assetStyle.medium !== styleProfile.medium) continue
    if (styleProfile.region === 'western' && assetStyle.region === 'east_asian') continue
    if (styleProfile.region === 'east_asian' && assetStyle.region === 'western') continue
    if (styleProfile.region === 'middle_east' && assetStyle.region !== 'middle_east') continue
    if (styleProfile.region === 'latin' && assetStyle.region !== 'latin' && assetStyle.region !== 'western') continue
    if (styleProfile.era === 'ancient' && assetStyle.era === 'modern') continue

    // 4) 多维打分
    let score = 0
    const reasons: string[] = []

    const tagsArr = parseJsonSafe<string[]>(asset.tagsJson, [])
    const tagsLower = tagsArr.map(t => t.toLowerCase())
    const assetNameLower = asset.name.trim().toLowerCase()
    const assetEnLower = String(asset.enName || '').trim().toLowerCase()
    const assetSeriesLower = String(asset.series || '').trim().toLowerCase()
    const assetText = `${assetNameLower} ${assetEnLower} ${tagsLower.join(' ')} ${(asset.appearance || '').toLowerCase()} ${(asset.outfit || '').toLowerCase()} ${(asset.notes || '').toLowerCase()}`

    // 4.1 精确剧名/人名/别名命中（最高优先级）
    const aliasHit = [...aliases].some(al =>
      al.length >= 2 && (
        assetEnLower === al
        || assetNameLower === al
        || tagsLower.includes(al)
        || (asset.variantGroup || '').toLowerCase().includes(al)
      ),
    )
    if (aliasHit) {
      score += 36
      reasons.push('人名/别名精准命中')
    }
    if (assetSeriesLower && assetSeriesLower !== '通用' && (projTitleLower.includes(assetSeriesLower) || assetSeriesLower.includes(projTitleLower))) {
      score += 18
      reasons.push(`同剧系列「${asset.series}」`)
    }

    // 4.2 风格匹配基础分
    if (assetStyle.region === styleProfile.region || styleProfile.region === 'global') {
      score += 16
      reasons.push(`画风契合(${styleProfile.region})`)
    } else if (styleProfile.region === 'latin' && assetStyle.region === 'western') {
      score += 8
    }

    // 4.3 角色定位匹配
    if (charRole !== '未分类' && asset.role === charRole) {
      score += 22
      reasons.push(`角色定位一致(${asset.role})`)
    } else if (
      (charRole === '女主' && asset.role === '女配')
      || (charRole === '女配' && asset.role === '女主')
      || (charRole === '男主' && asset.role === '男配')
      || (charRole === '男配' && asset.role === '男主')
    ) {
      score += 10
    }

    // 4.4 年龄段匹配（避免把 50s 长辈配给 20s 少女或反之）
    const assetAgeMid = parseAgeMidpoint(asset.ageRange)
    if (charAgeMid !== null && assetAgeMid !== null) {
      const diff = Math.abs(charAgeMid - assetAgeMid)
      if (diff <= 8) {
        score += 16
        reasons.push(`年龄段契合(${asset.ageRange})`)
      } else if (diff <= 14) {
        score += 6
      } else if (diff >= 22) {
        // 年龄跨代过大直接否决，交给 AI 生成更贴合年龄的三视图
        continue
      }
    } else {
      score += 6
    }

    // 4.5 气质/职业关键词加分
    const archetypeKeywords = ['医生', '管家', '总裁', '豪门', '千金', '反派', '护卫', '保镖', '少女', '校园', '硬汉', '冷艳', '温婉', '干练', '战神']
    let kwHits = 0
    for (const kw of archetypeKeywords) {
      if (charDescText.includes(kw) && assetText.includes(kw)) kwHits += 1
    }
    if (kwHits > 0) {
      score += Math.min(14, kwHits * 7)
      reasons.push('人物气质匹配')
    }

    // 4.6 若服装恰好与本角色首套剧情造型匹配则加分（优先挑不用重画或已带该造型的版本）
    if (character.lookSheets.some(lk => isEquivalentOutfitDescription(lk, { label: asset.variantLabel || '', outfitDesc: asset.outfit || '' }))) {
      score += 10
      reasons.push('服装与剧情造型一致')
    }

    // 4.7 缺陷图惩罚（如面部遮挡说明）
    if (/(遮挡|马赛克|残缺|模糊|测试废图)/.test(`${asset.appearance || ''} ${asset.notes || ''}`)) {
      score -= 28
    }

    if (score >= MIN_AUTO_CAST_MATCH_SCORE && (!best || score > best.score)) {
      best = { asset, score, reason: reasons.join(' · ') || '风格与定位匹配' }
    }
  }

  return best
}

/**
 * 在同一演员变体组（同人脸 variantGroup）中查找是否已有与本场剧情服装完全匹配的现成造型变体
 *（严格要求服装类型与战损状态一致，绝不把日常/礼服塞给海难冲浪服或把战损塞给和平场！）
 */
export function findMatchingCastVariantForLook(opts: {
  baseAsset: CastAssetCandidateRow
  allCastAssets: CastAssetCandidateRow[]
  look: { label: string; outfitDesc: string }
  requireFileExists?: boolean
}): CastAssetCandidateRow | null {
  const { baseAsset, allCastAssets, look } = opts
  const baseKey = buildActorIdentityKey(baseAsset)
  const siblings = allCastAssets.filter(a => {
    if (a.role === '场景' || a.role === '道具') return false
    if (!a.imagePath) return false
    if (opts.requireFileExists !== false && !fs.existsSync(toAbsPath(a.imagePath))) return false
    return buildActorIdentityKey(a) === baseKey
  })

  for (const sib of siblings) {
    if (isEquivalentOutfitDescription(look, {
      label: `${sib.variantLabel || ''} ${parseJsonSafe<string[]>(sib.tagsJson, []).join(' ')}`,
      outfitDesc: sib.outfit || '',
    })) {
      return sib
    }
  }
  return null
}

/**
 * 构建「角色标准三视图」参考图生图提示词（当资产库无合适风格角色时，生成全新风格的演员基准三视图）
 */
export function buildCharacterTurnaroundPrompt(opts: {
  characterName: string
  gender: 'male' | 'female' | 'unknown'
  ageRange: string
  roleLabel: string
  originalVisualLocator?: string | null
  styleProfile: RemakeTargetStyleProfile
  primaryLook?: { label: string; outfitDesc: string } | null
  hasSourceRef: boolean
}): string {
  const genderZh = opts.gender === 'female' ? '女性' : (opts.gender === 'male' ? '男性' : '角色')
  const regionDesc =
    opts.styleProfile.region === 'western'
      ? '欧美真人演员面孔（深邃立体欧美人骨相、自然欧系发色与瞳色，彻底本土化，严禁出现东亚人脸）'
      : opts.styleProfile.region === 'east_asian'
        ? '东亚影视演员面孔（自然精致东亚五官与电影质感肤质）'
        : opts.styleProfile.region === 'latin'
          ? '拉美裔影视演员面孔（立体轮廓、自然健康肤色与深邃眼神）'
          : opts.styleProfile.region === 'middle_east'
            ? '中东裔影视演员面孔（深邃立体眉眼与自然影视质感）'
            : '符合项目目标本土化风格的高辨识度影视演员面孔'
  const mediumDesc = opts.styleProfile.medium === 'anime_3d'
    ? `精品电影级动漫/3D角色设定三视图（${opts.styleProfile.localeLabel}）`
    : `8K超写实影视剧角色定妆三视图设定板（${opts.styleProfile.localeLabel}，真实摄影棚皮肤纹理与电影柔光）`

  const outfitClause = opts.primaryLook?.outfitDesc || opts.primaryLook?.label
    ? `服装严格符合当前剧情设定：穿着「${opts.primaryLook.label || '剧情主造型'}」（${opts.primaryLook.outfitDesc || opts.primaryLook.label}），所有全身视角服装款式、色号、配饰与鞋履 100% 统一。`
    : '服装采用贴合人物身份与剧情定位的高级写实戏服，所有全身视角穿搭 100% 统一。'

  return [
    `${mediumDesc}。`,
    '严格版面布局（16:9 横构图、纯净浅灰白摄影棚无缝背景）：画面左侧由左至右并排展示同一角色的完整全身三视图（正面全身站姿 + 90度正侧面全身站姿 + 背面全身站姿，脚底对齐同一水平线，自然站立不遮挡服装细节），画面右侧放置该角色高清正面半身五官特写肖像。',
    `角色设定：「${opts.characterName}」，${genderZh}，年龄感 ${opts.ageRange}，定位：${opts.roleLabel}；外观风格要求：${regionDesc}。`,
    opts.originalVisualLocator ? `角色气质与轮廓参考（供把握体型、年龄与气场）：${opts.originalVisualLocator}。` : '',
    opts.hasSourceRef
      ? '参考图仅用于借鉴原片该角色的年龄感、体型比例、发型长短印象与人物气场，请完全重绘为符合目标风格的全新高颜值影视演员并保持四幅画面 100% 为同一张脸。'
      : '请塑造具有极高辨识度的影视级演员面孔，保证四幅画面 100% 为同一张脸。',
    outfitClause,
    '绝对红线：画面纯净无任何文字、英文/中文标注、编号、网格线、边框、水印或多余路人，人脸五官清晰无畸形、无遮挡。',
  ].filter(Boolean).join('\n')
}

/**
 * 构建「同人脸剧情换装三视图」双参考生图提示词（图1 死锁演员人脸，图2 + 剧情描述换上符合本场剧情的新衣服）
 */
export function buildWardrobeLookTurnaroundPrompt(opts: {
  characterName: string
  styleProfile: RemakeTargetStyleProfile
  lookLabel: string
  outfitDesc: string
  hasSourceRef: boolean
}): string {
  const mediumDesc = opts.styleProfile.medium === 'anime_3d'
    ? `精品动漫/3D角色剧情换装三视图设定板（${opts.styleProfile.localeLabel}）`
    : `8K超写实影视剧角色剧情换装三视图设定板（${opts.styleProfile.localeLabel}，纯净浅灰白摄影棚柔光）`

  return [
    `${mediumDesc}。`,
    '严格版面布局（16:9 横构图、纯净浅灰白影棚背景）：左侧并排展示完整全身三视图（正面全身 + 90度侧面全身 + 背面全身，脚底齐平），右侧放置正面高清半身五官特写。',
    `【人脸绝对锁死】100% 严格锁死参考图1中演员「${opts.characterName}」的同一张脸、五官骨相、眉眼瞳色、鼻唇轮廓、肤质、发色、年龄感与身材比例——绝不允许变脸或偏离图1身份！`,
    opts.hasSourceRef
      ? `【剧情换装彻底替换】彻底脱掉并替换掉参考图1原本不合本场剧情的旧衣服！参照参考图2中本场剧情的服装版型、配色、配饰与干湿/伤痕/战损状态，为图1这位演员完整换装为本场剧情专属服装：「${opts.lookLabel}」（${opts.outfitDesc}）。正/侧/背/特写四个视角服装与伤痕细节 100% 统一。`
      : `【剧情换装彻底替换】彻底脱掉并替换掉参考图1原本的旧衣服！严格按剧情设定为图1这位演员完整换装为：「${opts.lookLabel}」（${opts.outfitDesc}），四个视角服装、鞋履与配饰 100% 统一。`,
    '绝对红线：严禁沿用图1旧衣、严禁出现原片东亚人脸、严禁出现任何文字、标签、编号、边框、水印或多余人物。',
  ].join('\n')
}

/**
 * 将复刻工作室新生成的图片资产（角色基础三视图 / 同人脸剧情换装三视图 / 场景母版 / 道具图卡）
 * 幂等录入全局独立资产库（cast_assets 表 + static/cast-assets/）
 */
export async function enrollRemakeAssetIntoCastLibrary(opts: {
  sourceKey: string
  imageRelPath: string
  role: string
  name: string
  enName?: string
  series: string
  ageRange?: string
  gender?: string
  variantGroup?: string
  variantLabel?: string
  tags?: string[]
  appearance?: string
  outfit?: string
  notes?: string
  voiceAudioPath?: string | null
  headshotPos?: string
}): Promise<typeof schema.castAssets.$inferSelect> {
  const abs = toAbsPath(opts.imageRelPath)
  if (!fs.existsSync(abs)) {
    throw new Error(`待入库资产图片不存在: ${opts.imageRelPath}`)
  }
  const buf = await fsp.readFile(abs)
  const saved = await saveUploadedCastImageBuffer(buf, path.basename(abs))
  const ts = now()
  const cleanTags = Array.from(new Set((opts.tags || []).map(t => String(t).trim()).filter(Boolean)))
  const [existing] = await db.select().from(schema.castAssets).where(eq(schema.castAssets.sourceKey, opts.sourceKey))

  if (existing) {
    const [updated] = await db.update(schema.castAssets).set({
      role: opts.role || existing.role,
      name: opts.name || existing.name,
      enName: opts.enName !== undefined ? opts.enName : existing.enName,
      series: opts.series || existing.series,
      ageRange: opts.ageRange || existing.ageRange,
      gender: opts.gender || existing.gender,
      variantGroup: opts.variantGroup !== undefined ? opts.variantGroup : existing.variantGroup,
      variantLabel: opts.variantLabel !== undefined ? opts.variantLabel : existing.variantLabel,
      tagsJson: JSON.stringify(cleanTags.length ? cleanTags : parseJsonSafe<string[]>(existing.tagsJson, [])),
      appearance: opts.appearance !== undefined ? opts.appearance : existing.appearance,
      outfit: opts.outfit !== undefined ? opts.outfit : existing.outfit,
      notes: opts.notes !== undefined ? opts.notes : existing.notes,
      headshotPos: opts.headshotPos || existing.headshotPos || '79% 18%',
      imagePath: saved.imagePath,
      voiceAudioPath: opts.voiceAudioPath !== undefined ? opts.voiceAudioPath : existing.voiceAudioPath,
      width: saved.width,
      height: saved.height,
      sizeBytes: saved.sizeBytes,
      ext: saved.ext,
      updatedAt: ts,
    }).where(eq(schema.castAssets.id, existing.id)).returning()
    return updated
  }

  const [inserted] = await db.insert(schema.castAssets).values({
    sourceKey: opts.sourceKey,
    role: opts.role || '未分类',
    name: opts.name,
    enName: opts.enName || '',
    series: opts.series || '通用',
    ageRange: opts.ageRange || '未知',
    gender: opts.gender || '未知',
    variantGroup: opts.variantGroup || '',
    variantLabel: opts.variantLabel || '',
    tagsJson: JSON.stringify(cleanTags),
    appearance: opts.appearance || '',
    outfit: opts.outfit || '',
    notes: opts.notes || '',
    favorite: false,
    headshotPos: opts.headshotPos || '79% 18%',
    imagePath: saved.imagePath,
    voiceAudioPath: opts.voiceAudioPath || null,
    width: saved.width,
    height: saved.height,
    sizeBytes: saved.sizeBytes,
    ext: saved.ext,
    createdAt: ts,
    updatedAt: ts,
  }).returning()
  return inserted
}

/**
 * 确保角色对应的基础资产在 cast_assets 中拥有稳定的 variantGroup，以便该角色的所有剧情换装三视图归入同一人脸变体组
 */
export async function ensureCharacterCastVariantGroup(
  project: { id: number; title: string },
  char: typeof schema.remakeCharacters.$inferSelect,
): Promise<{ variantGroup: string; baseAsset: typeof schema.castAssets.$inferSelect | null }> {
  let baseAsset: typeof schema.castAssets.$inferSelect | null = null
  if (char.castAssetId) {
    const [found] = await db.select().from(schema.castAssets).where(eq(schema.castAssets.id, char.castAssetId))
    baseAsset = found || null
  }
  let variantGroup = String(baseAsset?.variantGroup || '').trim()
  if (!variantGroup) {
    variantGroup = baseAsset
      ? `${baseAsset.name}${baseAsset.enName && baseAsset.enName !== baseAsset.name ? ` (${baseAsset.enName})` : ''}`
      : `${char.name}（${project.title.slice(0, 12)}）`
    if (baseAsset) {
      const [updated] = await db.update(schema.castAssets)
        .set({ variantGroup, updatedAt: now() })
        .where(eq(schema.castAssets.id, baseAsset.id))
        .returning()
      baseAsset = updated
    }
  }
  return { variantGroup, baseAsset }
}

/**
 * 若角色尚无原片参考帧，尝试从该角色首次出镜的分段静音切片自动截取一帧作为参考图生图输入
 */
async function ensureCharacterSourceRefFrame(
  projectId: number,
  char: typeof schema.remakeCharacters.$inferSelect,
  looks: RemakeLookAsset[],
): Promise<string | null> {
  if (char.sourceThumbPath && fs.existsSync(toAbsPath(char.sourceThumbPath))) {
    return char.sourceThumbPath
  }
  const lookRef = looks.find(l => l.sourceRefPath && fs.existsSync(toAbsPath(l.sourceRefPath)))?.sourceRefPath
  if (lookRef) return lookRef

  const segs = await db.select().from(schema.remakeSegments)
    .where(eq(schema.remakeSegments.projectId, projectId))
    .orderBy(asc(schema.remakeSegments.id))
  for (const seg of segs) {
    const active = parseJsonSafe<RemakeSegmentCharacterBinding[]>(seg.activeCharactersJson, [])
    if (!active.some(a => a.characterId === char.id)) continue
    if (!seg.sourceClipPath || !fs.existsSync(toAbsPath(seg.sourceClipPath))) continue
    const outAbs = path.join(STORAGE_ROOT, 'remake', String(projectId), 'chars', `${char.charKey}_autocast_src.jpg`)
    await fsp.mkdir(path.dirname(outAbs), { recursive: true })
    await extractSegmentKeyframe(toAbsPath(seg.sourceClipPath), outAbs, Math.max(0.2, seg.durationSec * 0.35)).catch(() => {})
    if (fs.existsSync(outAbs)) {
      const rel = toRelPath(outAbs)
      await generateImageThumb(rel).catch(() => {})
      await db.update(schema.remakeCharacters)
        .set({ sourceThumbPath: rel, updatedAt: now() })
        .where(eq(schema.remakeCharacters.id, char.id))
      return rel
    }
  }
  return null
}

/**
 * 调用参考图生图模型为指定角色生成符合目标风格的标准角色三视图，自动录入全局资产库（cast_assets）并写入全剧角色资产
 */
export async function generateRemakeCharacterTurnaroundAndEnroll(opts: {
  projectId: number
  characterId: number
  enrollToLibrary?: boolean
  isCancelled?: () => boolean
}): Promise<{
  castAsset: typeof schema.castAssets.$inferSelect | null
  imagePath: string
  primaryLookId: string | null
}> {
  const [project] = await db.select().from(schema.remakeProjects).where(eq(schema.remakeProjects.id, opts.projectId))
  const [char] = await db.select().from(schema.remakeCharacters).where(eq(schema.remakeCharacters.id, opts.characterId))
  if (!project || !char || char.projectId !== opts.projectId) throw new Error('角色不存在')

  const styleProfile = extractTargetStyleProfile(project.targetLocale, project.targetLanguage, project.sceneStyle)
  const directorMemory = parseJsonSafe<RemakeDirectorMemory | null>(project.directorMemoryJson, null)
  const charMemory = directorMemory?.characterMemories?.find(
    cm => cm.charKey.toLowerCase() === char.charKey.toLowerCase() || cm.name.toLowerCase() === char.name.toLowerCase(),
  ) || null

  const looks = parseJsonSafe<RemakeLookAsset[]>(char.lookSheetsJson, [])
  const primaryLook = looks[0] || null
  const sourceRef = await ensureCharacterSourceRefFrame(opts.projectId, char, looks)
  const genderCode = normalizeGenderCode(char.gender)
  const roleLabel = inferCastRoleForRemakeCharacter(char, charMemory)
  const ageRange = inferAgeRangeForRemakeCharacter(char, charMemory)

  const prompt = buildCharacterTurnaroundPrompt({
    characterName: char.name,
    gender: genderCode,
    ageRange,
    roleLabel,
    originalVisualLocator: char.originalVisualLocator || charMemory?.originalVisualFingerprint || '',
    styleProfile,
    primaryLook: primaryLook ? { label: primaryLook.label, outfitDesc: primaryLook.outfitDesc } : null,
    hasSourceRef: Boolean(sourceRef),
  })

  const taskId = await generateImage({
    prompt,
    referenceImages: sourceRef ? [sourceRef] : undefined,
    size: '1920x1080',
  })
  const rawRel = await waitForRemakeImageTask(taskId, 180_000, opts.isCancelled)
  const savedRel = await copyRemakeAssetFile(
    rawRel,
    opts.projectId,
    'chars',
    `char_${char.id}_turnaround_${Date.now()}`,
  )

  let enrolled: typeof schema.castAssets.$inferSelect | null = null
  if (opts.enrollToLibrary !== false) {
    const isAsciiName = /^[a-z0-9\s.'-]+$/i.test(char.name.trim())
    const variantGroup = `${char.name}（${project.title.slice(0, 12)}）`
    enrolled = await enrollRemakeAssetIntoCastLibrary({
      sourceKey: `remake_proj${project.id}_char${char.id}_base`,
      imageRelPath: savedRel,
      role: roleLabel,
      name: char.name,
      enName: isAsciiName ? char.name.trim() : char.charKey,
      series: project.title,
      ageRange,
      gender: genderCode === 'female' ? '女' : (genderCode === 'male' ? '男' : '未知'),
      variantGroup,
      variantLabel: primaryLook?.label || '基础三视图',
      tags: [...styleProfile.styleTags, '自动选角', '三视图', ...(primaryLook?.sceneTags || [])],
      appearance: `${styleProfile.localeLabel}，${char.originalVisualLocator || charMemory?.originalVisualFingerprint || char.name}`,
      outfit: primaryLook?.outfitDesc || primaryLook?.label || '',
      notes: `由复刻工作室「${project.title}」自动选角生成三视图并入库`,
      voiceAudioPath: char.voiceSamplePath || null,
      headshotPos: '79% 18%',
    })
  }

  const finalImagePath = enrolled?.imagePath || savedRel
  let nextLooksJson = char.lookSheetsJson
  let primaryLookId: string | null = null
  if (primaryLook && !primaryLook.imagePath) {
    looks[0] = { ...primaryLook, imagePath: finalImagePath, updatedAt: now() }
    nextLooksJson = JSON.stringify(looks)
    primaryLookId = primaryLook.lookId
  }

  await db.update(schema.remakeCharacters)
    .set({
      castAssetId: enrolled?.id ?? char.castAssetId,
      baseImagePath: finalImagePath,
      lookSheetsJson: nextLooksJson,
      updatedAt: now(),
    })
    .where(eq(schema.remakeCharacters.id, char.id))

  return {
    castAsset: enrolled,
    imagePath: finalImagePath,
    primaryLookId,
  }
}

export interface AutoCastCharacterDecision {
  characterId: number
  charKey: string
  name: string
  action: 'already_bound' | 'reused_library' | 'generated_turnaround' | 'failed'
  castAssetId: number | null
  castAssetName?: string
  reason: string
  looksReused: number
  looksGenerated: number
  lookErrors: string[]
}

export interface AutoCastProjectResult {
  projectId: number
  styleProfile: RemakeTargetStyleProfile
  reusedFromLibrary: number
  generatedTurnarounds: number
  alreadyBound: number
  looksReused: number
  looksGenerated: number
  decisions: AutoCastCharacterDecision[]
  errors: string[]
}

/**
 * 复刻工作室「一键自动选角」主控：
 * - 有合适风格角色 → 自动匹配复用资产库现成演员（同剧不撞脸）；
 * - 没有合适风格角色 → 调用参考图生图模型生成合适风格的角色三视图并录入独立资产库（cast_assets），写入全剧资产；
 * - 随后为每个角色的每一套剧情服装（look_sheets）检查同演员变体组或生成「人脸绝对一致 + 衣服严格符合剧情」的换装三视图，
 *   双写落入「全剧跨集资产圣经」与「独立资产库」！
 */
export async function autoCastRemakeProject(
  projectId: number,
  opts: {
    episodeId?: number
    characterIds?: number[]
    generateMissingLooks?: boolean
    allowReuseLibrary?: boolean
    forceRegenerate?: boolean
    enrollToLibrary?: boolean
    skipJobWrapper?: boolean
    isCancelled?: () => boolean
    generateLookSheetFn: (lookOpts: {
      projectId: number
      characterId: number
      lookId: string
      label: string
      outfitDesc: string
      sceneTags?: string[]
      sourceRefPath?: string | null
      episodeNo?: number
      isCancelled?: () => boolean
    }) => Promise<RemakeLookAsset>
    recompileProjectSegmentsFn?: (projectId: number) => Promise<void>
  },
): Promise<AutoCastProjectResult> {
  const [project] = await db.select().from(schema.remakeProjects).where(eq(schema.remakeProjects.id, projectId))
  if (!project) throw new Error('复刻项目不存在')

  const styleProfile = extractTargetStyleProfile(project.targetLocale, project.targetLanguage, project.sceneStyle)
  const directorMemory = parseJsonSafe<RemakeDirectorMemory | null>(project.directorMemoryJson, null)
  const allChars = await db.select().from(schema.remakeCharacters)
    .where(eq(schema.remakeCharacters.projectId, projectId))
    .orderBy(asc(schema.remakeCharacters.firstEpisodeNo), asc(schema.remakeCharacters.id))

  if (!allChars.length) {
    throw new Error('全剧尚无已提取角色，请先执行拉片分析')
  }

  const targetCharSet = opts.characterIds?.length ? new Set(opts.characterIds) : null
  const targetChars = targetCharSet ? allChars.filter(c => targetCharSet.has(c.id)) : allChars
  if (!targetChars.length) throw new Error('未找到指定的待选角角色')

  const ownToken = opts.skipJobWrapper ? null : startRemakeJobToken(projectId)
  const isCancelled = opts.isCancelled || (ownToken ? () => !isRemakeJobActive(projectId, ownToken) : () => false)
  const startedAt = now()

  const reportJob = async (progress: number, message: string, status: 'running' | 'completed' | 'failed' = 'running', error?: string) => {
    if (!ownToken) return
    await updateRemakeProjectJob(projectId, {
      type: 'auto_cast',
      episodeId: opts.episodeId,
      status,
      progress,
      message,
      startedAt,
      updatedAt: now(),
      ...(error ? { error } : {}),
    }, ownToken)
  }

  await reportJob(5, `开始自动选角（目标风格：${styleProfile.localeLabel}，共 ${targetChars.length} 名角色）…`)

  let reusedFromLibrary = 0
  let generatedTurnarounds = 0
  let alreadyBound = 0
  let totalLooksReused = 0
  let totalLooksGenerated = 0
  const decisions: AutoCastCharacterDecision[] = []
  const errors: string[] = []

  try {
    let allCastAssets = await db.select().from(schema.castAssets).orderBy(asc(schema.castAssets.id))

    // 记录全剧其他角色已占用的演员人脸，保证同剧内绝不撞脸
    const usedActorKeys = new Set<string>()
    for (const c of allChars) {
      if (opts.forceRegenerate && targetCharSet?.has(c.id)) continue
      if (c.castAssetId) {
        const bound = allCastAssets.find(a => a.id === c.castAssetId)
        if (bound) usedActorKeys.add(buildActorIdentityKey(bound))
      }
    }

    for (let idx = 0; idx < targetChars.length; idx++) {
      if (isCancelled()) throw new Error('任务已被取消')
      let char = targetChars[idx]
      const charLooks = parseJsonSafe<RemakeLookAsset[]>(char.lookSheetsJson, [])
      const charMem = directorMemory?.characterMemories?.find(
        cm => cm.charKey.toLowerCase() === char.charKey.toLowerCase() || cm.name.toLowerCase() === char.name.toLowerCase(),
      ) || null

      const pctBase = 10 + Math.round((idx / Math.max(1, targetChars.length)) * 80)
      await reportJob(pctBase, `自动选角 (${idx + 1}/${targetChars.length})：正在处理「${char.name}」…`)

      let action: AutoCastCharacterDecision['action'] = 'already_bound'
      let reason = '已有绑定演员'
      let boundAsset: typeof schema.castAssets.$inferSelect | null = char.castAssetId
        ? (allCastAssets.find(a => a.id === char.castAssetId) || null)
        : null

      const hasValidBase = Boolean(char.baseImagePath && fs.existsSync(toAbsPath(char.baseImagePath)))
      if (!hasValidBase || opts.forceRegenerate) {
        const allowReuse = opts.allowReuseLibrary !== false && !opts.forceRegenerate
        const matched = allowReuse
          ? matchExistingCastAsset({
              projectTitle: project.title,
              glossaryText: project.glossaryText,
              styleProfile,
              character: {
                id: char.id,
                charKey: char.charKey,
                name: char.name,
                gender: char.gender,
                originalVisualLocator: char.originalVisualLocator,
                firstEpisodeNo: char.firstEpisodeNo,
                lookSheets: charLooks,
              },
              charMemory: charMem,
              candidates: allCastAssets,
              usedActorKeys,
            })
          : null

        if (matched) {
          boundAsset = allCastAssets.find(a => a.id === matched.asset.id) || null
          usedActorKeys.add(buildActorIdentityKey(matched.asset))
          const voiceToUse = (!char.voiceSamplePath && matched.asset.voiceAudioPath && fs.existsSync(toAbsPath(matched.asset.voiceAudioPath)))
            ? matched.asset.voiceAudioPath
            : char.voiceSamplePath
          const [updatedChar] = await db.update(schema.remakeCharacters)
            .set({
              castAssetId: matched.asset.id,
              baseImagePath: matched.asset.imagePath,
              voiceSamplePath: voiceToUse,
              updatedAt: now(),
            })
            .where(eq(schema.remakeCharacters.id, char.id))
            .returning()
          char = updatedChar
          action = 'reused_library'
          reason = `命中资产库现成角色「${matched.asset.name}」（得分 ${matched.score}：${matched.reason}）`
          reusedFromLibrary += 1
        } else {
          await reportJob(pctBase + 3, `资产库无合适「${styleProfile.localeLabel}」现成演员，正在为「${char.name}」参考图生图生成标准三视图并入库…`)
          try {
            const genRes = await generateRemakeCharacterTurnaroundAndEnroll({
              projectId,
              characterId: char.id,
              enrollToLibrary: opts.enrollToLibrary !== false,
              isCancelled,
            })
            const [freshChar] = await db.select().from(schema.remakeCharacters).where(eq(schema.remakeCharacters.id, char.id))
            if (freshChar) char = freshChar
            if (genRes.castAsset) {
              boundAsset = genRes.castAsset
              allCastAssets = [...allCastAssets.filter(a => a.id !== genRes.castAsset!.id), genRes.castAsset]
              usedActorKeys.add(buildActorIdentityKey(genRes.castAsset))
            }
            action = 'generated_turnaround'
            reason = `未命中现成合适风格，已调用参考图生图生成「${styleProfile.localeLabel}」角色三视图并录入资产库`
            generatedTurnarounds += 1
          } catch (err: any) {
            const msg = `角色「${char.name}」自动生成三视图失败：${err?.message || err}`
            errors.push(msg)
            decisions.push({
              characterId: char.id,
              charKey: char.charKey,
              name: char.name,
              action: 'failed',
              castAssetId: char.castAssetId,
              reason: msg,
              looksReused: 0,
              looksGenerated: 0,
              lookErrors: [msg],
            })
            continue
          }
        }
      } else {
        alreadyBound += 1
        if (boundAsset) usedActorKeys.add(buildActorIdentityKey(boundAsset))
      }

      // Step B：核验全剧该角色的每一套剧情服装（look_sheets）—— 衣服必须符合各场剧情，人脸必须 100% 保持一致！
      let charLooksReused = 0
      let charLooksGenerated = 0
      const lookErrors: string[] = []

      if (opts.generateMissingLooks !== false && char.baseImagePath && fs.existsSync(toAbsPath(char.baseImagePath))) {
        let currentLooks = parseJsonSafe<RemakeLookAsset[]>(char.lookSheetsJson, [])
        if (!currentLooks.length) {
          currentLooks = [{
            lookId: 'look_default',
            label: '默认剧情造型',
            sceneTags: [],
            outfitDesc: char.originalVisualLocator || '符合本剧剧情定位的写实穿搭',
            sourceRefPath: char.sourceThumbPath || null,
            imagePath: null,
            createdInEpisodeNo: char.firstEpisodeNo || 1,
            usedEpisodes: [char.firstEpisodeNo || 1],
            updatedAt: now(),
          }]
          await db.update(schema.remakeCharacters)
            .set({ lookSheetsJson: JSON.stringify(currentLooks), updatedAt: now() })
            .where(eq(schema.remakeCharacters.id, char.id))
        }

        let looksDirty = false
        for (let li = 0; li < currentLooks.length; li++) {
          if (isCancelled()) throw new Error('任务已被取消')
          const lk = currentLooks[li]
          if (lk.imagePath && fs.existsSync(toAbsPath(lk.imagePath)) && !opts.forceRegenerate) {
            charLooksReused += 1
            totalLooksReused += 1
            continue
          }

          // 1) 先在同人脸 variantGroup 资产库中找是否已有穿着完全匹配的变体
          const matchedVariant = boundAsset
            ? findMatchingCastVariantForLook({
                baseAsset: boundAsset,
                allCastAssets,
                look: { label: lk.label, outfitDesc: lk.outfitDesc },
              })
            : null

          if (matchedVariant) {
            currentLooks[li] = {
              ...lk,
              imagePath: matchedVariant.imagePath,
              updatedAt: now(),
            }
            looksDirty = true
            charLooksReused += 1
            totalLooksReused += 1
            continue
          }

          // 2) 无匹配穿搭 → 以基础三视图锁死同一张人脸 + 原片服装帧，生成符合本场剧情的换装三视图并录入资产库与全剧资产！
          await reportJob(
            pctBase + 5,
            `正在为「${char.name}」生成同人脸剧情换装三视图：${lk.label}（${li + 1}/${currentLooks.length}）…`,
          )
          try {
            const generatedLook = await opts.generateLookSheetFn({
              projectId,
              characterId: char.id,
              lookId: lk.lookId,
              label: lk.label,
              outfitDesc: lk.outfitDesc || lk.label,
              sceneTags: lk.sceneTags,
              sourceRefPath: lk.sourceRefPath,
              episodeNo: lk.createdInEpisodeNo || char.firstEpisodeNo || 1,
              isCancelled,
            })
            currentLooks[li] = generatedLook
            charLooksGenerated += 1
            totalLooksGenerated += 1
            // 刷新资产库列表（新生成的换装变体也已入库）
            allCastAssets = await db.select().from(schema.castAssets).orderBy(asc(schema.castAssets.id))
          } catch (err: any) {
            const lErr = `造型「${lk.label}」生成失败：${err?.message || err}`
            lookErrors.push(lErr)
            errors.push(`角色「${char.name}」${lErr}`)
          }
        }

        if (looksDirty) {
          await db.update(schema.remakeCharacters)
            .set({ lookSheetsJson: JSON.stringify(currentLooks), updatedAt: now() })
            .where(eq(schema.remakeCharacters.id, char.id))
        }
      }

      decisions.push({
        characterId: char.id,
        charKey: char.charKey,
        name: char.name,
        action,
        castAssetId: char.castAssetId,
        castAssetName: boundAsset?.name,
        reason,
        looksReused: charLooksReused,
        looksGenerated: charLooksGenerated,
        lookErrors,
      })
    }

    if (opts.recompileProjectSegmentsFn) {
      await reportJob(94, '自动选角完成，正在同步重编译全剧分镜参考槽位与提示词…')
      await opts.recompileProjectSegmentsFn(projectId)
    }

    await reportJob(
      100,
      `自动选角完成：库内匹配 ${reusedFromLibrary} 人 / 新生三视图入库 ${generatedTurnarounds} 人 / 已有 ${alreadyBound} 人；剧情造型复用 ${totalLooksReused} 套 / 同脸换装新出 ${totalLooksGenerated} 套`,
      'completed',
    )

    return {
      projectId,
      styleProfile,
      reusedFromLibrary,
      generatedTurnarounds,
      alreadyBound,
      looksReused: totalLooksReused,
      looksGenerated: totalLooksGenerated,
      decisions,
      errors,
    }
  } catch (err: any) {
    await reportJob(0, err?.message || '自动选角失败', 'failed', err?.message || String(err))
    throw err
  }
}
