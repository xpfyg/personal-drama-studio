/**
 * 替换工作室提示词构建器（分镜复刻 v2 主引擎 + 历史接口兼容）
 *
 * 核心引擎：buildHappyWanStoryboardReferencePrompt
 * - 纯 HappyWan 全模态参考生成模式（reference_task_type="reference"，零 reference_video！）
 * - 严格遵循阿里云百炼《HappyWan 视频生成提示词指南》四段式电影脚本公式：
 *   概要 + 参考素材绑定（图1开场构图锚点 + 图2..K角色造型图 + 图M场景母版 + 音频1..P角色音色参考，写清沿用/调整/排除）
 *   + 整体设定（场景光影、主体与180°轴线站位、声音底噪与画面纯净红线）
 *   + 精确到 0.1s 的多镜头分镜设计（景别运镜 + 主体与口型状态 + 动作因果弧线 + 微表情视线 + 实体道具物理 + 对白音色绑定/闭嘴保护 + 物理拟音）
 * - 全文强制零编辑黑话净化（严禁出现“原片/视频1/东亚/旧服装/抹除字幕”等字样）
 */
import { sanitizeDirectorText } from './director-analysis.js'
import {
  normalizeCharacterMode,
  type DirectorSubShotPlan,
  type Orientation8,
  type ReplaceAudioOutputMode,
  type ReplaceCharacterMode,
  type ReplaceItemType,
  type ReplaceSubShot,
  type SegmentDirectorPlan,
} from './types.js'

export interface PromptCharacterBinding {
  characterId: number
  name: string
  orientation?: Orientation8
  originalAppearance?: string | null
  screenPosition?: string | null
  replaceEnabled: boolean
  replaceMode?: ReplaceCharacterMode
  targetImagePath?: string | null
  resolvedImagePath?: string | null
  resolvedLookLabel?: string | null
  resolvedOutfitOverride?: string | null
  targetDescription?: string | null
  voiceAudioPath?: string | null
  gender?: string | null
  speakerLabel?: string | null
  anchorTimeSec?: number | null
}

export interface PromptItemBinding {
  itemId: number
  itemType: ReplaceItemType
  name: string
  originalDescription?: string | null
  boundCharacterId?: number | null
  boundCharacterName?: string | null
  screenPosition?: string | null
  replaceEnabled: boolean
  targetImagePath?: string | null
  targetDescription?: string | null
  anchorTimeSec?: number | null
}

export interface PromptSceneConfig {
  id?: number | null
  name: string
  originalDescription?: string | null
  replaceEnabled: boolean
  targetImagePath?: string | null
  targetDescription?: string | null
}

export interface KeyframeEditPromptInput {
  originalKeyframePath: string
  characters: PromptCharacterBinding[]
  scene?: PromptSceneConfig | null
  promptExtra?: string | null
}

export interface KeyframeEditPromptResult {
  prompt: string
  referenceImages: string[]
}

export interface HappyWanEditPromptInput {
  clipPath: string
  adoptedKeyframePath?: string | null
  skipKeyframe?: boolean
  subShots?: ReplaceSubShot[] | null
  characters: PromptCharacterBinding[]
  items?: PromptItemBinding[]
  scene?: PromptSceneConfig | null
  promptExtra?: string | null
}

export interface HappyWanEditPromptResult {
  prompt: string
  referenceVideoUrls: string[]
  referenceImageUrls: string[]
}

export interface HappyWanStoryboardReferenceInput {
  durationSec: number
  aspectRatio?: string | null
  targetLocale?: string | null
  targetLanguage?: string | null
  sceneStyle?: string | null
  episodeGenreAndTone?: string | null
  audioOutputMode: ReplaceAudioOutputMode
  openingAnchorPath?: string | null
  directorPlan?: SegmentDirectorPlan | null
  subShots?: ReplaceSubShot[] | null
  characters: PromptCharacterBinding[]
  items?: PromptItemBinding[]
  scene?: PromptSceneConfig | null
  promptExtra?: string | null
  promptOverride?: string | null
  retryHint?: string | null
}

export interface HappyWanStoryboardReferenceResult {
  prompt: string
  referenceVideoUrls: string[]
  referenceImageUrls: string[]
  referenceAudioUrls: string[]
  referenceLabels: Array<{
    tag: string
    kind: 'opening_anchor' | 'character' | 'scene' | 'item' | 'voice'
    label: string
    path: string
  }>
}

function cleanText(val?: string | null): string {
  return String(val || '').replace(/\s+/g, ' ').trim()
}

function aspectRatioLabel(ratio?: string | null): string {
  const r = cleanText(ratio)
  if (r === '9:16') return '9:16 竖屏电影感'
  if (r === '16:9') return '16:9 横屏电影宽画幅'
  if (r === '3:4') return '3:4 竖画幅'
  if (r === '4:3') return '4:3 复古银幕画幅'
  if (r === '1:1') return '1:1 方形画幅'
  if (r === '21:9') return '21:9 电影超宽画幅'
  return r ? `${r} 电影画幅` : '9:16 竖屏电影感'
}

function composeStyleSummary(
  targetLocale?: string | null,
  sceneStyle?: string | null,
  episodeGenreAndTone?: string | null,
): string {
  const locale = cleanText(targetLocale) || '欧美真人短剧（好莱坞电影质感）'
  const userStyle = cleanText(sceneStyle)
  const detected = cleanText(episodeGenreAndTone)
  if (userStyle && detected && !userStyle.includes(detected.slice(0, 12))) {
    return sanitizeDirectorText(`${locale}，${detected}，${userStyle}`)
  }
  return sanitizeDirectorText([locale, userStyle || detected].filter(Boolean).join('，'))
}

/**
 * 分镜复刻 v2 主编译器：构建纯 HappyWan 全模态参考（reference_task_type="reference"，零 reference_video）电影级提示词
 */
export function buildHappyWanStoryboardReferencePrompt(
  input: HappyWanStoryboardReferenceInput,
): HappyWanStoryboardReferenceResult {
  const referenceVideoUrls: string[] = [] // 严格为空：彻底禁用高成本且易泄脸的 reference_video！
  const referenceImageUrls: string[] = []
  const referenceAudioUrls: string[] = []
  const referenceLabels: HappyWanStoryboardReferenceResult['referenceLabels'] = []

  const addRefImage = (
    rawPath: string | null | undefined,
    kind: 'opening_anchor' | 'character' | 'scene' | 'item',
    label: string,
  ): string | null => {
    const p = cleanText(rawPath)
    if (!p) return null
    const existingIdx = referenceImageUrls.indexOf(p)
    if (existingIdx !== -1) return `@图片${existingIdx + 1}`
    referenceImageUrls.push(p)
    const tag = `@图片${referenceImageUrls.length}`
    referenceLabels.push({ tag, kind, label, path: p })
    return tag
  }

  const addRefAudio = (rawPath: string | null | undefined, label: string): string | null => {
    const p = cleanText(rawPath)
    if (!p) return null
    const existingIdx = referenceAudioUrls.indexOf(p)
    if (existingIdx !== -1) return `音色参考音频${existingIdx + 1}`
    // HappyWan 单次最多 10 段音频，且工作台校验总参考音色 ≤15s（每段 ~3.5s，安全上限 4 位说话人）
    if (referenceAudioUrls.length >= 4) return null
    referenceAudioUrls.push(p)
    const tag = `音色参考音频${referenceAudioUrls.length}`
    referenceLabels.push({ tag, kind: 'voice', label, path: p })
    return tag
  }

  const dur = Math.max(2, Math.round(Number(input.durationSec) || 10))
  const plan = input.directorPlan || null
  const isEmptyShot = Boolean(plan?.isEmptyShot)

  // 1. 图1 永远优先绑定本段「开场构图锚点图」
  const anchorTag = addRefImage(input.openingAnchorPath, 'opening_anchor', '本段开场构图锚点')

  // 2. 收集本段实际出场角色（空镜不灌入角色参考图）
  const uniqueChars: PromptCharacterBinding[] = []
  const charTagMap = new Map<number, string>()
  const charAudioTagMap = new Map<number, string>()
  const charById = new Map<number, PromptCharacterBinding>()

  if (!isEmptyShot) {
    for (const ch of input.characters) {
      if (!charById.has(ch.characterId)) {
        charById.set(ch.characterId, ch)
        uniqueChars.push(ch)
      }
    }
    for (const ch of uniqueChars) {
      const mode = normalizeCharacterMode(ch.replaceMode, ch.replaceEnabled)
      if (mode === 'keep' && !ch.targetImagePath && !ch.resolvedImagePath) continue
      const imgPath = ch.resolvedImagePath || ch.targetImagePath
      const lookSuffix = ch.resolvedLookLabel && ch.resolvedLookLabel !== '默认造型'
        ? `（${ch.resolvedLookLabel}）`
        : ''
      const tag = addRefImage(imgPath, 'character', `${ch.name}${lookSuffix}`)
      if (tag) charTagMap.set(ch.characterId, tag)
    }
  }

  // 3. 绑定本土化场景母版
  let sceneTag: string | null = null
  if (input.scene && input.scene.replaceEnabled !== false && cleanText(input.scene.targetImagePath)) {
    sceneTag = addRefImage(input.scene.targetImagePath, 'scene', `场景：${input.scene.name}`)
  }

  // 4. 绑定活跃实体道具/服装
  const activeItems = (input.items || []).filter(
    it => it.replaceEnabled && (cleanText(it.targetImagePath) || cleanText(it.targetDescription)),
  )
  const itemTagMap = new Map<number, string>()
  for (const it of activeItems) {
    const tag = addRefImage(it.targetImagePath, 'item', `${it.itemType === 'wardrobe' ? '服装' : '道具'}：${it.name}`)
    if (tag) itemTagMap.set(it.itemId, tag)
  }

  // 5. 模式 A（native_voice）下，按发言角色绑定纯净音色参考（音频1..4）
  const isNativeVoice = input.audioOutputMode === 'native_voice'
  if (isNativeVoice) {
    // 优先给本段实际开口说台词的角色分配音色槽位
    const speakingCharIds: number[] = []
    if (plan?.subShots?.length) {
      for (const ss of plan.subShots) {
        for (const dl of ss.dialogueLines || []) {
          if (dl.speakerCharacterId && !speakingCharIds.includes(dl.speakerCharacterId)) {
            speakingCharIds.push(dl.speakerCharacterId)
          }
        }
      }
    }
    const orderedVoiceChars: PromptCharacterBinding[] = [
      ...speakingCharIds.map(id => charById.get(id)).filter((c): c is PromptCharacterBinding => Boolean(c)),
      ...uniqueChars.filter(c => !speakingCharIds.includes(c.characterId)),
    ]
    for (const ch of orderedVoiceChars) {
      if (!cleanText(ch.voiceAudioPath)) continue
      const aTag = addRefAudio(ch.voiceAudioPath, `${ch.name} 音色参考`)
      if (aTag) charAudioTagMap.set(ch.characterId, aTag)
    }
  }

  // 若用户手工覆写了最终提示词，直接采用用户文本但保留准确绑定的媒体列表
  if (cleanText(input.promptOverride)) {
    const extraHint = cleanText(input.retryHint) ? `\n【重抽修正要求】${cleanText(input.retryHint)}` : ''
    return {
      prompt: sanitizeDirectorText(`${cleanText(input.promptOverride)}${extraHint}`),
      referenceVideoUrls,
      referenceImageUrls,
      referenceAudioUrls,
      referenceLabels,
    }
  }

  // ─── 按阿里云百炼 HappyWan 官方四段式公式编译电影级多镜头脚本 ───
  const shots: DirectorSubShotPlan[] = plan?.subShots?.length
    ? plan.subShots
    : (input.subShots?.length ? input.subShots : [{ startSec: 0, endSec: dur }]).map((ss, idx) => ({
        shotIndex: idx + 1,
        startSec: ss.startSec,
        endSec: ss.endSec,
        shotSize: '中景',
        cameraAngleAndMove: '平拍自然稳定',
        subjectsInFrame: uniqueChars.map(c => ({
          characterId: c.characterId,
          name: c.name,
          screenPosition: c.screenPosition || '画面中央',
          poseAndFacing: '',
          mouthState: 'closed' as const,
        })),
        actionArc: '自然流畅演绎当前剧情动作与神态反应',
        expressionAndGaze: '表情真实自然，视线连贯',
        propsAndPhysics: [],
        dialogueLines: [],
        mouthExemptions: [],
        sfxAndAmbience: '自然环境声',
        visualToneShift: undefined,
      }))

  const lines: string[] = []
  const styleDesc = composeStyleSummary(input.targetLocale, input.sceneStyle, input.episodeGenreAndTone || plan?.episodeGenreAndTone)
  const targetLang = cleanText(input.targetLanguage) || 'English'

  // 一、概要
  lines.push(
    `【概要】${aspectRatioLabel(input.aspectRatio)}真人实拍短剧片段（总时长 ${dur} 秒，共 ${shots.length} 个连贯镜头），整体风格为${styleDesc}。真实电影摄影机实拍质感，人物演技细腻自然，光影材质真实。`,
  )

  // 二、参考素材绑定（显式写清沿用 / 调整 / 排除）
  lines.push('【参考素材绑定】')
  if (anchorTag) {
    lines.push(
      `- 开场定妆锚点：以 ${anchorTag} 作为镜头1的精确开场构图、景别、光影与人物站位起幅，开拍即直接承接流畅动作，不要定格静止。`,
    )
  }
  if (isEmptyShot) {
    lines.push('- 本段为纯环境空镜，画面中不出现任何人物。')
  } else {
    for (const ch of uniqueChars) {
      const imgTag = charTagMap.get(ch.characterId)
      const aTag = charAudioTagMap.get(ch.characterId)
      const outfitNote = cleanText(ch.resolvedOutfitOverride)
      const desc = sanitizeDirectorText(cleanText(ch.targetDescription))
      const parts: string[] = []
      if (imgTag) {
        if (outfitNote) {
          parts.push(`严格沿用 ${imgTag} 的演员五官、瞳色、发型、身形与适配服装（${outfitNote}）`)
        } else {
          parts.push(`严格沿用 ${imgTag} 的演员五官、瞳色、发型、身形与服装造型`)
        }
        parts.push('排除参考设定板的白底边框、多视图拼板布局与文字编号')
      } else if (desc) {
        parts.push(`角色形象为：${desc}`)
      }
      if (aTag) {
        parts.push(`说话声线严格复刻 ${aTag} 的音色与质感`)
      }
      if (parts.length) {
        lines.push(`- 【${ch.name}】：${parts.join('；')}。`)
      }
    }
  }
  if (sceneTag && input.scene) {
    const sDesc = sanitizeDirectorText(cleanText(input.scene.targetDescription || input.scene.originalDescription))
    lines.push(
      `- 场景环境：严格沿用 ${sceneTag}（${input.scene.name}${sDesc ? `，${sDesc}` : ''}）的建筑空间结构、装饰材质、家具陈设与电影光影色温，不沿用参考空镜的无人静止状态。`,
    )
  }
  for (const it of activeItems) {
    const iTag = itemTagMap.get(it.itemId)
    const iDesc = sanitizeDirectorText(cleanText(it.targetDescription))
    if (iTag || iDesc) {
      lines.push(
        `- 关键${it.itemType === 'wardrobe' ? '服装' : '实体道具'}【${it.name}】：${iTag ? `精准复刻 ${iTag} 的外观比例与材质细节` : iDesc}${iTag && iDesc ? `（${iDesc}）` : ''}，排除白底棚拍背景。`,
      )
    }
  }

  // 三、整体设定与全局控制
  lines.push('【整体设定】')
  if (plan?.sceneSummary) lines.push(`- 空间环境：${sanitizeDirectorText(plan.sceneSummary)}`)
  if (plan?.lightingAndPalette) lines.push(`- 光影与影调：${sanitizeDirectorText(plan.lightingAndPalette)}`)
  if (plan?.blockingAndAxis && !isEmptyShot) lines.push(`- 人物站位与180°轴线：${sanitizeDirectorText(plan.blockingAndAxis)}`)
  if (isNativeVoice) {
    const soundBed = sanitizeDirectorText(cleanText(plan?.soundBedNote)) || '真实物理动作音效与克制环境底噪'
    lines.push(
      `- 声音控制：以地道自然的 ${targetLang} 演绎全部对白，开口角色唇齿开合与语音节奏严格同步；严禁生成背景音乐（无 BGM / 不要配乐），保留${soundBed}。`,
    )
  } else {
    lines.push(
      '- 声音与表演控制：静音成片输出（后续由外部母带对轨），开口角色按台词节奏做自然清晰唇部开合表演，非说话角色与内心独白严格闭嘴。',
    )
  }
  lines.push(
    `- 全局画面红线：跨所有镜头严格锁定人物面容、发型、服装与空间布局一致，严禁串脸或瞬移换装；${shots.length === 1 ? '一个连续镜头，不要切镜；' : '严格按下方时间戳切镜，节奏利落干脆，不要慢动作；'}不要字幕、无水印、不要任何屏幕文字/花字/2D全息系统弹窗/气泡框。`,
  )

  // 四、精确到 0.1s 的多镜头分镜设计
  lines.push('【分镜设计】')
  shots.forEach((ss, idx) => {
    const t0 = idx === 0 ? 0 : Math.max(0, Number(ss.startSec) || 0)
    const t1 = idx === shots.length - 1 ? dur : Math.min(dur, Math.max(t0 + 0.3, Number(ss.endSec) || dur))
    const shotParts: string[] = []
    shotParts.push(`镜头：${ss.shotSize || '中景'}，${ss.cameraAngleAndMove || '平拍自然稳定'}`)
    if (ss.visualToneShift) {
      shotParts.push(`影调变化：${ss.visualToneShift}`)
    }
    if (!isEmptyShot && ss.subjectsInFrame?.length) {
      const subText = ss.subjectsInFrame.map(sub => {
        const mouthHint = sub.mouthState === 'speaking'
          ? '（开口说话）'
          : (sub.mouthState === 'non_speech_action' ? '（自然非台词嘴部动作）' : '（紧闭双唇）')
        return `${sub.screenPosition}的【${sub.name}】${sub.poseAndFacing ? `(${sub.poseAndFacing})` : ''}${mouthHint}`
      }).join('；')
      shotParts.push(`主体与站位：${subText}`)
    }
    if (ss.actionArc) shotParts.push(`动作与因果：${sanitizeDirectorText(ss.actionArc)}`)
    if (ss.expressionAndGaze) shotParts.push(`表情与视线：${sanitizeDirectorText(ss.expressionAndGaze)}`)
    if (ss.propsAndPhysics?.length) {
      shotParts.push(`实体道具互动：${ss.propsAndPhysics.join('、')}`)
    }
    if (ss.mouthExemptions?.length) {
      shotParts.push(`非台词动作：${ss.mouthExemptions.join('、')}`)
    }

    // 声音与逐句对白（精确绑定音色与口型保护）
    const audioPieces: string[] = []
    if (ss.dialogueLines?.length) {
      for (const dl of ss.dialogueLines) {
        const aTag = dl.speakerCharacterId ? charAudioTagMap.get(dl.speakerCharacterId) : null
        const voiceBind = isNativeVoice && aTag ? `使用${aTag}` : ''
        const toneMeta = [dl.emotionTone, dl.speechRate].filter(Boolean).join('、')
        const metaWrap = [voiceBind, toneMeta].filter(Boolean).join('，')
        if (dl.deliveryMode === 'os_inner') {
          audioPieces.push(
            `内心独白画外音（【${dl.speaker}】${metaWrap ? `，${metaWrap}` : ''}；画面中【${dl.speaker}】紧闭双唇绝不张嘴）："${dl.text}"`,
          )
        } else if (dl.deliveryMode === 'offscreen') {
          audioPieces.push(
            `画外音/旁白（${dl.speaker}${metaWrap ? `，${metaWrap}` : ''}；画面中所有出镜人物保持闭嘴倾听反应）："${dl.text}"`,
          )
        } else {
          audioPieces.push(
            `【${dl.speaker}】${metaWrap ? `（${metaWrap}）` : ''}开口说出："${dl.text}"`,
          )
        }
      }
    } else {
      audioPieces.push('无台词对白，人物保持自然闭嘴呼吸与表情')
    }
    if (ss.sfxAndAmbience) {
      audioPieces.push(`音效与环境声：${sanitizeDirectorText(ss.sfxAndAmbience)}`)
    }
    shotParts.push(`声音：${audioPieces.join('；')}`)

    lines.push(`[${t0.toFixed(1)}s-${t1.toFixed(1)}s]（镜头${idx + 1}）${shotParts.join('。')}。`)
  })

  const extra = sanitizeDirectorText(cleanText(input.promptExtra))
  if (extra) lines.push(`【导演补充指示】${extra}`)
  const retry = sanitizeDirectorText(cleanText(input.retryHint))
  if (retry) lines.push(`【重抽定向修正】${retry}`)

  return {
    prompt: sanitizeDirectorText(lines.join('\n')),
    referenceVideoUrls,
    referenceImageUrls,
    referenceAudioUrls,
    referenceLabels,
  }
}

// ─── 以下保留历史函数导出以兼容既有单元测试与辅助工具 ───

function formatCharacterLocator(ch: PromptCharacterBinding, includeTimestamp = true): string {
  const parts: string[] = []
  const pos = cleanText(ch.screenPosition)
  const orig = cleanText(ch.originalAppearance)
  if (pos) parts.push(`位于画面${pos}`)
  if (orig) parts.push(orig)
  const base = parts.length ? `${parts.join('、')}的【${ch.name}】` : `【${ch.name}】`
  const tsPrefix = includeTimestamp && ch.anchorTimeSec !== null && ch.anchorTimeSec !== undefined && Number(ch.anchorTimeSec) >= 0.4
    ? `约 ${Number(ch.anchorTimeSec).toFixed(1)}s 画面中`
    : ''
  return `${tsPrefix}${base}`
}

export function buildKeyframeEditPrompt(input: KeyframeEditPromptInput): KeyframeEditPromptResult {
  const referenceImages: string[] = [input.originalKeyframePath]
  const lines: string[] = []

  lines.push('以第1张参考图（原镜头关键帧）为严格的构图、机位景别、人物姿态动作、透视与主光方向基准，生成单幅电影级定妆替换画面。')

  const allReplaced = input.characters.filter(c => c.replaceEnabled && (cleanText(c.targetImagePath) || cleanText(c.targetDescription)))
  const openingReplaced = allReplaced.filter(c => c.anchorTimeSec === null || c.anchorTimeSec === undefined || Number(c.anchorTimeSec) < 0.8)
  const replacedChars = openingReplaced.length ? openingReplaced : allReplaced
  const keptChars = input.characters.filter(
    c => !c.replaceEnabled && (c.anchorTimeSec === null || c.anchorTimeSec === undefined || Number(c.anchorTimeSec) < 0.8),
  )

  if (replacedChars.length) {
    lines.push('【人物替换要求】')
    for (const ch of replacedChars) {
      let refTag = ''
      if (cleanText(ch.targetImagePath)) {
        referenceImages.push(cleanText(ch.targetImagePath))
        refTag = `第${referenceImages.length}张参考图所示人物`
      }
      const desc = cleanText(ch.targetDescription)
      const targetDetail = [refTag, desc ? `（${desc}）` : ''].filter(Boolean).join('')
      lines.push(
        `- 将原图中${formatCharacterLocator(ch, false)}完整替换为${targetDetail}，严格保持原镜头中的人物头部与身体姿态、视线方向、肢体动作与表情张力，受光方向与阴影自然融入镜头光影。`,
      )
    }
  }

  if (keptChars.length) {
    lines.push(`【保留人物】${keptChars.map(c => formatCharacterLocator(c, false)).join('、')}保持原貌、服装与姿态完全不变。`)
  }

  if (input.scene?.replaceEnabled && (cleanText(input.scene.targetImagePath) || cleanText(input.scene.targetDescription))) {
    let sceneRef = ''
    if (cleanText(input.scene.targetImagePath)) {
      referenceImages.push(cleanText(input.scene.targetImagePath))
      sceneRef = `第${referenceImages.length}张参考图所示场景`
    }
    const sDesc = cleanText(input.scene.targetDescription)
    const sceneTarget = [sceneRef, sDesc ? `（${sDesc}）` : ''].filter(Boolean).join('')
    lines.push(`【场景替换】将原图背景环境替换为${sceneTarget}，保持镜头焦段透视一致，人物边缘与环境主光色温自然融合。`)
  } else {
    lines.push('【场景锁定】背景环境、空间陈设、灯光色温与景深完全保持原第1张图不变。')
  }

  const extra = cleanText(input.promptExtra)
  if (extra) lines.push(`【补充要求】${extra}`)
  lines.push('【画面约束】单幅完整实拍成片帧，不要分格拼图、不要角色设定板边框/编号/色卡、不要字幕或水印。')

  return { prompt: lines.join('\n'), referenceImages }
}

export function buildHappyWanVideoEditPrompt(input: HappyWanEditPromptInput): HappyWanEditPromptResult {
  const referenceVideoUrls: string[] = [input.clipPath]
  const referenceImageUrls: string[] = []
  const lines: string[] = []

  const addRefImage = (rawPath?: string | null): string | null => {
    const p = cleanText(rawPath)
    if (!p) return null
    let existingIdx = referenceImageUrls.indexOf(p)
    if (existingIdx === -1) {
      referenceImageUrls.push(p)
      existingIdx = referenceImageUrls.length - 1
    }
    return `@图片${existingIdx + 1}`
  }

  const keyframePath = !input.skipKeyframe ? cleanText(input.adoptedKeyframePath) : ''
  let keyframeIdx: number | null = null
  if (keyframePath) {
    referenceImageUrls.push(keyframePath)
    keyframeIdx = referenceImageUrls.length
  }

  const subShots = Array.isArray(input.subShots) && input.subShots.length > 1 ? input.subShots : null
  const isMultiShot = Boolean(subShots)

  if (isMultiShot && subShots) {
    const cutList = subShots.slice(0, -1).map(s => `${s.endSec.toFixed(1)}s`).join('、')
    lines.push(
      `对 @视频1 进行多镜头连贯视频编辑替换，输出与 @视频1 等长、同画幅的画面。严格保留 @视频1 原有的全部 ${subShots.length} 个子镜头切镜时刻（切点：${cutList}）、机位景别与剪辑节奏，不新增或删减镜头。${keyframeIdx ? `以 @图片${keyframeIdx} 作为开场第1镜首帧定妆参考。` : ''}`,
    )
  } else if (keyframeIdx) {
    lines.push(
      `对 @视频1 进行视频编辑替换，输出与 @视频1 等长、同画幅的连续单镜头画面。以 @图片${keyframeIdx} 作为首帧定妆与光影构图参考锚点，第一帧直接承接 @视频1 正在发生的动作。`,
    )
  } else {
    lines.push(
      '对 @视频1 进行视频编辑替换，输出与 @视频1 等长、同画幅的连续单镜头画面，第一帧直接承接 @视频1 正在发生的动作。',
    )
  }

  const charImgRefMap = new Map<number, string>()
  const uniqueReplaced: PromptCharacterBinding[] = []
  const uniqueKept: PromptCharacterBinding[] = []
  for (const ch of input.characters) {
    if (ch.replaceEnabled && (cleanText(ch.targetImagePath) || cleanText(ch.targetDescription))) {
      if (!uniqueReplaced.some(x => x.characterId === ch.characterId)) uniqueReplaced.push(ch)
      const tag = addRefImage(ch.targetImagePath)
      if (tag && !charImgRefMap.has(ch.characterId)) charImgRefMap.set(ch.characterId, tag)
    } else if (!uniqueKept.some(x => x.characterId === ch.characterId)) {
      uniqueKept.push(ch)
    }
  }

  if (isMultiShot && subShots) {
    lines.push('【全局角色与换装绑定（跨所有子镜头保持绝对一致）】')
    for (const ch of uniqueReplaced) {
      const imgTag = charImgRefMap.get(ch.characterId)
      const desc = cleanText(ch.targetDescription)
      const targetText = [imgTag ? `${imgTag} 所示角色` : '', desc ? `（${desc}）` : ''].filter(Boolean).join('')
      lines.push(`- 【${ch.name}】 → 全程统一替换为 ${targetText}。`)
    }
    for (const ch of uniqueKept) lines.push(`- 【${ch.name}】 → 保持原貌。`)
    lines.push('【分镜头时间轴逐镜定位】')
    subShots.forEach((ss, sIdx) => {
      const inShot = input.characters.filter(c => {
        const t = Number(c.anchorTimeSec ?? 0)
        return sIdx === subShots.length - 1
          ? t >= ss.startSec - 0.05 && t <= ss.endSec + 0.1
          : t >= ss.startSec - 0.05 && t < ss.endSec - 0.05
      })
      const parts = inShot.map(ch => `${formatCharacterLocator(ch, false)} → ${charImgRefMap.get(ch.characterId) || ch.name}`)
      lines.push(`- [${ss.startSec.toFixed(1)}s - ${ss.endSec.toFixed(1)}s]（子镜头${sIdx + 1}）：${parts.join('；') || '延续全局绑定'}。`)
    })
  } else {
    lines.push('【开场认人与角色/换装替换】')
    for (const ch of input.characters) {
      if (ch.replaceEnabled && (cleanText(ch.targetImagePath) || cleanText(ch.targetDescription))) {
        const imgTag = charImgRefMap.get(ch.characterId)
        lines.push(`- ${formatCharacterLocator(ch)} → 替换为 ${imgTag ? `${imgTag} 所示角色` : ch.targetDescription}。`)
      } else {
        lines.push(`- ${formatCharacterLocator(ch)} → 保持原貌、服装与表演不变。`)
      }
    }
  }

  if (uniqueReplaced.length) lines.push('【开场按位置绑定，之后始终跟人】')
  lines.push('【场景与摄影控制】')
  if (input.scene?.replaceEnabled && (cleanText(input.scene.targetImagePath) || cleanText(input.scene.targetDescription))) {
    const sTag = addRefImage(input.scene.targetImagePath)
    lines.push(`将 @视频1 的背景环境整体替换为 ${sTag ? `${sTag} 所示场景` : input.scene.targetDescription}。`)
  } else {
    lines.push('原视频 @视频1 的背景环境、空间陈设、光位、色温与景深全部保持不变。')
  }
  if (!isMultiShot) lines.push('一个连续镜头，不要新增切镜或慢动作。')
  const extra = cleanText(input.promptExtra)
  if (extra) lines.push(`【补充编辑指令】${extra}`)

  return { prompt: lines.join('\n'), referenceVideoUrls, referenceImageUrls }
}
