/**
 * 复刻工作室 · 双维质检引擎
 *
 * 1. 原生语音听审 QA（Audio WER Audit）：
 *    提取 HappyWan/Seedance 原生生成的音频轨，调用多模态模型转写实际念出的英文台词，
 *    与目标 isochronicText 做词级重合率与重复/乱码检测：
 *    - score >= 0.72 且无乱码重复 → 自动推荐保留原生对嘴音轨（audioTrackChoice = 'native'）
 *    - 极端嘶吼念崩/吞词/重复 → 自动告警并推荐重抽或单段切外部清晰配音轨（audioTrackChoice = 'external_dub'）
 *
 * 2. 视觉 6 格原片 vs 成片并排 QA（Visual Side-by-Side QA）：
 *    按 4% / 20% / 40% / 60% / 80% / 96% 生成 6 组并排对比拼图，严格核验：
 *    人物面容锁死、跨集锁定服装定妆照一致、无东亚原脸泄漏、无空景吞人、无中文字幕残留。
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { eq } from 'drizzle-orm'
import { db, schema } from '../../db/index.js'
import { DATA_ROOT, STORAGE_ROOT } from '../../utils/paths.js'
import { now } from '../../utils/response.js'
import { runAudioUnderstandingAndTranslation } from '../replace/audio-understand.js'
import { callMultimodalAudioVisionJson } from '../replace/director-analysis.js'
import { buildSideBySide6FrameCompare, extractSourceAudio } from '../replace/ffmpeg-ops.js'
import {
  parseJsonSafe,
  type RemakeAudioQaReport,
  type RemakeDialogueLine,
  type RemakeVisualQaReport,
} from './types.js'

function toAbsPath(rel: string): string {
  return path.isAbsolute(rel) ? rel : path.join(DATA_ROOT, rel.replace(/^\/+/, ''))
}

function tokenizeWords(text: string): string[] {
  return String(text || '')
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
}

/**
 * 确定性词级重合率与重复/乱码检测（零外部依赖，支持精确单测）
 */
export function evaluateNativeSpeechQuality(expectedText: string, heardText: string): {
  wordOverlapScore: number
  detectedGlitches: string[]
  pass: boolean
} {
  const expTokens = tokenizeWords(expectedText)
  const heardTokens = tokenizeWords(heardText)
  const glitches: string[] = []

  if (!expTokens.length) {
    return { wordOverlapScore: 1, detectedGlitches: [], pass: true }
  }
  if (!heardTokens.length) {
    return { wordOverlapScore: 0, detectedGlitches: ['silent_or_unintelligible'], pass: false }
  }

  // 1) 词袋覆盖召回率 + 精确度（F1）
  const heardCounts = new Map<string, number>()
  for (const t of heardTokens) heardCounts.set(t, (heardCounts.get(t) || 0) + 1)

  let matched = 0
  for (const t of expTokens) {
    const avail = heardCounts.get(t) || 0
    if (avail > 0) {
      matched += 1
      heardCounts.set(t, avail - 1)
    }
  }
  const recall = matched / expTokens.length
  const precision = matched / heardTokens.length
  const f1 = (recall + precision) > 0 ? (2 * recall * precision) / (recall + precision) : 0

  // 2) 检测明显重复念词（如把同一短句念两遍："he was mine first he was mine first"）
  if (heardTokens.length >= Math.max(6, Math.round(expTokens.length * 1.55))) {
    glitches.push('excess_or_repeated_speech')
  }
  if (expTokens.length >= 3 && heardTokens.length >= 6) {
    const joined = heardTokens.join(' ')
    const tri = expTokens.slice(0, 3).join(' ')
    const firstPos = joined.indexOf(tri)
    if (firstPos >= 0 && joined.indexOf(tri, firstPos + tri.length) >= 0) {
      if (!glitches.includes('excess_or_repeated_speech')) glitches.push('excess_or_repeated_speech')
    }
  }

  // 3) 检测严重漏词或乱码
  if (recall < 0.65) glitches.push('missing_or_garbled_words')
  if (precision < 0.55 && !glitches.includes('excess_or_repeated_speech')) {
    glitches.push('hallucinated_extra_words')
  }

  const score = Math.round(Math.max(0, Math.min(1, f1)) * 1000) / 1000
  const pass = score >= 0.72 && glitches.length === 0
  return { wordOverlapScore: score, detectedGlitches: glitches, pass }
}

/**
 * 提取 Take 的原生音轨并调用多模态模型做听审 WER 核验
 */
export async function runRemakeTakeAudioQa(takeId: number): Promise<RemakeAudioQaReport> {
  const [take] = await db.select().from(schema.remakeTakes).where(eq(schema.remakeTakes.id, takeId))
  if (!take) throw new Error('渲染版本不存在')
  const [segment] = await db.select().from(schema.remakeSegments).where(eq(schema.remakeSegments.id, take.segmentId))
  if (!segment) throw new Error('分段不存在')
  const [project] = await db.select().from(schema.remakeProjects).where(eq(schema.remakeProjects.id, take.projectId))

  const dialogueLines = parseJsonSafe<RemakeDialogueLine[]>(segment.dialogueLinesJson, [])
  const onscreenLines = dialogueLines.filter(
    l => l.mode === 'spoken' && (l.visibility === 'onscreen' || l.visibility === 'partial_offscreen'),
  )
  const expectedText = onscreenLines.map(l => (l.isochronicText || l.targetText || '').trim()).filter(Boolean).join(' ')

  const keepNativeOnly = project?.audioStrategy === 'native_all'

  if (!expectedText) {
    const trackChoice = keepNativeOnly ? 'native' : 'external_dub'
    const report: RemakeAudioQaReport = {
      pass: true,
      wordOverlapScore: 1,
      expectedText: '',
      heardText: '',
      detectedGlitches: [],
      recommendedTrackChoice: trackChoice,
      summary: keepNativeOnly
        ? '本段无正脸开口对白，保持模型原生环境声与原片 BGM（默认暂不用外部音轨）。'
        : '本段无正脸开口对白（OS/画外音/动作段），建议直接采用外部清晰音轨。',
      checkedAt: now(),
    }
    await db.update(schema.remakeTakes)
      .set({ audioQaJson: JSON.stringify(report), audioTrackChoice: trackChoice, updatedAt: now() })
      .where(eq(schema.remakeTakes.id, takeId))
    return report
  }

  const videoRel = take.rawVideoPath || take.normVideoPath
  if (!videoRel || !fs.existsSync(toAbsPath(videoRel))) {
    throw new Error('缺少视频文件，无法执行原生语音听审')
  }

  const tmpDir = path.join(STORAGE_ROOT, 'remake', String(take.projectId), 'qa_tmp')
  await fsp.mkdir(tmpDir, { recursive: true })
  const audioTmp = path.join(tmpDir, `take_${take.id}_native.mp3`)
  const hasAudio = await extractSourceAudio(toAbsPath(videoRel), audioTmp)

  if (!hasAudio || !fs.existsSync(audioTmp)) {
    const trackChoice = keepNativeOnly ? 'native' : 'external_dub'
    const report: RemakeAudioQaReport = {
      pass: false,
      wordOverlapScore: 0,
      expectedText,
      heardText: '',
      detectedGlitches: ['no_native_audio_stream'],
      recommendedTrackChoice: trackChoice,
      summary: keepNativeOnly
        ? '生成的视频未包含原生音轨（当前策略暂不用外部音轨，建议人工检查或按需手动重抽）。'
        : '生成的视频未包含原生音轨，已自动回退使用外部译制音轨。',
      checkedAt: now(),
    }
    await db.update(schema.remakeTakes)
      .set({ audioQaJson: JSON.stringify(report), audioTrackChoice: trackChoice, updatedAt: now() })
      .where(eq(schema.remakeTakes.id, takeId))
    return report
  }

  let heardText = ''
  try {
    const res = await runAudioUnderstandingAndTranslation({
      filePath: audioTmp,
      extractedAudioPath: audioTmp,
      mode: 'transcribe',
      targetLanguage: project?.targetLanguage || 'English',
      includeUtterances: true,
    })
    heardText = (res.utterances || [])
      .map(u => String(u.source_text || u.target_text || '').trim())
      .filter(Boolean)
      .join(' ')
      || String(res.episode_summary || '').trim()
  } finally {
    await fsp.unlink(audioTmp).catch(() => {})
  }

  const ev = evaluateNativeSpeechQuality(expectedText, heardText)
  const recommendedTrackChoice = keepNativeOnly ? 'native' : (ev.pass ? 'native' : 'external_dub')
  const summary = ev.pass
    ? `原生语音听审通过（词重合率 ${Math.round(ev.wordOverlapScore * 100)}%），台词清晰准确，已锁定原生对嘴 + 原片 BGM 音轨。`
    : keepNativeOnly
      ? `原生语音听审未达标（词重合率 ${Math.round(ev.wordOverlapScore * 100)}%，命中 ${ev.detectedGlitches.join(', ')}），当前策略暂不用外部音轨、继续保留原生对嘴音轨，建议调整台词后按需手动重抽。`
      : `原生语音听审未达标（词重合率 ${Math.round(ev.wordOverlapScore * 100)}%，命中 ${ev.detectedGlitches.join(', ')}），建议调整等拍词长后重抽，或切换外部清晰配音轨。`

  const report: RemakeAudioQaReport = {
    pass: ev.pass,
    wordOverlapScore: ev.wordOverlapScore,
    expectedText,
    heardText,
    detectedGlitches: ev.detectedGlitches,
    recommendedTrackChoice,
    summary,
    checkedAt: now(),
  }

  await db.update(schema.remakeTakes)
    .set({
      audioQaJson: JSON.stringify(report),
      audioTrackChoice: recommendedTrackChoice,
      updatedAt: now(),
    })
    .where(eq(schema.remakeTakes.id, takeId))

  return report
}

/**
 * 6 格原片 vs 成片并排视觉 QA（检查身份、跨集锁定的服装、无东亚原脸漏穿、无空景吞人、无中文字幕残留）
 */
export async function runRemakeTakeVisualQa(takeId: number): Promise<RemakeVisualQaReport> {
  const [take] = await db.select().from(schema.remakeTakes).where(eq(schema.remakeTakes.id, takeId))
  if (!take) throw new Error('渲染版本不存在')
  const [segment] = await db.select().from(schema.remakeSegments).where(eq(schema.remakeSegments.id, take.segmentId))
  if (!segment) throw new Error('分段不存在')

  const videoRel = take.normVideoPath || take.rawVideoPath
  if (!videoRel || !fs.existsSync(toAbsPath(videoRel))) {
    throw new Error('渲染成片不存在，无法执行视觉质检')
  }
  if (!segment.sourceClipPath || !fs.existsSync(toAbsPath(segment.sourceClipPath))) {
    throw new Error('原片切片缺失，无法生成并排对照图')
  }

  const tmpDir = path.join(STORAGE_ROOT, 'remake', String(take.projectId), 'qa_tmp')
  await fsp.mkdir(tmpDir, { recursive: true })
  const sheetAbs = path.join(tmpDir, `take_${take.id}_sbs6.jpg`)
  const repDur = Number(take.actualDurationSec || segment.durationSec || 5)
  await buildSideBySide6FrameCompare(
    toAbsPath(segment.sourceClipPath),
    toAbsPath(videoRel),
    Number(segment.durationSec || repDur),
    repDur,
    sheetAbs,
  )

  const refImgs = parseJsonSafe<string[]>(take.refImagesJson, [])
    .filter(p => typeof p === 'string' && fs.existsSync(toAbsPath(p)))
    .slice(0, 3)

  const images: Array<{ label: string; absPath: string }> = [
    { label: '原片(S1-S6) vs 复刻成片(R1-R6) 六格并排质检图', absPath: sheetAbs },
    ...refImgs.map((p, idx) => ({ label: `目标参考资产图${idx + 1}`, absPath: toAbsPath(p) })),
  ]

  try {
    const imageBase64s: string[] = []
    for (const img of images) {
      if (fs.existsSync(img.absPath)) {
        imageBase64s.push((await fsp.readFile(img.absPath)).toString('base64'))
      }
    }
    const qaPrompt =
      '你是严苛但客观的欧美影视视觉复刻质检官。图1为原片(S1-S6) vs 复刻成片(R1-R6)六格并排质检图（采样 4%/20%/40%/60%/80%/96%），后续图片为目标角色定妆照/场景母版。\n'
      + '请逐项检查 6 条红线：1) 是否有东亚原脸未替换漏穿（尤其首尾帧 R1/R6）；2) 是否用无人空镜吞掉了原片存在的人物镜头；'
      + '3) 服装色号/款式是否违背目标造型定妆照出现跨镜变衣；4) 关键三维道具是否丢失或畸形；5) 是否出现双头/崩脸/重影/白底设定板边框；'
      + '6) 是否残留中文字幕/后期中文花字/中文界面文字，或者把剧情内原本的全息投影/虚拟影像/电子屏幕错误擦成空白空框（抹掉底部对白中文字幕与水印属于正确净化；剧情内全息面板/屏幕文字正确翻译替换为目标语种属于合格本土化）。\n'
      + `本段视频编辑提示词摘要：\n${(take.prompt || '').slice(0, 1200)}\n\n`
      + '严格输出 JSON（不要 markdown）：\n'
      + '{"pass":true,"score":8,"identityScore":9,"wardrobeConsistencyScore":8,"lipMotionScore":8,"failedChecks":[],"issues":[],"retryHint":"","summary":"一句话总结"}'

    const { data: parsed } = await callMultimodalAudioVisionJson<{
      pass?: boolean
      score?: number
      identityScore?: number
      wardrobeConsistencyScore?: number
      lipMotionScore?: number
      failedChecks?: string[]
      issues?: string[]
      retryHint?: string
      summary?: string
    }>(qaPrompt, imageBase64s, null)

    const score = Math.min(10, Math.max(1, Number(parsed.score ?? 7)))
    const failedChecks = Array.isArray(parsed.failedChecks) ? parsed.failedChecks.map(String).filter(Boolean) : []
    const pass = typeof parsed.pass === 'boolean' ? parsed.pass : (score >= 7 && failedChecks.length === 0)
    const report: RemakeVisualQaReport = {
      pass,
      score,
      identityScore: Math.min(10, Math.max(1, Number(parsed.identityScore ?? score))),
      wardrobeConsistencyScore: Math.min(10, Math.max(1, Number(parsed.wardrobeConsistencyScore ?? score))),
      lipMotionScore: Math.min(10, Math.max(1, Number(parsed.lipMotionScore ?? score))),
      failedChecks,
      issues: Array.isArray(parsed.issues) ? parsed.issues.map(String).filter(Boolean) : [],
      retryHint: String(parsed.retryHint || '').trim(),
      summary: String(parsed.summary || (pass ? '视觉复刻六格质检通过' : '存在视觉穿帮建议重抽')).trim(),
      checkedAt: now(),
    }

    await db.update(schema.remakeTakes)
      .set({ visualQaJson: JSON.stringify(report), updatedAt: now() })
      .where(eq(schema.remakeTakes.id, takeId))

    return report
  } finally {
    await fsp.unlink(sheetAbs).catch(() => {})
  }
}
