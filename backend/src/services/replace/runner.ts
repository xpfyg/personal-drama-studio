/**
 * 替换工作室异步任务编排与后台 Watcher（分镜复刻 v2 · HappyWan 全模态参考生成）
 *
 * - 纯 HappyWan 全模态参考模式（reference_task_type="reference"，零 reference_video，单向输出计费省 50%）
 * - 图1=开场构图锚点 + 图2..K=角色适配造型图/外部定妆图 + 图M=本土化场景母版 + 音频1..P=角色参考音色
 * - 模式 A（native_voice 默认）：启用模型原生多角色克隆配音与物理拟音，归一化时完整保留并同步对齐音频流
 * - 模式 B（external_dub_sync）：静音生成，导出时精确铺回外部译制音轨
 * - 进程重启时由 resumeInterruptedReplaceTasks() 自动恢复监控
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { and, desc, eq, inArray, isNotNull } from 'drizzle-orm'
import { db, schema } from '../../db/index.js'
import { generateImage, generateVideo } from '../generation.js'
import { DATA_ROOT, STORAGE_ROOT } from '../../utils/paths.js'
import { now } from '../../utils/response.js'
import { generateImageThumb } from '../../utils/storage.js'
import { extractVideoPoster } from '../../utils/video-poster.js'
import { resolveHappyWanVideoConfig } from './estimate.js'
import { normalizeVideoTake } from './ffmpeg-ops.js'
import {
  buildHappyWanStoryboardReferencePrompt,
  buildKeyframeEditPrompt,
  type PromptCharacterBinding,
  type PromptItemBinding,
  type PromptSceneConfig,
} from './prompt-builder.js'
import { resolveCharacterImageForSegment } from './storyboard-assets.js'
import {
  normalizeCharacterMode,
  normalizeItemType,
  normalizeOrientation8,
  parseReplaceSettings,
  type ReplaceSegmentBinding,
  type ReplaceSegmentItemBinding,
  type ReplaceSubShot,
  type SegmentDirectorPlan,
} from './types.js'

function toAbsPath(rel: string): string {
  if (path.isAbsolute(rel)) return rel
  return path.join(DATA_ROOT, rel.replace(/^\/+/, ''))
}

function toRelPath(abs: string): string {
  return path.relative(DATA_ROOT, abs).replace(/\\/g, '/')
}

function parseBindings(raw?: string | null): ReplaceSegmentBinding[] {
  if (!raw) return []
  try {
    const arr = JSON.parse(raw)
    if (!Array.isArray(arr)) return []
    return arr
      .filter(item => item && Number.isInteger(Number(item.characterId)))
      .map(item => ({
        characterId: Number(item.characterId),
        orientation: normalizeOrientation8(item.orientation),
        originalAppearance: item.originalAppearance ? String(item.originalAppearance) : undefined,
        screenPosition: item.screenPosition ? String(item.screenPosition) : undefined,
        bbox: Array.isArray(item.bbox) && item.bbox.length === 4 ? item.bbox.map(Number) as [number, number, number, number] : undefined,
        anchorTimeSec: Number.isFinite(Number(item.anchorTimeSec)) && Number(item.anchorTimeSec) >= 0
          ? Math.round(Number(item.anchorTimeSec) * 100) / 100
          : undefined,
        subShotIndex: Number.isInteger(Number(item.subShotIndex)) && Number(item.subShotIndex) >= 0
          ? Number(item.subShotIndex)
          : undefined,
      }))
  } catch {
    return []
  }
}

function parseSubShots(raw?: string | null): ReplaceSubShot[] {
  if (!raw) return []
  try {
    const arr = JSON.parse(raw)
    if (!Array.isArray(arr)) return []
    return arr
      .filter(s => s && Number.isFinite(Number(s.startSec)) && Number.isFinite(Number(s.endSec)))
      .map(s => ({ startSec: Number(s.startSec), endSec: Number(s.endSec) }))
  } catch {
    return []
  }
}

function parseItemBindings(raw?: string | null): ReplaceSegmentItemBinding[] {
  if (!raw) return []
  try {
    const arr = JSON.parse(raw)
    if (!Array.isArray(arr)) return []
    return arr
      .filter(item => item && Number.isInteger(Number(item.itemId)))
      .map(item => ({
        itemId: Number(item.itemId),
        originalDescription: item.originalDescription ? String(item.originalDescription) : undefined,
        screenPosition: item.screenPosition ? String(item.screenPosition) : undefined,
        bbox: Array.isArray(item.bbox) && item.bbox.length === 4 ? item.bbox.map(Number) as [number, number, number, number] : undefined,
        anchorTimeSec: Number.isFinite(Number(item.anchorTimeSec)) && Number(item.anchorTimeSec) >= 0
          ? Math.round(Number(item.anchorTimeSec) * 100) / 100
          : undefined,
        subShotIndex: Number.isInteger(Number(item.subShotIndex)) && Number(item.subShotIndex) >= 0
          ? Number(item.subShotIndex)
          : undefined,
        disabled: Boolean(item.disabled),
      }))
  } catch {
    return []
  }
}

function inferImageSize(width?: number | null, height?: number | null): string {
  const w = Number(width || 1280)
  const h = Number(height || 720)
  if (h > w) return '1080x1920'
  if (Math.abs(w - h) < 60) return '1024x1024'
  return '1920x1080'
}

function parseDirectorPlan(raw?: string | null): SegmentDirectorPlan | null {
  if (!raw) return null
  try {
    const p = JSON.parse(raw)
    if (p && typeof p === 'object' && Array.isArray(p.subShots)) return p as SegmentDirectorPlan
    return null
  } catch {
    return null
  }
}

/**
 * 组装某分段当前的绑定角色、适配服装造型图、参考音色、导演拉片与场景配置，供预览、开场锚点与 HappyWan 参考生成共用
 */
export async function buildSegmentPromptContext(segmentId: number): Promise<{
  project: typeof schema.replaceProjects.$inferSelect
  episode: typeof schema.replaceEpisodes.$inferSelect | null
  segment: typeof schema.replaceSegments.$inferSelect
  directorPlan: SegmentDirectorPlan | null
  characters: PromptCharacterBinding[]
  items: PromptItemBinding[]
  scene: PromptSceneConfig | null
  adoptedKeyframePath: string | null
  openingAnchorPath: string | null
}> {
  const [segment] = await db.select().from(schema.replaceSegments).where(eq(schema.replaceSegments.id, segmentId))
  if (!segment) throw new Error('分段不存在')
  const [project] = await db.select().from(schema.replaceProjects).where(eq(schema.replaceProjects.id, segment.projectId))
  if (!project) throw new Error('替换项目不存在')
  const episode = segment.episodeId
    ? ((await db.select().from(schema.replaceEpisodes).where(eq(schema.replaceEpisodes.id, segment.episodeId)))[0] ?? null)
    : null

  const directorPlan = parseDirectorPlan(segment.directorPlanJson)
  const allChars = await db.select().from(schema.replaceCharacters)
    .where(eq(schema.replaceCharacters.projectId, project.id))
  const charMap = new Map(allChars.map(c => [c.id, c]))

  const bindings = parseBindings(segment.bindingsJson)
  const characters: PromptCharacterBinding[] = []
  const appearingCharIds = new Set<number>()

  const pushChar = (ch: typeof allChars[number], b?: ReplaceSegmentBinding) => {
    appearingCharIds.add(ch.id)
    const replaceMode = normalizeCharacterMode(ch.replaceMode, ch.replaceEnabled)
    const resolvedLook = resolveCharacterImageForSegment(ch, directorPlan)
    characters.push({
      characterId: ch.id,
      name: ch.name,
      orientation: b?.orientation || 'front',
      originalAppearance: b?.originalAppearance || ch.originalAppearance,
      screenPosition: b?.screenPosition || '画面中',
      replaceEnabled: replaceMode !== 'keep',
      replaceMode,
      targetImagePath: ch.targetImagePath,
      resolvedImagePath: resolvedLook.imagePath,
      resolvedLookLabel: resolvedLook.lookLabel,
      resolvedOutfitOverride: resolvedLook.outfitOverride,
      targetDescription: ch.targetDescription,
      voiceAudioPath: ch.voiceAudioPath && fs.existsSync(toAbsPath(ch.voiceAudioPath)) ? ch.voiceAudioPath : null,
      gender: ch.gender,
      speakerLabel: ch.speakerLabel,
      anchorTimeSec: b?.anchorTimeSec,
    })
  }

  for (const b of bindings) {
    const ch = charMap.get(b.characterId)
    if (!ch) continue
    pushChar(ch, b)
  }

  // 若导演拉片里的子镜头出现了额外角色（但 bindingsJson 漏绑），一并补齐避免缺参考图或音色
  if (directorPlan && !directorPlan.isEmptyShot) {
    for (const ss of directorPlan.subShots || []) {
      for (const sub of ss.subjectsInFrame || []) {
        if (sub.characterId && !appearingCharIds.has(sub.characterId)) {
          const ch = charMap.get(sub.characterId)
          if (ch) pushChar(ch)
        }
      }
      for (const dl of ss.dialogueLines || []) {
        if (dl.speakerCharacterId && !appearingCharIds.has(dl.speakerCharacterId)) {
          const ch = charMap.get(dl.speakerCharacterId)
          if (ch) pushChar(ch)
        }
      }
    }
  }

  // 组装本段生效的服装与道具
  const allItems = await db.select().from(schema.replaceItems)
    .where(eq(schema.replaceItems.projectId, project.id))
  const itemMap = new Map(allItems.map(it => [it.id, it]))
  const explicitItemBindings = parseItemBindings(segment.itemBindingsJson)
  const disabledItemIds = new Set(explicitItemBindings.filter(b => b.disabled).map(b => b.itemId))
  const includedItemIds = new Set<number>()
  const items: PromptItemBinding[] = []

  for (const b of explicitItemBindings) {
    if (b.disabled) continue
    const it = itemMap.get(b.itemId)
    if (!it) continue
    const boundChar = it.boundCharacterId ? charMap.get(it.boundCharacterId) : null
    includedItemIds.add(it.id)
    items.push({
      itemId: it.id,
      itemType: normalizeItemType(it.itemType),
      name: it.name,
      originalDescription: b.originalDescription || it.originalDescription,
      boundCharacterId: it.boundCharacterId ?? null,
      boundCharacterName: boundChar?.name ?? null,
      screenPosition: b.screenPosition || '画面中',
      replaceEnabled: Boolean(it.replaceEnabled),
      targetImagePath: it.targetImagePath,
      targetDescription: it.targetDescription,
      anchorTimeSec: b.anchorTimeSec,
    })
  }

  for (const it of allItems) {
    if (includedItemIds.has(it.id) || disabledItemIds.has(it.id)) continue
    if (!it.replaceEnabled) continue
    if (!it.boundCharacterId || !appearingCharIds.has(it.boundCharacterId)) continue
    const boundChar = charMap.get(it.boundCharacterId)
    includedItemIds.add(it.id)
    items.push({
      itemId: it.id,
      itemType: normalizeItemType(it.itemType),
      name: it.name,
      originalDescription: it.originalDescription,
      boundCharacterId: it.boundCharacterId,
      boundCharacterName: boundChar?.name ?? null,
      screenPosition: null,
      replaceEnabled: true,
      targetImagePath: it.targetImagePath,
      targetDescription: it.targetDescription,
      anchorTimeSec: null,
    })
  }

  let scene: PromptSceneConfig | null = null
  if (segment.sceneOverrideMode !== 'keep_original' && segment.sceneId) {
    const [sc] = await db.select().from(schema.replaceScenes).where(eq(schema.replaceScenes.id, segment.sceneId))
    if (sc) {
      scene = {
        id: sc.id,
        name: sc.name,
        originalDescription: sc.originalDescription,
        replaceEnabled: Boolean(sc.replaceEnabled),
        targetImagePath: sc.targetImagePath,
        targetDescription: sc.targetDescription,
      }
    }
  }

  let adoptedKeyframePath: string | null = null
  if (segment.adoptedKeyframeTakeId) {
    const [kfTake] = await db.select().from(schema.replaceTakes).where(eq(schema.replaceTakes.id, segment.adoptedKeyframeTakeId))
    if (kfTake?.normalizedPath && fs.existsSync(toAbsPath(kfTake.normalizedPath))) {
      adoptedKeyframePath = kfTake.normalizedPath
    }
  }
  const openingAnchorPath = (segment.openingAnchorPath && fs.existsSync(toAbsPath(segment.openingAnchorPath)))
    ? segment.openingAnchorPath
    : adoptedKeyframePath

  return { project, episode, segment, directorPlan, characters, items, scene, adoptedKeyframePath, openingAnchorPath }
}

/**
 * 预览某分段即将发给 HappyWan 全模态参考模式（reference）的完整电影级提示词、参考图与音色列表
 */
export async function previewSegmentVideoEditPrompt(segmentId: number, retryHint?: string | null) {
  const ctx = await buildSegmentPromptContext(segmentId)
  const settings = parseReplaceSettings(ctx.project.settingsJson)
  const segDur = Math.max(2, ctx.segment.endSec - ctx.segment.startSec)
  const built = buildHappyWanStoryboardReferencePrompt({
    durationSec: segDur,
    aspectRatio: ctx.episode?.aspectRatio || ctx.project.aspectRatio || '9:16',
    targetLocale: settings.targetLocale,
    targetLanguage: settings.targetLanguage,
    sceneStyle: settings.sceneStyle,
    episodeGenreAndTone: ctx.episode?.episodeGenreAndTone,
    audioOutputMode: settings.audioOutputMode,
    openingAnchorPath: ctx.openingAnchorPath,
    directorPlan: ctx.directorPlan,
    subShots: parseSubShots(ctx.segment.subShotsJson),
    characters: ctx.characters,
    items: ctx.items,
    scene: ctx.scene,
    promptExtra: ctx.segment.promptExtra,
    promptOverride: ctx.segment.compiledPromptOverride,
    retryHint,
  })
  return {
    ...built,
    audioOutputMode: settings.audioOutputMode,
    directorPlan: ctx.directorPlan,
  }
}

/**
 * 阶段 ① 角色/场景目标定妆图 AI 生成
 */
export async function startCharacterTargetGeneration(characterId: number, promptText: string, configId?: number) {
  const [ch] = await db.select().from(schema.replaceCharacters).where(eq(schema.replaceCharacters.id, characterId))
  if (!ch) throw new Error('角色不存在')
  const [project] = await db.select().from(schema.replaceProjects).where(eq(schema.replaceProjects.id, ch.projectId))
  const settings = parseReplaceSettings(project?.settingsJson)

  const fullPrompt = [
    '电影级真人实拍角色正面全身定妆照，干净纯浅灰棚拍背景，自然柔和棚拍漫射光，头到脚完整全身站姿，正面平视镜头，清晰五官、发型与服装面料细节，无文字、无水印、无边框。',
    `角色设定：${promptText.trim()}`,
  ].join('\n')

  const taskId = await generateImage({
    prompt: fullPrompt,
    size: '1080x1920',
    configId: configId ?? settings.imageConfigId ?? undefined,
  })

  await db.update(schema.replaceCharacters)
    .set({
      targetDescription: promptText.trim(),
      targetOrigin: 'generated',
      targetTaskId: taskId,
      updatedAt: now(),
    })
    .where(eq(schema.replaceCharacters.id, characterId))

  scheduleReplaceWatcher()
  return { taskId }
}

export async function startSceneTargetGeneration(sceneId: number, promptText: string, configId?: number) {
  const [sc] = await db.select().from(schema.replaceScenes).where(eq(schema.replaceScenes.id, sceneId))
  if (!sc) throw new Error('场景不存在')
  const [project] = await db.select().from(schema.replaceProjects).where(eq(schema.replaceProjects.id, sc.projectId))
  const settings = parseReplaceSettings(project?.settingsJson)

  const fullPrompt = [
    '电影级实拍空景环境设定图，广角自然透视，真实建筑空间结构与物理光影，画面中严禁出现人物或手部，无文字、无水印。',
    `场景描述：${promptText.trim()}`,
  ].join('\n')

  const taskId = await generateImage({
    prompt: fullPrompt,
    size: inferImageSize(project?.width, project?.height),
    configId: configId ?? settings.imageConfigId ?? undefined,
  })

  await db.update(schema.replaceScenes)
    .set({
      targetDescription: promptText.trim(),
      targetOrigin: 'generated',
      targetTaskId: taskId,
      replaceEnabled: true,
      updatedAt: now(),
    })
    .where(eq(schema.replaceScenes.id, sceneId))

  scheduleReplaceWatcher()
  return { taskId }
}

export async function startItemTargetGeneration(itemId: number, promptText: string, configId?: number) {
  const [it] = await db.select().from(schema.replaceItems).where(eq(schema.replaceItems.id, itemId))
  if (!it) throw new Error('服装/道具不存在')
  const [project] = await db.select().from(schema.replaceProjects).where(eq(schema.replaceProjects.id, it.projectId))
  const settings = parseReplaceSettings(project?.settingsJson)

  const itemType = normalizeItemType(it.itemType)
  const fullPrompt = itemType === 'wardrobe'
    ? [
        '电商级高清服装商品基准图，纯白干净棚拍背景，自然柔和商业漫射光，完整正面平铺或隐形人台展示服装版型剪裁、领型袖口、走线纽扣与真实面料织纹细节，画面中严禁出现模特人脸或手部，无文字、无水印、无边框。',
        `服装款式描述：${promptText.trim()}`,
      ].join('\n')
    : [
        '电商级高清商品/道具白底标准棚拍图，纯白无影棚拍背景，自然商业立体布光，完整清晰展示商品几何比例、外观材质光泽、配色与结构细节，画面中严禁出现人物或手部，无文字、无水印、无边框。',
        `商品/道具描述：${promptText.trim()}`,
      ].join('\n')

  const taskId = await generateImage({
    prompt: fullPrompt,
    size: itemType === 'wardrobe' ? '1080x1920' : '1024x1024',
    configId: configId ?? settings.imageConfigId ?? undefined,
  })

  await db.update(schema.replaceItems)
    .set({
      targetDescription: promptText.trim(),
      targetOrigin: 'generated',
      targetTaskId: taskId,
      replaceEnabled: true,
      updatedAt: now(),
    })
    .where(eq(schema.replaceItems.id, itemId))

  scheduleReplaceWatcher()
  return { taskId }
}

/**
 * 阶段 ② 提交关键帧定妆生成（单段或批量）
 */
export async function submitKeyframeTakes(projectId: number, segmentIds: number[], configId?: number) {
  const [project] = await db.select().from(schema.replaceProjects).where(eq(schema.replaceProjects.id, projectId))
  if (!project) throw new Error('替换项目不存在')
  const settings = parseReplaceSettings(project.settingsJson)
  const imageSize = inferImageSize(project.width, project.height)

  const createdTakes: Array<{ takeId: number; segmentId: number; sysTaskId: number }> = []
  for (const segId of Array.from(new Set(segmentIds))) {
    const ctx = await buildSegmentPromptContext(segId)
    if (ctx.segment.projectId !== projectId) continue
    if (!ctx.segment.keyframePath) throw new Error(`分段 #${ctx.segment.idx} 缺少原片关键帧`)

    const ep = ctx.segment.episodeId
      ? (await db.select().from(schema.replaceEpisodes).where(eq(schema.replaceEpisodes.id, ctx.segment.episodeId)))[0]
      : null
    const segImageSize = ep ? inferImageSize(ep.width ?? project.width, ep.height ?? project.height) : imageSize

    const built = buildKeyframeEditPrompt({
      originalKeyframePath: ctx.segment.keyframePath,
      characters: ctx.characters,
      scene: ctx.scene,
      promptExtra: ctx.segment.promptExtra,
    })

    const sysTaskId = await generateImage({
      prompt: built.prompt,
      referenceImages: built.referenceImages,
      size: segImageSize,
      configId: configId ?? settings.imageConfigId ?? undefined,
    })

    const ts = now()
    const inserted = db.insert(schema.replaceTakes).values({
      projectId,
      episodeId: ctx.segment.episodeId ?? null,
      segmentId: segId,
      kind: 'keyframe',
      sysTaskId,
      status: 'processing',
      prompt: built.prompt,
      createdAt: ts,
      updatedAt: ts,
    }).returning().get()

    createdTakes.push({ takeId: inserted.id, segmentId: segId, sysTaskId })
  }

  if (createdTakes.length) scheduleReplaceWatcher()
  return createdTakes
}

/**
 * 阶段 ③ 批量入队（或单段重抽）HappyWan 全模态参考分镜复刻视频任务（零 reference_video！）
 */
export async function enqueueVideoEditTakes(
  projectId: number,
  segmentIds: number[],
  opts?: { promptOverride?: string | null; retryHint?: string | null },
) {
  const [project] = await db.select().from(schema.replaceProjects).where(eq(schema.replaceProjects.id, projectId))
  if (!project) throw new Error('替换项目不存在')
  const settings = parseReplaceSettings(project.settingsJson)

  const happyWan = await resolveHappyWanVideoConfig(settings.videoConfigId)
  if (!happyWan) {
    throw new Error('视觉替换分镜复刻引擎需要 HappyWan 模型（happywan / happywan-prime），请先在「设置 → 视频模型」中添加或启用阿里云百炼 / 兼容网关的 happywan 配置')
  }

  const uniqueIds = Array.from(new Set(segmentIds.map(Number).filter(n => Number.isInteger(n) && n > 0)))
  if (!uniqueIds.length) throw new Error('请至少勾选 1 个分段')

  // 防止同一分段重复提交运行中任务
  const activeExisting = await db.select().from(schema.replaceTakes)
    .where(and(
      eq(schema.replaceTakes.projectId, projectId),
      eq(schema.replaceTakes.kind, 'video'),
      inArray(schema.replaceTakes.segmentId, uniqueIds),
      inArray(schema.replaceTakes.status, ['queued', 'processing']),
    ))
  const busySegIds = new Set(activeExisting.map(t => t.segmentId))

  const queued: Array<{ takeId: number; segmentId: number }> = []
  for (const segId of uniqueIds) {
    if (busySegIds.has(segId)) continue
    const ctx = await buildSegmentPromptContext(segId)
    if (ctx.segment.projectId !== projectId) continue

    const segDur = Math.max(2, ctx.segment.endSec - ctx.segment.startSec)
    const built = buildHappyWanStoryboardReferencePrompt({
      durationSec: segDur,
      aspectRatio: ctx.episode?.aspectRatio || ctx.project.aspectRatio || '9:16',
      targetLocale: settings.targetLocale,
      targetLanguage: settings.targetLanguage,
      sceneStyle: settings.sceneStyle,
      episodeGenreAndTone: ctx.episode?.episodeGenreAndTone,
      audioOutputMode: settings.audioOutputMode,
      openingAnchorPath: ctx.openingAnchorPath,
      directorPlan: ctx.directorPlan,
      subShots: parseSubShots(ctx.segment.subShotsJson),
      characters: ctx.characters,
      items: ctx.items,
      scene: ctx.scene,
      promptExtra: ctx.segment.promptExtra,
      promptOverride: opts?.promptOverride ?? ctx.segment.compiledPromptOverride,
      retryHint: opts?.retryHint,
    })

    const ts = now()
    const inserted = db.insert(schema.replaceTakes).values({
      projectId,
      episodeId: ctx.segment.episodeId ?? null,
      segmentId: segId,
      kind: 'video',
      status: 'queued',
      prompt: built.prompt,
      createdAt: ts,
      updatedAt: ts,
    }).returning().get()

    queued.push({ takeId: inserted.id, segmentId: segId })
  }

  if (!queued.length) {
    throw new Error('所选分段均已在排队或生成中，请等待当前任务完成')
  }

  scheduleReplaceWatcher(100)
  return queued
}

// ─── 单例后台 Watcher（轮询 sys_task 完成 + 并发调度 + FFmpeg 归一化） ───

let watcherTimer: ReturnType<typeof setTimeout> | null = null
let watcherRunning = false

export function scheduleReplaceWatcher(delayMs = 1500) {
  if (watcherTimer) return
  watcherTimer = setTimeout(() => {
    watcherTimer = null
    void tickReplaceWatcher()
  }, delayMs)
}

async function copyAssetToProjectDir(srcRel: string, projectId: number, subDir: string, fileName: string): Promise<string> {
  const srcAbs = toAbsPath(srcRel)
  const destDir = path.join(STORAGE_ROOT, 'replace', String(projectId), subDir)
  await fsp.mkdir(destDir, { recursive: true })
  const destAbs = path.join(destDir, fileName)
  await fsp.copyFile(srcAbs, destAbs)
  return toRelPath(destAbs)
}

async function syncTargetAssetTasks(): Promise<boolean> {
  let hasActive = false

  // 角色目标图任务
  const pendingChars = await db.select().from(schema.replaceCharacters)
    .where(isNotNull(schema.replaceCharacters.targetTaskId))
  for (const ch of pendingChars) {
    if (!ch.targetTaskId) continue
    const [task] = await db.select().from(schema.sysTask).where(eq(schema.sysTask.id, ch.targetTaskId))
    if (!task) {
      await db.update(schema.replaceCharacters).set({ targetTaskId: null, updatedAt: now() }).where(eq(schema.replaceCharacters.id, ch.id))
      continue
    }
    if (task.status === 'processing') {
      hasActive = true
      continue
    }
    if (task.status === 'completed' && task.localPath && fs.existsSync(toAbsPath(task.localPath))) {
      const ext = path.extname(task.localPath) || '.png'
      const rel = await copyAssetToProjectDir(task.localPath, ch.projectId, 'targets', `char_${ch.id}_${task.id}${ext}`)
      await generateImageThumb(rel).catch(() => {})
      await db.update(schema.replaceCharacters)
        .set({ targetImagePath: rel, targetTaskId: null, updatedAt: now() })
        .where(eq(schema.replaceCharacters.id, ch.id))
    } else {
      await db.update(schema.replaceCharacters).set({ targetTaskId: null, updatedAt: now() }).where(eq(schema.replaceCharacters.id, ch.id))
    }
  }

  // 场景目标图任务
  const pendingScenes = await db.select().from(schema.replaceScenes)
    .where(isNotNull(schema.replaceScenes.targetTaskId))
  for (const sc of pendingScenes) {
    if (!sc.targetTaskId) continue
    const [task] = await db.select().from(schema.sysTask).where(eq(schema.sysTask.id, sc.targetTaskId))
    if (!task) {
      await db.update(schema.replaceScenes).set({ targetTaskId: null, updatedAt: now() }).where(eq(schema.replaceScenes.id, sc.id))
      continue
    }
    if (task.status === 'processing') {
      hasActive = true
      continue
    }
    if (task.status === 'completed' && task.localPath && fs.existsSync(toAbsPath(task.localPath))) {
      const ext = path.extname(task.localPath) || '.png'
      const rel = await copyAssetToProjectDir(task.localPath, sc.projectId, 'targets', `scene_${sc.id}_${task.id}${ext}`)
      await generateImageThumb(rel).catch(() => {})
      await db.update(schema.replaceScenes)
        .set({ targetImagePath: rel, targetTaskId: null, updatedAt: now() })
        .where(eq(schema.replaceScenes.id, sc.id))
    } else {
      await db.update(schema.replaceScenes).set({ targetTaskId: null, updatedAt: now() }).where(eq(schema.replaceScenes.id, sc.id))
    }
  }

  // 服装/商品道具目标图任务
  const pendingItems = await db.select().from(schema.replaceItems)
    .where(isNotNull(schema.replaceItems.targetTaskId))
  for (const it of pendingItems) {
    if (!it.targetTaskId) continue
    const [task] = await db.select().from(schema.sysTask).where(eq(schema.sysTask.id, it.targetTaskId))
    if (!task) {
      await db.update(schema.replaceItems).set({ targetTaskId: null, updatedAt: now() }).where(eq(schema.replaceItems.id, it.id))
      continue
    }
    if (task.status === 'processing') {
      hasActive = true
      continue
    }
    if (task.status === 'completed' && task.localPath && fs.existsSync(toAbsPath(task.localPath))) {
      const ext = path.extname(task.localPath) || '.png'
      const rel = await copyAssetToProjectDir(task.localPath, it.projectId, 'targets', `item_${it.id}_${task.id}${ext}`)
      await generateImageThumb(rel).catch(() => {})
      await db.update(schema.replaceItems)
        .set({ targetImagePath: rel, targetTaskId: null, updatedAt: now() })
        .where(eq(schema.replaceItems.id, it.id))
    } else {
      await db.update(schema.replaceItems).set({ targetTaskId: null, updatedAt: now() }).where(eq(schema.replaceItems.id, it.id))
    }
  }

  return hasActive
}

async function syncProcessingTakes(): Promise<boolean> {
  const processing = await db.select().from(schema.replaceTakes)
    .where(eq(schema.replaceTakes.status, 'processing'))
  let hasActive = false

  for (const take of processing) {
    if (!take.sysTaskId) {
      await db.update(schema.replaceTakes)
        .set({ status: 'failed', errorMsg: '缺少关联的后台生成任务 ID', updatedAt: now() })
        .where(eq(schema.replaceTakes.id, take.id))
      continue
    }
    const [task] = await db.select().from(schema.sysTask).where(eq(schema.sysTask.id, take.sysTaskId))
    if (!task) {
      await db.update(schema.replaceTakes)
        .set({ status: 'failed', errorMsg: '关联任务记录已丢失', updatedAt: now() })
        .where(eq(schema.replaceTakes.id, take.id))
      continue
    }
    if (task.status === 'processing') {
      hasActive = true
      continue
    }
    if (task.status === 'failed') {
      await db.update(schema.replaceTakes)
        .set({ status: 'failed', errorMsg: task.errorMsg || '生成失败', updatedAt: now() })
        .where(eq(schema.replaceTakes.id, take.id))
      continue
    }
    if (task.status === 'completed') {
      if (!task.localPath || !fs.existsSync(toAbsPath(task.localPath))) {
        await db.update(schema.replaceTakes)
          .set({ status: 'failed', errorMsg: '生成完成但本地文件不存在', updatedAt: now() })
          .where(eq(schema.replaceTakes.id, take.id))
        continue
      }

      try {
        if (take.kind === 'keyframe') {
          const ext = path.extname(task.localPath) || '.png'
          const rel = await copyAssetToProjectDir(task.localPath, take.projectId, 'takes', `kf_${take.id}${ext}`)
          await generateImageThumb(rel).catch(() => {})
          await db.update(schema.replaceTakes)
            .set({
              status: 'completed',
              rawPath: rel,
              normalizedPath: rel,
              costJson: task.costInfo || null,
              errorMsg: null,
              updatedAt: now(),
            })
            .where(eq(schema.replaceTakes.id, take.id))

          // 自动采用最新完成的关键帧定妆图
          await db.update(schema.replaceSegments)
            .set({ adoptedKeyframeTakeId: take.id, updatedAt: now() })
            .where(eq(schema.replaceSegments.id, take.segmentId))
        } else {
          const rawRel = await copyAssetToProjectDir(task.localPath, take.projectId, 'takes', `vid_${take.id}_raw.mp4`)
          const [project] = await db.select().from(schema.replaceProjects).where(eq(schema.replaceProjects.id, take.projectId))
          const [segment] = await db.select().from(schema.replaceSegments).where(eq(schema.replaceSegments.id, take.segmentId))
          if (!project || !segment) continue
          const ep = segment.episodeId
            ? (await db.select().from(schema.replaceEpisodes).where(eq(schema.replaceEpisodes.id, segment.episodeId)))[0]
            : null

          const normAbs = path.join(STORAGE_ROOT, 'replace', String(take.projectId), 'takes', `vid_${take.id}_norm.mp4`)
          const targetDur = Math.max(0.5, segment.endSec - segment.startSec)
          const workingFps = Math.min(60, Math.max(24, Math.round(ep?.fps || project.fps || 24)))
          const projSettings = parseReplaceSettings(project.settingsJson)
          const { actualDurationSec, decision } = await normalizeVideoTake(toAbsPath(rawRel), normAbs, {
            targetDurationSec: targetDur,
            width: ep?.width || project.width || 1280,
            height: ep?.height || project.height || 720,
            fps: workingFps,
            preserveAudio: projSettings.audioOutputMode === 'native_voice',
          })
          const normRel = toRelPath(normAbs)
          await extractVideoPoster(normRel).catch(() => {})

          const finalStatus = decision.mode === 'mismatch' ? 'mismatch' : 'completed'
          await db.update(schema.replaceTakes)
            .set({
              status: finalStatus,
              rawPath: rawRel,
              normalizedPath: normRel,
              actualDurationSec,
              durationFix: decision.mode,
              costJson: task.costInfo || null,
              errorMsg: decision.mode === 'mismatch'
                ? `模型返回时长 ${actualDurationSec.toFixed(2)}s，明显短于原段 ${targetDur.toFixed(2)}s（超出 8% 变速安全区间），建议重抽或回退原片`
                : null,
              updatedAt: now(),
            })
            .where(eq(schema.replaceTakes.id, take.id))

          // 正常完成时自动采用；mismatch 不自动采用
          if (finalStatus === 'completed') {
            await db.update(schema.replaceSegments)
              .set({ adoptedVideoTakeId: take.id, updatedAt: now() })
              .where(eq(schema.replaceSegments.id, take.segmentId))
          }
        }
      } catch (err: any) {
        await db.update(schema.replaceTakes)
          .set({ status: 'failed', errorMsg: `后处理失败: ${err?.message || String(err)}`, updatedAt: now() })
          .where(eq(schema.replaceTakes.id, take.id))
      }
    }
  }

  return hasActive
}

async function promoteQueuedVideoTakes(): Promise<boolean> {
  const queued = await db.select().from(schema.replaceTakes)
    .where(and(eq(schema.replaceTakes.kind, 'video'), eq(schema.replaceTakes.status, 'queued')))
    .orderBy(schema.replaceTakes.id)

  if (!queued.length) return false

  // 按项目统计当前 processing 数量
  const processingRows = await db.select().from(schema.replaceTakes)
    .where(and(eq(schema.replaceTakes.kind, 'video'), eq(schema.replaceTakes.status, 'processing')))
  const activeByProject = new Map<number, number>()
  for (const row of processingRows) {
    activeByProject.set(row.projectId, (activeByProject.get(row.projectId) || 0) + 1)
  }

  let hasRemaining = false
  for (const take of queued) {
    const [project] = await db.select().from(schema.replaceProjects).where(eq(schema.replaceProjects.id, take.projectId))
    if (!project) {
      await db.update(schema.replaceTakes).set({ status: 'failed', errorMsg: '项目已删除', updatedAt: now() }).where(eq(schema.replaceTakes.id, take.id))
      continue
    }
    const settings = parseReplaceSettings(project.settingsJson)
    const activeCount = activeByProject.get(project.id) || 0
    if (activeCount >= settings.concurrency) {
      hasRemaining = true
      continue
    }

    try {
      const happyWan = await resolveHappyWanVideoConfig(settings.videoConfigId)
      if (!happyWan) {
        throw new Error('未找到可用的 HappyWan 视频模型配置')
      }
      const ctx = await buildSegmentPromptContext(take.segmentId)
      const segDur = Math.max(2, ctx.segment.endSec - ctx.segment.startSec)
      const targetIntDuration = Math.min(45, Math.max(2, Math.round(segDur)))
      const targetAspectRatio = ctx.episode?.aspectRatio || ctx.project.aspectRatio || '9:16'
      const isNativeVoice = settings.audioOutputMode === 'native_voice'

      const built = buildHappyWanStoryboardReferencePrompt({
        durationSec: targetIntDuration,
        aspectRatio: targetAspectRatio,
        targetLocale: settings.targetLocale,
        targetLanguage: settings.targetLanguage,
        sceneStyle: settings.sceneStyle,
        episodeGenreAndTone: ctx.episode?.episodeGenreAndTone,
        audioOutputMode: settings.audioOutputMode,
        openingAnchorPath: ctx.openingAnchorPath,
        directorPlan: ctx.directorPlan,
        subShots: parseSubShots(ctx.segment.subShotsJson),
        characters: ctx.characters,
        items: ctx.items,
        scene: ctx.scene,
        promptExtra: ctx.segment.promptExtra,
        promptOverride: take.prompt || ctx.segment.compiledPromptOverride,
      })

      const sysTaskId = await generateVideo({
        prompt: take.prompt || built.prompt,
        model: happyWan.config.model,
        configId: happyWan.config.id,
        referenceMode: 'reference',
        // 严格零 referenceVideoUrls：彻底走纯全模态参考分镜复刻路线（单向计费省 50%，杜绝东亚原脸与中文字幕直透）
        referenceImageUrls: built.referenceImageUrls.length ? built.referenceImageUrls : undefined,
        referenceAudioUrls: isNativeVoice && built.referenceAudioUrls.length ? built.referenceAudioUrls : undefined,
        generateAudio: isNativeVoice,
        duration: targetIntDuration,
        aspectRatio: targetAspectRatio,
        resolution: settings.resolution,
        watermark: false,
      })

      await db.update(schema.replaceTakes)
        .set({
          sysTaskId,
          status: 'processing',
          prompt: take.prompt || built.prompt,
          updatedAt: now(),
        })
        .where(eq(schema.replaceTakes.id, take.id))

      activeByProject.set(project.id, activeCount + 1)
      hasRemaining = true
    } catch (err: any) {
      await db.update(schema.replaceTakes)
        .set({
          status: 'failed',
          errorMsg: err?.message || String(err),
          updatedAt: now(),
        })
        .where(eq(schema.replaceTakes.id, take.id))
    }
  }

  return hasRemaining
}

export async function tickReplaceWatcher() {
  if (watcherRunning) return
  watcherRunning = true
  try {
    const a = await syncTargetAssetTasks()
    const b = await syncProcessingTakes()
    const c = await promoteQueuedVideoTakes()
    if (a || b || c) {
      scheduleReplaceWatcher(3_000)
    }
  } catch (err: any) {
    console.error('[ReplaceWatcher] tick error:', err?.message || err)
    scheduleReplaceWatcher(5_000)
  } finally {
    watcherRunning = false
  }
}

/**
 * 后端启动时恢复未完成的替换工作室任务（sys_task 本身由 resumeInterruptedTasks 恢复）
 */
export async function resumeInterruptedReplaceTasks() {
  // 1. 清理因进程重启/热重载中断的僵尸项目级作业（analyze / detect / export 均为内存协程）
  const projectsWithJob = await db.select({
    id: schema.replaceProjects.id,
    jobJson: schema.replaceProjects.jobJson,
  })
    .from(schema.replaceProjects)
    .where(isNotNull(schema.replaceProjects.jobJson))

  let recoveredCount = 0
  for (const proj of projectsWithJob) {
    if (!proj.jobJson) continue
    try {
      const job = JSON.parse(proj.jobJson)
      if (job && job.status === 'running') {
        const failedJob = {
          ...job,
          status: 'failed',
          message: '后台服务重启，上次任务已中断，请点击重试',
          error: '进程重启中断',
          updatedAt: now(),
        }
        await db.update(schema.replaceProjects)
          .set({ jobJson: JSON.stringify(failedJob), updatedAt: now() })
          .where(eq(schema.replaceProjects.id, proj.id))
        recoveredCount += 1
      }
    } catch {
      // ignore invalid JSON
    }
  }
  if (recoveredCount > 0) {
    console.log(`🎬 已自动解锁 ${recoveredCount} 个因服务重启中断的替换工作室作业`)
  }

  // 1b. 清理因进程重启中断的视频翻译译制轨
  const runningDubs = await db.select({ id: schema.replaceDubs.id })
    .from(schema.replaceDubs)
    .where(eq(schema.replaceDubs.status, 'running'))
  if (runningDubs.length > 0) {
    const ts = now()
    await db.update(schema.replaceDubs)
      .set({
        status: 'failed',
        errorMsg: '后台服务重启，上次译制任务已中断，请点击重试',
        updatedAt: ts,
      })
      .where(eq(schema.replaceDubs.status, 'running'))
    console.log(`🌐 已自动重置 ${runningDubs.length} 条因服务重启中断的视频翻译译制轨`)
  }

  // 2. 恢复排队或生成中的关键帧/视频/目标图后台监控
  const activeTakes = await db.select({ id: schema.replaceTakes.id })
    .from(schema.replaceTakes)
    .where(inArray(schema.replaceTakes.status, ['queued', 'processing']))
    .orderBy(desc(schema.replaceTakes.id))
    .limit(1)
  const activeChar = await db.select({ id: schema.replaceCharacters.id })
    .from(schema.replaceCharacters)
    .where(isNotNull(schema.replaceCharacters.targetTaskId))
    .limit(1)
  const activeScene = await db.select({ id: schema.replaceScenes.id })
    .from(schema.replaceScenes)
    .where(isNotNull(schema.replaceScenes.targetTaskId))
    .limit(1)
  const activeItem = await db.select({ id: schema.replaceItems.id })
    .from(schema.replaceItems)
    .where(isNotNull(schema.replaceItems.targetTaskId))
    .limit(1)

  if (activeTakes.length || activeChar.length || activeScene.length || activeItem.length) {
    console.log('🎬 检测到未完成的替换工作室任务，已启动后台监控恢复')
    scheduleReplaceWatcher(2_000)
  }
}
