/**
 * 复刻工作室 · 视频编辑提示词与多模态素材槽位编译器
 *
 * 严格支持三种模式：
 * 1. Seedance 2.0/2.5 视频编辑（@图片N / @视频1 / @音频N，图槽预算 ≤ 9，先保场景母版与锁定的角色定妆照）
 * 2. HappyWan Edit 视频编辑（图N / 视频1 / 音频N，视频1 强制静音 -an，音频1..N 为角色纯净 3-6s 样音）
 *    - native_spoken 分段：明确指令按等拍英文台词（isochronicText）重绘人物嘴型、克隆音频N音色、原生出英文不重复不乱加词
 *    - external_dub_os 分段：明确锁定人物闭嘴（OS/画外音/无对白动作），导出时铺回外部清晰配音
 * 3. HappyWan Reference 单段 IP 兜底模式（零 视频1！在 edit 命中 IPInfringementSuspect 时无缝切换为纯分镜复刻）
 */
import path from 'node:path'
import {
  isHappyWanModel,
  type CompiledRemakeSlotInput,
  type RemakeDialogueLine,
  type RemakeEditAudioMode,
  type RemakeEpisodeContinuityLink,
  type RemakeLookAsset,
  type RemakeMissingAssetWarning,
  type RemakeReferenceMode,
  type RemakeSegmentAudioMode,
  type RemakeSegmentDirectorPlan,
} from './types.js'

export interface PromptBoundCharacter {
  characterId: number
  charKey: string
  name: string
  lookId: string
  lookAsset: RemakeLookAsset | null
  imagePath: string | null     // 已解析的锁定造型定妆照（优先 lookAsset.imagePath，其次 baseImagePath）
  voiceSamplePath: string | null
  originalLocator: string
}

export interface PromptBoundScene {
  sceneId: number
  sceneKey: string
  name: string
  lightingMood: string
  masterImagePath: string | null
}

export interface PromptBoundProp {
  propId: number
  propKey: string
  name: string
  category: string
  description: string
  masterImagePath: string | null
  stateNotes: string
}

export type CompiledRemakePromptInput = CompiledRemakeSlotInput

export interface CompiledRemakeSegmentPayload {
  prompt: string
  refImagePaths: string[]
  refVideoPath: string | null
  refAudioPaths: string[]
  inputs: CompiledRemakeSlotInput[]
  missingAssets: RemakeMissingAssetWarning[]
  usedReferenceVideo: boolean
}

function normalizeAssetPathKey(p?: string | null): string {
  return String(p || '').trim().replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase()
}

/**
 * 清洗音频氛围与拟音卡点中的「配乐/BGM/弦乐/鼓点」指令，避免与「不要生成背景音乐（无BGM/无配乐）」直接冲突
 */
export function stripBgmMusicMentions(text: string): string {
  const s = String(text || '').trim()
  if (!s) return ''
  const bgmClauseRe = /(?:^|[，,；;。、\s]+)(?:[^，,；;。]*?(?:背景音乐|背景配乐|悬疑配乐|紧张配乐|悲伤配乐|低频配乐|管弦乐|弦乐铺底|弦乐滑音|紧张弦乐|悲伤弦乐|低频鼓点|鼓点推进|音乐压迫感|音乐保持|配乐低频|配乐持续|配乐铺底|伴随配乐|BGM)[^，,；;。]*)/gi
  let cleaned = s.replace(bgmClauseRe, '')
  cleaned = cleaned
    .replace(/(?:伴随|叠加|配以|搭配|加上|夹杂)?(?:低沉|紧张|悲伤|悬疑|低频|压抑|急促|沉重)?(?:的)?(?:背景)?(?:配乐|音乐|弦乐|管弦乐|鼓点|BGM)(?:持续|推进|铺底|加重|增强|烘托[^，,；;。]*)?/gi, '')
    .replace(/^[\s，,；;。、]+|[\s，,；;。、]+$/g, '')
    .replace(/([，,；;。])\1+/g, '$1')
    .replace(/，；|；，/g, '；')
    .trim()
  return cleaned
}

/**
 * 清洗单条拟音卡点，支持 string 或 {t, sfx/sound/desc/...}，并剔除纯裸时间戳（如 "[0.0s]"）及配乐句
 */
export function normalizeSfxBeatEntry(item: unknown): string {
  let txt = ''
  if (typeof item === 'string') {
    txt = item.trim()
  } else if (item && typeof item === 'object') {
    const obj = item as Record<string, unknown>
    const t = String(obj.t || obj.time || obj.timestamp || '').trim()
    const desc = String(obj.sfx || obj.sound || obj.desc || obj.description || obj.event || obj.action || obj.text || '').trim()
    txt = [t ? `[${t.replace(/^\[|\]$/g, '')}]` : '', desc].filter(Boolean).join(' ').trim()
  }
  if (!txt || txt === '[object Object]') return ''
  // 拆出可选前导时间戳，单独清洗描述部分中的 BGM/配乐词
  const tsMatch = txt.match(/^(\[?\s*(?:约)?\d+(?:\.\d+)?\s*(?:s|秒)?(?:\s*[-–~—]\s*\d+(?:\.\d+)?\s*(?:s|秒)?)?\s*\]?)[\s:：-]*(.*)$/i)
  if (tsMatch) {
    const tsPart = tsMatch[1].trim()
    const bodyPart = stripBgmMusicMentions(tsMatch[2] || '').replace(/[。；;，,\s]+$/g, '').trim()
    if (!bodyPart) return '' // 丢弃仅有裸时间戳（如 "[0.0s]"）或纯配乐条目的空卡点！
    const formattedTs = tsPart.startsWith('[') ? tsPart : `[${tsPart}]`
    return `${formattedTs} ${bodyPart}`
  }
  const bodyOnly = stripBgmMusicMentions(txt).replace(/[。；;，,\s]+$/g, '').trim()
  return bodyOnly
}

/**
 * 冲突感知的原片旧发型/旧服装/旧配饰清洗：
 * 仅当所有已绑定目标造型定妆描述中都不包含某原片特定外貌/衣着词时，将其柔和泛化为中性词，
 * 避免 shotBeats / keyPropsSummary 里的原片东亚角色旧衣词与目标定妆照互相打架！
 */
function neutralizeConflictingSourceAttire(text: string, targetLooksConcat: string): string {
  let s = String(text || '').trim()
  if (!s || !targetLooksConcat) return s
  const rules: Array<{ check: RegExp; replace: RegExp; to: string }> = [
    { check: /发髻|丸子头/, replace: /(?:黑色)?(?:湿乱|湿润|凌乱)?发髻/g, to: '湿发' },
    { check: /高马尾|马尾/, replace: /(?:黑色)?(?:高)?马尾(?:辫)?/g, to: '长发' },
    { check: /挂脖/, replace: /(?:蓝灰(?:色)?(?:格纹)?(?:扎染感?)?)?挂脖(?:荷叶边)?短?(?:连衣)?裙/g, to: '连身衣裙' },
    { check: /玫瑰金/, replace: /(?:白色表盘)?玫瑰金(?:色)?腕表/g, to: '腕表' },
    { check: /丝绸套装|提花缎面/, replace: /(?:淡粉色)?(?:提花)?(?:缎面|丝绸)套(?:装|裙)/g, to: '居家正装' },
  ]
  for (const r of rules) {
    if (!r.check.test(targetLooksConcat)) {
      s = s.replace(r.replace, r.to)
    }
  }
  return s
}

const IN_WORLD_DISPLAY_CARRIER_RE = /全息|虚拟影像|虚拟屏|虚拟界面|虚拟面板|系统虚拟|属性面板|状态面板|蓝图面板|系统面板|系统界面|任务面板|商城界面|弹窗界面|手环[^，,。；;]{0,6}屏|警告屏|电子屏|电脑屏|手机屏|监控屏|仪表盘|显示屏|光屏|投影屏|HUD|指示牌|路牌|霓虹招牌|招牌|标牌|铭牌/i

const SOURCE_BEAT_OVERLAY_RE = /[，,、；;：:\s]*(?:画面)?(?:[左右上下底顶中]*侧?)?(?:出现|带有|附带|显示|浮现|弹出)[^，,。；;]*(?:竖排|横排|人物介绍|角色介绍|人物名牌|花字|中文字幕|英文字幕|双语字幕|字幕条|字幕|平台水印|版权免责)[^，,。；;]*/gi

function hasInWorldDisplayCarrier(plan: RemakeSegmentDirectorPlan | null): boolean {
  if (!plan) return false
  if (Array.isArray(plan.inWorldTextReplacements) && plan.inWorldTextReplacements.length > 0) return true
  const hay = [
    plan.actionSummary || '',
    plan.keyPropsSummary || '',
    plan.chineseTextToErase || '',
    ...(Array.isArray(plan.shotBeats) ? plan.shotBeats : []),
  ].join(' ')
  return IN_WORLD_DISPLAY_CARRIER_RE.test(hay)
}

function extractInWorldCarrierHints(plan: RemakeSegmentDirectorPlan | null): string[] {
  if (!plan) return []
  const hits: string[] = []
  const candidates = [
    ...(Array.isArray(plan.shotBeats) ? plan.shotBeats : []),
    plan.actionSummary || '',
  ]
  for (const raw of candidates) {
    const clean = String(raw || '').replace(SOURCE_BEAT_OVERLAY_RE, '').trim()
    if (!clean || !IN_WORLD_DISPLAY_CARRIER_RE.test(clean)) continue
    // 按句读/逗号取核心视觉短句，严禁在词中间硬截断
    const firstClause = clean.split(/[，,。；;]+/).slice(0, 2).join('，').trim()
    const compact = compactBeatLine(firstClause || clean, 42)
    if (compact && !hits.includes(compact)) hits.push(compact)
    if (hits.length >= 1) break
  }
  return hits
}

/**
 * 清洗并压缩原片人物定位词（≤ 28 字），剔除误注入的“欧美/金发/冰蓝眼眸”等目标演员特征，
 * 避免“替换 视频1 中「欧美年轻男性…」为 图1”的自相矛盾与长段服饰重复堆砌。
 */
function compactSourceLocator(raw: string | null | undefined, fallbackName: string): string {
  const s = String(raw || '').trim()
  if (!s) return fallbackName
  const cleanedParts = s
    .replace(/^(?:原片中?的?|视频1中?的?)/, '')
    .split(/[，,；;。]+/)
    .map(p => p
      .replace(/(?:欧美|西方|白人|拉美|金发|碧眼|冰蓝眼眸|浅绿灰眸|祖母绿眸|冷绿眸|冷峻锐利|五官深邃|骨相立体)/g, '')
      .replace(/^[\s的与及、]+|[\s的与及、]+$/g, '')
      .trim())
    .filter(p => p.length >= 2)
  if (!cleanedParts.length) return fallbackName
  let acc = ''
  for (const part of cleanedParts) {
    const next = acc ? `${acc}、${part}` : part
    if (next.length > 28) {
      if (!acc) acc = part.slice(0, 28)
      break
    }
    acc = next
    if (cleanedParts.indexOf(part) >= 1) break
  }
  return acc || fallbackName
}

function compactStyleSummary(targetLocale: string, sceneStyle: string, episodeGenreAndTone: string): string {
  const parts: string[] = []
  const loc = String(targetLocale || '欧美写实电影质感短剧').trim().replace(/[。；;.]+$/g, '')
  if (loc) parts.push(loc)
  const sc = String(sceneStyle || '').trim().replace(/[。；;.]+$/g, '')
  if (sc && !parts.includes(sc)) parts.push(sc.slice(0, 24))
  const genreFirst = String(episodeGenreAndTone || '').trim().split(/[，,。；;]+/)[0]?.trim() || ''
  if (genreFirst && genreFirst.length <= 22 && !parts.some(p => p.includes(genreFirst))) {
    parts.push(genreFirst)
  }
  return parts.join('，')
}

function closeUnbalancedParens(text: string): string {
  let out = text
  const openCn = (out.match(/（/g) || []).length
  const closeCn = (out.match(/）/g) || []).length
  if (openCn > closeCn) out += '）'.repeat(openCn - closeCn)
  const openEn = (out.match(/\(/g) || []).length
  const closeEn = (out.match(/\)/g) || []).length
  if (openEn > closeEn) out += ')'.repeat(openEn - closeEn)
  return out
}

function compactBeatLine(raw: string, maxChars: number): string {
  const s = String(raw || '').trim().replace(/[。；;，,\s]+$/, '')
  if (s.length <= maxChars) return s
  const clauses = s.split(/[，,。；;]+/).map(c => c.trim()).filter(Boolean)
  if (clauses.length > 1) {
    let acc = ''
    for (const c of clauses) {
      const next = acc ? `${acc}，${c}` : c
      if (next.length > maxChars) break
      acc = next
    }
    if (acc.length >= Math.min(8, Math.floor(maxChars * 0.35))) return closeUnbalancedParens(acc)
  }
  const cut = s.slice(0, maxChars)
  const lastSpace = cut.lastIndexOf(' ')
  const trimmed = (lastSpace >= Math.floor(maxChars * 0.6) ? cut.slice(0, lastSpace) : cut).replace(/[，,、；;：\s]+$/, '')
  return closeUnbalancedParens(trimmed)
}

function compactShortTag(raw: string | null | undefined, maxChars: number): string {
  const s = String(raw || '').trim()
  if (!s) return ''
  const first = s.split(/[，,。；;、]+/)[0]?.trim() || s
  return first.length <= maxChars ? first : first.slice(0, maxChars)
}

const EXTERNAL_2D_OVERLAY_CARRIER_RE = /(?:人物名牌|角色名花字|人物介绍|角色介绍|花字|对白字幕|底部.*字幕|顶部.*字幕|中文字幕|英文字幕|双语字幕|字幕条|平台水印|版权免责)/i

function normalizeInWorldTextReplacements(
  items: RemakeSegmentDirectorPlan['inWorldTextReplacements'],
): Array<{ carrier: string; targetText: string }> {
  if (!Array.isArray(items)) return []
  const out: Array<{ carrier: string; targetText: string }> = []
  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    const carrier = String(item.carrier || '').trim().replace(/[。；;，,\s]+$/g, '')
    const targetText = String(item.targetText || '').trim()
    if (carrier && targetText && !EXTERNAL_2D_OVERLAY_CARRIER_RE.test(carrier)) {
      out.push({ carrier, targetText })
    }
  }
  return out
}

function localizeLangZh(targetLanguage: string): string {
  const s = String(targetLanguage || 'English').trim().toLowerCase()
  const map: Record<string, string> = {
    en: '英文', english: '英文', 英语: '英文', 英文: '英文',
    es: '西班牙语', spanish: '西班牙语', 西语: '西班牙语',
    pt: '葡萄牙语', portuguese: '葡萄牙语', 葡语: '葡萄牙语',
    ja: '日语', japanese: '日语', 日语: '日语',
    ko: '韩语', korean: '韩语', 韩语: '韩语',
    fr: '法语', french: '法语', 法语: '法语',
    de: '德语', german: '德语', 德语: '德语',
    ar: '阿拉伯语', arabic: '阿拉伯语',
    id: '印尼语', indonesian: '印尼语',
    th: '泰语', thai: '泰语',
    vi: '越南语', vietnamese: '越南语',
  }
  return map[s] || targetLanguage || '英文'
}

function localizeAspectZh(ar: string): string {
  const s = String(ar || '9:16').trim()
  if (s === '9:16') return '9:16 竖屏'
  if (s === '16:9') return '16:9 横屏电影宽画幅'
  if (s === '3:4') return '3:4 竖画幅'
  if (s === '4:3') return '4:3 横画幅'
  if (s === '1:1') return '1:1 方形画幅'
  return `${s} 画幅`
}

export function buildRemakeVideoEditPrompt(opts: {
  model: string
  referenceMode: RemakeReferenceMode
  aspectRatio: string
  targetLanguage: string
  targetLocale: string
  sceneStyle: string
  episodeGenreAndTone: string
  segmentIndex: number
  startSec: number
  endSec: number
  durationSec: number
  audioMode: RemakeSegmentAudioMode
  sourceSilentClipPath: string | null
  /** 视频编辑输入参考视频的音轨来源：dubbed(已换英文人声+原BGM/音效) | source(保留中文原声) | silent(静音 -an) */
  editAudioSource?: RemakeEditAudioMode
  /** 兼容旧入参：保留原片中文音轨（当未传 editAudioSource 时回退判定） */
  keepSourceAudioInEdit?: boolean
  characters: PromptBoundCharacter[]
  scenes: PromptBoundScene[]
  props: PromptBoundProp[]
  dialogueLines: RemakeDialogueLine[]
  directorPlan: RemakeSegmentDirectorPlan | null
  continuityNote?: string
  safetyRewrite?: boolean
  qaRetryHint?: string
  promptAppend?: string
}): CompiledRemakeSegmentPayload {
  const isHw = isHappyWanModel(opts.model)
  const isEditMode = opts.referenceMode === 'edit'
  const useRefVideo = isEditMode && Boolean(opts.sourceSilentClipPath)
  const resolvedEditAudio: RemakeEditAudioMode = useRefVideo
    ? (opts.editAudioSource || (opts.keepSourceAudioInEdit ? 'source' : 'silent'))
    : 'silent'
  const isDubbedAudioRef = useRefVideo && resolvedEditAudio === 'dubbed'
  const keepSourceAudio = useRefVideo && resolvedEditAudio === 'source'
  const imgPrefix = isHw ? '图' : '@图片'
  const vidRef = isHw ? '视频1' : '@视频1'
  const audPrefix = isHw ? '音频' : '@音频'
  const maxTotalImages = isHw ? 10 : 9
  const maxAudios = isHw ? 2 : 2 // 纯分镜复刻模式下最多绑 2 条样音（避免总时长超过 15s）；视频编辑模式不绑样音

  const refImagePaths: string[] = []
  const refAudioPaths: string[] = []
  const inputs: CompiledRemakeSlotInput[] = []
  const missingAssets: RemakeMissingAssetWarning[] = []
  const imagePathToTag = new Map<string, string>()

  const isUnmanned = Boolean(opts.directorPlan?.isUnmannedShot) || (!opts.characters.length && Boolean(opts.directorPlan))

  // 1) 预算安全图槽分配（严格按路径去重，杜绝同一张 PNG 占据两个不同 @图片N 槽位！）：
  // 先对主/副场景按路径去重后扣留场景母版槽位（1~2张），再装活跃角色锁定造型定妆图，剩余槽位装核心道具图卡
  const dedupedValidScenes: PromptBoundScene[] = []
  const seenScenePaths = new Set<string>()
  for (const sc of opts.scenes.slice(0, 2)) {
    if (!sc.masterImagePath) {
      missingAssets.push({
        role: 'scene',
        entityId: sc.sceneId,
        entityKey: sc.sceneKey,
        label: sc.name,
        reason: '场景母版尚未绑定或生成，当前未进入参考图槽位',
      })
      continue
    }
    const pKey = normalizeAssetPathKey(sc.masterImagePath)
    if (seenScenePaths.has(pKey)) continue
    seenScenePaths.add(pKey)
    dedupedValidScenes.push(sc)
  }
  const reservedSceneSlots = dedupedValidScenes.length
  const charBudget = Math.max(0, maxTotalImages - reservedSceneSlots)

  const charTagById = new Map<number, string>()
  const charTagByKey = new Map<string, string>()
  const charAudioTagById = new Map<number, string>()
  const charAudioTagByKey = new Map<string, string>()

  const boundChars = isUnmanned ? [] : opts.characters.slice(0, charBudget)
  for (const ch of boundChars) {
    if (ch.imagePath) {
      const pKey = normalizeAssetPathKey(ch.imagePath)
      const existingTag = imagePathToTag.get(pKey)
      if (existingTag) {
        charTagById.set(ch.characterId, existingTag)
        charTagByKey.set(ch.charKey.toLowerCase(), existingTag)
        continue
      }
      refImagePaths.push(ch.imagePath)
      const slot = refImagePaths.length
      const tag = `${imgPrefix}${slot}`
      imagePathToTag.set(pKey, tag)
      charTagById.set(ch.characterId, tag)
      charTagByKey.set(ch.charKey.toLowerCase(), tag)
      const hasLockedLook = Boolean(ch.lookAsset?.imagePath)
      const epsLabel = ch.lookAsset?.usedEpisodes?.length ? `EP ${ch.lookAsset.usedEpisodes.join(',')}` : ''
      inputs.push({
        kind: 'image',
        slot,
        tag,
        role: hasLockedLook ? 'character_look' : 'character_base',
        entityId: ch.characterId,
        entityKey: hasLockedLook ? `${ch.charKey}#${ch.lookId}` : ch.charKey,
        lookId: ch.lookId,
        label: ch.lookAsset?.label ? `${ch.name} · ${ch.lookAsset.label}` : ch.name,
        subLabel: hasLockedLook
          ? `跨集锁定造型${epsLabel ? ` (${epsLabel})` : ''}`
          : '演员库基础定妆照（仅锁五官，按文本穿搭）',
        path: ch.imagePath,
      })
    } else {
      missingAssets.push({
        role: 'character',
        entityId: ch.characterId,
        entityKey: ch.charKey,
        lookId: ch.lookId,
        label: ch.lookAsset?.label ? `${ch.name} · ${ch.lookAsset.label}` : ch.name,
        reason: '角色尚未从资产库选角或生成定妆照，未进入参考图槽位',
      })
    }
  }

  // 2) 绑定主/副场景母版（绝对不会被截断，且已按 imagePath 去重）
  const sceneTags: Array<{ scene: PromptBoundScene; tag: string }> = []
  for (const sc of dedupedValidScenes) {
    if (!sc.masterImagePath) continue
    const pKey = normalizeAssetPathKey(sc.masterImagePath)
    const existingTag = imagePathToTag.get(pKey)
    if (existingTag) {
      sceneTags.push({ scene: sc, tag: existingTag })
      continue
    }
    refImagePaths.push(sc.masterImagePath)
    const slot = refImagePaths.length
    const tag = `${imgPrefix}${slot}`
    imagePathToTag.set(pKey, tag)
    sceneTags.push({ scene: sc, tag })
    inputs.push({
      kind: 'image',
      slot,
      tag,
      role: 'scene_master',
      entityId: sc.sceneId,
      entityKey: sc.sceneKey,
      label: sc.name,
      subLabel: sc.lightingMood ? `场景母版 · ${sc.lightingMood.slice(0, 22)}` : '跨集欧美场景母版',
      path: sc.masterImagePath,
    })
  }

  // 3) 剩余图槽绑定跨集核心 Hero Prop 道具参考图卡（若与已绑场景/角色共用同一文件，直接复用已有槽位不重复上传！）
  const propTags: Array<{ prop: PromptBoundProp; tag: string }> = []
  const propBudget = Math.max(0, maxTotalImages - refImagePaths.length)
  for (const pr of opts.props) {
    if (!pr.masterImagePath) {
      missingAssets.push({
        role: 'prop',
        entityId: pr.propId,
        entityKey: pr.propKey,
        label: pr.name,
        reason: '核心道具尚未绑定或生成参考图卡',
      })
    }
  }
  let propSlotsAdded = 0
  for (const pr of opts.props.filter(p => Boolean(p.masterImagePath))) {
    if (!pr.masterImagePath) continue
    const pKey = normalizeAssetPathKey(pr.masterImagePath)
    const existingTag = imagePathToTag.get(pKey)
    if (existingTag) {
      propTags.push({ prop: pr, tag: existingTag })
      continue
    }
    if (propSlotsAdded >= propBudget) break
    propSlotsAdded += 1
    refImagePaths.push(pr.masterImagePath)
    const slot = refImagePaths.length
    const tag = `${imgPrefix}${slot}`
    imagePathToTag.set(pKey, tag)
    propTags.push({ prop: pr, tag })
    inputs.push({
      kind: 'image',
      slot,
      tag,
      role: 'prop_master',
      entityId: pr.propId,
      entityKey: pr.propKey,
      label: pr.name,
      subLabel: pr.stateNotes ? `核心道具 · ${pr.stateNotes.slice(0, 22)}` : `核心道具 (${pr.category})`,
      path: pr.masterImagePath,
    })
  }

  // 4) 绑定参考视频（edit 模式根据开关传入 480p 原声或 480p 静音 -an 原片切片；reference 模式绝不传参考视频）
  const refVideoPath = useRefVideo ? opts.sourceSilentClipPath : null
  if (refVideoPath) {
    inputs.push({
      kind: 'video',
      slot: 1,
      tag: vidRef,
      role: isDubbedAudioRef
        ? 'reference_video_dubbed'
        : (keepSourceAudio ? 'reference_video_with_audio' : 'reference_video_silent'),
      label: isDubbedAudioRef
        ? `原片第 ${opts.segmentIndex} 段 480p 译制有声底片（已换${localizeLangZh(opts.targetLanguage)}人声+原BGM/音效）`
        : (keepSourceAudio
          ? `原片第 ${opts.segmentIndex} 段 480p 原声视频（保留原BGM+音效）`
          : `原片第 ${opts.segmentIndex} 段 480p 静音视频`),
      subLabel: isDubbedAudioRef
        ? `${opts.startSec.toFixed(1)}s–${opts.endSec.toFixed(1)}s (${opts.durationSec.toFixed(1)}s · 480p 已替换目标语种音轨)`
        : (keepSourceAudio
          ? `${opts.startSec.toFixed(1)}s–${opts.endSec.toFixed(1)}s (${opts.durationSec.toFixed(1)}s · 480p 保留原BGM与音效)`
          : `${opts.startSec.toFixed(1)}s–${opts.endSec.toFixed(1)}s (${opts.durationSec.toFixed(1)}s · 480p 静音 -an)`),
      path: refVideoPath,
    })
  }

  // 5) 视频编辑模式（edit）不传任何音色参考音频（说话时直接改目标语种并重绘嘴型，彻底消除 >15s 音频超限报错）；
  //    仅在纯分镜复刻模式（reference）且启用 native_spoken 时按需绑定开口角色纯净样音（音频1..N）
  const onscreenLines = opts.dialogueLines.filter(
    l => l.mode === 'spoken' && (l.visibility === 'onscreen' || l.visibility === 'partial_offscreen'),
  )
  const needsNativeVoice = opts.audioMode === 'native_spoken' && onscreenLines.length > 0
  const shouldBindVoiceSamples = !isEditMode && needsNativeVoice
  if (shouldBindVoiceSamples) {
    // 严格只为本段真正开口说话的角色分配纯净单人样音（绝不把闭嘴旁观者的音色塞进 @音频N 误导模型！）
    const speakingCharIds = new Set<number>(
      onscreenLines.map(l => Number(l.visibleSpeakerCharId || 0)).filter(Boolean),
    )
    const speakingSpeakerNames = new Set<string>(
      onscreenLines.map(l => String(l.speaker || '').trim().toLowerCase()).filter(Boolean),
    )
    const orderedVoiceChars = opts.characters.filter(
      c => speakingCharIds.has(c.characterId)
        || speakingSpeakerNames.has(c.charKey.toLowerCase())
        || speakingSpeakerNames.has(c.name.toLowerCase()),
    )
    const seenAudioPaths = new Set<string>()
    for (const ch of orderedVoiceChars) {
      if (!ch.voiceSamplePath) {
        if (speakingCharIds.has(ch.characterId)) {
          missingAssets.push({
            role: 'voice',
            entityId: ch.characterId,
            entityKey: ch.charKey,
            label: `${ch.name} 音色样音`,
            reason: '纯分镜复刻模式下开口说话角色尚未绑定纯净音色样本，将由模型按角色特征自然发声',
          })
        }
        continue
      }
      if (refAudioPaths.length >= maxAudios) continue
      if (seenAudioPaths.has(ch.voiceSamplePath)) {
        const idxExist = refAudioPaths.indexOf(ch.voiceSamplePath) + 1
        const tag = `${audPrefix}${idxExist}`
        charAudioTagById.set(ch.characterId, tag)
        charAudioTagByKey.set(ch.charKey.toLowerCase(), tag)
        continue
      }
      seenAudioPaths.add(ch.voiceSamplePath)
      refAudioPaths.push(ch.voiceSamplePath)
      const slot = refAudioPaths.length
      const tag = `${audPrefix}${slot}`
      charAudioTagById.set(ch.characterId, tag)
      charAudioTagByKey.set(ch.charKey.toLowerCase(), tag)
      inputs.push({
        kind: 'audio',
        slot,
        tag,
        role: 'voice_sample',
        entityId: ch.characterId,
        entityKey: ch.charKey,
        label: `${ch.name} 纯净样音`,
        subLabel: path.basename(ch.voiceSamplePath),
        path: ch.voiceSamplePath,
      })
    }
  }

  // ─── 组装 HappyWan 精炼高权重四段式提示词（总长精控，去字幕与虚拟界面转目标语种置顶！） ───
  const arZh = localizeAspectZh(opts.aspectRatio)
  const langZh = localizeLangZh(opts.targetLanguage)
  const mergedStyle = compactStyleSummary(opts.targetLocale, opts.sceneStyle, opts.episodeGenreAndTone)
  const plan = opts.directorPlan
  const inWorldTexts = normalizeInWorldTextReplacements(plan?.inWorldTextReplacements)
  const hasInWorldUi = inWorldTexts.length > 0 || hasInWorldDisplayCarrier(plan)
  const uiHints = inWorldTexts.length === 0 && hasInWorldUi ? extractInWorldCarrierHints(plan) : []

  const lines: string[] = []

  // 1) 顶部核心编辑指令（最高注意力区：参考底片 + 强制去字幕 + 仅在确有虚拟界面/标牌时才注入画面中文转目标语种，避免普通镜头诱发假全息面板与双语字幕！）
  if (useRefVideo) {
    if (!isHw) {
      // Seedance 2.5 / 2.6 视频编辑模式偏强保原视频像素与动作：必须显式点名删除底部字幕/角标水印，并声明重绘人物五官与唇形
      lines.push(
        `对 ${vidRef} 进行${arZh}${mergedStyle}视频编辑：保留 ${vidRef} 的切镜、景别、运镜轨迹与人物身体动作节奏，不要慢动作；重绘人物五官与说话唇形。`,
        `【删除字幕与水印】彻底删除 ${vidRef} 画面底部全部中文字幕以及左上角、右下角所有文字与水印，用原场景底图纹理自然无缝修补；全片严禁保留或新增任何中英文字幕、气泡字、台标或文字叠加。`,
      )
    } else {
      lines.push(
        `基于 ${vidRef} 做${arZh}${mergedStyle}视频编辑，沿用 ${vidRef} 的切镜、景别、运镜与动作节奏，不要慢动作。`,
        `【去字幕】彻底清除 ${vidRef} 画面底部与顶部硬字幕、花字及水印，自然补全底图，全片纯净无字幕无水印。`,
      )
    }
    if (inWorldTexts.length > 0) {
      lines.push(
        `【画面中文转${langZh}】保留 ${vidRef} 中系统虚拟界面、全息面板、电子屏幕与标牌的原发光框架与版式（严禁留汉字或擦成空白空框），按以下${langZh}重绘：`,
      )
      for (const item of inWorldTexts) {
        lines.push(`- ${item.carrier}：统一以清晰${langZh}显示 "${item.targetText}"`)
      }
    } else if (hasInWorldUi) {
      const hintSuffix = uiHints.length ? `（${uiHints[0]}）` : ''
      lines.push(
        `【画面中文转${langZh}】本段含系统虚拟界面/全息面板${hintSuffix}：完整保留原发光框架、特效与版式，将面板及画面内全部中文标题、姓名、属性、状态与标牌统一翻译重绘为清晰地道的${langZh}文字（严禁留汉字，严禁擦成空白空框）。`,
      )
    }
  } else {
    lines.push(
      `纯分镜复刻模式（无参考视频输入）：${arZh}${mergedStyle}，按下方分镜节拍还原景别与动作，不要慢动作。`,
      `【画面纯净】全片纯净无字幕无水印无白底边框${hasInWorldUi ? `；镜头内系统虚拟界面、全息面板、电子屏幕或标牌统一以清晰${langZh}文字呈现，严禁出现汉字或空白空框` : ''}。`,
    )
    if (inWorldTexts.length > 0) {
      for (const item of inWorldTexts) {
        lines.push(`- ${item.carrier}：统一以清晰${langZh}显示 "${item.targetText}"`)
      }
    }
  }

  // 2) 人物、场景与核心道具 1:1 锁死（精炼直接，杜绝重复服饰堆砌，多人强制加防串脸锁！）
  lines.push('【主体与场景锁定】')
  if (isUnmanned) {
    const sAll = sceneTags.map(s => s.tag).join(' / ') || '目标欧美场景风格'
    lines.push(`- 无人空镜/纯物特写：严禁凭空加入人物，环境按 ${sAll} 统一。`)
  } else {
    const lockedMappings: string[] = []
    let personIdx = 0
    for (const ch of boundChars) {
      const cTag = charTagById.get(ch.characterId)
      if (!cTag) continue
      personIdx += 1
      lockedMappings.push(`人物${personIdx} ${ch.name}=${cTag}`)
      const hasLockedLook = Boolean(ch.lookAsset?.imagePath)
      const locator = compactSourceLocator(ch.originalLocator, ch.name)
      const lookTitle = ch.lookAsset?.label ? `（${ch.lookAsset.label}）` : ''

      if (hasLockedLook) {
        lines.push(
          useRefVideo
            ? `- 人物${personIdx}【${ch.name}】→ ${cTag}${lookTitle}：替换 ${vidRef} 中「${locator}」，锁死五官与服装，不串脸不换衣，去除参考图白底边框与无关背景。`
            : `- 人物${personIdx}【${ch.name}】→ ${cTag}${lookTitle}：锁死五官与服装，不串脸不换衣，去白底边框。`,
        )
      } else if (ch.lookAsset?.outfitDesc) {
        const shortOutfit = compactBeatLine(ch.lookAsset.outfitDesc, 36)
        lines.push(
          useRefVideo
            ? `- 人物${personIdx}【${ch.name}】→ ${cTag}：替换 ${vidRef} 中「${locator}」，仅锁定 ${cTag} 五官面容（排除原图服装），改穿「${ch.lookAsset.label}：${shortOutfit}」，去除参考图白底边框与无关背景。`
            : `- 人物${personIdx}【${ch.name}】→ ${cTag}：仅锁定 ${cTag} 五官面容（排除原图服装），穿「${ch.lookAsset.label}：${shortOutfit}」，去白底边框。`,
        )
      } else {
        lines.push(
          useRefVideo
            ? `- 人物${personIdx}【${ch.name}】→ ${cTag}：替换 ${vidRef} 中「${locator}」，锁定五官与造型，不串脸，去除参考图白底边框与无关背景。`
            : `- 人物${personIdx}【${ch.name}】→ ${cTag}：锁定五官与造型，不串脸，去白底边框。`,
        )
      }
    }
    if (lockedMappings.length >= 2) {
      lines.push(
        `- 【多人防串脸锁】共 ${lockedMappings.length} 人同框（${lockedMappings.join('，')}），按${useRefVideo ? ` ${vidRef} ` : '画面'}位置与动作严格一对一锁定，严禁串脸或互换服装。`,
      )
    }
  }

  if (sceneTags.length > 1) {
    const scDesc = sceneTags.map(s => `${s.tag}（${s.scene.name}）`).join('、')
    lines.push(
      useRefVideo
        ? `- 双场景 → ${scDesc}：随 ${vidRef} 切镜同步切换，严禁空景吞人。`
        : `- 双场景 → ${scDesc}：按分镜节拍精准切换，光影统一。`,
    )
  } else if (sceneTags.length === 1) {
    const s0 = sceneTags[0]
    lines.push(
      useRefVideo
        ? `- 场景 → ${s0.tag}（${s0.scene.name}）：仅替换环境质感与光影，严禁空景吞人。`
        : `- 场景 → ${s0.tag}（${s0.scene.name}）：沿用建筑与光影，不沿用无人静止态。`,
    )
  }

  if (propTags.length) {
    const pList = propTags.map(p => `${p.tag}（${p.prop.name}）`).join('、')
    lines.push(`- 道具 → ${pList}：保持外观一致，去白底。`)
  }

  if (opts.continuityNote) {
    lines.push(`- 连贯状态：${compactBeatLine(opts.continuityNote, 50)}`)
  }

  // 3) 分镜节拍（纯分镜 reference 模式完整输出；视频编辑 edit 模式由 视频1 承载动作运镜，仅无人物/无对白段保留简短动作锚点！）
  const lockedLooksConcat = boundChars
    .filter(c => Boolean(c.lookAsset?.imagePath && c.lookAsset?.outfitDesc))
    .map(c => `${c.lookAsset?.label || ''} ${c.lookAsset?.outfitDesc || ''}`)
    .join(' ')

  if (plan?.shotBeats?.length) {
    const cleanBeats = plan.shotBeats
      .map(b => neutralizeConflictingSourceAttire(
        String(b || '')
          .replace(SOURCE_BEAT_OVERLAY_RE, '')
          .replace(/([，,；;。])\1+/g, '$1')
          .replace(/[，,；;：\s]+$/g, '')
          .trim(),
        lockedLooksConcat,
      ))
      .filter(Boolean)
    if (cleanBeats.length) {
      if (!useRefVideo) {
        lines.push('【逐镜分镜节拍】')
        lines.push(`- ${cleanBeats.join(' -> ')}`)
      } else if (!boundChars.length && !opts.dialogueLines.length) {
        // edit 模式下仅无角色无对白动作段保留 1-2 条极简动作锚点；正常有人物有对白段由 视频1 直接驱动，不再重复赘述运镜！
        const conciseBeats = cleanBeats.slice(0, 2).map(b => compactBeatLine(b, 42))
        lines.push(`- 动作锚点：${conciseBeats.join(' -> ')}`)
      }
    }
  } else if (!useRefVideo && plan?.actionSummary) {
    lines.push(`- 画面动作：${compactBeatLine(plan.actionSummary, 72)}`)
  }
  if (!useRefVideo && plan?.keyPropsSummary) {
    lines.push(`- 实体道具细节：${compactBeatLine(neutralizeConflictingSourceAttire(plan.keyPropsSummary, lockedLooksConcat), 54)}`)
  }

  // 4) 对白、口型与声音控制（核心规则声明一次，逐句极简时间戳不重复废话！）
  lines.push(`【对白与声音】`)
  if (needsNativeVoice) {
    if (isDubbedAudioRef) {
      lines.push(
        !isHw
          ? `- 完整保留 ${vidRef} 音轨中的${langZh}配音人声、原片背景音乐（BGM）与物理音效（不改词、不换声线）。忽略 ${vidRef} 原画面中人物原有的嘴部开合动作，严格按 ${vidRef} 当前音轨的${langZh}语音发音与节奏重新驱动开口角色的唇形与下颌微表情（非说话人保持闭嘴）；严禁将下方台词渲染成画面字幕：`
          : `- ${vidRef} 音轨已提前替换为目标${langZh}人声配音、原片背景音乐（BGM）与物理音效：完整沿用 ${vidRef} 的角色音色、${langZh}对白节奏、BGM 与物理音效，不要改词也不要重新发明声线；严格按 ${vidRef} 中的${langZh}人声同步重绘开口角色嘴型（非说话人闭嘴，严禁渲染成画面字幕）：`,
      )
    } else if (keepSourceAudio) {
      const richAtmo = compactShortTag(plan?.audioAtmosphere, 22) || '原片环境声'
      lines.push(
        !isHw
          ? `- 保留 ${vidRef} 原片背景音乐（BGM）与物理音效（${richAtmo}），替换掉原中文人声为自然地道${langZh}对白；忽略 ${vidRef} 原画面嘴部动作，严格按新${langZh}发音重新驱动开口角色唇形（非说话人闭嘴，严禁将台词渲染成画面字幕）：`
          : `- 保留并延续 ${vidRef} 原片背景音乐（BGM）与物理音效（${richAtmo}），彻底替换掉 ${vidRef} 中的原片中文人声对白：直接将开口角色改为自然地道${langZh}并同步重绘嘴型（无音色参考，非说话人闭嘴，严禁重复念同一句台词或乱加词）：`,
      )
    } else {
      const cleanAtmo = compactShortTag(stripBgmMusicMentions(plan?.audioAtmosphere || ''), 20) || '自然环境声'
      lines.push(
        useRefVideo
          ? (!isHw
            ? `- 静音输入，不要生成背景音乐（无BGM/无配乐），保留${cleanAtmo}；忽略 ${vidRef} 原画面嘴部动作，直接按下方${langZh}台词生成自然地道语音并同步重绘开口角色唇形（非说话人闭嘴，严禁将台词渲染成画面字幕）：`
            : `- 静音输入 -an，不要生成背景音乐（无BGM/无配乐），保留${cleanAtmo}；直接将开口角色改为自然地道${langZh}并同步重绘嘴型（无音色参考，非说话人闭嘴，严禁重复念同一句台词或乱加词）：`)
          : `- 原生${langZh}直出，不要生成背景音乐（无BGM/无配乐），保留干净人声与${cleanAtmo}（非说话人闭嘴，严禁重复念同一句台词，严禁将台词渲染成画面字幕）：`,
      )
    }
    for (const ln of opts.dialogueLines) {
      const r0 = Math.max(0, ln.startSec - opts.startSec)
      const r1 = Math.min(opts.durationSec, Math.max(r0 + 0.25, ln.endSec - opts.startSec))
      const chId = Number(ln.visibleSpeakerCharId || 0)
      const cTag = (chId ? charTagById.get(chId) : undefined) || charTagByKey.get(ln.speaker.toLowerCase())
      const aTag = !isEditMode
        ? ((chId ? charAudioTagById.get(chId) : undefined) || charAudioTagByKey.get(ln.speaker.toLowerCase()))
        : undefined
      const who = cTag ? `${ln.speaker}（${cTag}）` : ln.speaker
      const voicePart = aTag ? `、复刻${aTag}` : ''
      const emoShort = ln.emotion ? `、${compactShortTag(ln.emotion, 10)}` : ''
      const spokenText = (ln.isochronicText || ln.targetText || '').trim()

      if (ln.mode === 'os' || ln.visibility === 'offscreen') {
        lines.push(`- [${r0.toFixed(1)}s-${r1.toFixed(1)}s] 画外音/OS：人物闭嘴。`)
      } else if (ln.visibility === 'partial_offscreen') {
        lines.push(`- [${r0.toFixed(1)}s-${r1.toFixed(1)}s] ${who}${voicePart}${emoShort}（仅正脸开口）："${spokenText}"`)
      } else {
        lines.push(`- [${r0.toFixed(1)}s-${r1.toFixed(1)}s] ${who}${voicePart}${emoShort}："${spokenText}"`)
      }
    }
  } else {
    lines.push(
      isDubbedAudioRef
        ? `- 本段无正脸对白：${isUnmanned ? '保持纯净环境画面' : '出镜人物自然闭嘴'}；完整保留并延续 ${vidRef} 音轨中的${langZh}画外音/旁白、原片背景音乐（BGM）与物理环境音效，不要删改声音。`
        : (keepSourceAudio
          ? `- 本段无正脸对白：${isUnmanned ? '保持纯净环境画面' : '出镜人物自然闭嘴'}；完整保留并延续 ${vidRef} 中的原片背景音乐（BGM）与物理环境音效，仅去中文人声。`
          : `- 本段无正脸对白：${isUnmanned ? '保持纯净环境画面' : '出镜人物自然闭嘴'}；不要生成背景音乐或多余人声。`),
    )
  }

  // 精简物理拟音与非对白嘴部动作豁免（edit 对白段限 2 条短拟音防稀释，确保不截断词尾）
  const extraAudioParts: string[] = []
  if (plan?.sfxBeats?.length) {
    const maxSfx = (useRefVideo && needsNativeVoice) ? 2 : 3
    const cleanSfx = (plan.sfxBeats as unknown[])
      .map(normalizeSfxBeatEntry)
      .filter(Boolean)
      .slice(0, maxSfx)
      .map(s => compactBeatLine(s, 28))
    if (cleanSfx.length) {
      extraAudioParts.push(`物理拟音：${cleanSfx.join('；')}`)
    }
  }
  if (plan?.nonSpeechMouthEvents?.length) {
    const charNameByKey = new Map<string, string>()
    for (const ch of boundChars) {
      charNameByKey.set(ch.charKey.toLowerCase(), ch.name)
      charNameByKey.set(ch.name.toLowerCase(), ch.name)
    }
    const nsm = plan.nonSpeechMouthEvents
      .map((e) => {
        if (typeof e === 'string') return e.trim().replace(/[。；;，,\s]+$/g, '')
        if (!e || typeof e !== 'object') return ''
        const t = String(e.t || '').trim()
        const chRaw = String(e.character || '').trim()
        const ch = charNameByKey.get(chRaw.toLowerCase()) || chRaw
        const act = String(e.action || '').trim().replace(/[。；;，,\s]+$/g, '')
        const parts = [t ? `[${t.replace(/^\[|\]$/g, '')}]` : '', ch, act].filter(Boolean)
        return parts.join(' ').trim()
      })
      .filter(Boolean)
      .slice(0, 2)
      .join('；')
    if (nsm) {
      extraAudioParts.push(`非对白嘴部动作（纯表情不出字）：${nsm}`)
    }
  }
  if (extraAudioParts.length) {
    lines.push(`- ${extraAudioParts.join(' | ')}`)
  }

  if (opts.safetyRewrite) {
    lines.push('- 安全合规：克制电影镜头语言与合规着装，避免血腥暴露特写。')
  }
  if (opts.qaRetryHint?.trim()) {
    lines.push(`- 质检必改：${opts.qaRetryHint.trim()}`)
  }
  if (opts.promptAppend?.trim()) {
    lines.push(`- 人工微调：${opts.promptAppend.trim()}`)
  }

  return {
    prompt: lines.join('\n'),
    refImagePaths,
    refVideoPath,
    refAudioPaths,
    inputs,
    missingAssets,
    usedReferenceVideo: useRefVideo,
  }
}

export function formatRemakePromptsMarkdown(opts: {
  projectTitle: string
  episodeNo: number
  episodeTitle: string
  targetLanguage: string
  videoModel: string
  directorModel?: string | null
  episodeGenreAndTone: string
  continuityLink?: RemakeEpisodeContinuityLink | null
  characters: Array<{ charKey: string; name: string; looks: RemakeLookAsset[]; voiceSamplePath?: string | null; firstEpisodeNo?: number }>
  scenes: Array<{ sceneKey: string; name: string; masterImagePath?: string | null; firstEpisodeNo: number }>
  props: Array<{ propKey: string; name: string; category: string; stateNotes?: string | null; masterImagePath?: string | null; firstEpisodeNo?: number }>
  segments: Array<{
    segmentIndex: number
    startSec: number
    endSec: number
    durationSec: number
    audioMode: string
    compiledPrompt: string
    promptOverride?: string | null
    inputs?: CompiledRemakeSlotInput[]
    adoptedModel?: string | null
    fallbackReason?: string | null
    visualQaScore?: number | null
    audioQaScore?: number | null
  }>
}): string {
  const modeLabel: Record<string, string> = {
    series_opening: '开篇建档（第1集）',
    seamless_continuation: '无缝场景衔接（紧接上集结尾时空）',
    scene_cut_non_contiguous: '非衔接换场跳切（新时空/新场景）',
    flashback_or_mixed: '回忆闪回 / 多线穿插',
  }
  const out: string[] = [
    `# 复刻工作室分镜提示词总表 · ${opts.projectTitle} 第 ${opts.episodeNo} 集（${opts.episodeTitle}）`,
    '',
    `- **目标语种**：\`${opts.targetLanguage}\` | **视频模型**：\`${opts.videoModel}\`${opts.directorModel ? ` | **拉片导演模型**：\`${opts.directorModel}\`` : ''} | **分段数**：\`${opts.segments.length}\``,
    `- **剧集题材与光影氛围**：${opts.episodeGenreAndTone || '自动识别'}`,
  ]
  if (opts.continuityLink) {
    out.push(
      `- **跨集衔接判定**：\`${modeLabel[opts.continuityLink.mode] || opts.continuityLink.mode}\` — ${opts.continuityLink.reason || ''}`,
      opts.continuityLink.reusedAssetsSummary ? `- **跨集复用资产**：${opts.continuityLink.reusedAssetsSummary}` : '',
      opts.continuityLink.plotSummary ? `- **本集剧情摘要**：${opts.continuityLink.plotSummary}` : '',
    )
  }
  out.push(
    '',
    '## 一、跨集资产圣经（Series Continuity Bible）',
    '',
    '### 1. 演员与跨集锁定造型定妆照',
  )
  const visibleChars = opts.characters.filter(c => (c.firstEpisodeNo ?? 1) <= opts.episodeNo)
  const visibleScenes = opts.scenes.filter(s => (s.firstEpisodeNo ?? 1) <= opts.episodeNo)
  const visibleProps = opts.props.filter(p => (p.firstEpisodeNo ?? 1) <= opts.episodeNo)
  for (const c of visibleChars) {
    const epLooks = c.looks.filter(l => (l.createdInEpisodeNo ?? 1) <= opts.episodeNo)
    const lkStr = epLooks.map(l => `\`${c.charKey}#${l.lookId}\`(${l.label}${l.imagePath ? '·已定妆' : '·待生成'})`).join('、') || '基础造型'
    out.push(`- **${c.name}** (\`${c.charKey}\`) · 音色样音：${c.voiceSamplePath ? '已绑定' : '未绑定'} · 造型：${lkStr}`)
  }
  out.push('', '### 2. 跨集场景母版')
  for (const s of visibleScenes) {
    out.push(`- **${s.name}** (\`${s.sceneKey}\`) · 首次建档于第 ${s.firstEpisodeNo} 集 · 母版：${s.masterImagePath ? `\`${s.masterImagePath}\`` : '待生成'}`)
  }
  out.push('', '### 3. 跨集核心道具与连续状态')
  for (const p of visibleProps) {
    out.push(`- **${p.name}** (\`${p.propKey}\` · ${p.category}) · 状态：${p.stateNotes || '完好'} · 图卡：${p.masterImagePath ? `\`${p.masterImagePath}\`` : '待生成'}`)
  }

  out.push('', '## 二、逐段参考素材映射与视频编辑提示词', '')
  for (const seg of opts.segments) {
    const qaLine = [
      seg.adoptedModel ? `命中模型=\`${seg.adoptedModel}\`` : '待渲染',
      seg.fallbackReason ? `备注=${seg.fallbackReason}` : '',
      seg.visualQaScore != null ? `视觉QA=${seg.visualQaScore}/10` : '',
      seg.audioQaScore != null ? `语音WER匹配=${Math.round(seg.audioQaScore * 100)}%` : '',
    ].filter(Boolean).join(' | ')
    out.push(
      `### 第 ${String(seg.segmentIndex).padStart(2, '0')} 段 \`[${seg.startSec.toFixed(2)}s - ${seg.endSec.toFixed(2)}s]\`（${seg.durationSec.toFixed(2)}s · 音轨模式 \`${seg.audioMode}\`）`,
      `- ${qaLine}`,
    )
    if (seg.inputs?.length) {
      out.push('- **参考素材 1:1 槽位对照**：')
      for (const inp of seg.inputs) {
        out.push(`  - \`${inp.tag}\` → **${inp.label}**${inp.subLabel ? `（${inp.subLabel}）` : ''} · \`${inp.path}\``)
      }
    }
    out.push(
      '',
      '```text',
      (seg.promptOverride || seg.compiledPrompt || '').trim(),
      '```',
      '',
    )
  }
  return out.filter(x => x !== undefined).join('\n')
}
