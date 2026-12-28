/**
 * 替换工作室视觉识别与可选 AI 视觉质检服务
 *
 * - 复用现有视觉模型候选解析（resolveVisionModelCandidates）与文本模型配置（getTextConfig）
 * - 支持 Gemini / Anthropic / OpenAI 兼容三路协议（含 Qwen enable_thinking 兼容回退）
 * - 阶段 ①：对每段生成三帧横拼图，识别人物（衣着特征、屏幕位置、归一化 bbox、8 向朝向）与场景，
 *           再跨段聚类成角色清单与场景清单，并自动裁切角色缩略图
 * - 阶段 ④：对任意已完成的视频替换版本执行可选 AI 视觉质检（3×3 对比网格打分 + 问题描述）
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { eq } from 'drizzle-orm'
import sharp from 'sharp'
import { v4 as uuid } from 'uuid'
import { db, schema } from '../../db/index.js'
import { getConfigById, getTextProviderBaseUrl, type AIConfig } from '../ai.js'
import { resolveVisionModelCandidates } from '../storyboard-pipeline.js'
import { DATA_ROOT, STORAGE_ROOT } from '../../utils/paths.js'
import { now } from '../../utils/response.js'
import {
  buildContactSheet3x3,
  buildSideBySide6FrameCompare,
  cropCharacterThumb,
  cropCharacterThumbFromVideoAtTime,
  extractTimestampedFramesForVision,
} from './ffmpeg-ops.js'
import { runEpisodeDirectorBreakdown } from './director-analysis.js'
import { setProjectJobIfActive, startProjectJobToken } from './job-control.js'
import {
  normalizeItemType,
  normalizeOrientation8,
  parseReplaceSettings,
  type Orientation8,
  type ReplaceCharacterAppearance,
  type ReplaceItemType,
  type ReplaceQaReport,
  type ReplaceSegmentBinding,
  type ReplaceSegmentItemBinding,
  type ReplaceSubShot,
} from './types.js'

function parseSubShotsSafe(raw?: string | null): ReplaceSubShot[] {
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

function toAbsPath(rel: string): string {
  if (path.isAbsolute(rel)) return rel
  const clean = rel.replace(/^\/+/, '')
  return path.join(DATA_ROOT, clean)
}

function toRelPath(abs: string): string {
  return path.relative(DATA_ROOT, abs).replace(/\\/g, '/')
}

function extractFirstJson(raw: string): any {
  const cleaned = String(raw || '').replace(/```json\s*/gi, '').replace(/```/g, '').trim()
  const match = cleaned.match(/\{[\s\S]*\}/)
  if (!match) throw new Error('模型未返回有效 JSON')
  return JSON.parse(match[0])
}

/**
 * 通用多模态 JSON 调用（支持 Gemini / Anthropic / OpenAI 兼容协议）
 */
export async function callVisionJson<T = any>(
  promptText: string,
  imagesBase64: string[],
  preferredConfigId?: number | null,
): Promise<T> {
  let preferred: { configId?: number } | undefined
  if (preferredConfigId) preferred = { configId: preferredConfigId }
  const candidates = await resolveVisionModelCandidates(preferred)

  if (!candidates.length && preferredConfigId) {
    const cfg = await getConfigById(preferredConfigId)
    if (cfg) candidates.push({ config: cfg, model: cfg.model })
  }
  if (!candidates.length) {
    throw new Error('未配置可用的视觉/文本模型，请先到「设置 → 文本模型」添加并启用支持看图的模型（如 Gemini / Qwen-VL / GPT-4o）')
  }

  let lastErr = '所有视觉模型候选均调用失败'
  for (const cand of candidates.slice(0, 3)) {
    const cfg: AIConfig = cand.config
    const model = cand.model
    if (!cfg.apiKey) continue
    const provider = String(cfg.provider || '').toLowerCase()
    const base = getTextProviderBaseUrl(cfg).replace(/\/+$/, '')

    try {
      let raw = ''
      if (provider === 'gemini') {
        const url = `${base}/models/${model}:generateContent`
        const parts: any[] = [{ text: promptText }]
        for (const b64 of imagesBase64) {
          parts.push({ inlineData: { mimeType: 'image/jpeg', data: b64 } })
        }
        const resp = await fetch(url, {
          method: 'POST',
          headers: { 'x-goog-api-key': cfg.apiKey, 'Content-Type': 'application/json' },
          body: JSON.stringify({ contents: [{ parts }] }),
          signal: AbortSignal.timeout(45_000),
        })
        if (!resp.ok) {
          lastErr = `Gemini ${resp.status}: ${(await resp.text()).slice(0, 200)}`
          continue
        }
        const json: any = await resp.json()
        raw = (json?.candidates?.[0]?.content?.parts || []).map((p: any) => p?.text || '').join('')
      } else if (provider === 'anthropic') {
        const content: any[] = []
        for (const b64 of imagesBase64) {
          content.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: b64 } })
        }
        content.push({ type: 'text', text: promptText })
        const resp = await fetch(`${base}/messages`, {
          method: 'POST',
          headers: {
            'x-api-key': cfg.apiKey,
            'anthropic-version': '2023-06-01',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ model, max_tokens: 1800, messages: [{ role: 'user', content }] }),
          signal: AbortSignal.timeout(45_000),
        })
        if (!resp.ok) {
          lastErr = `Anthropic ${resp.status}: ${(await resp.text()).slice(0, 200)}`
          continue
        }
        const json: any = await resp.json()
        raw = (json?.content || []).map((c: any) => c?.text || '').join('')
      } else {
        const buildPayload = (withThinkingFlag: boolean) => {
          const content: any[] = [{ type: 'text', text: promptText }]
          for (const b64 of imagesBase64) {
            content.push({ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${b64}` } })
          }
          return {
            model,
            max_tokens: 1800,
            ...(withThinkingFlag && /qwen/i.test(model) ? { enable_thinking: false } : {}),
            messages: [{ role: 'user', content }],
          }
        }
        let resp = await fetch(`${base}/chat/completions`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${cfg.apiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(buildPayload(true)),
          signal: AbortSignal.timeout(45_000),
        })
        if (resp.status === 400) {
          const errTxt = await resp.clone().text().catch(() => '')
          if (/enable_thinking|thinking/i.test(errTxt)) {
            resp = await fetch(`${base}/chat/completions`, {
              method: 'POST',
              headers: { Authorization: `Bearer ${cfg.apiKey}`, 'Content-Type': 'application/json' },
              body: JSON.stringify(buildPayload(false)),
              signal: AbortSignal.timeout(45_000),
            })
          }
        }
        if (!resp.ok) {
          lastErr = `${provider} ${resp.status}: ${(await resp.text()).slice(0, 200)}`
          continue
        }
        const json: any = await resp.json()
        raw = json?.choices?.[0]?.message?.content || ''
      }
      return extractFirstJson(raw) as T
    } catch (err: any) {
      lastErr = err?.message || String(err)
      continue
    }
  }
  throw new Error(`视觉模型识别失败: ${lastErr}`)
}

interface RawDetectedPerson {
  matchedCharacterId?: number | null
  label: string
  originalAppearance: string
  screenPosition: string
  bbox?: [number, number, number, number]
  orientation: Orientation8
  anchorTimeSec: number
  subShotIndex: number
}

interface RawDetectedItem {
  matchedItemId?: number | null
  itemType: ReplaceItemType
  label: string
  originalDescription: string
  holderLabel?: string | null
  screenPosition: string
  bbox?: [number, number, number, number]
  anchorTimeSec: number
  subShotIndex: number
}

interface RawSegmentDetection {
  segmentId: number
  segmentIdx: number
  clipPath: string | null
  durationSec: number
  keyframePath: string | null
  people: RawDetectedPerson[]
  items: RawDetectedItem[]
  scene: { matchedSceneId?: number | null; label: string; description: string }
}

/** 优先将已配目标定妆图/目标描述、已启用替换、出场次数多的角色排在头像对照表前面 */
function prioritizeCharactersForCastSheet<T extends {
  targetImagePath?: string | null
  targetDescription?: string | null
  replaceEnabled?: boolean | null
  appearancesJson?: string | null
}>(chars: T[]): T[] {
  const countApps = (raw?: string | null): number => {
    if (!raw) return 0
    try {
      const arr = JSON.parse(raw)
      return Array.isArray(arr) ? arr.length : 0
    } catch {
      return 0
    }
  }
  return [...chars].sort((a, b) => {
    const aConfigured = a.targetImagePath || a.targetDescription ? 1 : 0
    const bConfigured = b.targetImagePath || b.targetDescription ? 1 : 0
    if (aConfigured !== bConfigured) return bConfigured - aConfigured
    const aEnabled = a.replaceEnabled !== false ? 1 : 0
    const bEnabled = b.replaceEnabled !== false ? 1 : 0
    if (aEnabled !== bEnabled) return bEnabled - aEnabled
    return countApps(b.appearancesJson) - countApps(a.appearancesJson)
  })
}

function normalizeBbox(raw: any): [number, number, number, number] | undefined {
  if (!Array.isArray(raw) || raw.length !== 4) return undefined
  const nums = raw.map(Number)
  if (nums.some(n => !Number.isFinite(n))) return undefined
  // 支持 [0..1] 或 [0..1000] 归一化坐标
  const scale = nums.some(n => n > 1.5) ? 1000 : 1
  const x = Math.max(0, Math.min(0.98, nums[0] / scale))
  const y = Math.max(0, Math.min(0.98, nums[1] / scale))
  const w = Math.max(0.02, Math.min(1 - x, nums[2] / scale))
  const h = Math.max(0.02, Math.min(1 - y, nums[3] / scale))
  return [
    Math.round(x * 1000) / 1000,
    Math.round(y * 1000) / 1000,
    Math.round(w * 1000) / 1000,
    Math.round(h * 1000) / 1000,
  ]
}

/**
 * 阶段 ① 视觉识别 + 跨段角色/场景聚类
 */
export async function runProjectDetection(
  projectId: number,
  targetSegmentIds?: number[],
  episodeId?: number,
): Promise<void> {
  const [project] = await db.select().from(schema.replaceProjects).where(eq(schema.replaceProjects.id, projectId))
  if (!project) throw new Error('替换项目不存在')
  const settings = parseReplaceSettings(project.settingsJson)

  let activeEpisode: typeof schema.replaceEpisodes.$inferSelect | undefined
  if (episodeId) {
    const [ep] = await db.select().from(schema.replaceEpisodes).where(eq(schema.replaceEpisodes.id, episodeId))
    if (ep && ep.projectId === projectId) activeEpisode = ep
  } else {
    const eps = await db.select().from(schema.replaceEpisodes)
      .where(eq(schema.replaceEpisodes.projectId, projectId))
      .orderBy(schema.replaceEpisodes.episodeNo, schema.replaceEpisodes.id)
    activeEpisode = eps[0]
  }

  const allProjectSegments = await db.select().from(schema.replaceSegments)
    .where(eq(schema.replaceSegments.projectId, projectId))
    .orderBy(schema.replaceSegments.idx)
  const episodeSegments = activeEpisode
    ? allProjectSegments.filter(s => s.episodeId === activeEpisode!.id)
    : allProjectSegments
  if (!episodeSegments.length) throw new Error('请先执行「智能切镜分析」后再识别人物与场景')

  const segments = targetSegmentIds?.length
    ? (() => {
        const idSet = new Set(targetSegmentIds)
        return episodeSegments.filter(s => idSet.has(s.id))
      })()
    : episodeSegments
  if (!segments.length) throw new Error('未找到可识别的分段')

  const isFullEpisode = segments.length === episodeSegments.length
  const targetSegIdSet = new Set(segments.map(s => s.id))
  const epLabel = activeEpisode ? `第 ${activeEpisode.episodeNo} 集` : '当前项目'

  const existingChars = await db.select().from(schema.replaceCharacters)
    .where(eq(schema.replaceCharacters.projectId, projectId))
    .orderBy(schema.replaceCharacters.id)
  const existingScenes = await db.select().from(schema.replaceScenes)
    .where(eq(schema.replaceScenes.projectId, projectId))
    .orderBy(schema.replaceScenes.id)
  const existingItems = await db.select().from(schema.replaceItems)
    .where(eq(schema.replaceItems.projectId, projectId))
    .orderBy(schema.replaceItems.id)

  const existingCharById = new Map(existingChars.map(c => [c.id, c]))
  const existingSceneById = new Map(existingScenes.map(s => [s.id, s]))
  const existingItemById = new Map(existingItems.map(it => [it.id, it]))

  const tempDir = path.join(STORAGE_ROOT, 'temp')
  await fsp.mkdir(tempDir, { recursive: true })
  const thumbsDir = path.join(STORAGE_ROOT, 'replace', String(projectId), 'thumbs')
  await fsp.mkdir(thumbsDir, { recursive: true })

  const ctl = startProjectJobToken(projectId)
  await setProjectJobIfActive(projectId, ctl.token, {
    type: 'detect',
    status: 'running',
    progress: 5,
    episodeId: activeEpisode?.id,
    message: isFullEpisode
      ? `正在并行识别${epLabel}全部 ${segments.length} 个分段的人物与场景…`
      : `正在并行识别${epLabel}已勾选的 ${segments.length} / ${episodeSegments.length} 个分段…`,
    updatedAt: now(),
  })

  try {
    // 只要项目已有建档角色（包含前集已绑定定妆的主角/配角），优先排在头像对照表前面，供跨集视觉自动复用！
    const prioritizedChars = prioritizeCharactersForCastSheet(existingChars)
    const castSheet = prioritizedChars.length > 0
      ? await buildCastReferenceSheetBase64(prioritizedChars)
      : null
    const existingCastDesc = prioritizedChars.slice(0, 24).map(c => {
      const slot = castSheet?.legend.find(l => l.id === c.id)?.slot
      return {
        id: c.id,
        ...(slot ? { sheetSlot: slot } : {}),
        name: c.name,
        originalAppearance: c.originalAppearance || '',
        hasTargetMakeup: Boolean(c.targetImagePath || c.targetDescription),
      }
    })
    const existingSceneDesc = existingScenes.slice(0, 20).map(s => ({
      id: s.id,
      name: s.name,
      description: s.originalDescription || '',
    }))
    const existingItemDesc = existingItems.slice(0, 24).map(it => ({
      id: it.id,
      itemType: it.itemType,
      name: it.name,
      originalDescription: it.originalDescription || '',
    }))

    const CONCURRENCY = 3
    const orderedResults: Array<RawSegmentDetection | null> = new Array(segments.length).fill(null)
    let cursor = 0
    let completedCount = 0
    let attemptedCount = 0
    let succeededCount = 0
    let lastSegError = ''

    const runWorker = async () => {
      while (!ctl.isCancelled()) {
        const i = cursor++
        if (i >= segments.length) break
        const seg = segments[i]
        const clipAbs = seg.clipPath ? toAbsPath(seg.clipPath) : null
        const segDur = Math.max(0.5, seg.endSec - seg.startSec)

        if (clipAbs && fs.existsSync(clipAbs)) {
          const segSubShots = parseSubShotsSafe(seg.subShotsJson)
          const frames = await extractTimestampedFramesForVision(clipAbs, segDur, segSubShots)
          if (ctl.isCancelled()) return

          if (frames.length) {
            attemptedCount += 1
            const frameLegend = frames.map(f => `图${f.frameIndex}(${f.subShotLabel || `t=${f.timeSec.toFixed(1)}s`})`).join('、')
            const imagesB64 = frames.map(f => f.base64)
            if (castSheet) imagesB64.push(castSheet.sheetB64)

            const prompt = [
              `以下是${epLabel}分段 #${seg.idx}（总长 ${segDur.toFixed(1)}s）按子镜头/时间抽取的 ${frames.length} 张独立单帧：${frameLegend}（每张图左上角标有对应标签）${castSheet ? `；最后一张（图${frames.length + 1}）是本剧已有角色头像对照表（每格左上角标有 #1/#2... 编号，优先包含前集已绑定的主角）` : ''}。`,
              ...(existingCastDesc.length
                ? [
                    `本剧已有角色库：${JSON.stringify(existingCastDesc)}`,
                    '【跨集智能复用规则】请逐一比对画面中每个人物的五官、发型轮廓与体态：只要与已有角色库中某位角色是同一人（即便换了场景或微调衣着），必须填写对应的 matchedCharacterId（数字 id）并让 label 保持该角色名；仅当确属本剧全新人物时，matchedCharacterId 填 null 并给出具体新称呼。',
                  ]
                : []),
              ...(existingSceneDesc.length
                ? [
                    `本剧已有场景库：${JSON.stringify(existingSceneDesc)}`,
                    '若本段场景与已有场景库相同，请在 scene 中填写 matchedSceneId（数字 id）；否则填 null。',
                  ]
                : []),
              ...(existingItemDesc.length
                ? [
                    `本剧已有商品/道具库：${JSON.stringify(existingItemDesc)}`,
                    '若画面中出现同款手持道具或展示商品，请在 items 中填写 matchedItemId（数字 id）；否则填 null。',
                  ]
                : []),
              '请识别每张画面中出现的所有前景和中景人物——务必包含过肩镜头前景的侧脸/背影对话人，仅忽略极远处完全虚化的背景路人。',
              '同时在 items 中仅识别镜头里人物手持交互或前景特写重点展示的核心道具/电商商品（最多 3 件，如护肤品瓶、水杯、手机、包袋、对讲机等；忽略普通背景家具杂物，无核心道具可返回空数组 []）。',
              segSubShots.length > 1
                ? `本段包含 ${segSubShots.length} 个连续子镜头！如果同一位人物在多个不同子镜头（不同图）中都有清晰出镜，请为他在各自子镜头分别输出一条记录并标注对应 frameIndex（1..${frames.length}），以便精确锚定每个子镜头的画面位置。`
                : `如果该段中途发生镜头切换或人物后入画，请为每个人填写他/她最清晰出现的 frameIndex（1 到 ${frames.length}）以及在该张单帧中的归一化 bbox。`,
              '严格只输出一个 JSON 对象，不要附加任何解释或 Markdown：',
              '{',
              '  "people": [',
              '    {',
              ...(existingCastDesc.length ? ['      "matchedCharacterId": 51,'] : []),
              '      "label": "简短人物称呼（如：黑西装男、齐耳短发女）",',
              '      "originalAppearance": "15-30字外貌、发型与服装特征（如：黑色齐耳短发、侧脸轮廓清晰的年轻女性，穿白色背心）",',
              '      "frameIndex": 1,',
              '      "screenPosition": "左侧|左中|居中|右中|右侧（以 frameIndex 对应单帧为准）",',
              '      "bbox": [x, y, w, h]',
              '    }',
              '  ],',
              '  "items": [',
              '    {',
              ...(existingItemDesc.length ? ['      "matchedItemId": null,'] : []),
              '      "itemType": "prop",',
              '      "label": "简短道具/商品名（如：白色精华瓶、黑色对讲机）",',
              '      "originalDescription": "10-25字外貌与手持/摆放状态",',
              '      "holderLabel": "持有人物label或null",',
              '      "frameIndex": 1,',
              '      "screenPosition": "左侧|左中|居中|右中|右侧",',
              '      "bbox": [x, y, w, h]',
              '    }',
              '  ],',
              '  "scene": {',
              ...(existingSceneDesc.length ? ['    "matchedSceneId": 12,'] : []),
              '    "label": "简短场景名（如：现代办公室、雨夜街道）",',
              '    "description": "20字以内空间环境与光线描述"',
              '  }',
              '}',
              '重要：bbox 为对应 frameIndex 单帧内的归一化边界框 [x, y, w, h]（0~1）；若未匹配已有角色/场景/道具，matchedCharacterId/matchedSceneId/matchedItemId 填 null。',
            ].join('\n')

            try {
              const parsed = await callVisionJson<any>(prompt, imagesB64, settings.visionConfigId)
              if (ctl.isCancelled()) return
              const people: RawDetectedPerson[] = Array.isArray(parsed?.people)
                ? parsed.people
                  .filter((p: any) => p && (p.label || p.originalAppearance || p.matchedCharacterId))
                  .slice(0, 14)
                  .map((p: any, idx: number) => {
                    const fIdx = Math.min(frames.length, Math.max(1, Math.round(Number(p.frameIndex) || 1)))
                    const frameMeta = frames[fIdx - 1] ?? frames[0]
                    const rawMatchedId = Number(p.matchedCharacterId)
                    const validMatchedId = Number.isInteger(rawMatchedId) && existingCharById.has(rawMatchedId)
                      ? rawMatchedId
                      : null
                    const matchedChar = validMatchedId ? existingCharById.get(validMatchedId) : null
                    return {
                      matchedCharacterId: validMatchedId,
                      label: matchedChar ? matchedChar.name : String(p.label || `人物${idx + 1}`).trim().slice(0, 24),
                      originalAppearance: String(p.originalAppearance || p.label || matchedChar?.originalAppearance || '').trim().slice(0, 80),
                      screenPosition: String(p.screenPosition || '居中').trim().slice(0, 12),
                      bbox: normalizeBbox(p.bbox),
                      orientation: normalizeOrientation8(p.orientation),
                      anchorTimeSec: frameMeta.timeSec,
                      subShotIndex: frameMeta.subShotIndex,
                    }
                  })
                : []
              const items: RawDetectedItem[] = Array.isArray(parsed?.items)
                ? parsed.items
                  .filter((it: any) => it && (it.label || it.originalDescription || it.matchedItemId))
                  .slice(0, 4)
                  .map((it: any, idx: number) => {
                    const fIdx = Math.min(frames.length, Math.max(1, Math.round(Number(it.frameIndex) || 1)))
                    const frameMeta = frames[fIdx - 1] ?? frames[0]
                    const rawMatchedItemId = Number(it.matchedItemId)
                    const validItemId = Number.isInteger(rawMatchedItemId) && existingItemById.has(rawMatchedItemId)
                      ? rawMatchedItemId
                      : null
                    const matchedIt = validItemId ? existingItemById.get(validItemId) : null
                    return {
                      matchedItemId: validItemId,
                      itemType: matchedIt ? normalizeItemType(matchedIt.itemType) : normalizeItemType(it.itemType),
                      label: matchedIt ? matchedIt.name : String(it.label || `商品道具${idx + 1}`).trim().slice(0, 24),
                      originalDescription: String(it.originalDescription || it.label || matchedIt?.originalDescription || '').trim().slice(0, 80),
                      holderLabel: it.holderLabel ? String(it.holderLabel).trim().slice(0, 24) : null,
                      screenPosition: String(it.screenPosition || '居中').trim().slice(0, 12),
                      bbox: normalizeBbox(it.bbox),
                      anchorTimeSec: frameMeta.timeSec,
                      subShotIndex: frameMeta.subShotIndex,
                    }
                  })
                : []
              const rawMatchedSceneId = Number(parsed?.scene?.matchedSceneId)
              const validMatchedSceneId = Number.isInteger(rawMatchedSceneId) && existingSceneById.has(rawMatchedSceneId)
                ? rawMatchedSceneId
                : null
              const matchedSc = validMatchedSceneId ? existingSceneById.get(validMatchedSceneId) : null
              const scene = {
                matchedSceneId: validMatchedSceneId,
                label: matchedSc ? matchedSc.name : String(parsed?.scene?.label || `场景 ${seg.idx}`).trim().slice(0, 24),
                description: String(parsed?.scene?.description || matchedSc?.originalDescription || '').trim().slice(0, 100),
              }
              orderedResults[i] = {
                segmentId: seg.id,
                segmentIdx: seg.idx,
                clipPath: seg.clipPath,
                durationSec: segDur,
                keyframePath: seg.keyframePath,
                people,
                items,
                scene,
              }
              succeededCount += 1
            } catch (segErr: any) {
              lastSegError = segErr?.message || String(segErr)
              orderedResults[i] = {
                segmentId: seg.id,
                segmentIdx: seg.idx,
                clipPath: seg.clipPath,
                durationSec: segDur,
                keyframePath: seg.keyframePath,
                people: [],
                items: [],
                scene: { matchedSceneId: null, label: `场景 ${seg.idx}`, description: '' },
              }
            }
          }
        }

        completedCount += 1
        const progress = Math.min(78, Math.round((completedCount / segments.length) * 72) + 5)
        await setProjectJobIfActive(projectId, ctl.token, {
          type: 'detect',
          status: 'running',
          progress,
          episodeId: activeEpisode?.id,
          message: `正在并行识别${epLabel}分段（已完成 ${completedCount} / ${segments.length}）…`,
          updatedAt: now(),
        })
      }
    }

    const workerCount = Math.min(CONCURRENCY, segments.length)
    await Promise.all(Array.from({ length: workerCount }, () => runWorker()))

    if (ctl.isCancelled()) return
    if (attemptedCount > 0 && succeededCount === 0) {
      throw new Error(lastSegError || '所有分段视觉识别均失败')
    }

    const detections: RawSegmentDetection[] = orderedResults.filter((r): r is RawSegmentDetection => Boolean(r))

    await setProjectJobIfActive(projectId, ctl.token, {
      type: 'detect',
      status: 'running',
      progress: 85,
      episodeId: activeEpisode?.id,
      message: '正在跨段聚类并复用全剧已有角色与场景…',
      updatedAt: now(),
    })

    const normalizeKey = (s: string) => s.replace(/[\s\-_，。、（）()]/g, '').toLowerCase()

    // 仅对尚未直接命中 matchedCharacterId / matchedSceneId 的检测结果做文本聚类与二次同名合并
    let charGroupMap = new Map<string, string>()
    let sceneGroupMap = new Map<string, string>()

    const unmatchedPersonItems = detections.flatMap(d =>
      d.people
        .map((p, idx) => ({ p, idx }))
        .filter(({ p }) => !p.matchedCharacterId)
        .map(({ p, idx }) => ({
          key: `s${d.segmentIdx}_p${idx}`,
          segmentIdx: d.segmentIdx,
          label: p.label,
          appearance: p.originalAppearance,
        })),
    )
    const unmatchedSceneItems = detections
      .filter(d => !d.scene.matchedSceneId)
      .map(d => ({
        key: `s${d.segmentIdx}`,
        segmentIdx: d.segmentIdx,
        label: d.scene.label,
        description: d.scene.description,
      }))

    const needCluster =
      (unmatchedPersonItems.length > 0 && (unmatchedPersonItems.length > 1 || existingChars.length > 0))
      || (unmatchedSceneItems.length > 0 && (unmatchedSceneItems.length > 1 || existingScenes.length > 0))

    if (needCluster) {
      try {
        const clusterPrompt = [
          '请把以下来自同一支短剧不同分段的人物和场景进行同人/同地合并聚类。',
          '规则（必须严格遵守）：',
          '1. 同一个人（服装、发型、性别年龄一致）必须归到同一个标准 name 下。',
          '2. 【过肩/特写连续性规则】若某段（如 segmentIdx=k）仅拍到侧脸、背影或头部特写而看不到衣服，请结合发型、性别年龄以及相邻分段（k-1、k-2、k+1）正在同场对话的主角优先归入对应主角，不要拆成陌生人。',
          '3. 【严禁垃圾桶分组】绝对禁止创建“其他/配角组”“其他人物”“配角群”“路人组”等把多个不同人塞在一起的大杂烩分组！每个不同个体都必须有各自具体的称呼。',
          ...(existingChars.length > 0
            ? [`4. 【优先复用本剧已有角色】以下是本剧已建档角色清单，同人请优先归入这些精确 name：${JSON.stringify(existingChars.map(c => ({ name: c.name, appearance: c.originalAppearance || '' })))}`]
            : []),
          ...(existingScenes.length > 0
            ? [`5. 【优先复用本剧已有场景】以下是本剧已有场景名，同地请优先归入这些精确 name：${JSON.stringify(existingScenes.map(s => s.name))}`]
            : []),
          `待聚类人物列表: ${JSON.stringify(unmatchedPersonItems)}`,
          `待聚类场景列表: ${JSON.stringify(unmatchedSceneItems)}`,
          '严格只输出 JSON：{"characterGroups":[{"name":"主角A（或具体称呼）","keys":["s1_p0","s3_p0"]}],"sceneGroups":[{"name":"办公室","keys":["s1","s2"]}]}',
        ].join('\n')
        const clustered = await callVisionJson<any>(clusterPrompt, [], settings.visionConfigId)
        const CATCH_ALL_RE = /^(?:其他|配角组|路人组|群演|其他人物|其他配角|背景人物|未识别)/
        if (Array.isArray(clustered?.characterGroups)) {
          for (const g of clustered.characterGroups) {
            const gName = String(g?.name || '').trim()
            if (!gName || !Array.isArray(g?.keys)) continue
            if (CATCH_ALL_RE.test(gName)) continue
            for (const k of g.keys) charGroupMap.set(String(k), gName)
          }
        }
        if (Array.isArray(clustered?.sceneGroups)) {
          for (const g of clustered.sceneGroups) {
            const gName = String(g?.name || '').trim()
            if (!gName || !Array.isArray(g?.keys)) continue
            for (const k of g.keys) sceneGroupMap.set(String(k), gName)
          }
        }
      } catch {
        // 文本聚类失败时无缝回退到名称归一化聚类
      }
    }

    if (ctl.isCancelled()) return

    const ts = now()
    const segSceneMap = new Map<number, number>()
    const segBindingsMap = new Map<number, ReplaceSegmentBinding[]>()
    const existingSceneByKey = new Map(existingScenes.map(s => [normalizeKey(s.name), s]))
    const existingCharByKey = new Map(existingChars.map(c => [normalizeKey(c.name), c]))

    // 1. 场景归并（直绑 matchedSceneId + 未命中按名称聚类 Upsert）
    const newSceneClusters: Array<{
      name: string
      originalDescription: string
      thumbPath: string | null
      segmentIds: number[]
    }> = []

    for (const det of detections) {
      if (det.scene.matchedSceneId && existingSceneById.has(det.scene.matchedSceneId)) {
        segSceneMap.set(det.segmentId, det.scene.matchedSceneId)
        continue
      }
      const mappedSceneName = sceneGroupMap.get(`s${det.segmentIdx}`) || det.scene.label
      const matchedByName = existingSceneByKey.get(normalizeKey(mappedSceneName))
      if (matchedByName) {
        segSceneMap.set(det.segmentId, matchedByName.id)
        continue
      }
      let sc = newSceneClusters.find(c => normalizeKey(c.name) === normalizeKey(mappedSceneName))
      if (!sc) {
        sc = {
          name: mappedSceneName,
          originalDescription: det.scene.description,
          thumbPath: det.keyframePath,
          segmentIds: [],
        }
        newSceneClusters.push(sc)
      }
      sc.segmentIds.push(det.segmentId)
    }

    for (const sc of newSceneClusters) {
      const inserted = db.insert(schema.replaceScenes).values({
        projectId,
        name: sc.name,
        thumbPath: sc.thumbPath,
        originalDescription: sc.originalDescription,
        replaceEnabled: true,
        createdAt: ts,
        updatedAt: ts,
      }).returning().get()
      existingSceneByKey.set(normalizeKey(sc.name), inserted)
      for (const sid of sc.segmentIds) segSceneMap.set(sid, inserted.id)
    }

    // 2. 人物归并（直绑 matchedCharacterId + 未命中按名称聚类 Upsert）
    const appearancesByCharId = new Map<number, ReplaceCharacterAppearance[]>()
    const dirtyCharIds = new Set<number>()
    for (const ec of existingChars) {
      let parsedApps: ReplaceCharacterAppearance[] = []
      try {
        const raw = JSON.parse(ec.appearancesJson || '[]')
        if (Array.isArray(raw)) parsedApps = raw
      } catch {}
      const filtered = parsedApps.filter(a => !targetSegIdSet.has(Number(a?.segmentId)))
      if (filtered.length !== parsedApps.length) dirtyCharIds.add(ec.id)
      appearancesByCharId.set(ec.id, filtered)
    }

    const pushCharacterBinding = (charId: number, app: ReplaceCharacterAppearance) => {
      const list = segBindingsMap.get(app.segmentId) || []
      const sameSlot = list.some(
        b => b.characterId === charId && Math.abs((b.anchorTimeSec ?? 0) - (app.anchorTimeSec ?? 0)) < 0.8,
      )
      if (!sameSlot) {
        list.push({
          characterId: charId,
          orientation: app.orientation,
          originalAppearance: app.originalAppearance,
          screenPosition: app.screenPosition,
          bbox: app.bbox,
          anchorTimeSec: app.anchorTimeSec,
        })
        segBindingsMap.set(app.segmentId, list)
      }
    }

    const reusedCharIds = new Set<number>()
    const newCharClusters: Array<{
      name: string
      originalAppearance: string
      defaultOrientation: Orientation8
      firstClipPath: string | null
      firstDurationSec: number
      firstAnchorTimeSec: number
      firstKeyframePath: string | null
      firstBbox?: [number, number, number, number]
      appearances: ReplaceCharacterAppearance[]
    }> = []

    for (const det of detections) {
      det.people.forEach((p, idx) => {
        const appRecord: ReplaceCharacterAppearance = {
          episodeId: activeEpisode?.id,
          episodeNo: activeEpisode?.episodeNo,
          segmentId: det.segmentId,
          segmentIdx: det.segmentIdx,
          orientation: p.orientation,
          screenPosition: p.screenPosition,
          originalAppearance: p.originalAppearance,
          bbox: p.bbox,
          anchorTimeSec: p.anchorTimeSec,
        }

        // A. 视觉直接命中已有角色 ID
        if (p.matchedCharacterId && existingCharById.has(p.matchedCharacterId)) {
          const cid = p.matchedCharacterId
          reusedCharIds.add(cid)
          const mergedApps = [...(appearancesByCharId.get(cid) || []), appRecord]
          appearancesByCharId.set(cid, mergedApps)
          dirtyCharIds.add(cid)
          pushCharacterBinding(cid, appRecord)
          return
        }

        // B. 聚类或名称归一化命中已有角色
        const mappedName = charGroupMap.get(`s${det.segmentIdx}_p${idx}`) || p.label
        const matchedByName = existingCharByKey.get(normalizeKey(mappedName))
        if (matchedByName) {
          const cid = matchedByName.id
          reusedCharIds.add(cid)
          const mergedApps = [...(appearancesByCharId.get(cid) || []), appRecord]
          appearancesByCharId.set(cid, mergedApps)
          dirtyCharIds.add(cid)
          pushCharacterBinding(cid, appRecord)
          return
        }

        // C. 新角色聚簇
        let ch = newCharClusters.find(c => normalizeKey(c.name) === normalizeKey(mappedName))
        if (!ch) {
          ch = {
            name: mappedName,
            originalAppearance: p.originalAppearance,
            defaultOrientation: p.orientation,
            firstClipPath: det.clipPath,
            firstDurationSec: det.durationSec,
            firstAnchorTimeSec: p.anchorTimeSec,
            firstKeyframePath: det.keyframePath,
            firstBbox: p.bbox,
            appearances: [],
          }
          newCharClusters.push(ch)
        }
        ch.appearances.push(appRecord)
      })
    }

    const cropClusterThumb = async (
      ch: (typeof newCharClusters)[number],
      prefix: string,
    ): Promise<string | null> => {
      let thumbRel: string | null = ch.firstKeyframePath
      const thumbAbs = path.join(thumbsDir, `${prefix}_${uuid().slice(0, 8)}.jpg`)
      if (ch.firstClipPath && ch.firstAnchorTimeSec > 0.2 && fs.existsSync(toAbsPath(ch.firstClipPath))) {
        try {
          await cropCharacterThumbFromVideoAtTime(
            toAbsPath(ch.firstClipPath),
            ch.firstAnchorTimeSec,
            ch.firstDurationSec,
            ch.firstBbox,
            thumbAbs,
          )
          thumbRel = toRelPath(thumbAbs)
        } catch {
          thumbRel = ch.firstKeyframePath
        }
      } else if (ch.firstKeyframePath && fs.existsSync(toAbsPath(ch.firstKeyframePath))) {
        try {
          await cropCharacterThumb(toAbsPath(ch.firstKeyframePath), ch.firstBbox, thumbAbs)
          thumbRel = toRelPath(thumbAbs)
        } catch {
          thumbRel = ch.firstKeyframePath
        }
      }
      return thumbRel
    }

    for (let i = 0; i < newCharClusters.length; i++) {
      const ch = newCharClusters[i]
      const thumbRel = await cropClusterThumb(ch, `char_${i + 1}`)
      const inserted = db.insert(schema.replaceCharacters).values({
        projectId,
        name: ch.name,
        thumbPath: thumbRel,
        originalAppearance: ch.originalAppearance,
        defaultOrientation: ch.defaultOrientation,
        appearancesJson: JSON.stringify(ch.appearances),
        replaceEnabled: true,
        createdAt: ts,
        updatedAt: ts,
      }).returning().get()
      for (const app of ch.appearances) {
        pushCharacterBinding(inserted.id, app)
      }
    }

    for (const cid of dirtyCharIds) {
      await db.update(schema.replaceCharacters)
        .set({
          appearancesJson: JSON.stringify(appearancesByCharId.get(cid) || []),
          updatedAt: ts,
        })
        .where(eq(schema.replaceCharacters.id, cid))
    }

    // 2.5 道具/商品归并（直绑 matchedItemId + 名称归一化 Upsert，新发现道具默认 replaceEnabled=false，电商一键开启即替换）
    const existingItemByKey = new Map(existingItems.map(it => [normalizeKey(it.name), it]))
    const segItemBindingsMap = new Map<number, ReplaceSegmentItemBinding[]>()
    const itemAppearancesById = new Map<number, ReplaceCharacterAppearance[]>()
    const dirtyItemIds = new Set<number>()
    for (const ei of existingItems) {
      let parsedApps: ReplaceCharacterAppearance[] = []
      try {
        const raw = JSON.parse(ei.appearancesJson || '[]')
        if (Array.isArray(raw)) parsedApps = raw
      } catch {}
      const filtered = parsedApps.filter(a => !targetSegIdSet.has(Number(a?.segmentId)))
      if (filtered.length !== parsedApps.length) dirtyItemIds.add(ei.id)
      itemAppearancesById.set(ei.id, filtered)
    }

    // 保留本段已手动配置的 disabled 覆盖或手动框选道具
    for (const seg of segments) {
      if (!seg.itemBindingsJson) continue
      try {
        const prev = JSON.parse(seg.itemBindingsJson)
        if (Array.isArray(prev)) {
          const disabledOnes = prev.filter((b: any) => b && b.disabled && Number.isInteger(Number(b.itemId)))
          if (disabledOnes.length) segItemBindingsMap.set(seg.id, disabledOnes)
        }
      } catch {}
    }

    const pushItemBinding = (itemId: number, det: RawSegmentDetection, rawItem: RawDetectedItem) => {
      const list = segItemBindingsMap.get(det.segmentId) || []
      const exists = list.some(b => b.itemId === itemId)
      if (!exists) {
        list.push({
          itemId,
          originalDescription: rawItem.originalDescription || undefined,
          screenPosition: rawItem.screenPosition,
          bbox: rawItem.bbox,
          anchorTimeSec: rawItem.anchorTimeSec,
          subShotIndex: rawItem.subShotIndex,
        })
        segItemBindingsMap.set(det.segmentId, list)
      }
    }

    const allCharsNow = await db.select().from(schema.replaceCharacters)
      .where(eq(schema.replaceCharacters.projectId, projectId))
    const charByKeyNow = new Map(allCharsNow.map(c => [normalizeKey(c.name), c]))

    for (const det of detections) {
      for (let idx = 0; idx < det.items.length; idx++) {
        const rawIt = det.items[idx]
        const appRecord: ReplaceCharacterAppearance = {
          episodeId: activeEpisode?.id,
          episodeNo: activeEpisode?.episodeNo,
          segmentId: det.segmentId,
          segmentIdx: det.segmentIdx,
          orientation: 'front',
          screenPosition: rawIt.screenPosition,
          originalAppearance: rawIt.originalDescription,
          bbox: rawIt.bbox,
          anchorTimeSec: rawIt.anchorTimeSec,
        }

        let itemId: number | null = rawIt.matchedItemId && existingItemById.has(rawIt.matchedItemId)
          ? rawIt.matchedItemId
          : null
        if (!itemId) {
          const matchedByName = existingItemByKey.get(normalizeKey(rawIt.label))
          if (matchedByName) itemId = matchedByName.id
        }

        if (itemId) {
          const mergedApps = [...(itemAppearancesById.get(itemId) || []), appRecord]
          itemAppearancesById.set(itemId, mergedApps)
          dirtyItemIds.add(itemId)
          pushItemBinding(itemId, det, rawIt)
        } else {
          let thumbRel: string | null = det.keyframePath
          const thumbAbs = path.join(thumbsDir, `item_${det.segmentIdx}_${idx}_${uuid().slice(0, 6)}.jpg`)
          if (det.clipPath && rawIt.anchorTimeSec > 0.2 && fs.existsSync(toAbsPath(det.clipPath))) {
            try {
              await cropCharacterThumbFromVideoAtTime(toAbsPath(det.clipPath), rawIt.anchorTimeSec, det.durationSec, rawIt.bbox, thumbAbs)
              thumbRel = toRelPath(thumbAbs)
            } catch {}
          } else if (det.keyframePath && fs.existsSync(toAbsPath(det.keyframePath))) {
            try {
              await cropCharacterThumb(toAbsPath(det.keyframePath), rawIt.bbox, thumbAbs)
              thumbRel = toRelPath(thumbAbs)
            } catch {}
          }
          const holderChar = rawIt.holderLabel ? charByKeyNow.get(normalizeKey(rawIt.holderLabel)) : null
          const inserted = db.insert(schema.replaceItems).values({
            projectId,
            itemType: rawIt.itemType,
            name: rawIt.label,
            thumbPath: thumbRel,
            originalDescription: rawIt.originalDescription,
            boundCharacterId: holderChar?.id ?? null,
            appearancesJson: JSON.stringify([appRecord]),
            replaceEnabled: false,
            createdAt: ts,
            updatedAt: ts,
          }).returning().get()
          existingItemByKey.set(normalizeKey(rawIt.label), inserted)
          existingItemById.set(inserted.id, inserted)
          itemAppearancesById.set(inserted.id, [appRecord])
          pushItemBinding(inserted.id, det, rawIt)
        }
      }
    }

    for (const iid of dirtyItemIds) {
      await db.update(schema.replaceItems)
        .set({ appearancesJson: JSON.stringify(itemAppearancesById.get(iid) || []), updatedAt: ts })
        .where(eq(schema.replaceItems.id, iid))
    }

    // 3. 仅更新本次勾选识别的分段
    for (const seg of segments) {
      await db.update(schema.replaceSegments).set({
        sceneId: segSceneMap.get(seg.id) ?? seg.sceneId ?? null,
        bindingsJson: JSON.stringify(segBindingsMap.get(seg.id) || []),
        itemBindingsJson: JSON.stringify(segItemBindingsMap.get(seg.id) || []),
        updatedAt: now(),
      }).where(eq(schema.replaceSegments.id, seg.id))
    }

    // 4. 清理完全无定妆配置且在全剧任何集都已无任何绑定的孤儿草稿角色
    const refreshedSegs = await db.select({ bindingsJson: schema.replaceSegments.bindingsJson })
      .from(schema.replaceSegments)
      .where(eq(schema.replaceSegments.projectId, projectId))
    const activeBoundCharIds = new Set<number>()
    for (const s of refreshedSegs) {
      if (!s.bindingsJson) continue
      try {
        const arr = JSON.parse(s.bindingsJson)
        if (Array.isArray(arr)) {
          for (const b of arr) {
            if (b && Number.isInteger(Number(b.characterId))) activeBoundCharIds.add(Number(b.characterId))
          }
        }
      } catch {}
    }
    const allCharsAfter = await db.select().from(schema.replaceCharacters)
      .where(eq(schema.replaceCharacters.projectId, projectId))
    for (const c of allCharsAfter) {
      const hasConfig = Boolean(c.targetImagePath || c.targetDescription || c.targetTaskId)
      if (!hasConfig && !activeBoundCharIds.has(c.id)) {
        await db.delete(schema.replaceCharacters).where(eq(schema.replaceCharacters.id, c.id))
      }
    }

    const finalChars = await db.select({ id: schema.replaceCharacters.id }).from(schema.replaceCharacters)
      .where(eq(schema.replaceCharacters.projectId, projectId))
    const finalScenes = await db.select({ id: schema.replaceScenes.id }).from(schema.replaceScenes)
      .where(eq(schema.replaceScenes.projectId, projectId))

    // 5. 自动串联多模态音画 7 维导演拉片分析（产出每段 director_plan_json、题材影调与场景宽景帧）
    if (activeEpisode && !ctl.isCancelled()) {
      await setProjectJobIfActive(projectId, ctl.token, {
        type: 'detect',
        status: 'running',
        progress: 86,
        episodeId: activeEpisode.id,
        message: '正在执行多模态音画 7 维导演拉片（景别/走位/口型/换装需求）…',
        updatedAt: now(),
      })
      try {
        await runEpisodeDirectorBreakdown(
          projectId,
          activeEpisode.id,
          segments.map(s => s.id),
          async (pct, msg) => {
            await setProjectJobIfActive(projectId, ctl.token, {
              type: 'detect',
              status: 'running',
              progress: pct,
              episodeId: activeEpisode!.id,
              message: msg,
              updatedAt: now(),
            })
          },
          () => ctl.isCancelled(),
        )
      } catch (dirErr: any) {
        console.warn('[ReplaceDetect] director breakdown fallback:', dirErr?.message || dirErr)
      }
    }

    if (ctl.isCancelled()) return

    const reuseSummary = reusedCharIds.size > 0
      ? `自动复用 ${reusedCharIds.size} 位已有角色，新增 ${newCharClusters.length} 位角色`
      : `发现 ${finalChars.length} 位角色、${finalScenes.length} 个场景`

    await setProjectJobIfActive(projectId, ctl.token, {
      type: 'detect',
      status: 'completed',
      progress: 100,
      episodeId: activeEpisode?.id,
      message: `${epLabel}所选 ${segments.length} 段多模态音画拉片完成：${reuseSummary}（全剧共 ${finalChars.length} 人）`,
      updatedAt: now(),
    })
  } catch (err: any) {
    await setProjectJobIfActive(projectId, ctl.token, {
      type: 'detect',
      status: 'failed',
      progress: 0,
      episodeId: activeEpisode?.id,
      message: '人物与场景识别失败',
      error: err?.message || String(err),
      updatedAt: now(),
    })
    throw err
  }
}

/**
 * 构造「演员头像对照表」（最多 12 位角色，每格左上角打纯 ASCII 编号 #1..#N 避免字体缺失问题）
 */
async function buildCastReferenceSheetBase64(
  characters: Array<{ id: number; name: string; thumbPath: string | null }>,
): Promise<{ sheetB64: string; legend: Array<{ slot: string; id: number; name: string }> } | null> {
  const withThumb = characters
    .filter(c => Boolean(c.thumbPath && fs.existsSync(toAbsPath(c.thumbPath))))
    .slice(0, 12)
  if (!withThumb.length) return null

  const cols = Math.min(4, withThumb.length)
  const rows = Math.ceil(withThumb.length / cols)
  const tileSize = 180
  const composites: sharp.OverlayOptions[] = []
  const legend: Array<{ slot: string; id: number; name: string }> = []

  for (let i = 0; i < withThumb.length; i++) {
    const ch = withThumb[i]
    const slot = `#${i + 1}`
    legend.push({ slot, id: ch.id, name: ch.name })
    const col = i % cols
    const row = Math.floor(i / cols)
    const imgBuf = await sharp(toAbsPath(ch.thumbPath!))
      .resize(tileSize, tileSize, { fit: 'cover' })
      .jpeg({ quality: 82 })
      .toBuffer()
    const badgeSvg = Buffer.from(
      `<svg width="${tileSize}" height="30" xmlns="http://www.w3.org/2000/svg">` +
      `<rect x="0" y="0" width="52" height="26" rx="4" fill="rgba(0,0,0,0.78)"/>` +
      `<text x="10" y="19" font-family="Arial,sans-serif" font-size="16" font-weight="bold" fill="#ffffff">${slot}</text>` +
      `</svg>`,
    )
    const tileWithBadge = await sharp(imgBuf)
      .composite([{ input: badgeSvg, left: 4, top: 4 }])
      .jpeg({ quality: 82 })
      .toBuffer()

    composites.push({ input: tileWithBadge, left: col * tileSize, top: row * tileSize })
  }

  const sheetBuf = await sharp({
    create: {
      width: cols * tileSize,
      height: rows * tileSize,
      channels: 3,
      background: { r: 20, g: 20, b: 24 },
    },
  })
    .composite(composites)
    .jpeg({ quality: 82 })
    .toBuffer()

  return { sheetB64: sheetBuf.toString('base64'), legend }
}

/**
 * 带演员头像对照表 + 前后邻镜上下文的单段重识别（不破坏已有角色清单与目标定妆图）
 */
export async function redetectSegmentWithCast(segmentId: number): Promise<{
  matchedCount: number
  createdCount: number
}> {
  const [segment] = await db.select().from(schema.replaceSegments).where(eq(schema.replaceSegments.id, segmentId))
  if (!segment) throw new Error('分段不存在')
  const [project] = await db.select().from(schema.replaceProjects).where(eq(schema.replaceProjects.id, segment.projectId))
  if (!project) throw new Error('替换项目不存在')
  const settings = parseReplaceSettings(project.settingsJson)

  const clipAbs = segment.clipPath ? toAbsPath(segment.clipPath) : null
  const kfAbs = segment.keyframePath && fs.existsSync(toAbsPath(segment.keyframePath)) ? toAbsPath(segment.keyframePath) : null
  if (!clipAbs || !fs.existsSync(clipAbs)) throw new Error('该分段视频文件不存在')

  const allCharsRaw = await db.select().from(schema.replaceCharacters)
    .where(eq(schema.replaceCharacters.projectId, project.id))
    .orderBy(schema.replaceCharacters.id)
  const allChars = prioritizeCharactersForCastSheet(allCharsRaw)
  const charById = new Map(allChars.map(c => [c.id, c]))

  const segEpisode = segment.episodeId
    ? (await db.select().from(schema.replaceEpisodes).where(eq(schema.replaceEpisodes.id, segment.episodeId)))[0]
    : null

  const allSegs = await db.select().from(schema.replaceSegments)
    .where(eq(schema.replaceSegments.projectId, project.id))
    .orderBy(schema.replaceSegments.idx)
  const sameEpSegs = segment.episodeId ? allSegs.filter(s => s.episodeId === segment.episodeId) : allSegs
  const segPos = sameEpSegs.findIndex(s => s.id === segment.id)
  const neighborLines: string[] = []
  for (const offset of [-1, 1]) {
    const nb = sameEpSegs[segPos + offset]
    if (!nb?.bindingsJson) continue
    try {
      const nbBindings = JSON.parse(nb.bindingsJson) as ReplaceSegmentBinding[]
      const names = nbBindings
        .map(b => {
          const ch = charById.get(b.characterId)
          return ch ? `id=${ch.id} ${ch.name}` : null
        })
        .filter(Boolean)
      if (names.length) {
        neighborLines.push(`${offset < 0 ? '前一段' : '后一段'} #${nb.idx} 出场人物：${names.join('、')}`)
      }
    } catch {}
  }

  const segDur = Math.max(0.5, segment.endSec - segment.startSec)
  const segSubShots = parseSubShotsSafe(segment.subShotsJson)
  const frames = await extractTimestampedFramesForVision(clipAbs, segDur, segSubShots)
  if (!frames.length) throw new Error('无法抽取该分段关键帧')

  const imagesB64: string[] = frames.map(f => f.base64)
  const castSheet = await buildCastReferenceSheetBase64(allChars)
  if (castSheet) imagesB64.push(castSheet.sheetB64)

  const frameLegend = frames.map(f => `图${f.frameIndex}(${f.subShotLabel || `t=${f.timeSec.toFixed(1)}s`})`).join('、')
  const castDesc = allChars.map(c => {
    const slot = castSheet?.legend.find(l => l.id === c.id)?.slot
    return {
      id: c.id,
      ...(slot ? { sheetSlot: slot } : {}),
      name: c.name,
      originalAppearance: c.originalAppearance || '',
    }
  })

  const prompt = [
    `前 ${frames.length} 张图是分段 #${segment.idx}（总长 ${segDur.toFixed(1)}s）按子镜头/时间抽取的独立单帧：${frameLegend}${castSheet ? `；最后一张（图${frames.length + 1}）是本项目已有演员的头像对照表（每格左上角标有 #1/#2... 编号）` : ''}。`,
    `已有演员清单：${JSON.stringify(castDesc)}`,
    ...(neighborLines.length ? [`相邻镜头上下文（过肩/反打镜头优先参考同场对话人）：${neighborLines.join('；')}`] : []),
    '任务：请仔细找出每张画面中所有前景和中景人物（务必包含过肩前景侧脸、半身或背影人物），并直接与已有演员清单逐一比对对号入座。',
    '规则：',
    '- 只要脸型、发型轮廓、衣着或相邻镜对话关系与已有演员吻合，就填写 matchedCharacterId（已有演员的 id）；',
    '- 仅当确实是已有演员清单里完全不存在的新人物时，才将 matchedCharacterId 设为 null 并给出具体 newCharacterName（禁止叫“其他/配角组”）；',
    segSubShots.length > 1
      ? `- 本段含 ${segSubShots.length} 个子镜头，若同一角色在不同子镜头（不同图）均有出镜，可为其在各自子镜头分别输出一条并标注对应 frameIndex（1..${frames.length}）。`
      : `- 请为每个人填写他/她最清晰出现的 frameIndex（1 到 ${frames.length}）以及在该张单帧中的归一化 bbox [x, y, w, h]（0~1）。`,
    '严格只输出 JSON：',
    '{"people":[{"matchedCharacterId":22,"newCharacterName":null,"frameIndex":1,"originalAppearance":"15-30字特征","screenPosition":"左侧|左中|居中|右中|右侧","bbox":[x,y,w,h]}]}',
  ].join('\n')

  const parsed = await callVisionJson<any>(prompt, imagesB64, settings.visionConfigId)
  const rawPeople = Array.isArray(parsed?.people) ? parsed.people.slice(0, 14) : []

  const thumbsDir = path.join(STORAGE_ROOT, 'replace', String(project.id), 'thumbs')
  await fsp.mkdir(thumbsDir, { recursive: true })

  const nextBindings: ReplaceSegmentBinding[] = []
  let matchedCount = 0
  let createdCount = 0
  const ts = now()

  for (let i = 0; i < rawPeople.length; i++) {
    const p = rawPeople[i]
    if (!p) continue
    const fIdx = Math.min(frames.length, Math.max(1, Math.round(Number(p.frameIndex) || 1)))
    const frameMeta = frames[fIdx - 1] ?? frames[0]
    const anchorTimeSec = frameMeta.timeSec
    const subShotIndex = frameMeta.subShotIndex
    const bbox = normalizeBbox(p.bbox)
    const orientation = normalizeOrientation8(p.orientation)
    const screenPosition = String(p.screenPosition || '居中').trim().slice(0, 12)
    const originalAppearance = String(p.originalAppearance || p.newCharacterName || '').trim().slice(0, 80)

    let charId = Number.isInteger(Number(p.matchedCharacterId)) && charById.has(Number(p.matchedCharacterId))
      ? Number(p.matchedCharacterId)
      : null

    if (!charId) {
      const newName = String(p.newCharacterName || `人物 ${allChars.length + createdCount + 1}`).trim().slice(0, 32)
      let thumbRel: string | null = segment.keyframePath
      const thumbAbs = path.join(thumbsDir, `char_redetect_${segment.id}_${i}_${uuid().slice(0, 6)}.jpg`)
      try {
        await cropCharacterThumbFromVideoAtTime(clipAbs, anchorTimeSec, segDur, bbox, thumbAbs)
        thumbRel = toRelPath(thumbAbs)
      } catch {
        if (kfAbs) {
          try {
            await cropCharacterThumb(kfAbs, bbox, thumbAbs)
            thumbRel = toRelPath(thumbAbs)
          } catch {}
        }
      }
      const inserted = db.insert(schema.replaceCharacters).values({
        projectId: project.id,
        name: newName,
        thumbPath: thumbRel,
        originalAppearance,
        defaultOrientation: orientation,
        appearancesJson: JSON.stringify([{
          episodeId: segEpisode?.id ?? segment.episodeId ?? undefined,
          episodeNo: segEpisode?.episodeNo ?? undefined,
          segmentId: segment.id,
          segmentIdx: segment.idx,
          orientation,
          screenPosition,
          originalAppearance,
          bbox,
          anchorTimeSec,
        }]),
        replaceEnabled: true,
        createdAt: ts,
        updatedAt: ts,
      }).returning().get()
      charId = inserted.id
      charById.set(inserted.id, inserted)
      createdCount += 1
    } else {
      matchedCount += 1
    }

    const dupInSameSubShot = nextBindings.some(
      b => b.characterId === charId && (segSubShots.length > 1 ? b.subShotIndex === subShotIndex : true),
    )
    if (!dupInSameSubShot) {
      nextBindings.push({
        characterId: charId,
        orientation,
        originalAppearance,
        screenPosition,
        bbox,
        anchorTimeSec,
        subShotIndex,
      })
    }
  }

  await db.update(schema.replaceSegments)
    .set({ bindingsJson: JSON.stringify(nextBindings), updatedAt: ts })
    .where(eq(schema.replaceSegments.id, segment.id))

  return { matchedCount, createdCount }
}

/**
 * 阶段 ④ 分镜复刻 AI 视觉质检：
 * 使用 6 格原片 vs 翻拍版并排对照图（4%/20%/40%/60%/80%/96%），严格验收身份、服装、构图切镜与本土化净化，
 * 显式豁免「原片中文字幕/竖排花字/2D中文系统浮窗已彻底消失」（彻底消除误判）！
 */
export async function runVideoTakeVisionQa(takeId: number): Promise<ReplaceQaReport> {
  const [take] = await db.select().from(schema.replaceTakes).where(eq(schema.replaceTakes.id, takeId))
  if (!take || take.kind !== 'video') throw new Error('视频版本不存在')
  const videoRel = take.normalizedPath || take.rawPath
  if (!videoRel || !fs.existsSync(toAbsPath(videoRel))) {
    throw new Error('替换视频文件尚未落盘，无法执行质检')
  }

  const [segment] = await db.select().from(schema.replaceSegments).where(eq(schema.replaceSegments.id, take.segmentId))
  if (!segment || !segment.clipPath || !fs.existsSync(toAbsPath(segment.clipPath))) {
    throw new Error('原片分段文件不存在')
  }
  const [project] = await db.select().from(schema.replaceProjects).where(eq(schema.replaceProjects.id, take.projectId))
  const settings = parseReplaceSettings(project?.settingsJson)

  const tempDir = path.join(STORAGE_ROOT, 'temp')
  await fsp.mkdir(tempDir, { recursive: true })
  const compareSheet = path.join(tempDir, `qa6_cmp_${takeId}_${uuid()}.jpg`)

  try {
    const dur = Math.max(1, segment.endSec - segment.startSec)
    await buildSideBySide6FrameCompare(
      toAbsPath(segment.clipPath),
      toAbsPath(videoRel),
      dur,
      take.actualDurationSec || dur,
      compareSheet,
    )

    const cmpB64 = (await fsp.readFile(compareSheet)).toString('base64')

    const qaPrompt = [
      '你是 AI 短剧出海分镜复刻质检专家。图片包含 6 组按时间轴（4%/20%/40%/60%/80%/96%）并排对比的画面：每组左侧(ORIG)是原片参考，右侧(NEW)是 HappyWan 全模态参考分镜复刻生成的海外版视频帧。',
      `本次分镜提示词摘要：${(take.prompt || '').slice(0, 700)}`,
      '【重要正向豁免规则（严禁误杀）】',
      '- 原片(ORIG)中的底部中文字幕、竖排花字、人物名牌、2D 中文系统扫描浮窗/全息面板在翻拍版(NEW)中必须彻底消失；这些中文与 2D 浮窗在 NEW 中完全不存在属于【完全正确/加分项】，严禁把“缺少原片字幕或2D系统浮窗”判为信息缺失或问题！',
      '- 若原片(ORIG)是淡化/双人叠化转场，NEW 自然呈现类似转场不算重影穿帮。',
      '请从 3 个维度（1-10分）严格验收：',
      '1. identityScore：目标演员五官/发型/服装在 6 组画面中是否高度一致、无串脸、无退回东亚原演员面孔、无设定板白底边框入画；',
      '2. motionFidelityScore：景别、构图、人物站位、切镜节奏与动作表演是否忠实复刻 ORIG 叙事（非空镜偷懒顶替人物）；',
      '3. lightingBlendScore：本地化场景一致性、真实电影光影质感、画面无中文文字/水印/畸形肢体或严重重影穿帮。',
      '严格只输出一行 JSON：{"score":1-10,"usable":true或false,"identityScore":1-10,"motionFidelityScore":1-10,"lightingBlendScore":1-10,"issues":["问题1","问题2"],"summary":"30字以内中文总评"}',
    ].join('\n')

    const parsed = await callVisionJson<any>(qaPrompt, [cmpB64], settings.visionConfigId)
    const clamp10 = (v: any) => Math.min(10, Math.max(1, Math.round(Number(v) || 7)))
    const report: ReplaceQaReport = {
      score: clamp10(parsed.score),
      usable: parsed.usable !== false,
      identityScore: clamp10(parsed.identityScore ?? parsed.score),
      motionFidelityScore: clamp10(parsed.motionFidelityScore ?? parsed.score),
      lightingBlendScore: clamp10(parsed.lightingBlendScore ?? parsed.score),
      issues: Array.isArray(parsed.issues) ? parsed.issues.map((s: any) => String(s).trim()).filter(Boolean).slice(0, 6) : [],
      summary: String(parsed.summary || '').trim().slice(0, 120),
      checkedAt: now(),
    }

    await db.update(schema.replaceTakes)
      .set({ qaJson: JSON.stringify(report), updatedAt: now() })
      .where(eq(schema.replaceTakes.id, takeId))

    return report
  } finally {
    await fsp.rm(compareSheet, { force: true }).catch(() => {})
  }
}
