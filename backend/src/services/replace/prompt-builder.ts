/**
 * 替换工作室提示词构建器（纯函数）
 *
 * 1. buildKeyframeEditPrompt：阶段 ② 关键帧定妆图生图/图像编辑提示词
 * 2. buildHappyWanVideoEditPrompt：阶段 ③ HappyWan 官方视频编辑（reference_task_type="edit"）提示词
 *    严格遵循阿里云百炼《HappyWan 视频生成提示词指南》「用参考素材编辑」规范：
 *    - 若有阶段 ② 替换关键帧，作为 reference_image 图1 并在提示词中显式声明首帧定妆锚点
 *    - 用「时间戳/画面左右位置 + 原片衣着发型特征 + 角色名」唯一定位原片角色（无需额外 8 向朝向标签）
 *    - 声明「开场按位置绑定，之后始终跟人」「地面接触影与倒影同步替换」「空隙补回场景纹理」
 *    - 场景替换可选；未启用时明确保持原场景不变
 */
import {
  normalizeCharacterMode,
  type Orientation8,
  type ReplaceCharacterMode,
  type ReplaceItemType,
  type ReplaceSubShot,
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
  targetDescription?: string | null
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

function cleanText(val?: string | null): string {
  return String(val || '').replace(/\s+/g, ' ').trim()
}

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

/**
 * 构建阶段 ②「关键帧定妆」图像编辑提示词与参考图列表
 * 仅对开场帧（anchorTimeSec < 0.8s）出场的人物进行首帧定妆替换，避免把后段才入画的角色硬塞进首帧
 */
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

  return {
    prompt: lines.join('\n'),
    referenceImages,
  }
}

/**
 * 构建阶段 ③ HappyWan 官方视频编辑（reference_task_type="edit"）提示词与参考素材数组
 *
 * 注意：
 * - 返回的提示词使用 `@视频1` / `@图片N` 标记，适配器提交时自动转为官方的 `视频1` / `图N`
 * - referenceImageUrls 与 `@图片1..N` 严格一一对应
 */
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

  // 1. 编辑总纲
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

  // 预整理有效的服装与道具项
  const allItems = Array.isArray(input.items) ? input.items : []
  const activeItems = allItems.filter(
    it => it.replaceEnabled && (cleanText(it.targetImagePath) || cleanText(it.targetDescription)),
  )
  const appearingCharIds = new Set(input.characters.map(c => c.characterId))

  // 绑定到当前出场角色的换装服装（itemType === 'wardrobe'）
  const wardrobeByCharId = new Map<number, PromptItemBinding[]>()
  const standaloneOrPropItems: PromptItemBinding[] = []
  for (const it of activeItems) {
    if (it.itemType === 'wardrobe' && it.boundCharacterId && appearingCharIds.has(it.boundCharacterId)) {
      const list = wardrobeByCharId.get(it.boundCharacterId) || []
      if (!list.some(x => x.itemId === it.itemId)) list.push(it)
      wardrobeByCharId.set(it.boundCharacterId, list)
    } else {
      if (!standaloneOrPropItems.some(x => x.itemId === it.itemId && (x.anchorTimeSec ?? 0) === (it.anchorTimeSec ?? 0))) {
        standaloneOrPropItems.push(it)
      }
    }
  }

  // 解析每位角色的最终生效模式：replace_actor（换人）/ wardrobe_only（仅换装保留原脸）/ keep（保留原貌）
  const resolveEffectiveCharMode = (ch: PromptCharacterBinding): ReplaceCharacterMode => {
    const mode = normalizeCharacterMode(ch.replaceMode, ch.replaceEnabled)
    const boundWardrobes = wardrobeByCharId.get(ch.characterId) || []
    const hasCharTarget = Boolean(cleanText(ch.targetImagePath) || cleanText(ch.targetDescription))
    if (mode === 'replace_actor' && hasCharTarget) return 'replace_actor'
    if (mode === 'wardrobe_only' && (boundWardrobes.length > 0 || hasCharTarget)) return 'wardrobe_only'
    if (boundWardrobes.length > 0) return 'wardrobe_only'
    return 'keep'
  }

  // 预先为所有替换角色与服装道具分配去重后的 @图片N 索引
  const charImgRefMap = new Map<number, string>()
  const itemImgRefMap = new Map<number, string>()
  const uniqueActorReplacedMap = new Map<number, PromptCharacterBinding>()
  const uniqueWardrobeOnlyMap = new Map<number, PromptCharacterBinding>()
  const uniqueKeptMap = new Map<number, PromptCharacterBinding>()

  for (const ch of input.characters) {
    const effMode = resolveEffectiveCharMode(ch)
    if (effMode === 'replace_actor') {
      if (!uniqueActorReplacedMap.has(ch.characterId)) uniqueActorReplacedMap.set(ch.characterId, ch)
      const tag = addRefImage(ch.targetImagePath)
      if (tag && !charImgRefMap.has(ch.characterId)) charImgRefMap.set(ch.characterId, tag)
      for (const w of wardrobeByCharId.get(ch.characterId) || []) {
        const wTag = addRefImage(w.targetImagePath)
        if (wTag && !itemImgRefMap.has(w.itemId)) itemImgRefMap.set(w.itemId, wTag)
      }
    } else if (effMode === 'wardrobe_only') {
      if (!uniqueWardrobeOnlyMap.has(ch.characterId)) uniqueWardrobeOnlyMap.set(ch.characterId, ch)
      const boundWardrobes = wardrobeByCharId.get(ch.characterId) || []
      if (boundWardrobes.length) {
        for (const w of boundWardrobes) {
          const wTag = addRefImage(w.targetImagePath)
          if (wTag && !itemImgRefMap.has(w.itemId)) itemImgRefMap.set(w.itemId, wTag)
        }
      } else {
        const tag = addRefImage(ch.targetImagePath)
        if (tag && !charImgRefMap.has(ch.characterId)) charImgRefMap.set(ch.characterId, tag)
      }
    } else {
      if (!uniqueKeptMap.has(ch.characterId)) uniqueKeptMap.set(ch.characterId, ch)
    }
  }

  for (const it of standaloneOrPropItems) {
    const tag = addRefImage(it.targetImagePath)
    if (tag && !itemImgRefMap.has(it.itemId)) itemImgRefMap.set(it.itemId, tag)
  }

  const formatWardrobeTargetsForChar = (ch: PromptCharacterBinding): string => {
    const boundWardrobes = wardrobeByCharId.get(ch.characterId) || []
    if (boundWardrobes.length) {
      return boundWardrobes
        .map(w => {
          const wTag = itemImgRefMap.get(w.itemId)
          const wDesc = cleanText(w.targetDescription)
          const label = wTag ? `${wTag} 所示服装（${w.name}）` : `服装【${w.name}】`
          return [label, wDesc ? `（${wDesc}）` : ''].filter(Boolean).join('')
        })
        .join('、')
    }
    const imgTag = charImgRefMap.get(ch.characterId)
    const desc = cleanText(ch.targetDescription)
    return [imgTag ? `${imgTag} 所示服装` : '目标服装', desc ? `（${desc}）` : ''].filter(Boolean).join('')
  }

  const actorReplacedChars = Array.from(uniqueActorReplacedMap.values())
  const wardrobeOnlyChars = Array.from(uniqueWardrobeOnlyMap.values())
  const keptChars = Array.from(uniqueKeptMap.values())
  const hasAnyCharEdit = actorReplacedChars.length > 0 || wardrobeOnlyChars.length > 0

  // 2. 角色身份与换装绑定
  if (isMultiShot && subShots) {
    if (actorReplacedChars.length || wardrobeOnlyChars.length || keptChars.length) {
      lines.push('【全局角色与换装绑定（跨所有子镜头保持绝对一致）】')
      for (const ch of actorReplacedChars) {
        const imgTag = charImgRefMap.get(ch.characterId)
        const desc = cleanText(ch.targetDescription)
        const targetText = [imgTag ? `${imgTag} 所示角色` : '', desc ? `（${desc}）` : ''].filter(Boolean).join('')
        const boundWardrobes = wardrobeByCharId.get(ch.characterId) || []
        if (boundWardrobes.length) {
          lines.push(
            `- 【${ch.name}】 → 人物面容、发型与体态统一替换为 ${targetText}，同时将身上服装替换为 ${formatWardrobeTargetsForChar(ch)}，跨所有子镜头保持人物长相与服装款式一致。`,
          )
        } else {
          lines.push(`- 【${ch.name}】 → 全程统一替换为 ${targetText}，跨所有子镜头保持五官、发型、身高体态与服装一致。`)
        }
      }
      for (const ch of wardrobeOnlyChars) {
        lines.push(
          `- 【${ch.name}】（仅换装）→ 跨所有子镜头严格保留原片人物五官面容、肤色与发型不变，仅将身上服装统一替换为 ${formatWardrobeTargetsForChar(ch)}。`,
        )
      }
      for (const ch of keptChars) {
        lines.push(`- 【${ch.name}】 → 跨所有子镜头保持原貌、服装与表演不变。`)
      }

      // 3. 分镜头时间轴逐镜定位
      lines.push('【分镜头时间轴逐镜定位】')
      subShots.forEach((ss, sIdx) => {
        const inShot = input.characters.filter(c => {
          const t = Number(c.anchorTimeSec ?? 0)
          if (sIdx === subShots.length - 1) return t >= ss.startSec - 0.05 && t <= ss.endSec + 0.1
          return t >= ss.startSec - 0.05 && t < ss.endSec - 0.05
        })
        if (!inShot.length) {
          lines.push(`- [${ss.startSec.toFixed(1)}s - ${ss.endSec.toFixed(1)}s]（子镜头${sIdx + 1}）：延续全局角色与换装绑定，保持原片机位与表演。`)
          return
        }
        const parts = inShot.map(ch => {
          const loc = formatCharacterLocator(ch, false)
          const effMode = resolveEffectiveCharMode(ch)
          if (effMode === 'replace_actor') {
            const imgTag = charImgRefMap.get(ch.characterId)
            const boundWardrobes = wardrobeByCharId.get(ch.characterId) || []
            const wSuffix = boundWardrobes.length ? `并换穿 ${formatWardrobeTargetsForChar(ch)}` : ''
            return `${loc} 替换为 ${imgTag ? `${imgTag} 所示角色` : `【${ch.name}】目标形象`}${wSuffix}`
          }
          if (effMode === 'wardrobe_only') {
            return `${loc} 保留原脸仅换穿 ${formatWardrobeTargetsForChar(ch)}`
          }
          return `${loc} 保持原貌`
        })
        lines.push(`- [${ss.startSec.toFixed(1)}s - ${ss.endSec.toFixed(1)}s]（子镜头${sIdx + 1}）：${parts.join('；')}。`)
      })
    }
  } else {
    // 单镜头模式（默认逐镜头精细切分）
    const allActorBindings = input.characters.filter(c => resolveEffectiveCharMode(c) === 'replace_actor')
    const allWardrobeBindings = input.characters.filter(c => resolveEffectiveCharMode(c) === 'wardrobe_only')
    const allKeptBindings = input.characters.filter(c => resolveEffectiveCharMode(c) === 'keep')
    if (allActorBindings.length || allWardrobeBindings.length || allKeptBindings.length) {
      lines.push('【开场认人与角色/换装替换】')
      lines.push('以观众看向画面的左右为准，在开场第一帧按位置与特征绑定各人物：')
      for (const ch of allActorBindings) {
        const imgTag = charImgRefMap.get(ch.characterId)
        const desc = cleanText(ch.targetDescription)
        const targetText = [imgTag ? `${imgTag} 所示角色` : '', desc ? `（${desc}）` : ''].filter(Boolean).join('')
        const boundWardrobes = wardrobeByCharId.get(ch.characterId) || []
        if (boundWardrobes.length) {
          lines.push(
            `- ${formatCharacterLocator(ch)} → 人物面容、发型与体态替换为 ${targetText}，同时将身上服装替换为 ${formatWardrobeTargetsForChar(ch)}；精准复刻参考服装的剪裁版型、领口袖口与面料垂坠感，地面接触影与倒影同步替换，人物轮廓周围露出的空隙自然补回背景纹理。`,
          )
        } else {
          lines.push(
            `- ${formatCharacterLocator(ch)} → 全程替换为 ${targetText}。从头到脚完整替换五官、发型与服装，地面接触影与镜面/水面倒影同步替换，人物轮廓周围露出的空隙自然补回背景纹理。`,
          )
        }
      }
      for (const ch of allWardrobeBindings) {
        const origCloth = cleanText(
          (wardrobeByCharId.get(ch.characterId) || []).map(w => cleanText(w.originalDescription)).filter(Boolean).join('、')
            || ch.originalAppearance,
        )
        lines.push(
          `- ${formatCharacterLocator(ch)} → 严格保留 @视频1 中该人物原有的五官面容、肤色、发型与身体姿态完全不变，仅将其身上的原服装${origCloth ? `（原：${origCloth}）` : ''}替换为 ${formatWardrobeTargetsForChar(ch)}；精准复刻参考服装的领型袖口、剪裁版型、印花配色与面料肌理，衣摆褶皱与受光明暗随人物动作逐帧自然贴合。`,
        )
      }
      for (const ch of allKeptBindings) {
        lines.push(`- ${formatCharacterLocator(ch)} → 保持原貌、服装与表演不变。`)
      }
    }
  }

  // 动作与身份连续性（官方核心约束）
  if (hasAnyCharEdit) {
    lines.push('【开场按位置绑定，之后始终跟人】')
    lines.push(
      '各替换身份与服装始终跟随 @视频1 中对应原人物的身体运动轨迹；人物转身、走位交叉、局部遮挡、切近切远或景别推拉时保持身份与服装款式锁定不串脸、不闪变，骨盆重心、胸肩朝向、视线、手势动作与口型开合逐帧贴合 @视频1。',
    )
  }

  // 3. 电商商品 / 道具与独立展示服装替换
  if (standaloneOrPropItems.length) {
    lines.push('【商品与道具替换（电商级外观复刻）】')
    for (const it of standaloneOrPropItems) {
      const imgTag = itemImgRefMap.get(it.itemId)
      const desc = cleanText(it.targetDescription)
      const kindLabel = it.itemType === 'wardrobe' ? '服装' : '商品/道具'
      const targetText = [
        imgTag ? `${imgTag} 所示${kindLabel}（${it.name}）` : `目标${kindLabel}【${it.name}】`,
        desc ? `（${desc}）` : '',
      ].filter(Boolean).join('')

      const origDesc = cleanText(it.originalDescription) || it.name
      const tsPrefix = it.anchorTimeSec !== null && it.anchorTimeSec !== undefined && Number(it.anchorTimeSec) >= 0.4
        ? `约 ${Number(it.anchorTimeSec).toFixed(1)}s 画面中`
        : ''
      const pos = cleanText(it.screenPosition)
      const locator = it.boundCharacterName
        ? `【${it.boundCharacterName}】手中持握/佩戴或正在交互的「${origDesc}」`
        : `${tsPrefix}${pos ? `位于画面${pos}的` : ''}「${origDesc}」`

      lines.push(
        `- 将 @视频1 中${locator}精准替换为 ${targetText}：严格复刻参考图的外观轮廓比例、结构细节、材质光泽与配色，保持商品几何/包装结构稳定不变形；原片中手部抓握/展示的手指遮挡关系、交互动作轨迹、桌面接触阴影与环境反光逐帧自然贴合 @视频1。`,
      )
    }
  }

  // 4. 场景与摄影锁定
  lines.push('【场景与摄影控制】')
  if (input.scene?.replaceEnabled && (cleanText(input.scene.targetImagePath) || cleanText(input.scene.targetDescription))) {
    const sTag = addRefImage(input.scene.targetImagePath)
    const sceneImgRef = sTag ? `${sTag} 所示场景` : ''
    const sDesc = cleanText(input.scene.targetDescription)
    const sceneTarget = [sceneImgRef, sDesc ? `（${sDesc}）` : ''].filter(Boolean).join('')
    lines.push(
      `将 @视频1 的背景环境整体替换为 ${sceneTarget}；空间透视随原视频机位推拉摇移同步变化，人物与商品的明暗、受光方向、色温、景深与运动模糊自然融入新环境。`,
    )
  } else {
    lines.push('原视频 @视频1 的背景环境、空间陈设、光位、色温与景深全部保持不变；替换后的人物、服装与商品明暗、色温及运动模糊自然融入所在镜头。')
  }

  if (isMultiShot) {
    lines.push(
      '严格按 @视频1 原有切镜点切换机位，每个子镜头内部运镜、动作时序与口型开合逐帧贴合原片，不要慢动作；不要字幕、无水印、不要文字气泡，参考图设定板的边框、编号和色卡均不进入成片。',
    )
  } else {
    lines.push(
      '严格沿用 @视频1 的机位、景别、运镜轨迹与动作时序；一个连续镜头，不要新增切镜或慢动作；不要字幕、无水印、不要文字气泡，参考图设定板的边框、编号和色卡均不进入成片。',
    )
  }

  const extra = cleanText(input.promptExtra)
  if (extra) {
    lines.push(`【补充编辑指令】${extra}`)
  }

  return {
    prompt: lines.join('\n'),
    referenceVideoUrls,
    referenceImageUrls,
  }
}
