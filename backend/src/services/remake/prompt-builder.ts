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

const IN_WORLD_DISPLAY_CARRIER_RE = /全息|虚拟影像|虚拟屏|虚拟界面|虚拟面板|属性面板|状态面板|蓝图面板|系统面板|系统界面|手环[^，,。；;]{0,6}屏|警告屏|电子屏|电脑屏|手机屏|监控屏|仪表盘|显示屏|光屏|投影屏|HUD|指示牌|路牌|霓虹招牌|招牌|标牌|铭牌/i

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

function normalizeInWorldTextReplacements(
  items: RemakeSegmentDirectorPlan['inWorldTextReplacements'],
): Array<{ carrier: string; targetText: string }> {
  if (!Array.isArray(items)) return []
  const out: Array<{ carrier: string; targetText: string }> = []
  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    const carrier = String(item.carrier || '').trim().replace(/[。；;，,\s]+$/g, '')
    const targetText = String(item.targetText || '').trim()
    if (carrier && targetText) {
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
  /** 视频编辑输入是否保留原片音频（保留原片 BGM 与物理音效；默认 false 保持旧调用兼容，由 series-bible 按项目设置显式透传） */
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
  const keepSourceAudio = useRefVideo && Boolean(opts.keepSourceAudioInEdit)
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
      role: keepSourceAudio ? 'reference_video_with_audio' : 'reference_video_silent',
      label: keepSourceAudio
        ? `原片第 ${opts.segmentIndex} 段 480p 原声视频（保留原BGM+音效）`
        : `原片第 ${opts.segmentIndex} 段 480p 静音视频`,
      subLabel: keepSourceAudio
        ? `${opts.startSec.toFixed(1)}s–${opts.endSec.toFixed(1)}s (${opts.durationSec.toFixed(1)}s · 480p 保留原BGM与音效)`
        : `${opts.startSec.toFixed(1)}s–${opts.endSec.toFixed(1)}s (${opts.durationSec.toFixed(1)}s · 480p 静音 -an)`,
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

  // ─── 组装工业级视频编辑/兜底提示词 ───
  const arZh = localizeAspectZh(opts.aspectRatio)
  const langZh = localizeLangZh(opts.targetLanguage)
  const styleParts = [
    opts.targetLocale || '欧美写实电影质感短剧',
    opts.episodeGenreAndTone,
    opts.sceneStyle,
  ].map(s => String(s || '').trim().replace(/[。；;.]+$/g, '')).filter(Boolean)
  const mergedStyle = Array.from(new Set(styleParts)).join('，')

  const lines: string[] = [
    `${arZh}${mergedStyle}。`,
    '【参考素材与跨集造型锁定（沿用/调整/排除）】',
  ]

  if (useRefVideo) {
    const screenTextClause = `彻底清除 ${vidRef} 画面底部对白硬字幕条、后期人物名牌花字及角落平台水印并自然补全底层画面；若 ${vidRef} 画面内本身包含全息投影、虚拟影像、系统/属性/蓝图界面、电子屏幕或实体招牌标牌上的中文文字，**严禁擦成空白空框**，必须完整保留原有虚拟影像边框、发光质感与排版结构，并将其中所有中文文字统一翻译重绘为自然清晰、拼写准确的${langZh}文字`
    if (keepSourceAudio) {
      lines.push(
        needsNativeVoice
          ? `- 严格保留 ${vidRef} 的每一处切镜点、景别（特写/近景/中景/全景）、机位运镜与人物肢体动作轨迹，${screenTextClause}；保留并延续 ${vidRef} 原片的背景音乐（BGM）与物理环境音效，无需外部音色参考，**彻底替换原片中文人声对白，直接将开口角色的说话语言改为${langZh}并彻底重绘嘴唇开合与下颌动作，使其精准匹配下方${langZh}台词的音节与停顿（严禁照搬原片旧中文嘴型，严禁残留原片中文人声）**，不要慢动作。`
          : `- 严格沿用 ${vidRef} 的每一处切镜点、景别（特写/近景/中景/全景）、机位运镜与人物肢体动作轨迹，${screenTextClause}；保留并延续 ${vidRef} 原片的背景音乐（BGM）与物理环境音效，仅去除原片中文人声，严禁新增或删减切镜，不要慢动作。`,
      )
    } else {
      lines.push(
        needsNativeVoice
          ? `- 严格保留 ${vidRef} 的每一处切镜点、景别（特写/近景/中景/全景）、机位运镜与人物肢体动作轨迹，${screenTextClause}；无需外部音色参考，**直接将开口角色的说话语言改为${langZh}并彻底重绘嘴唇开合与下颌动作，使其精准匹配下方${langZh}台词的音节与停顿（严禁照搬原片旧中文嘴型）**，不要慢动作。`
          : `- 严格沿用 ${vidRef} 的每一处切镜点、景别（特写/近景/中景/全景）、机位运镜与人物肢体动作轨迹，${screenTextClause}，严禁新增或删减切镜，不要慢动作。`,
      )
    }
    if (!isUnmanned && sceneTags.length) {
      const sAll = sceneTags.map(s => s.tag).join(' / ')
      lines.push(
        `- 【严禁空景吞人与异常重影】${sAll} 仅用于替换环境风格、建筑材质与电影光影，绝不允许用无人空景顶替 ${vidRef} 中任何有人物出镜的镜头或特写，严禁制造非原片的半透明重影或双重曝光。`,
      )
    }
  } else {
    lines.push(
      `- 纯分镜复刻模式（无参考视频输入）：严格按照下方时间戳分镜节拍表还原每一镜的景别、人物动作与情绪张力，切镜利落紧凑，不要慢动作。`,
    )
  }

  if (isUnmanned) {
    const sAll = sceneTags.map(s => s.tag).join(' / ') || '目标欧美场景风格'
    lines.push(`- 本段为无人空镜/纯环境/纯物体特写，严禁凭空向画面中塞入任何人物或路人，环境材质与光影按 ${sAll} 彻底欧美化统一。`)
  } else {
    for (const ch of boundChars) {
      const cTag = charTagById.get(ch.characterId)
      if (!cTag) continue
      const hasLockedLook = Boolean(ch.lookAsset?.imagePath)
      const lookNote = (hasLockedLook && ch.lookAsset?.outfitDesc)
        ? `严格锁死 ${cTag} 所示的跨集专属造型定妆照（${ch.lookAsset.label}：${ch.lookAsset.outfitDesc}），从头到脚完整复刻同款色号、面料、剪裁与伤痕/湿润状态，绝不跨镜变衣！`
        : (!hasLockedLook && ch.lookAsset?.outfitDesc)
          ? `仅锁定 ${cTag} 欧美演员的五官面容、瞳色、肤色与骨相（排除 ${cTag} 默认服装），本场着装严格按「${ch.lookAsset.label}：${ch.lookAsset.outfitDesc}」穿搭并跨镜统一！`
          : `严格复刻 ${cTag} 所示欧美演员五官面容、瞳色、发色、发型与服装造型，跨镜头锁定不串脸！`
      const excludeClause = `严禁带入 ${cTag} 参考图自带的背景环境或与本段无关的手持物，排除参考图白底与多视图边框`
      if (useRefVideo) {
        lines.push(
          `- 将 ${vidRef} 中「${ch.originalLocator || ch.name}」全程完整替换为 ${cTag} 所示欧美演员【${ch.name}】（${lookNote}严禁保留原片东亚面孔，${excludeClause}）。`,
        )
      } else {
        lines.push(
          `- 角色【${ch.name}】严格以 ${cTag} 所示欧美演员出镜（${lookNote}${excludeClause}）。`,
        )
      }
    }
  }

  if (sceneTags.length > 1) {
    const scDesc = sceneTags.map(s => `${s.tag}（${s.scene.name}）`).join('；')
    lines.push(
      useRefVideo
        ? `- 【跨空间双场景绑定】本段包含多个空间切换：${scDesc}，严格跟随 ${vidRef} 切镜瞬间精准切换对应欧美场景母版，彻底去除中式元素。`
        : `- 【跨空间双场景绑定】按下方分镜节拍在 ${scDesc} 之间精准切换，光影透视统一，彻底无中式元素。`,
    )
  } else if (sceneTags.length === 1) {
    const s0 = sceneTags[0]
    lines.push(
      useRefVideo
        ? `- 背景环境统一替换为 ${s0.tag} 所示跨集欧美场景母版（${s0.scene.name}${s0.scene.lightingMood ? ` · ${s0.scene.lightingMood}` : ''}），空间透视与人物受光严格跟随 ${vidRef} 机位同步变化，彻底去除中式元素。`
        : `- 场景环境严格沿用 ${s0.tag}（${s0.scene.name}${s0.scene.lightingMood ? ` · ${s0.scene.lightingMood}` : ''}）的建筑结构、材质与光影色温，不沿用参考图的无人静止状态。`,
    )
  }

  if (propTags.length) {
    const pList = propTags.map(p => `${p.tag}（${p.prop.name}${p.prop.stateNotes ? `：${p.prop.stateNotes}` : ''}）`).join('；')
    lines.push(`- 【跨集核心道具锁定】涉及关键剧情道具严格复刻 ${pList} 的外观、色号与材质，排除道具图白底背景，严禁跨镜丢失或变样。`)
  }

  if (opts.continuityNote) {
    lines.push(`- 【跨集连贯状态约束】${opts.continuityNote}`)
  }

  // 分镜节拍与物理道具/音效
  const plan = opts.directorPlan
  if (plan?.actionSummary) {
    lines.push(`- 机位与调度概要：${plan.actionSummary}`)
  }
  if (plan?.sceneTransitionNote) {
    lines.push(`- 跨场与衔接说明：${plan.sceneTransitionNote}`)
  }
  if (plan?.visualToneShifts) {
    lines.push(`- 闪回/特殊色调转场：${plan.visualToneShifts}`)
  }
  const lockedLooksConcat = boundChars
    .filter(c => Boolean(c.lookAsset?.imagePath && c.lookAsset?.outfitDesc))
    .map(c => `${c.lookAsset?.label || ''} ${c.lookAsset?.outfitDesc || ''}`)
    .join(' ')

  if (plan?.shotBeats?.length) {
    const cleanBeats = plan.shotBeats
      .map(b => neutralizeConflictingSourceAttire(
        String(b || '')
          // 仅剥离后期叠加的对白字幕、人物名牌花字与平台水印；完整保留剧情内全息投影/虚拟影像/系统面板/屏幕节拍！
          .replace(/[，,、；;：:\s]*(?:画面)?(?:[左右上下底顶中]*侧?)?(?:出现|带有|附带|显示|浮现|弹出)[^，,。；;]*(?:竖排|横排|人物介绍|角色介绍|人物名牌|花字|中文字幕|英文字幕|双语字幕|字幕条|字幕|平台水印|版权免责)[^，,。；;]*/gi, '')
          .replace(/([，,；;。])\1+/g, '$1')
          .replace(/[，,；;：\s]+$/g, '')
          .trim(),
        lockedLooksConcat,
      ))
      .filter(Boolean)
    if (cleanBeats.length) {
      lines.push('【逐镜画面节拍】')
      lines.push(`- ${cleanBeats.join(' -> ')}`)
    }
  }
  if (plan?.keyPropsSummary) {
    lines.push(`- 必须保留的三维实体道具与伤痕细节：${neutralizeConflictingSourceAttire(plan.keyPropsSummary, lockedLooksConcat)}`)
  }
  if (plan?.sfxBeats?.length) {
    const cleanSfx = (plan.sfxBeats as unknown[])
      .map(normalizeSfxBeatEntry)
      .filter(Boolean)
    if (cleanSfx.length) {
      lines.push(`- 关键环境声与戏剧拟音卡点：${cleanSfx.join('；')}`)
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
      .join('；')
    if (nsm) {
      lines.push(`- 非对白生理嘴部动作豁免（保留自然表现不要强行闭嘴）：${nsm}`)
    }
  }

  // ─── 声音与口型控制（核心：视频编辑原声保BGM / 静音编辑直接改语改嘴型 vs 纯分镜原生对白 vs 闭嘴 OS 外部音轨） ───
  lines.push(`【原生${langZh}语音与精准口型控制】`)
  if (needsNativeVoice) {
    if (keepSourceAudio) {
      const richAtmo = String(plan?.audioAtmosphere || '').trim() || '贴合场景的原片配乐氛围、真实自然环境声与动作拟音'
      lines.push(
        `- 本段 ${vidRef} 保留原片完整音轨：请自然保留并延续 ${vidRef} 中的原片背景音乐（BGM）、配乐节奏与真实物理环境音效（${richAtmo}），同时彻底替换掉 ${vidRef} 中的原片中文人声对白，按角色性别、年龄与情绪特征直接发出自然地道的${langZh}对白并同步重绘嘴型（无音色参考音频，严禁残留或夹杂原片中文人声）。`,
      )
    } else {
      const cleanAtmo = stripBgmMusicMentions(plan?.audioAtmosphere || '') || '贴合场景的真实自然环境声与动作拟音'
      lines.push(
        isEditMode
          ? `- 本段启用视频编辑直接改语言与嘴型（静音输入 -an，无音色参考音频）：不要生成背景音乐（无BGM/无配乐），按角色性别、年龄与情绪特征直接发出自然地道的${langZh}对白并保留真实环境拟音（${cleanAtmo}）。`
          : `- 本段启用原生${langZh}对白直出：不要生成背景音乐（无BGM/无配乐），仅保留干净的人声对白与自然环境拟音（${cleanAtmo}）。`,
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
      const voiceClause = aTag ? `严格复刻 ${aTag} 的声线与音色质感，` : ''
      const emoClause = ln.emotion ? `以【${ln.emotion}】语气与微表情` : ''
      const spokenText = (ln.isochronicText || ln.targetText || '').trim()

      if (ln.mode === 'os' || ln.visibility === 'offscreen') {
        lines.push(`- [${r0.toFixed(1)}s - ${r1.toFixed(1)}s] 此时段为内心独白/画外音：画面中所有出镜人物必须全程紧闭双唇、只做眼神与神态倾听反应，绝对不要张嘴对口型！`)
      } else if (ln.visibility === 'partial_offscreen') {
        lines.push(
          isEditMode
            ? `- [${r0.toFixed(1)}s - ${r1.toFixed(1)}s] 跨切镜对白：仅在镜头切到 ${who} 正脸时，${emoClause}直接开口改说自然地道${langZh}并同步重绘嘴型："${spokenText}"（唇齿开合与语音帧级同步；切到其他倾听者反应镜头时倾听者全程闭嘴！）。`
            : `- [${r0.toFixed(1)}s - ${r1.toFixed(1)}s] 跨切镜对白：仅在镜头切到 ${who} 正脸时，${voiceClause}${emoClause}用自然地道${langZh}清晰说出："${spokenText}"（唇齿开合与语音帧级同步；切到其他倾听者反应镜头时倾听者全程闭嘴！）。`,
        )
      } else {
        lines.push(
          isEditMode
            ? `- [${r0.toFixed(1)}s - ${r1.toFixed(1)}s] ${who} ${emoClause}直接开口改说自然地道${langZh}并同步重绘嘴型："${spokenText}"（唇齿开合与语音帧级同步，同框其他角色全程闭嘴）。`
            : `- [${r0.toFixed(1)}s - ${r1.toFixed(1)}s] ${who} ${voiceClause}${emoClause}用自然地道${langZh}清晰说出："${spokenText}"（唇齿开合与语音帧级同步，同框其他角色全程闭嘴）。`,
        )
      }
    }
    lines.push('- 严禁重复念同一句台词，严禁说出未列出的多余词语；台词说完后的空白时段人物立刻闭嘴自然呼吸。')
  } else {
    lines.push(
      keepSourceAudio
        ? `- 本段仅含内心独白（OS）/画外音或无台词动作：${
            isUnmanned
              ? '保持纯净环境画面'
              : `除上述非对白生理动作豁免时刻外，将 ${vidRef} 中所有出镜人物嘴部重绘为自然紧闭双唇状态，保持神态与动作，不要张嘴说话`
          }；完整保留并延续 ${vidRef} 中的原片背景音乐（BGM）与物理环境音效，仅去除原片中文人声，不要凭空新增多余人声。`
        : `- 本段仅含内心独白（OS）/画外音或无台词动作：${
            isUnmanned
              ? '保持纯净环境画面'
              : useRefVideo
                ? `除上述非对白生理动作豁免时刻外，将 ${vidRef} 中所有出镜人物嘴部重绘为自然紧闭双唇状态，保持神态与动作，不要张嘴说话`
                : '除上述非对白生理动作豁免时刻外，所有出镜人物全程紧闭双唇保持自然神态与动作，不要张嘴说话'
          }；不要生成背景音乐或多余人声。`,
    )
  }

  // 剧情内虚拟影像 / 全息投影 / 屏幕界面 / 标牌文字目标语种本土化（严禁把原片全息屏/系统面板擦成空白壳子！）
  const inWorldTexts = normalizeInWorldTextReplacements(plan?.inWorldTextReplacements)
  if (inWorldTexts.length > 0) {
    lines.push(`【剧情内虚拟影像 / 屏幕 / 标牌文字${langZh}本土化替换】`)
    lines.push(
      `- 严禁将画面内的全息投影、虚拟影像、系统面板、电子屏幕或实景标牌擦成空白空框！必须完整保留原片界面的边框结构、发光色调、排版布局与闪烁动效，仅将原有中文文字逐项替换为清晰、自然、拼写准确的${langZh}文字（绝不残留任何中文汉字）：`,
    )
    for (const item of inWorldTexts) {
      lines.push(`  - ${item.carrier}：统一以清晰${langZh}显示 "${item.targetText}"`)
    }
  } else if (hasInWorldDisplayCarrier(plan)) {
    lines.push(`【剧情内虚拟影像 / 全息界面文字${langZh}本土化替换】`)
    lines.push(
      `- 本段包含剧情内全息投影、虚拟影像、系统/属性/蓝图面板、手环/电子屏幕或实景标牌：**严禁将面板或屏幕内部擦成空白空框**！必须完整保留原片虚拟影像的边框线条、发光质感、信息层级与动态效果，将其内部原本显示的全部中文标题、属性字段、状态词、警告提示与数据标签统一翻译重绘为符合本段剧情语境的清晰地道${langZh}文字（字体锐利可读、拼写准确，绝不残留任何中文字形）。`,
    )
  }

  // 全局净化（严禁把原片中文字幕原文拼入 Prompt，避免视频模型“反向喂词”反而把字幕原样保留/重绘）
  lines.push(
    useRefVideo
      ? `【全局画面净化与画面文字本土化】彻底清除 ${vidRef} 画面底部全部对白硬字幕条、后期竖排人物花字及角落平台水印，并自然重绘补全被字幕遮挡的底层衣物与背景纹理；但对于剧情世界内本身存在的全息投影、虚拟影像面板、系统/蓝图/电子屏幕与实景招牌标牌，严禁擦成空白框，须保留其载体与版式并将原有中文统一替换为清晰的${langZh}文字（绝不残留汉字）；全片底部纯净无字幕、无平台水印、无设定板白底边框。`
      : `【全局画面净化与画面文字本土化】全片底部纯净无字幕、无平台水印、无设定板白底边框；镜头内出现的全息投影、虚拟系统界面、电子屏幕或实景标牌统一以清晰地道的${langZh}文字呈现，严禁出现中文字符或空白面板。`,
  )

  if (opts.safetyRewrite) {
    lines.push('【安全合规修正】采用克制优雅的电影化镜头语言与合规着装，避免血腥暴露特写，严格保留核心叙事动作与人物连贯性。')
  }
  if (opts.qaRetryHint?.trim()) {
    lines.push(`【上轮质检打回硬修正（必须解决）】${opts.qaRetryHint.trim()}`)
  }
  if (opts.promptAppend?.trim()) {
    lines.push(`【人工微调要求】${opts.promptAppend.trim()}`)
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
