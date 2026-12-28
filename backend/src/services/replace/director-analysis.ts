/**
 * 分镜复刻 v2 · 多模态音画联合导演拉片引擎（7 维电影级分镜拆解 + 确定性防穿帮守卫）
 *
 * 面向全题材短剧（现代都市、荒岛求生、悬疑刑侦、古装仙侠、医疗法庭、奇幻萌宝等，零单集过拟合）：
 * 1. 联合输入：每段按子镜头抽取的高清时间戳单帧 + 角色头像对照表 + 段内轻量音频（input_audio MP3）
 * 2. 7 维电影级导演拆解（director_plan_json）：
 *    - 题材影调与光影色温（episode_genre_and_tone / lightingAndPalette）
 *    - 180° 轴线站位与纵深关系（blockingAndAxis）
 *    - 逐子镜头景别 / 机位运镜（shotSize / cameraAngleAndMove）
 *    - 动作起止因果弧线与微表情视线（actionArc / expressionAndGaze）
 *    - 纯净三维实体道具与物理交互（propsAndPhysics — 自动清洗原片旧衣鞋袜与 2D 中文 UI/浮窗）
 *    - 逐句对白归属与口型保护（dialogueLines: onscreen / offscreen / os_inner + mouthExemptions）
 *    - 具体物理拟音与环境声底（sfxAndAmbience / soundBedNote）
 * 3. 通用跨场换装兼容性判定（wardrobeNeeds）：自动识别卧室睡衣/海岛求生/病号服/露腿特写适配及膝裙/礼服等场景着装冲突
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { and, eq } from 'drizzle-orm'
import { v4 as uuid } from 'uuid'
import { db, schema } from '../../db/index.js'
import { DATA_ROOT, STORAGE_ROOT } from '../../utils/paths.js'
import { now } from '../../utils/response.js'
import { joinProviderUrl } from '../adapters/url.js'
import { resolveAudioUnderstandingConfig } from './audio-understand.js'
import {
  extractBestSceneWideFrame,
  extractSegmentAudioLiteMp3,
  extractTimestampedFramesForVision,
} from './ffmpeg-ops.js'
import {
  normalizeCharacterGender,
  parseReplaceSettings,
  type DirectorDialogueLine,
  type DirectorSubShotPlan,
  type DirectorWardrobeNeed,
  type ReplaceEpisodeDubCue,
  type ReplaceSegmentBinding,
  type ReplaceSubShot,
  type SegmentDirectorPlan,
} from './types.js'
import { callVisionJson } from './vision.js'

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

function extractJsonObject(raw: string): any {
  const cleaned = String(raw || '').replace(/```json\s*/gi, '').replace(/```/g, '').trim()
  const match = cleaned.match(/\{[\s\S]*\}/)
  if (!match) throw new Error('多模态导演模型未返回有效 JSON')
  return JSON.parse(match[0])
}

/**
 * 原生多模态音画联合 JSON 调用：
 * - 支持显式指定全模态拉片导演模型（seed-2-2-turbo-261215 / coze-2-2-turbo / qwen3.8-omni-flash / qwen3.5-omni-plus）
 * - 自动适配 DashScope Qwen-Omni 的 `data:audio/mp3;base64,...` URI 格式与 Seed 2.2 的裸 base64 + minimal reasoning
 * - 即使本轮仅送图片（无音频）时，只要指定了 preferredModel，仍严格调用所选全模态导演模型以保证全剧认知一致
 * - 仅在未指定 preferredModel 且音画请求失败时回退纯视觉模型 callVisionJson
 */
export async function callMultimodalAudioVisionJson<T = any>(
  promptText: string,
  imagesBase64: string[],
  audioMp3Base64: string | null,
  preferredVisionConfigId?: number | null,
  opts?: {
    preferredModel?: string | null
    maxTokens?: number
    retries?: number
    strictModel?: boolean
  },
): Promise<{ data: T; audioUsed: boolean; modelUsed: string }> {
  const requestedModel = String(opts?.preferredModel || '').trim() || undefined
  const maxTokens = opts?.maxTokens || 8192
  const maxAttempts = Math.max(1, Math.min(3, opts?.retries ?? 2))

  if (audioMp3Base64 || requestedModel) {
    let lastErr: Error | null = null
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const cfg = await resolveAudioUnderstandingConfig({ model: requestedModel })
        const url = joinProviderUrl(cfg.baseUrl, '/v1', '/chat/completions')
        const content: any[] = [{ type: 'text', text: promptText }]
        for (const b64 of imagesBase64) {
          content.push({ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${b64}` } })
        }
        const needsDataUri = /qwen.*omni/i.test(cfg.model)
        if (audioMp3Base64) {
          content.push({
            type: 'input_audio',
            input_audio: {
              data: needsDataUri ? `data:audio/mp3;base64,${audioMp3Base64}` : audioMp3Base64,
              format: 'mp3',
            },
          })
        }

        const isSeedOrTurbo = /seed-2-2|coze-2-2/i.test(cfg.model)
        const body: Record<string, any> = {
          model: cfg.model,
          max_tokens: maxTokens,
          temperature: 0.2,
          messages: [{ role: 'user', content }],
          ...(isSeedOrTurbo ? { reasoning_effort: 'minimal' } : {}),
          ...(/qwen/i.test(cfg.model) ? { enable_thinking: false } : {}),
        }

        const resp = await fetch(url, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${cfg.apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(180_000),
        })
        if (!resp.ok) {
          const errTxt = await resp.text().catch(() => '')
          throw new Error(`全模态模型 ${cfg.model} HTTP ${resp.status}: ${errTxt.slice(0, 260)}`)
        }
        const json: any = await resp.json()
        const rawText = json?.choices?.[0]?.message?.content || ''
        if (!rawText.trim()) throw new Error(`全模态模型 ${cfg.model} 返回空内容`)
        return {
          data: extractJsonObject(rawText) as T,
          audioUsed: Boolean(audioMp3Base64),
          modelUsed: cfg.model,
        }
      } catch (err: any) {
        lastErr = err instanceof Error ? err : new Error(String(err))
        if (attempt < maxAttempts) {
          await new Promise(r => setTimeout(r, 1200 * attempt))
        }
      }
    }
    if (opts?.strictModel && lastErr) {
      throw lastErr
    }
  }

  const data = await callVisionJson<T>(promptText, imagesBase64, preferredVisionConfigId)
  return { data, audioUsed: false, modelUsed: 'vision_fallback' }
}

// ─── 确定性卫生与防穿帮守卫（全题材通用，零特定剧集硬编码）───

const UI_OVERLAY_RE =
  /(?:全息|虚拟|半透明|发光)?(?:系统)?(?:信息)?(?:浮窗|弹窗|面板|提示框|扫描界面|扫描框|数据面板|状态栏|属性栏|UI|HUD|字幕条?|花字|角标|水印|人物名牌|文字标签|弹幕|标题栏|气泡框)/i

const OLD_GARMENT_RE =
  /(?:白色?堆堆袜|白中筒袜|白袜子?|粗跟乐福鞋|乐福鞋|棕色?T恤|针织开衫|背带裙|卡其色?短裙|卡其裙摆|牛仔短裤|原片(?:衣服|服装|外套|裙子|裤子|鞋袜))/i

const EDIT_JARGON_REPLACEMENTS: Array<[RegExp, string]> = [
  [/保留原片(?:中的|里|的)?/g, '呈现'],
  [/将原片(?:中的|里|的)?/g, ''],
  [/原片(?:画面|人物|演员|背景|环境|服装|道具|角色|镜头)/g, '画面主体'],
  [/东亚(?:男主|女主|演员|面孔|人|脸)/g, '角色'],
  [/中国(?:演员|面孔|女孩|男孩|人)/g, '角色'],
  [/@?视频\s*1/g, ''],
  [/抹除(?:原片)?(?:中文字幕|字幕|花字|文字)/g, '画面纯净无任何文字字幕'],
]

export function sanitizeDirectorText(raw: string): string {
  let out = String(raw || '').trim()
  for (const [re, rep] of EDIT_JARGON_REPLACEMENTS) {
    out = out.replace(re, rep)
  }
  return out
    .replace(/\s{2,}/g, ' ')
    .replace(/。。+/g, '。')
    .replace(/。；+/g, '；')
    .trim()
}

export function cleanPhysicalProps(rawProps: unknown): string[] {
  if (!Array.isArray(rawProps)) return []
  const cleaned: string[] = []
  const seen = new Set<string>()
  for (const item of rawProps) {
    const txt = sanitizeDirectorText(String(item || ''))
    if (!txt || txt.length < 2) continue
    if (UI_OVERLAY_RE.test(txt)) continue
    if (OLD_GARMENT_RE.test(txt)) continue
    if (/^(?:无|无道具|无手持道具|没有|none|n\/a)$/i.test(txt)) continue
    const key = txt.toLowerCase()
    if (!seen.has(key)) {
      seen.add(key)
      cleaned.push(txt.slice(0, 60))
    }
  }
  return cleaned.slice(0, 8)
}

/**
 * 全集台词唯一归属切分：
 * 按句中点决定唯一所属分段，消除跨段边界重复台词，并忽略 <0.25s 的极短截尾残片。
 */
export function assignEpisodeCuesToSegment(
  allCues: ReplaceEpisodeDubCue[],
  segStartSec: number,
  segEndSec: number,
): ReplaceEpisodeDubCue[] {
  const segDur = Math.max(0.1, segEndSec - segStartSec)
  const out: ReplaceEpisodeDubCue[] = []
  for (const c of allCues || []) {
    const mid = (c.startSec + c.endSec) / 2
    if (mid < segStartSec || mid >= segEndSec) continue
    const relStart = Math.max(0, Math.round((c.startSec - segStartSec) * 100) / 100)
    const relEnd = Math.min(segDur, Math.round((c.endSec - segStartSec) * 100) / 100)
    if (relEnd - relStart < 0.25 && c.endSec - c.startSec >= 0.4) continue
    out.push({
      ...c,
      startSec: relStart,
      endSec: Math.max(relStart + 0.15, relEnd),
    })
  }
  return out.sort((a, b) => a.startSec - b.startSec)
}

const NON_ONSCREEN_SPEAKER_RE = /^(?:system|系统|系统音|系统女声|系统提示|narrator|旁白|voiceover|vo|os|广播|播报)$/i

/**
 * 确定性口型与画外音/内心独白守卫（VisualSpeakerFix + OffscreenNoteFix）：
 * - 任何归属系统/旁白或不在当前子镜头出镜列表的台词，强制标记为 offscreen / os_inner，绝不让旁听者误张嘴
 * - 同步补齐每个子镜头应闭嘴的倾听者状态
 */
export function applyVisualSpeakerAndOffscreenGuard(
  plan: SegmentDirectorPlan,
  characters: Array<{ id: number; name: string; speakerLabel?: string | null }>,
): SegmentDirectorPlan {
  const nonOnscreen = new Set(
    (plan.nonOnscreenSpeakers || []).map(s => String(s || '').trim().toLowerCase()).filter(Boolean),
  )
  const charByNameLower = new Map<string, number>()
  for (const ch of characters) {
    charByNameLower.set(ch.name.trim().toLowerCase(), ch.id)
    if (ch.speakerLabel) charByNameLower.set(ch.speakerLabel.trim().toLowerCase(), ch.id)
  }

  for (const shot of plan.subShots) {
    const visibleCharIds = new Set<number>()
    const visibleNames = new Set<string>()
    for (const sub of shot.subjectsInFrame) {
      if (sub.characterId) visibleCharIds.add(sub.characterId)
      if (sub.name) visibleNames.add(sub.name.trim().toLowerCase())
    }

    const activeSpeakingIds = new Set<number>()
    const activeSpeakingNames = new Set<string>()

    for (const line of shot.dialogueLines) {
      const spkKey = String(line.speaker || '').trim().toLowerCase()
      const resolvedId = line.speakerCharacterId ?? charByNameLower.get(spkKey) ?? null
      line.speakerCharacterId = resolvedId

      const isSystemOrNarrator = NON_ONSCREEN_SPEAKER_RE.test(spkKey) || nonOnscreen.has(spkKey)
      if (isSystemOrNarrator) {
        line.deliveryMode = 'offscreen'
        nonOnscreen.add(spkKey)
        continue
      }
      if (line.deliveryMode === 'os_inner') continue

      const isVisible = (resolvedId !== null && visibleCharIds.has(resolvedId)) || visibleNames.has(spkKey)
      if (!isVisible) {
        line.deliveryMode = 'offscreen'
      } else if (line.deliveryMode === 'onscreen') {
        if (resolvedId !== null) activeSpeakingIds.add(resolvedId)
        activeSpeakingNames.add(spkKey)
      }
    }

    // 校准每个出镜角色的口型状态：只有 onscreen 说话者张嘴，非说话者或无非台词豁免动作时保持闭嘴
    for (const sub of shot.subjectsInFrame) {
      const isSpk = (sub.characterId != null && activeSpeakingIds.has(sub.characterId))
        || activeSpeakingNames.has(String(sub.name || '').trim().toLowerCase())
      if (isSpk) {
        sub.mouthState = 'speaking'
      } else if (sub.mouthState !== 'non_speech_action') {
        sub.mouthState = 'closed'
      }
    }
  }

  plan.nonOnscreenSpeakers = Array.from(nonOnscreen)
  return plan
}

/**
 * 通用化整集多模态音画导演拉片分析（7 维分镜拆解 + 题材氛围 + 场景宽景帧选优 + 换装需求判定）
 * 在 runProjectDetection 完成基础人物与场景聚类后执行，也可按需单独重跑。
 */
export async function runEpisodeDirectorBreakdown(
  projectId: number,
  episodeId: number,
  targetSegmentIds?: number[],
  onProgress?: (pct: number, msg: string) => Promise<void> | void,
  isCancelled?: () => boolean,
): Promise<{ analyzedCount: number; episodeGenreAndTone: string }> {
  const [project] = await db.select().from(schema.replaceProjects).where(eq(schema.replaceProjects.id, projectId))
  const [ep] = await db.select().from(schema.replaceEpisodes).where(eq(schema.replaceEpisodes.id, episodeId))
  if (!project || !ep) throw new Error('项目或剧集不存在')
  const settings = parseReplaceSettings(project.settingsJson)

  const allSegments = await db.select().from(schema.replaceSegments)
    .where(and(eq(schema.replaceSegments.projectId, projectId), eq(schema.replaceSegments.episodeId, episodeId)))
    .orderBy(schema.replaceSegments.idx)
  const segments = targetSegmentIds?.length
    ? allSegments.filter(s => targetSegmentIds.includes(s.id))
    : allSegments
  if (!segments.length) return { analyzedCount: 0, episodeGenreAndTone: ep.episodeGenreAndTone || '' }

  const characters = await db.select().from(schema.replaceCharacters)
    .where(eq(schema.replaceCharacters.projectId, projectId))
  const scenes = await db.select().from(schema.replaceScenes)
    .where(eq(schema.replaceScenes.projectId, projectId))

  const charById = new Map(characters.map(c => [c.id, c]))
  const sceneById = new Map(scenes.map(s => [s.id, s]))

  // 1. 为每个关联场景抽取最清晰明亮的宽景候选帧（供 Seedream 场景母版生成，避开黑帧和微距手部特写）
  if (ep.sourcePath && fs.existsSync(toAbsPath(ep.sourcePath))) {
    const sourceAbs = toAbsPath(ep.sourcePath)
    const intervalsByScene = new Map<number, Array<{ startSec: number; endSec: number }>>()
    for (const s of allSegments) {
      if (!s.sceneId) continue
      const arr = intervalsByScene.get(s.sceneId) || []
      arr.push({ startSec: s.startSec, endSec: s.endSec })
      intervalsByScene.set(s.sceneId, arr)
    }
    const wideDir = path.join(STORAGE_ROOT, 'replace', String(projectId), `ep_${ep.id}`, 'scene_wide')
    await fsp.mkdir(wideDir, { recursive: true })
    for (const [sid, intervals] of intervalsByScene.entries()) {
      if (isCancelled?.()) break
      const sc = sceneById.get(sid)
      if (!sc) continue
      if (sc.sourceWideFramePath && fs.existsSync(toAbsPath(sc.sourceWideFramePath))) continue
      const outAbs = path.join(wideDir, `scene_${sid}_wide.jpg`)
      const picked = await extractBestSceneWideFrame(sourceAbs, intervals, outAbs)
      if (picked) {
        const rel = toRelPath(picked)
        await db.update(schema.replaceScenes)
          .set({ sourceWideFramePath: rel, updatedAt: now() })
          .where(eq(schema.replaceScenes.id, sid))
        sc.sourceWideFramePath = rel
      }
    }
  }

  // 解析本集译制台词时间轴（如已导入）
  const episodeCues = parseJsonSafe<ReplaceEpisodeDubCue[]>(ep.dubCuesJson, [])

  // 优先从译制混音轨或原片抽段音频，辅助多模态模型听懂情绪/拟音/对白归属
  const audioSourceRel = (ep.dubbedAudioPath && fs.existsSync(toAbsPath(ep.dubbedAudioPath)))
    ? ep.dubbedAudioPath
    : ((ep.sourceAudioPath && fs.existsSync(toAbsPath(ep.sourceAudioPath))) ? ep.sourceAudioPath : ep.sourcePath)
  const audioSourceAbs = audioSourceRel && fs.existsSync(toAbsPath(audioSourceRel)) ? toAbsPath(audioSourceRel) : null

  const tempDir = path.join(STORAGE_ROOT, 'temp')
  await fsp.mkdir(tempDir, { recursive: true })

  let detectedGenreTone = ep.episodeGenreAndTone || ''
  let completed = 0
  const CONCURRENCY = 3
  let cursor = 0

  const charCatalog = characters.map(c => ({
    id: c.id,
    name: c.name,
    gender: normalizeCharacterGender(c.gender),
    speakerLabel: c.speakerLabel || '',
    originalAppearance: c.originalAppearance || '',
    targetOutfitAndDesc: c.targetDescription || '',
  }))

  const worker = async () => {
    while (!isCancelled?.()) {
      const i = cursor++
      if (i >= segments.length) break
      const seg = segments[i]
      if (!seg.clipPath || !fs.existsSync(toAbsPath(seg.clipPath))) {
        completed += 1
        continue
      }

      const clipAbs = toAbsPath(seg.clipPath)
      const segDur = Math.max(0.5, seg.endSec - seg.startSec)
      const subShots = parseJsonSafe<ReplaceSubShot[]>(seg.subShotsJson, [{ startSec: 0, endSec: segDur }])
      const bindings = parseJsonSafe<ReplaceSegmentBinding[]>(seg.bindingsJson, [])
      const segCues = assignEpisodeCuesToSegment(episodeCues, seg.startSec, seg.endSec)
      const segScene = seg.sceneId ? sceneById.get(seg.sceneId) : null

      const frames = await extractTimestampedFramesForVision(clipAbs, segDur, subShots)
      if (!frames.length) {
        completed += 1
        continue
      }

      // 抽取分段轻量 32kbps MP3 喂给多模态模型做音画联合理解
      let audioB64: string | null = null
      const tmpMp3 = path.join(tempDir, `dir_aud_${seg.id}_${uuid().slice(0, 8)}.mp3`)
      if (audioSourceAbs) {
        const ok = await extractSegmentAudioLiteMp3(audioSourceAbs, seg.startSec, seg.endSec, tmpMp3)
        if (ok) {
          audioB64 = (await fsp.readFile(tmpMp3)).toString('base64')
        }
        await fsp.rm(tmpMp3, { force: true }).catch(() => {})
      }

      const appearingChars = Array.from(new Set(bindings.map(b => b.characterId)))
        .map(cid => charById.get(cid))
        .filter((c): c is typeof characters[number] => Boolean(c))

      const subShotSkeleton = subShots.map((ss, idx) => ({
        shotIndex: idx + 1,
        startSec: Number(ss.startSec.toFixed(2)),
        endSec: Number(ss.endSec.toFixed(2)),
      }))

      const frameLegend = frames.map(f => `图${f.frameIndex}(${f.subShotLabel || `t=${f.timeSec.toFixed(1)}s`})`).join('、')

      const prompt = [
        `你是好莱坞级别 AI 短剧翻拍分镜导演。你同时看到了本集分段 #${seg.idx}（时长 ${segDur.toFixed(2)}s，画幅 ${ep.aspectRatio || '9:16'}）按子镜头抽取的 ${frames.length} 张单帧（${frameLegend}）${audioB64 ? '，以及同步截取的本段真实音频（可听清人物语气、情绪、脚步/海浪/开关门等物理音效与画外音/系统音）' : ''}。`,
        `目标本土化定位：${settings.targetLocale}；目标语种：${settings.targetLanguage}。`,
        `本段已关联场景：${segScene ? `${segScene.name}（${segScene.originalDescription || ''}）` : '待你识别'}。`,
        `本剧角色目录（含目标参考形象着装，仅用于判断该场着装是否需要按剧情适配）：${JSON.stringify(charCatalog)}`,
        `本段已检出出场角色：${JSON.stringify(appearingChars.map(c => ({ id: c.id, name: c.name, speakerLabel: c.speakerLabel || '' })))}`,
        `本段子镜头切镜骨架（严格保留每个子镜头的 startSec/endSec）：${JSON.stringify(subShotSkeleton)}`,
        ...(segCues.length
          ? [
              `本段区间内对应的已翻译目标语种台词时间轴（相对本段 0.0s 起算）：${JSON.stringify(segCues)}`,
              '【重要口型与说话人核验规则】请结合画面中谁正脸张嘴说话、谁在闭嘴倾听/内心独白(OS)，把每一句台词准确归属到对应子镜头与真实说话人（speakerCharacterId），并明确 deliveryMode："onscreen"（画面中该人开口说话）| "offscreen"（画外音/系统播报/镜头切给旁听反应，画面中人物闭嘴）| "os_inner"（内心独白，人物紧闭双唇）。如果上游 speaker 标错，必须以画面真实张嘴者为准纠偏！',
            ]
          : [
              audioB64
                ? '如音频中有对白且未给预设台词时间轴，请结合音画为每个子镜头写出地道的目标语种台词（dialogueLines），并标注 onscreen / offscreen / os_inner 与情绪语气；若无对白则 dialogueLines 返回空数组。'
                : '本段无预设台词，dialogueLines 返回空数组。',
            ]),
        '【7 维电影级分镜拆解任务】',
        '1. episodeGenreAndTone：用 1 句话精准概括整剧题材类型与视觉影调（如“现代都市情感悬疑短剧，高反差酒店室内暖金与冷蓝自然光影”或“热带荒岛求生系统流冒险剧，高饱和烈日自然光与粗粝写实海滩质感”）。',
        '2. sceneSummary / lightingAndPalette / blockingAndAxis：客观描写本段空间环境、光位色温景深、180°轴线与人物左右站位关系（严禁出现“原片/东亚/替换/抹除字幕”等编辑黑话）。',
        '3. wardrobeNeeds：仅当某角色在角色目录中已配置非空的 targetOutfitAndDesc（已选定外部目标演员参考图），才对照检查该外部参考图默认着装是否与本场剧情动作存在明确物理/礼仪冲突！若 targetOutfitAndDesc 为空，一律设 compatible=true（切勿把原片旧装当作适配服装）。存在明确冲突的典型场景：卧室睡醒戏不能穿笔挺西装（应适配深炭灰真丝睡衣）、画面含光腿/小腿红痕特写时不能穿长西裤（应适配同色系高定及膝西装短裙）、荒岛求生/病床病房/泳池/年代戏不能穿现代职场西装；若无实质冲突则 compatible=true。',
        '4. subShots：严格按上述切镜骨架逐镜拆解：shotSize（极特写/特写/近景/中近景/中景/全景/航拍/过肩）、cameraAngleAndMove（平拍/仰拍/俯拍+固定/缓推/横摇/跟拍）、subjectsInFrame（出镜角色 characterId、name、screenPosition、poseAndFacing、mouthState）、actionArc（起势→触发→核心动作→收尾落幅，具象到手指/转头/迈步）、expressionAndGaze（微表情与视线落点）、propsAndPhysics（仅限三维物理实体道具与互动，严禁包含任何2D文字/字幕/花字/全息UI浮窗，严禁包含被替换的旧衣鞋袜）、dialogueLines、mouthExemptions（非说话张嘴动作如咳嗽/喝水/喘息/惊呼，无则[]）、sfxAndAmbience（具体物理拟音与环境声）。',
        '5. 如果本段画面全程无人（纯空镜/航拍/道具静物），将 isEmptyShot 设为 true。',
        '严格只输出单个合法 JSON 对象，不要 Markdown 包裹：',
        '{',
        '  "episodeGenreAndTone": "...",',
        '  "sceneSummary": "...",',
        '  "lightingAndPalette": "...",',
        '  "blockingAndAxis": "...",',
        '  "isEmptyShot": false,',
        '  "nonOnscreenSpeakers": ["system"],',
        '  "soundBedNote": "具体环境声底描述（如海浪拍岸与微风声，无配乐）",',
        '  "wardrobeNeeds": [',
        '    {"characterId": 1, "characterName": "...", "compatible": true, "lookTag": "default", "lookLabel": "默认造型", "adaptedOutfitDesc": "", "reason": ""}',
        '  ],',
        '  "subShots": [',
        '    {',
        '      "shotIndex": 1, "startSec": 0, "endSec": 3.5,',
        '      "shotSize": "中近景", "cameraAngleAndMove": "平拍轻微缓推",',
        '      "subjectsInFrame": [{"characterId": 1, "name": "...", "screenPosition": "画面左侧", "poseAndFacing": "侧身面向右侧", "mouthState": "speaking"}],',
        '      "actionArc": "...", "expressionAndGaze": "...",',
        '      "propsAndPhysics": ["黑色双层雨伞"],',
        '      "dialogueLines": [{"startSec": 0.2, "endSec": 3.1, "speaker": "...", "speakerCharacterId": 1, "text": "...", "deliveryMode": "onscreen", "emotionTone": "压低声音八卦且兴奋", "speechRate": "中等偏快"}],',
        '      "mouthExemptions": [],',
        '      "sfxAndAmbience": "雨伞轻晃摩擦声与城市街道隐约车流声",',
        '      "visualToneShift": ""',
        '    }',
        '  ]',
        '}',
      ].join('\n')

      try {
        const { data: parsed, audioUsed } = await callMultimodalAudioVisionJson<any>(
          prompt,
          frames.map(f => f.base64),
          audioB64,
          settings.visionConfigId,
        )
        if (isCancelled?.()) return

        const genreTone = sanitizeDirectorText(String(parsed?.episodeGenreAndTone || detectedGenreTone || ''))
        if (genreTone && !detectedGenreTone) detectedGenreTone = genreTone

        const rawShots = Array.isArray(parsed?.subShots) && parsed.subShots.length
          ? parsed.subShots
          : subShotSkeleton.map(s => ({ ...s }))

        const normalizedShots: DirectorSubShotPlan[] = rawShots.map((rs: any, idx: number) => {
          const skel = subShotSkeleton[idx] || { startSec: 0, endSec: segDur }
          const startSec = Number.isFinite(Number(rs?.startSec)) ? Number(rs.startSec) : skel.startSec
          const endSec = Number.isFinite(Number(rs?.endSec)) ? Number(rs.endSec) : skel.endSec

          const subjects = Array.isArray(rs?.subjectsInFrame)
            ? rs.subjectsInFrame.slice(0, 8).map((sub: any) => {
                const rawCid = Number(sub?.characterId)
                const cid = Number.isInteger(rawCid) && charById.has(rawCid) ? rawCid : null
                const ch = cid ? charById.get(cid) : null
                const ms = sub?.mouthState === 'speaking' || sub?.mouthState === 'non_speech_action'
                  ? sub.mouthState
                  : 'closed'
                return {
                  characterId: cid,
                  name: ch?.name || String(sub?.name || '角色').trim().slice(0, 40),
                  screenPosition: String(sub?.screenPosition || '画面中央').trim().slice(0, 24),
                  poseAndFacing: sanitizeDirectorText(String(sub?.poseAndFacing || '')).slice(0, 80),
                  mouthState: ms as 'speaking' | 'closed' | 'non_speech_action',
                }
              })
            : []

          const dLines: DirectorDialogueLine[] = Array.isArray(rs?.dialogueLines)
            ? rs.dialogueLines
              .filter((dl: any) => dl && String(dl.text || '').trim())
              .slice(0, 12)
              .map((dl: any) => {
                const rawCid = Number(dl?.speakerCharacterId)
                const cid = Number.isInteger(rawCid) && charById.has(rawCid) ? rawCid : null
                const dm = dl?.deliveryMode === 'offscreen' || dl?.deliveryMode === 'os_inner'
                  ? dl.deliveryMode
                  : 'onscreen'
                return {
                  startSec: Number.isFinite(Number(dl.startSec)) ? Number(dl.startSec) : startSec,
                  endSec: Number.isFinite(Number(dl.endSec)) ? Number(dl.endSec) : endSec,
                  speaker: String(dl.speaker || (cid ? charById.get(cid)?.name : '') || '角色').trim().slice(0, 40),
                  speakerCharacterId: cid,
                  text: String(dl.text || '').trim().slice(0, 400),
                  sourceText: dl.sourceText ? String(dl.sourceText).trim().slice(0, 400) : undefined,
                  deliveryMode: dm,
                  emotionTone: String(dl.emotionTone || '').trim().slice(0, 60) || undefined,
                  speechRate: String(dl.speechRate || '').trim().slice(0, 30) || undefined,
                }
              })
            : []

          return {
            shotIndex: idx + 1,
            startSec: Math.max(0, Math.round(startSec * 100) / 100),
            endSec: Math.min(segDur, Math.max(startSec + 0.2, Math.round(endSec * 100) / 100)),
            shotSize: String(rs?.shotSize || '中景').trim().slice(0, 24),
            cameraAngleAndMove: sanitizeDirectorText(String(rs?.cameraAngleAndMove || '平拍自然稳定')).slice(0, 60),
            sceneId: seg.sceneId ?? null,
            subjectsInFrame: subjects,
            actionArc: sanitizeDirectorText(String(rs?.actionArc || '')).slice(0, 260),
            expressionAndGaze: sanitizeDirectorText(String(rs?.expressionAndGaze || '')).slice(0, 160),
            propsAndPhysics: cleanPhysicalProps(rs?.propsAndPhysics),
            dialogueLines: dLines,
            mouthExemptions: Array.isArray(rs?.mouthExemptions)
              ? rs.mouthExemptions.map((x: any) => sanitizeDirectorText(String(x || ''))).filter(Boolean).slice(0, 4)
              : [],
            sfxAndAmbience: sanitizeDirectorText(String(rs?.sfxAndAmbience || '')).slice(0, 140),
            visualToneShift: sanitizeDirectorText(String(rs?.visualToneShift || '')).slice(0, 60) || undefined,
          }
        })

        // 若提供了译制台词时间轴但 VLM 漏掉了某句，按时间归属兜底补回（标为 offscreen 保证不乱张嘴）
        if (segCues.length) {
          const placedTexts = new Set(
            normalizedShots.flatMap(s => s.dialogueLines.map(d => d.text.trim().toLowerCase())),
          )
          for (const cue of segCues) {
            const normTxt = cue.targetText.trim().toLowerCase()
            if (!normTxt || placedTexts.has(normTxt)) continue
            const mid = (cue.startSec + cue.endSec) / 2
            const targetShot = normalizedShots.find(s => mid >= s.startSec - 0.1 && mid <= s.endSec + 0.1) || normalizedShots[0]
            if (targetShot) {
              const spk = String(cue.speaker || '').trim()
              const matchedChar = characters.find(
                c => spk && (c.name.toLowerCase() === spk.toLowerCase() || (c.speakerLabel || '').toLowerCase() === spk.toLowerCase()),
              )
              targetShot.dialogueLines.push({
                cueIndex: cue.index,
                startSec: cue.startSec,
                endSec: cue.endSec,
                speaker: matchedChar?.name || spk || '角色',
                speakerCharacterId: matchedChar?.id ?? null,
                text: cue.targetText.trim(),
                sourceText: cue.sourceText,
                deliveryMode: NON_ONSCREEN_SPEAKER_RE.test(spk) ? 'offscreen' : 'onscreen',
              })
            }
          }
        }

        const wardrobeNeeds: DirectorWardrobeNeed[] = Array.isArray(parsed?.wardrobeNeeds)
          ? parsed.wardrobeNeeds
            .filter((w: any) => w && Number.isInteger(Number(w.characterId)) && charById.has(Number(w.characterId)))
            .map((w: any) => {
              const cid = Number(w.characterId)
              const ch = charById.get(cid)!
              const compat = w.compatible !== false
              const tag = String(w.lookTag || (compat ? 'default' : `scene_${seg.sceneId || seg.idx}`))
                .trim()
                .toLowerCase()
                .replace(/[^a-z0-9_-]+/g, '_')
                .slice(0, 36) || 'adapted'
              return {
                characterId: cid,
                characterName: ch.name,
                compatible: compat,
                lookTag: compat ? 'default' : tag,
                lookLabel: String(w.lookLabel || (compat ? '默认造型' : '场景适配造型')).trim().slice(0, 40),
                adaptedOutfitDesc: compat ? '' : sanitizeDirectorText(String(w.adaptedOutfitDesc || '')).slice(0, 220),
                reason: sanitizeDirectorText(String(w.reason || '')).slice(0, 120),
              }
            })
          : []

        let plan: SegmentDirectorPlan = {
          version: 2,
          episodeGenreAndTone: genreTone,
          sceneSummary: sanitizeDirectorText(String(parsed?.sceneSummary || segScene?.originalDescription || '')).slice(0, 200),
          lightingAndPalette: sanitizeDirectorText(String(parsed?.lightingAndPalette || '')).slice(0, 180),
          blockingAndAxis: sanitizeDirectorText(String(parsed?.blockingAndAxis || '')).slice(0, 220),
          isEmptyShot: Boolean(parsed?.isEmptyShot),
          wardrobeNeeds,
          subShots: normalizedShots,
          nonOnscreenSpeakers: Array.isArray(parsed?.nonOnscreenSpeakers)
            ? parsed.nonOnscreenSpeakers.map((s: any) => String(s || '').trim()).filter(Boolean)
            : [],
          soundBedNote: sanitizeDirectorText(String(parsed?.soundBedNote || '自然环境底噪，无背景配乐')).slice(0, 120),
          audioUsed,
          updatedAt: now(),
        }

        plan = applyVisualSpeakerAndOffscreenGuard(plan, characters)

        await db.update(schema.replaceSegments)
          .set({
            directorPlanJson: JSON.stringify(plan),
            updatedAt: now(),
          })
          .where(eq(schema.replaceSegments.id, seg.id))
      } catch (err) {
        console.warn(`[DirectorBreakdown] seg #${seg.idx} failed:`, (err as any)?.message || err)
      }

      completed += 1
      await onProgress?.(
        Math.min(98, 86 + Math.round((completed / segments.length) * 12)),
        `正在执行多模态音画导演拉片（${completed}/${segments.length} 段）…`,
      )
    }
  }

  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, segments.length) }, () => worker()))

  if (detectedGenreTone && detectedGenreTone !== ep.episodeGenreAndTone) {
    await db.update(schema.replaceEpisodes)
      .set({ episodeGenreAndTone: detectedGenreTone, updatedAt: now() })
      .where(eq(schema.replaceEpisodes.id, ep.id))
  }

  return { analyzedCount: completed, episodeGenreAndTone: detectedGenreTone }
}
