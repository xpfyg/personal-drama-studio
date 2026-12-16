/**
 * 原片硬字幕 AI 视觉抽帧预检服务
 *
 * 原则：先抽帧让多模态视觉模型判断原片是否存在烧录进画面的对白硬字幕，绝不无脑开启遮罩：
 * - 无硬字幕：自动保持 mode = 'off'（detectStatus = 'clean'），导出 100% 原画无损
 * - 有硬字幕：自动定位硬字幕外接百分比矩形框并默认开启路线 A `mode = 'smart_stroke'`（笔画级时空无痕擦除，可按需切换路线 B AI 小模型或极速 delogo / 毛玻璃底条），
 *             同时计算新译文字幕的推荐底部边距以精准覆盖擦除区域
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { eq } from 'drizzle-orm'
import { v4 as uuid } from 'uuid'
import { db, schema } from '../../db/index.js'
import { DATA_ROOT, STORAGE_ROOT } from '../../utils/paths.js'
import { now } from '../../utils/response.js'
import { detectVocalSpeechBursts, runFfmpegArgs, type VocalSpeechBurst } from './ffmpeg-ops.js'
import {
  normalizeSubtitleEraseBox,
  parseReplaceSettings,
  type ReplaceDubCue,
  type ReplaceSubtitleEraseBox,
  type ReplaceSubtitleEraseConfig,
} from './types.js'
import { callVisionJson } from './vision.js'

function toAbsPath(rel: string): string {
  if (path.isAbsolute(rel)) return rel
  return path.join(DATA_ROOT, rel.replace(/^\/+/, ''))
}

function round1(n: number): number {
  return Math.round(n * 10) / 10
}

/**
 * 计算对齐到擦除区域正上方的推荐 ASS 字幕底部边距百分比
 */
export function computeRecommendedMarginVPct(box: ReplaceSubtitleEraseBox): number {
  const bottomEdgeFromBottom = 100 - (box.yPct + box.hPct)
  const centerLift = Math.max(0, (box.hPct - 6) * 0.3)
  return round1(Math.min(32, Math.max(4, bottomEdgeFromBottom + centerLift)))
}

/**
 * 严格基于 260Hz–3400Hz 音频人声波段说话峰值（及已有对白时间轴）选取抽帧时间点，彻底杜绝盲目均匀乱抽帧
 */
export async function pickSubtitleSampleTimestamps(opts: {
  absVideoPath: string
  durationSec: number
  cues?: Array<{ startSec: number; endSec: number; sourceText?: string; targetText?: string }>
  maxSamples?: number
}): Promise<{ timestamps: number[]; vocalBurstCount: number }> {
  const dur = Math.max(0.5, Number(opts.durationSec) || 1)
  const maxSamples = Math.min(8, Math.max(3, opts.maxSamples || 6))
  const bursts: VocalSpeechBurst[] = await detectVocalSpeechBursts(opts.absVideoPath)

  // 1. 若已有译制对白时间轴，取每条有效对白内部的人声波段峰值时刻（无波段重合时取对白中点）
  const validCues = (opts.cues || [])
    .filter(c => Number.isFinite(c.startSec) && Number.isFinite(c.endSec) && c.endSec - c.startSec >= 0.4)
    .sort((a, b) => a.startSec - b.startSec)

  if (validCues.length >= 2) {
    const picked: number[] = []
    const count = Math.min(maxSamples, validCues.length)
    const step = validCues.length / count
    for (let i = 0; i < count; i++) {
      const c = validCues[Math.min(validCues.length - 1, Math.floor(i * step + step * 0.35))]
      const innerBurst = bursts
        .filter(b => b.peakSec >= c.startSec && b.peakSec <= c.endSec)
        .sort((a, b) => b.score - a.score)[0]
      const target = innerBurst ? innerBurst.peakSec : (c.startSec + c.endSec) / 2
      picked.push(Number(Math.min(dur - 0.08, Math.max(0.08, target)).toFixed(2)))
    }
    return {
      timestamps: Array.from(new Set(picked)).sort((a, b) => a - b),
      vocalBurstCount: bursts.length,
    }
  }

  // 2. 纯人声频段波形识别：按说话区间时间跨度分桶，每桶取人声突显度最高的那句台词的峰值时刻
  if (!bursts.length) {
    return { timestamps: [], vocalBurstCount: 0 }
  }

  const chosen: VocalSpeechBurst[] = []
  const used = new Set<number>()

  if (bursts.length <= maxSamples) {
    chosen.push(...bursts)
  } else {
    const spanStart = bursts[0].startSec
    const spanEnd = bursts[bursts.length - 1].endSec
    const span = Math.max(1, spanEnd - spanStart)
    const bucketWidth = span / maxSamples

    for (let bIdx = 0; bIdx < maxSamples; bIdx++) {
      const lo = spanStart + bIdx * bucketWidth
      const hi = bIdx === maxSamples - 1 ? spanEnd + 0.01 : spanStart + (bIdx + 1) * bucketWidth
      let bestIdx = -1
      let bestScore = -Infinity
      for (let i = 0; i < bursts.length; i++) {
        if (used.has(i)) continue
        const m = bursts[i].peakSec
        if (m >= lo && m < hi && bursts[i].score > bestScore) {
          bestScore = bursts[i].score
          bestIdx = i
        }
      }
      if (bestIdx >= 0) {
        used.add(bestIdx)
        chosen.push(bursts[bestIdx])
      }
    }

    // 若某些时间桶无对白，则从其余最高分说话段按最小间距 1.2s 补齐
    if (chosen.length < maxSamples) {
      const remaining = bursts
        .map((b, idx) => ({ b, idx }))
        .filter(item => !used.has(item.idx))
        .sort((a, b) => b.b.score - a.b.score)
      for (const item of remaining) {
        if (chosen.some(c => Math.abs(c.peakSec - item.b.peakSec) < 1.2)) continue
        chosen.push(item.b)
        if (chosen.length >= maxSamples) break
      }
    }
  }

  const timestamps = Array.from(
    new Set(
      chosen
        .sort((a, b) => a.peakSec - b.peakSec)
        .map(b => Number(Math.min(dur - 0.08, Math.max(0.08, b.peakSec)).toFixed(2))),
    ),
  )

  return { timestamps, vocalBurstCount: bursts.length }
}

async function extractFramesAsBase64(absVideoPath: string, timestamps: number[]): Promise<string[]> {
  const tempDir = path.join(STORAGE_ROOT, 'temp')
  await fsp.mkdir(tempDir, { recursive: true })
  const out: string[] = []
  for (const t of timestamps) {
    const tmpPath = path.join(tempDir, `subcheck_${uuid()}.jpg`)
    try {
      await runFfmpegArgs([
        '-y', '-hide_banner',
        '-ss', Math.max(0, t).toFixed(3),
        '-i', absVideoPath,
        '-frames:v', '1',
        '-vf', "scale='min(720,iw)':-2",
        '-q:v', '4',
        tmpPath,
      ])
      if (fs.existsSync(tmpPath)) {
        const buf = await fsp.readFile(tmpPath)
        out.push(buf.toString('base64'))
      }
    } catch {
      // skip single failed frame
    } finally {
      await fsp.rm(tmpPath, { force: true }).catch(() => {})
    }
  }
  return out
}

interface RawSubtitleVisionResponse {
  hasHardSubtitles?: boolean
  confidence?: number
  bboxPct?: number[] | null
  sampleTexts?: string[]
  reason?: string
}

/**
 * 调用多模态视觉模型抽帧判断原片是否存在硬字幕，并保存擦除配置至 replace_episodes
 */
export async function detectEpisodeHardSubtitles(opts: {
  projectId: number
  episodeId: number
  cues?: ReplaceDubCue[]
  visionCaller?: (prompt: string, imagesBase64: string[]) => Promise<RawSubtitleVisionResponse>
}): Promise<{
  config: ReplaceSubtitleEraseConfig
  recommendedMarginVPct: number
}> {
  const [project] = await db.select().from(schema.replaceProjects).where(eq(schema.replaceProjects.id, opts.projectId))
  if (!project) throw new Error('项目不存在')
  const [ep] = await db.select().from(schema.replaceEpisodes).where(eq(schema.replaceEpisodes.id, opts.episodeId))
  if (!ep || ep.projectId !== opts.projectId) throw new Error('剧集不存在')
  if (!ep.sourcePath || !fs.existsSync(toAbsPath(ep.sourcePath))) {
    throw new Error('请先上传本集原片视频后再检测原片硬字幕')
  }

  const absVideo = toAbsPath(ep.sourcePath)
  const isPortrait = Number(ep.height || project.height || 720) > Number(ep.width || project.width || 1280)
  const { timestamps, vocalBurstCount } = await pickSubtitleSampleTimestamps({
    absVideoPath: absVideo,
    durationSec: Number(ep.durationSec || 10),
    cues: opts.cues,
    maxSamples: 6,
  })

  // 音频人声波段未检测到任何人物说话对白：不盲抽空镜，直接判定免擦除
  if (!timestamps.length) {
    const defaultBox = normalizeSubtitleEraseBox(null, isPortrait)
    const cleanConfig: ReplaceSubtitleEraseConfig = {
      detectStatus: 'clean',
      hasHardSubtitles: false,
      mode: 'off',
      onlyDuringCues: true,
      box: defaultBox,
      sampleTexts: [],
      sampledAtSecs: [],
      reason: '音频人声波段（260Hz–3400Hz）未检测到人物说话对白，跳过抽帧并保持原画无损',
      checkedAt: now(),
    }
    await db.update(schema.replaceEpisodes)
      .set({ subtitleEraseJson: JSON.stringify(cleanConfig), updatedAt: now() })
      .where(eq(schema.replaceEpisodes.id, ep.id))
    return {
      config: cleanConfig,
      recommendedMarginVPct: computeRecommendedMarginVPct(defaultBox),
    }
  }

  const frames = await extractFramesAsBase64(absVideo, timestamps)
  if (!frames.length) {
    throw new Error('人声说话时刻抽帧失败，无法执行视觉硬字幕检测')
  }

  const settings = parseReplaceSettings(project.settingsJson)
  const promptText = [
    `以下是从同一部短剧视频的 ${frames.length} 个不同对白时刻抽取的画面帧（画幅：${isPortrait ? '竖屏 9:16' : '横屏 16:9'}）。`,
    '请仔细检查这些帧中是否存在「烧录在画面里的对白硬字幕」（通常是水平居中位于画面中下部或底部、带描边或阴影、随人物说话而变化的台词字幕）。',
    '注意区分：',
    '1. 场景里真实物体的文字（如招牌、手机屏幕、书本、衣服印花）以及画面角落的台标/水印/剧名LOGO，都不属于对白硬字幕，不要误判！',
    '2. 只有当至少 1 帧中出现明确叠加在画面上的对白字幕时，hasHardSubtitles 才为 true。',
    '3. 若存在硬字幕，请给出能完整包住所有帧中硬字幕（含描边、阴影及可能的两行字幕）的并集矩形框 bboxPct: [xPct, yPct, wPct, hPct]，四个数值均为 0~100 的百分比（xPct 为左边缘距画面左侧百分比，yPct 为上边缘距画面顶部百分比，wPct 为宽度百分比，hPct 为高度百分比）。',
    '请严格只输出以下 JSON（不要附加任何 Markdown 说明）：',
    '{"hasHardSubtitles":true,"confidence":0.95,"bboxPct":[8,76,84,9],"sampleTexts":["识别到的1-3句字幕示例"],"reason":"简明中文诊断说明"}',
  ].join('\n')

  const raw = opts.visionCaller
    ? await opts.visionCaller(promptText, frames)
    : await callVisionJson<RawSubtitleVisionResponse>(promptText, frames, settings.visionConfigId)

  const confidence = Number.isFinite(Number(raw?.confidence)) ? Number(raw.confidence) : 0.9
  const hasHard = Boolean(raw?.hasHardSubtitles) && confidence >= 0.55

  let box: ReplaceSubtitleEraseBox
  if (hasHard && Array.isArray(raw?.bboxPct) && raw.bboxPct.length === 4 && raw.bboxPct.every(n => Number.isFinite(Number(n)))) {
    const [rx, ry, rw, rh] = raw.bboxPct.map(Number)
    // 安全外扩描边余量（左右各 +2%，上下各 +1.2%）
    const padX = 2.0
    const padY = 1.2
    const xPct = Math.max(2, rx - padX)
    const yPct = Math.max(40, ry - padY)
    const wPct = Math.min(98 - xPct, rw + padX * 2)
    const hPct = Math.min(98 - yPct, rh + padY * 2)
    box = normalizeSubtitleEraseBox({ xPct, yPct, wPct, hPct }, isPortrait)
  } else {
    box = normalizeSubtitleEraseBox(null, isPortrait)
  }

  const sampleTexts = Array.isArray(raw?.sampleTexts)
    ? raw.sampleTexts.map(s => String(s || '').trim()).filter(Boolean).slice(0, 4)
    : []

  const config: ReplaceSubtitleEraseConfig = {
    detectStatus: hasHard ? 'detected' : 'clean',
    hasHardSubtitles: hasHard,
    mode: hasHard ? 'smart_stroke' : 'off',
    onlyDuringCues: true,
    box,
    sampleTexts,
    sampledAtSecs: timestamps,
    reason: String(raw?.reason || '').trim() || (
      hasHard
        ? `按人声波段定位 ${vocalBurstCount || frames.length} 段说话并抽检 ${frames.length} 帧，检测到原片底部硬字幕并已自动框定`
        : `按人声波段定位 ${vocalBurstCount || frames.length} 段说话并抽检 ${frames.length} 帧，未发现原片烧录硬字幕，保持原画无损`
    ),
    checkedAt: now(),
  }

  await db.update(schema.replaceEpisodes)
    .set({ subtitleEraseJson: JSON.stringify(config), updatedAt: now() })
    .where(eq(schema.replaceEpisodes.id, ep.id))

  return {
    config,
    recommendedMarginVPct: computeRecommendedMarginVPct(box),
  }
}
