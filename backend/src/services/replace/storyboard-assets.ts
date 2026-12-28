/**
 * 分镜复刻 v2 · 视觉资产矩阵合成 & 角色音色自动切片引擎
 *
 * 负责在提交 HappyWan 全模态参考视频生成前，备齐高一致性三层资产：
 * 1. 本土化宽景场景母版（Scene Master）：基于智能优选的原片宽景帧，用 Seedream 多图融合生成零人物、零中文字幕/标牌的本地化空景；
 * 2. 题材/场次适配服装定妆图（Costume Look Sheet）：当多模态导演拉片发现角色外部参考图默认着装与当前场次冲突（如卧室睡衣/露腿特写短裙/荒岛求生装/病号服），自动基于外部演员原图换装生成高一致造型定妆图；
 * 3. 分段开场构图锚点图（Opening Keyframe Anchor = 图1）：多图融合 [原段开场帧构图蓝本 + 出场角色适配造型图 + 本土化场景母版]，锁定每段开场机位、透视、站位、光影与欧美面容（彻底替代有泄脸风险的 reference_video）；
 * 4. 角色参考音色自动切片（Voice Timbre Ref = 音频N）：优先沿用外部上传/资产库绑定音色，缺失时从本集译制干声/混音轨自动截取 2.5–3.8s 清晰独白切片并响度归一化。
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { and, eq } from 'drizzle-orm'
import { db, schema } from '../../db/index.js'
import { DATA_ROOT, STORAGE_ROOT } from '../../utils/paths.js'
import { now } from '../../utils/response.js'
import { generateImageThumb } from '../../utils/storage.js'
import { generateImage } from '../generation.js'
import { runAudioUnderstandingAndTranslation } from './audio-understand.js'
import { callMultimodalAudioVisionJson, sanitizeDirectorText } from './director-analysis.js'
import { trimVoiceSampleForHappyWan } from './ffmpeg-ops.js'
import { setProjectJobIfActive, startProjectJobToken } from './job-control.js'
import {
  normalizeCharacterMode,
  parseReplaceSettings,
  type DirectorWardrobeNeed,
  type ReplaceCharacterLookSheet,
  type ReplaceEpisodeDubCue,
  type ReplaceSegmentBinding,
  type SegmentDirectorPlan,
} from './types.js'

function toAbsPath(rel: string): string {
  if (path.isAbsolute(rel)) return rel
  return path.join(DATA_ROOT, rel.replace(/^\/+/, ''))
}

function toRelPath(abs: string): string {
  return path.relative(DATA_ROOT, abs).replace(/\\/g, '/')
}

function parseJsonSafe<T>(raw?: string | null, fallback?: T): T {
  if (!raw) return fallback as T
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback as T
  }
}

export function inferAssetImageSize(width?: number | null, height?: number | null): string {
  const w = Number(width || 1080)
  const h = Number(height || 1920)
  if (h > w * 1.1) return '1440x2560'
  if (w > h * 1.1) return '2560x1440'
  return '1920x1920'
}

function effectiveStyleSummary(sceneStyle?: string | null, episodeGenreAndTone?: string | null, targetLocale?: string | null): string {
  const userStyle = String(sceneStyle || '').trim()
  const detected = String(episodeGenreAndTone || '').trim()
  const locale = String(targetLocale || '欧美真人短剧（好莱坞电影质感）').trim()
  if (userStyle && detected && !userStyle.includes(detected.slice(0, 12))) {
    return `${locale}，${detected}；画面风格：${userStyle}`
  }
  return [locale, userStyle || detected].filter(Boolean).join('，')
}

async function waitForSysImageTask(taskId: number, timeoutMs = 180_000, isCancelled?: () => boolean): Promise<string> {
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
  throw new Error(`生图任务 #${taskId} 等待超时`)
}

async function copyImageToReplaceSubdir(srcRel: string, projectId: number, subDir: string, fileName: string): Promise<string> {
  const srcAbs = toAbsPath(srcRel)
  const destDir = path.join(STORAGE_ROOT, 'replace', String(projectId), subDir)
  await fsp.mkdir(destDir, { recursive: true })
  const ext = path.extname(srcAbs) || '.png'
  const destAbs = path.join(destDir, `${fileName}${ext}`)
  await fsp.copyFile(srcAbs, destAbs)
  const rel = toRelPath(destAbs)
  await generateImageThumb(rel).catch(() => {})
  return rel
}

/**
 * 若用户仅上传了单条外部译制音轨（无 cues / SRT），自动调用中转站多模态模型转写说话人+时间轴
 */
export async function autoTranscribeEpisodeDubTrack(projectId: number, episodeId: number): Promise<ReplaceEpisodeDubCue[]> {
  const [ep] = await db.select().from(schema.replaceEpisodes).where(eq(schema.replaceEpisodes.id, episodeId))
  if (!ep || ep.projectId !== projectId) throw new Error('剧集不存在')
  const audioRel = ep.dryVocalPath || ep.dubbedAudioPath
  if (!audioRel || !fs.existsSync(toAbsPath(audioRel))) {
    throw new Error('请先上传译制音轨或纯配音干声')
  }
  const [project] = await db.select().from(schema.replaceProjects).where(eq(schema.replaceProjects.id, projectId))
  const settings = parseReplaceSettings(project?.settingsJson)

  const res = await runAudioUnderstandingAndTranslation({
    filePath: toAbsPath(audioRel),
    mode: 'transcribe',
    targetLanguage: settings.targetLanguage,
    includeUtterances: true,
  })
  const cues: ReplaceEpisodeDubCue[] = (res.utterances || [])
    .filter(u => u && String(u.source_text || u.target_text || '').trim())
    .map((u, idx) => {
      const st = Number.isFinite(Number(u.start_sec)) ? Math.max(0, Number(u.start_sec)) : idx * 2
      const en = Number.isFinite(Number(u.end_sec)) ? Math.max(st + 0.3, Number(u.end_sec)) : st + 2
      return {
        index: idx + 1,
        startSec: Math.round(st * 1000) / 1000,
        endSec: Math.round(en * 1000) / 1000,
        speaker: String(u.speaker || '').trim() || undefined,
        targetText: String(u.target_text || u.source_text || '').trim(),
        sourceText: String(u.source_text || '').trim() || undefined,
      }
    })

  if (cues.length) {
    await db.update(schema.replaceEpisodes)
      .set({ dubCuesJson: JSON.stringify(cues), updatedAt: now() })
      .where(eq(schema.replaceEpisodes.id, episodeId))
  }
  return cues
}

/**
 * 为尚未绑定音色样本的角色，自动从本集纯净干声（或译制混音轨）截取 2.5–3.8s 清晰独白切片
 */
export async function autoExtractCharacterVoiceSamples(
  projectId: number,
  episodeId: number,
  forceOverwrite = false,
): Promise<{ extractedCount: number; characterVoiceMap: Record<number, string> }> {
  const [ep] = await db.select().from(schema.replaceEpisodes).where(eq(schema.replaceEpisodes.id, episodeId))
  if (!ep || ep.projectId !== projectId) throw new Error('剧集不存在')

  const srcRel = (ep.dryVocalPath && fs.existsSync(toAbsPath(ep.dryVocalPath)))
    ? ep.dryVocalPath
    : ((ep.dubbedAudioPath && fs.existsSync(toAbsPath(ep.dubbedAudioPath))) ? ep.dubbedAudioPath : null)
  if (!srcRel) return { extractedCount: 0, characterVoiceMap: {} }
  const srcAbs = toAbsPath(srcRel)

  const cues = parseJsonSafe<ReplaceEpisodeDubCue[]>(ep.dubCuesJson, [])
  if (!cues.length) return { extractedCount: 0, characterVoiceMap: {} }

  const characters = await db.select().from(schema.replaceCharacters)
    .where(eq(schema.replaceCharacters.projectId, projectId))
  const segments = await db.select().from(schema.replaceSegments)
    .where(and(eq(schema.replaceSegments.projectId, projectId), eq(schema.replaceSegments.episodeId, episodeId)))

  // 从各段 directorPlan 统计每个 characterId 实际说过的台词时间区间（全局绝对秒）
  const intervalsByCharId = new Map<number, Array<{ startSec: number; endSec: number; dur: number }>>()
  for (const seg of segments) {
    const plan = parseJsonSafe<SegmentDirectorPlan | null>(seg.directorPlanJson, null)
    if (!plan) continue
    for (const ss of plan.subShots || []) {
      for (const dl of ss.dialogueLines || []) {
        if (!dl.speakerCharacterId) continue
        const absStart = seg.startSec + Math.max(0, Number(dl.startSec) || 0)
        const absEnd = seg.startSec + Math.max(absStart - seg.startSec + 0.2, Number(dl.endSec) || 0)
        const dur = absEnd - absStart
        if (dur < 0.8) continue
        const arr = intervalsByCharId.get(dl.speakerCharacterId) || []
        arr.push({ startSec: absStart, endSec: absEnd, dur })
        intervalsByCharId.set(dl.speakerCharacterId, arr)
      }
    }
  }

  // 同时按 speakerLabel / 角色名 匹配 dub_cues_json
  for (const ch of characters) {
    const keys = [ch.speakerLabel, ch.name]
      .map(s => String(s || '').trim().toLowerCase())
      .filter(Boolean)
    if (!keys.length) continue
    for (const c of cues) {
      const spk = String(c.speaker || '').trim().toLowerCase()
      if (!spk) continue
      if (keys.some(k => k === spk || k.includes(spk) || spk.includes(k))) {
        const dur = c.endSec - c.startSec
        if (dur >= 0.8) {
          const arr = intervalsByCharId.get(ch.id) || []
          arr.push({ startSec: c.startSec, endSec: c.endSec, dur })
          intervalsByCharId.set(ch.id, arr)
        }
      }
    }
  }

  const voiceDir = path.join(STORAGE_ROOT, 'replace', String(projectId), `ep_${episodeId}`, 'voices')
  await fsp.mkdir(voiceDir, { recursive: true })

  let extractedCount = 0
  const characterVoiceMap: Record<number, string> = {}

  for (const ch of characters) {
    if (!forceOverwrite && ch.voiceAudioPath && fs.existsSync(toAbsPath(ch.voiceAudioPath))) {
      characterVoiceMap[ch.id] = ch.voiceAudioPath
      continue
    }
    const ivs = intervalsByCharId.get(ch.id) || []
    if (!ivs.length) continue

    // 优选最接近 3.2s 的单句纯净发言（范围 2.0–4.2s 最佳，避免过短音色不稳或超 15s 总预算）
    const scored = [...ivs].sort((a, b) => {
      const score = (d: number) => (d >= 2.2 && d <= 4.2 ? 100 - Math.abs(d - 3.2) * 10 : Math.min(d, 4.0) * 12)
      return score(b.dur) - score(a.dur)
    })
    const best = scored[0]
    const clipDur = Math.min(3.8, Math.max(2.1, best.dur))
    const outAbs = path.join(voiceDir, `char_${ch.id}_voice_${Date.now()}.mp3`)
    const ok = await trimVoiceSampleForHappyWan(srcAbs, best.startSec, clipDur, outAbs)
    if (ok) {
      const rel = toRelPath(outAbs)
      await db.update(schema.replaceCharacters)
        .set({ voiceAudioPath: rel, updatedAt: now() })
        .where(eq(schema.replaceCharacters.id, ch.id))
      characterVoiceMap[ch.id] = rel
      extractedCount += 1
    }
  }

  return { extractedCount, characterVoiceMap }
}

/**
 * 为单个场景生成本土化纯空景母版（Scene Master）：零人物、零手部、零中文字幕与标牌
 */
export async function generateLocalizedSceneMaster(
  projectId: number,
  sceneId: number,
  episodeId?: number | null,
  isCancelled?: () => boolean,
): Promise<string> {
  const [sc] = await db.select().from(schema.replaceScenes).where(eq(schema.replaceScenes.id, sceneId))
  if (!sc || sc.projectId !== projectId) throw new Error('场景不存在')
  const [project] = await db.select().from(schema.replaceProjects).where(eq(schema.replaceProjects.id, projectId))
  if (!project) throw new Error('项目不存在')
  const settings = parseReplaceSettings(project.settingsJson)
  const ep = episodeId
    ? (await db.select().from(schema.replaceEpisodes).where(eq(schema.replaceEpisodes.id, episodeId)))[0]
    : null

  const refPath = (sc.sourceWideFramePath && fs.existsSync(toAbsPath(sc.sourceWideFramePath)))
    ? sc.sourceWideFramePath
    : ((sc.thumbPath && fs.existsSync(toAbsPath(sc.thumbPath))) ? sc.thumbPath : null)

  const styleLine = effectiveStyleSummary(settings.sceneStyle, ep?.episodeGenreAndTone, settings.targetLocale)
  const sceneDesc = String(sc.targetDescription || sc.originalDescription || sc.name).trim()

  const prompt = [
    `单幅影视级实拍纯空景环境设定母版图，风格：${styleLine}。`,
    refPath
      ? `以参考图的空间结构、建筑布局、景深透视与主光方向为蓝本，将其全面本土化重塑为${settings.targetLocale}的真实电影实景空间（${sceneDesc}），所有建筑细节、材质装饰、标牌与家具均符合目标地域文化与该剧题材。`
      : `实拍电影空景环境设定图：${sceneDesc}，广角自然透视，真实建筑材质与电影布光。`,
    '【严格约束】画面中绝对不能出现任何人物、人体局部或手部；严禁出现任何中文汉字、字幕条、竖排花字、水印、2D系统UI浮窗或角标；保留开阔通透的构图空间供后续镜头调度。',
  ].join('\n')

  const taskId = await generateImage({
    prompt,
    referenceImages: refPath ? [refPath] : undefined,
    size: inferAssetImageSize(ep?.width ?? project.width, ep?.height ?? project.height),
    configId: settings.imageConfigId ?? undefined,
  })

  await db.update(schema.replaceScenes)
    .set({ targetTaskId: taskId, targetOrigin: 'generated', replaceEnabled: true, updatedAt: now() })
    .where(eq(schema.replaceScenes.id, sceneId))

  try {
    const localRel = await waitForSysImageTask(taskId, 180_000, isCancelled)
    const savedRel = await copyImageToReplaceSubdir(localRel, projectId, 'scene_masters', `scene_${sceneId}_${Date.now()}`)
    await db.update(schema.replaceScenes)
      .set({ targetImagePath: savedRel, targetTaskId: null, replaceEnabled: true, updatedAt: now() })
      .where(eq(schema.replaceScenes.id, sceneId))
    return savedRel
  } catch (err) {
    await db.update(schema.replaceScenes).set({ targetTaskId: null, updatedAt: now() }).where(eq(schema.replaceScenes.id, sceneId))
    throw err
  }
}

/**
 * 为角色自动合成「场次/题材适配造型定妆图」（Costume Look Sheet）：
 * 100% 锁定外部角色参考图的欧美面容/发型/身材，仅按导演拉片要求更换为适配该场次的服装！
 */
export async function generateCharacterLookSheet(
  projectId: number,
  characterId: number,
  need: { tag: string; label: string; outfitDesc: string; sceneIds?: number[] },
  episodeGenreAndTone?: string | null,
  isCancelled?: () => boolean,
): Promise<ReplaceCharacterLookSheet> {
  const [ch] = await db.select().from(schema.replaceCharacters).where(eq(schema.replaceCharacters.id, characterId))
  if (!ch || ch.projectId !== projectId) throw new Error('角色不存在')
  if (!ch.targetImagePath || !fs.existsSync(toAbsPath(ch.targetImagePath))) {
    throw new Error(`角色「${ch.name}」尚未设置目标人物参考图，无法生成适配造型图`)
  }
  const [project] = await db.select().from(schema.replaceProjects).where(eq(schema.replaceProjects.id, projectId))
  if (!project) throw new Error('项目不存在')
  const settings = parseReplaceSettings(project.settingsJson)
  const styleLine = effectiveStyleSummary(settings.sceneStyle, episodeGenreAndTone, settings.targetLocale)

  const prompt = [
    `单幅影视级真人实拍角色正面全身定妆照（仅单人全身正视图，不要多视图拼板、不要文字与边框），风格：${styleLine}。`,
    `严格锁定参考图中人物的五官面容、瞳色、肤色、发型发色与身高体态保持 100% 完全一致（同一个人），仅将其身上全部服装与鞋履自然更换为：${need.outfitDesc}。`,
    '干净柔和浅灰棚拍背景，自然立体电影布光，真实织物面料垂坠与细节，人物自然站姿平视镜头，无水印、无字幕、无多格边框。',
  ].join('\n')

  const taskId = await generateImage({
    prompt,
    referenceImages: [ch.targetImagePath],
    size: '1440x2560',
    configId: settings.imageConfigId ?? undefined,
  })

  const localRel = await waitForSysImageTask(taskId, 180_000, isCancelled)
  const safeTag = need.tag.replace(/[^a-z0-9_-]+/gi, '_').slice(0, 32) || 'look'
  const savedRel = await copyImageToReplaceSubdir(localRel, projectId, 'look_sheets', `char_${characterId}_${safeTag}_${Date.now()}`)

  const currentSheets = parseJsonSafe<ReplaceCharacterLookSheet[]>(ch.lookSheetsJson, [])
  const nextEntry: ReplaceCharacterLookSheet = {
    tag: safeTag,
    label: need.label || safeTag,
    outfitDesc: need.outfitDesc,
    imagePath: savedRel,
    taskId: null,
    sceneIds: need.sceneIds || [],
  }
  const idx = currentSheets.findIndex(s => s.tag === safeTag)
  if (idx >= 0) currentSheets[idx] = nextEntry
  else currentSheets.push(nextEntry)

  await db.update(schema.replaceCharacters)
    .set({ lookSheetsJson: JSON.stringify(currentSheets), updatedAt: now() })
    .where(eq(schema.replaceCharacters.id, characterId))

  return nextEntry
}

/**
 * 为某位角色挑选本段最匹配的外观参考图（若本段有适配 Costume Look Sheet 则优先使用，否则用默认目标定妆图）
 */
export function resolveCharacterImageForSegment(
  ch: typeof schema.replaceCharacters.$inferSelect,
  plan: SegmentDirectorPlan | null,
): { imagePath: string | null; lookLabel: string; outfitOverride: string } {
  const sheets = parseJsonSafe<ReplaceCharacterLookSheet[]>(ch.lookSheetsJson, [])
  const need = plan?.wardrobeNeeds?.find(w => w.characterId === ch.id && !w.compatible)
  if (need && need.lookTag && need.lookTag !== 'default') {
    const matched = sheets.find(s => s.tag === need.lookTag && s.imagePath && fs.existsSync(toAbsPath(s.imagePath)))
    if (matched && matched.imagePath) {
      return {
        imagePath: matched.imagePath,
        lookLabel: matched.label,
        outfitOverride: matched.outfitDesc || need.adaptedOutfitDesc || '',
      }
    }
    return {
      imagePath: ch.targetImagePath || null,
      lookLabel: need.lookLabel || '场景适配装',
      outfitOverride: need.adaptedOutfitDesc || '',
    }
  }
  return {
    imagePath: ch.targetImagePath || null,
    lookLabel: '默认造型',
    outfitOverride: '',
  }
}

/**
 * 生成分段开场构图锚点图（Opening Keyframe Anchor = 图1）：
 * 用 Seedream 多图融合 [原段开场帧构图蓝本 + 开场出场角色适配造型图 + 本土化场景母版]，
 * 产出 100% 本土化演员、适配服装、本土化背景、零文字水印的开场构图基准帧！
 */
export async function generateSegmentOpeningAnchor(
  projectId: number,
  segmentId: number,
  isCancelled?: () => boolean,
): Promise<string> {
  const [seg] = await db.select().from(schema.replaceSegments).where(eq(schema.replaceSegments.id, segmentId))
  if (!seg || seg.projectId !== projectId) throw new Error('分段不存在')
  if (!seg.keyframePath || !fs.existsSync(toAbsPath(seg.keyframePath))) {
    throw new Error(`分段 #${seg.idx} 缺少开场基准帧`)
  }
  const [project] = await db.select().from(schema.replaceProjects).where(eq(schema.replaceProjects.id, projectId))
  if (!project) throw new Error('项目不存在')
  const ep = seg.episodeId
    ? (await db.select().from(schema.replaceEpisodes).where(eq(schema.replaceEpisodes.id, seg.episodeId)))[0]
    : null
  const settings = parseReplaceSettings(project.settingsJson)

  const plan = parseJsonSafe<SegmentDirectorPlan | null>(seg.directorPlanJson, null)
  const bindings = parseJsonSafe<ReplaceSegmentBinding[]>(seg.bindingsJson, [])
  const allChars = await db.select().from(schema.replaceCharacters)
    .where(eq(schema.replaceCharacters.projectId, projectId))
  const charById = new Map(allChars.map(c => [c.id, c]))

  const refImages: string[] = [seg.keyframePath]
  const lines: string[] = []
  const styleLine = effectiveStyleSummary(settings.sceneStyle, ep?.episodeGenreAndTone, settings.targetLocale)
  lines.push(`单幅电影级真人实拍开场定妆剧照，风格：${styleLine}。`)
  lines.push('严格沿用第1张图的镜头景别、机位角度、构图透视、人物屏幕左右站位、肢体姿态与主光方向，完整重拍为目标本土化演员与真实电影场景的干净实拍帧。')

  const isEmpty = Boolean(plan?.isEmptyShot)
  if (!isEmpty) {
    // 优先取子镜头1出场人物；否则取开场 1.2s 内绑定人物
    const shot1 = plan?.subShots?.[0]
    const openingCharIds: number[] = []
    if (shot1?.subjectsInFrame?.length) {
      for (const s of shot1.subjectsInFrame) {
        if (s.characterId && !openingCharIds.includes(s.characterId)) openingCharIds.push(s.characterId)
      }
    }
    if (!openingCharIds.length) {
      const openingBindings = bindings.filter(b => (b.anchorTimeSec ?? 0) <= 1.5)
      const pickList = openingBindings.length ? openingBindings : bindings.slice(0, 3)
      for (const b of pickList) {
        if (!openingCharIds.includes(b.characterId)) openingCharIds.push(b.characterId)
      }
    }

    if (openingCharIds.length) {
      lines.push('【画面人物锁定】')
      for (const cid of openingCharIds.slice(0, 4)) {
        const ch = charById.get(cid)
        if (!ch) continue
        const mode = normalizeCharacterMode(ch.replaceMode, ch.replaceEnabled)
        if (mode === 'keep') continue
        const resolved = resolveCharacterImageForSegment(ch, plan)
        const subMeta = shot1?.subjectsInFrame?.find(s => s.characterId === cid)
        const pos = subMeta?.screenPosition || bindings.find(b => b.characterId === cid)?.screenPosition || '画面中'
        if (resolved.imagePath && fs.existsSync(toAbsPath(resolved.imagePath))) {
          refImages.push(resolved.imagePath)
          const idx = refImages.length
          const outfitNote = resolved.outfitOverride ? `，穿着${resolved.outfitOverride}` : ''
          lines.push(
            `- ${pos}的人物【${ch.name}】严格呈现为第${idx}张参考图中的演员面容、发型与身材${outfitNote}；自然贴合第1张图的姿态朝向与视线方向，保持真实皮肤质感与电影受光。`,
          )
        } else if (ch.targetDescription) {
          lines.push(`- ${pos}的人物【${ch.name}】呈现为：${ch.targetDescription}。`)
        }
      }
    }
  } else {
    lines.push('【纯空景构图】画面中不出现任何人物，纯粹呈现宽阔洁净的本地化实景环境。')
  }

  // 关联场景母版
  if (seg.sceneId && seg.sceneOverrideMode !== 'keep_original') {
    const [sc] = await db.select().from(schema.replaceScenes).where(eq(schema.replaceScenes.id, seg.sceneId))
    if (sc && sc.replaceEnabled !== false && sc.targetImagePath && fs.existsSync(toAbsPath(sc.targetImagePath))) {
      refImages.push(sc.targetImagePath)
      const idx = refImages.length
      lines.push(`【场景环境】背景空间、建筑材质、陈设与光影色温严格统一至第${idx}张参考图所示的本地化实景环境（${sc.name}）。`)
    }
  }

  if (plan?.lightingAndPalette) {
    lines.push(`【光影与质感】${plan.lightingAndPalette}`)
  }
  lines.push('【画质红线】单幅完整电影实拍帧；彻底清除任何中文文字、底部字幕、竖排花字、2D系统弹窗、水印或角色设定板多视图白底边框。')

  const taskId = await generateImage({
    prompt: lines.join('\n'),
    referenceImages: refImages,
    size: inferAssetImageSize(ep?.width ?? project.width, ep?.height ?? project.height),
    configId: settings.imageConfigId ?? undefined,
  })

  await db.update(schema.replaceSegments)
    .set({ openingAnchorTaskId: taskId, updatedAt: now() })
    .where(eq(schema.replaceSegments.id, segmentId))

  try {
    const localRel = await waitForSysImageTask(taskId, 180_000, isCancelled)
    const savedRel = await copyImageToReplaceSubdir(
      localRel,
      projectId,
      `ep_${seg.episodeId || 0}/anchors`,
      `seg_${String(seg.idx).padStart(3, '0')}_anchor_${Date.now()}`,
    )
    await db.update(schema.replaceSegments)
      .set({ openingAnchorPath: savedRel, openingAnchorTaskId: null, updatedAt: now() })
      .where(eq(schema.replaceSegments.id, segmentId))
    return savedRel
  } catch (err) {
    await db.update(schema.replaceSegments)
      .set({ openingAnchorTaskId: null, updatedAt: now() })
      .where(eq(schema.replaceSegments.id, segmentId))
    throw err
  }
}

/**
 * 选角后整集着装兼容性复核（Post-Casting Wardrobe Compatibility Check）：
 * 当用户已在步骤 ② 为角色选定了外部欧美/目标演员定妆图（targetDescription 非空）后，
 * 一次性用文本/多模态模型核对「已选演员默认着装」与「各分段场景/特写剧情需求」是否存在物理或礼仪冲突
 * （如：西装男主在卧室刚醒 -> 睡衣；黑长裤女主在露腿红痕特写场 -> 同色及膝西装短裙；职场装在荒岛求生 -> 求生装），
 * 并自动回写各分段 directorPlan.wardrobeNeeds，零冗余调用、全题材通用！
 */
export async function reconcilePostCastingWardrobeNeeds(
  projectId: number,
  episodeId: number,
  segments: Array<typeof schema.replaceSegments.$inferSelect>,
  characters: Array<typeof schema.replaceCharacters.$inferSelect>,
  episodeGenreAndTone?: string | null,
  visionConfigId?: number | null,
): Promise<void> {
  const castChars = characters
    .filter(c => Boolean(c.targetImagePath && c.targetDescription))
    .map(c => ({
      characterId: c.id,
      name: c.name,
      gender: c.gender,
      selectedActorDefaultOutfit: c.targetDescription,
    }))
  if (!castChars.length) return

  const segSummaries = segments.map(s => {
    const plan = parseJsonSafe<SegmentDirectorPlan | null>(s.directorPlanJson, null)
    const bindings = parseJsonSafe<ReplaceSegmentBinding[]>(s.bindingsJson, [])
    const charIds = Array.from(new Set([
      ...bindings.map(b => b.characterId),
      ...((plan?.subShots || []).flatMap(ss => (ss.subjectsInFrame || []).map(sub => sub.characterId).filter((v): v is number => Boolean(v)))),
    ]))
    const actions = (plan?.subShots || []).map(ss => `${ss.shotSize}:${ss.actionArc}`).join('；').slice(0, 260)
    return {
      segmentId: s.id,
      idx: s.idx,
      sceneId: s.sceneId,
      sceneSummary: plan?.sceneSummary || '',
      actions,
      appearingCharIds: charIds,
    }
  })

  const prompt = [
    '你是影视服化道统筹总监。请对照「已选定演员的默认定妆照服装」与「各分段剧情场次和特写动作」，判断是否存在**必须换装否则必定穿帮**的物理/礼仪冲突。',
    `整剧题材与氛围：${episodeGenreAndTone || '真人短剧'}`,
    `已选定演员默认服装：${JSON.stringify(castChars)}`,
    `各分段场次与动作摘要：${JSON.stringify(segSummaries)}`,
    '【判断准则（宁缺毋滥，只标真正冲突的场次）】',
    '1. 卧室床戏/刚睡醒戏：演员默认穿笔挺正装西装或晚礼服必冲突 -> 需适配高质感家居睡衣（如深炭灰真丝翻领睡衣套装）；',
    '2. 腿部/小腿/大腿特写（如吻痕/红痕/腿伤特写）：演员默认穿长西裤/长裙遮挡腿部必穿帮 -> 保留其原有上衣外套与鞋子，仅将下装适配为同色系高定及膝西装短裙自然露小腿；',
    '3. 荒岛求生/海滩遇险/病房/泳池/古装/晚宴等特定场地：演员默认现代都市职场装必冲突 -> 按场地自然适配对应真实质感着装；',
    '4. 其余正常通勤/酒店门口/办公室/街头对话戏，演员默认都市时尚/职业装完全兼容，不需要生成额外换装！',
    '5. 同一角色在同一场景（如卧室 Seg#01-#03 或酒店外 Seg#04-#07）必须使用完全相同的 lookTag 与 adaptedOutfitDesc 保持跨段绝对连戏！',
    '严格只输出 JSON：{"adaptations":[{"characterId":1,"segmentIds":[1,2,3],"lookTag":"bedroom_pajamas","lookLabel":"深炭灰真丝睡衣","adaptedOutfitDesc":"深炭灰色高质感真丝翻领长袖家居睡衣套装，领口自然微敞","reason":"卧室床戏不宜穿商务黑西装"}]}（若全部兼容返回 {"adaptations":[]}）',
  ].join('\n')

  try {
    const { data } = await callMultimodalAudioVisionJson<any>(prompt, [], null, visionConfigId)
    const adaptations: any[] = Array.isArray(data?.adaptations) ? data.adaptations : []
    const charNameById = new Map(characters.map(c => [c.id, c.name]))

    const needsBySegId = new Map<number, DirectorWardrobeNeed[]>()
    for (const seg of segments) needsBySegId.set(seg.id, [])

    for (const ad of adaptations) {
      const cid = Number(ad?.characterId)
      if (!charNameById.has(cid)) continue
      const tag = String(ad?.lookTag || '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '_').slice(0, 32)
      const outfitDesc = sanitizeDirectorText(String(ad?.adaptedOutfitDesc || ''))
      if (!tag || !outfitDesc) continue
      const segIdList: number[] = Array.isArray(ad?.segmentIds) ? ad.segmentIds.map(Number) : []
      for (const sid of segIdList) {
        const list = needsBySegId.get(sid)
        if (!list) continue
        if (!list.some(w => w.characterId === cid)) {
          list.push({
            characterId: cid,
            characterName: charNameById.get(cid)!,
            compatible: false,
            lookTag: tag,
            lookLabel: String(ad?.lookLabel || tag).trim().slice(0, 40),
            adaptedOutfitDesc: outfitDesc,
            reason: sanitizeDirectorText(String(ad?.reason || '')).slice(0, 120),
          })
        }
      }
    }

    for (const seg of segments) {
      const plan = parseJsonSafe<SegmentDirectorPlan | null>(seg.directorPlanJson, null)
      if (!plan) continue
      plan.wardrobeNeeds = needsBySegId.get(seg.id) || []
      plan.updatedAt = now()
      seg.directorPlanJson = JSON.stringify(plan)
      await db.update(schema.replaceSegments)
        .set({ directorPlanJson: seg.directorPlanJson, updatedAt: now() })
        .where(eq(schema.replaceSegments.id, seg.id))
    }
  } catch (err: any) {
    console.warn('[WardrobeReconcile] skipped:', err?.message || err)
  }
}

/**
 * 一键准备本集全部视觉与音色资产矩阵（场景母版 + 适配造型定妆图 + 分段开场构图锚点图1 + 角色音色切片）
 */
export async function prepareEpisodeStoryboardAssets(
  projectId: number,
  episodeId: number,
  opts?: {
    segmentIds?: number[]
    forceSceneMasters?: boolean
    forceLookSheets?: boolean
    forceOpeningAnchors?: boolean
    forceVoiceExtract?: boolean
  },
): Promise<{
  voicesExtracted: number
  sceneMastersGenerated: number
  lookSheetsGenerated: number
  openingAnchorsGenerated: number
  errors: string[]
}> {
  const [project] = await db.select().from(schema.replaceProjects).where(eq(schema.replaceProjects.id, projectId))
  const [ep] = await db.select().from(schema.replaceEpisodes).where(eq(schema.replaceEpisodes.id, episodeId))
  if (!project || !ep) throw new Error('项目或剧集不存在')
  const settings = parseReplaceSettings(project.settingsJson)

  const allSegs = await db.select().from(schema.replaceSegments)
    .where(and(eq(schema.replaceSegments.projectId, projectId), eq(schema.replaceSegments.episodeId, episodeId)))
    .orderBy(schema.replaceSegments.idx)
  const targetSegs = opts?.segmentIds?.length
    ? allSegs.filter(s => opts.segmentIds!.includes(s.id))
    : allSegs
  if (!targetSegs.length) throw new Error('没有可准备资产的分段，请先切镜与拉片')

  const ctl = startProjectJobToken(projectId)
  const errors: string[] = []
  let voicesExtracted = 0
  let sceneMastersGenerated = 0
  let lookSheetsGenerated = 0
  let openingAnchorsGenerated = 0

  await setProjectJobIfActive(projectId, ctl.token, {
    type: 'prepare_assets',
    status: 'running',
    progress: 5,
    episodeId,
    message: '正在准备角色参考音色切片与视觉资产矩阵…',
    updatedAt: now(),
  })

  try {
    // 1. 角色参考音色自动切片（模式 A 默认需要）
    try {
      const voiceRes = await autoExtractCharacterVoiceSamples(projectId, episodeId, Boolean(opts?.forceVoiceExtract))
      voicesExtracted = voiceRes.extractedCount
    } catch (err: any) {
      errors.push(`音色切片跳过: ${err?.message || err}`)
    }
    if (ctl.isCancelled()) return { voicesExtracted, sceneMastersGenerated, lookSheetsGenerated, openingAnchorsGenerated, errors }

    // 2. 收集本集引用到的场景，并行生成缺失的本土化场景母版
    const usedSceneIds = Array.from(new Set(targetSegs.map(s => s.sceneId).filter((v): v is number => Boolean(v))))
    const allScenes = await db.select().from(schema.replaceScenes)
      .where(eq(schema.replaceScenes.projectId, projectId))
    const pendingScenes = allScenes.filter(sc =>
      usedSceneIds.includes(sc.id)
      && sc.replaceEnabled !== false
      && (opts?.forceSceneMasters || !sc.targetImagePath || !fs.existsSync(toAbsPath(sc.targetImagePath))),
    )

    // 2.5 选角后服装兼容性复核（对照外部选定演员的默认着装，跨段统一锁定卧室睡衣/露腿及膝裙/求生装等适配造型）
    const allChars = await db.select().from(schema.replaceCharacters)
      .where(eq(schema.replaceCharacters.projectId, projectId))
    if (settings.autoAdaptCostumes) {
      await setProjectJobIfActive(projectId, ctl.token, {
        type: 'prepare_assets',
        status: 'running',
        progress: 14,
        episodeId,
        message: '正在按已选演员定妆照核对各场次着装兼容性（防卧室穿西装/露腿穿长裤穿帮）…',
        updatedAt: now(),
      })
      await reconcilePostCastingWardrobeNeeds(
        projectId,
        episodeId,
        targetSegs,
        allChars,
        ep.episodeGenreAndTone,
        settings.visionConfigId,
      )
    }

    // 3. 收集所有分段导演拉片中标记的服装适配需求，按 (characterId, lookTag) 去重生成 Costume Look Sheet
    const charById = new Map(allChars.map(c => [c.id, c]))
    const lookNeedMap = new Map<string, { characterId: number; need: DirectorWardrobeNeed; sceneIds: Set<number> }>()
    if (settings.autoAdaptCostumes) {
      for (const seg of targetSegs) {
        const plan = parseJsonSafe<SegmentDirectorPlan | null>(seg.directorPlanJson, null)
        if (!plan?.wardrobeNeeds?.length) continue
        for (const w of plan.wardrobeNeeds) {
          if (w.compatible || !w.adaptedOutfitDesc || !w.lookTag || w.lookTag === 'default') continue
          const ch = charById.get(w.characterId)
          if (!ch || !ch.targetImagePath || !fs.existsSync(toAbsPath(ch.targetImagePath))) continue
          const existingSheets = parseJsonSafe<ReplaceCharacterLookSheet[]>(ch.lookSheetsJson, [])
          const already = existingSheets.find(s => s.tag === w.lookTag && s.imagePath && fs.existsSync(toAbsPath(s.imagePath)))
          if (already && !opts?.forceLookSheets) continue
          const key = `${w.characterId}:${w.lookTag}`
          const cur = lookNeedMap.get(key)
          if (cur) {
            if (seg.sceneId) cur.sceneIds.add(seg.sceneId)
          } else {
            lookNeedMap.set(key, {
              characterId: w.characterId,
              need: w,
              sceneIds: new Set(seg.sceneId ? [seg.sceneId] : []),
            })
          }
        }
      }
    }

    const phaseBTotal = pendingScenes.length + lookNeedMap.size
    if (phaseBTotal > 0) {
      await setProjectJobIfActive(projectId, ctl.token, {
        type: 'prepare_assets',
        status: 'running',
        progress: 20,
        episodeId,
        message: `正在并行合成 ${pendingScenes.length} 张本土化场景母版与 ${lookNeedMap.size} 张场次适配服装定妆图…`,
        updatedAt: now(),
      })

      let doneB = 0
      const phaseBTasks: Array<() => Promise<void>> = [
        ...pendingScenes.map(sc => async () => {
          try {
            await generateLocalizedSceneMaster(projectId, sc.id, episodeId, () => ctl.isCancelled())
            sceneMastersGenerated += 1
          } catch (e: any) {
            errors.push(`场景「${sc.name}」母版失败: ${e?.message || e}`)
          } finally {
            doneB += 1
            await setProjectJobIfActive(projectId, ctl.token, {
              type: 'prepare_assets',
              status: 'running',
              progress: 20 + Math.round((doneB / phaseBTotal) * 35),
              episodeId,
              message: `已完成场景母版/适配造型图 ${doneB}/${phaseBTotal}…`,
              updatedAt: now(),
            })
          }
        }),
        ...Array.from(lookNeedMap.values()).map(item => async () => {
          try {
            await generateCharacterLookSheet(
              projectId,
              item.characterId,
              {
                tag: item.need.lookTag,
                label: item.need.lookLabel,
                outfitDesc: item.need.adaptedOutfitDesc,
                sceneIds: Array.from(item.sceneIds),
              },
              ep.episodeGenreAndTone,
              () => ctl.isCancelled(),
            )
            lookSheetsGenerated += 1
          } catch (e: any) {
            errors.push(`角色「${item.need.characterName}」造型(${item.need.lookLabel})失败: ${e?.message || e}`)
          } finally {
            doneB += 1
            await setProjectJobIfActive(projectId, ctl.token, {
              type: 'prepare_assets',
              status: 'running',
              progress: 20 + Math.round((doneB / phaseBTotal) * 35),
              episodeId,
              message: `已完成场景母版/适配造型图 ${doneB}/${phaseBTotal}…`,
              updatedAt: now(),
            })
          }
        }),
      ]

      // 3 路并发执行
      let ptr = 0
      const runB = async () => {
        while (!ctl.isCancelled()) {
          const idx = ptr++
          if (idx >= phaseBTasks.length) break
          await phaseBTasks[idx]()
        }
      }
      await Promise.all(Array.from({ length: Math.min(3, phaseBTasks.length) }, () => runB()))
    }

    if (ctl.isCancelled()) return { voicesExtracted, sceneMastersGenerated, lookSheetsGenerated, openingAnchorsGenerated, errors }

    // 4. 并行生成每段的「开场构图锚点图（图1）」
    if (settings.autoOpeningAnchor) {
      const pendingAnchors = targetSegs.filter(s =>
        opts?.forceOpeningAnchors || !s.openingAnchorPath || !fs.existsSync(toAbsPath(s.openingAnchorPath)),
      )
      if (pendingAnchors.length) {
        await setProjectJobIfActive(projectId, ctl.token, {
          type: 'prepare_assets',
          status: 'running',
          progress: 58,
          episodeId,
          message: `正在并行合成 ${pendingAnchors.length} 张分段开场构图锚点图（图1）…`,
          updatedAt: now(),
        })
        let doneC = 0
        let ptrC = 0
        const runC = async () => {
          while (!ctl.isCancelled()) {
            const idx = ptrC++
            if (idx >= pendingAnchors.length) break
            const seg = pendingAnchors[idx]
            try {
              await generateSegmentOpeningAnchor(projectId, seg.id, () => ctl.isCancelled())
              openingAnchorsGenerated += 1
            } catch (e: any) {
              errors.push(`分段 #${seg.idx} 开场锚点图失败: ${e?.message || e}`)
            } finally {
              doneC += 1
              await setProjectJobIfActive(projectId, ctl.token, {
                type: 'prepare_assets',
                status: 'running',
                progress: 58 + Math.round((doneC / pendingAnchors.length) * 40),
                episodeId,
                message: `已完成分段开场锚点图 ${doneC}/${pendingAnchors.length}…`,
                updatedAt: now(),
              })
            }
          }
        }
        await Promise.all(Array.from({ length: Math.min(3, pendingAnchors.length) }, () => runC()))
      }
    }

    if (ctl.isCancelled()) return { voicesExtracted, sceneMastersGenerated, lookSheetsGenerated, openingAnchorsGenerated, errors }

    await setProjectJobIfActive(projectId, ctl.token, {
      type: 'prepare_assets',
      status: 'completed',
      progress: 100,
      episodeId,
      message: `资产矩阵就绪：场景母版 +${sceneMastersGenerated}、适配造型 +${lookSheetsGenerated}、开场锚点图1 +${openingAnchorsGenerated}、角色音色 +${voicesExtracted}${errors.length ? `（${errors.length} 项警告）` : ''}`,
      updatedAt: now(),
    })

    return { voicesExtracted, sceneMastersGenerated, lookSheetsGenerated, openingAnchorsGenerated, errors }
  } catch (err: any) {
    await setProjectJobIfActive(projectId, ctl.token, {
      type: 'prepare_assets',
      status: 'failed',
      progress: 0,
      episodeId,
      message: '视觉与音色资产矩阵准备失败',
      error: err?.message || String(err),
      updatedAt: now(),
    })
    throw err
  }
}
