/**
 * 复刻工作室 · 跨集连续性资产圣经（Series Continuity Bible）与多模态拉片引擎
 *
 * 彻底解决“第 1 集与第 2 集人物服饰变了、场景光影漂了、道具丢了、口型对不上”四大痛点：
 * 1. 多模态两阶段拉片 + 跨集查重复用：
 *    - Pass 1 把项目已有角色的造型定妆图、已有场景原片锚点图、已有核心道具列表、上集连续状态账本与上集尾帧一并喂给 VLM，
 *      强制复用已建档的 charKey / lookId / sceneKey / propKey，仅对真正新出现的造型/场景/道具建档！
 *    - Pass 2 结合每段拼图 + 音频切片，输出逐镜节拍、说话人可视性（onscreen / partial_offscreen / offscreen / os）、
 *      以及**等拍英文口型台词（isochronicText）**，自动将分段判定为 `native_spoken` 或 `external_dub_os`。
 * 2. 彻底消灭 `face_only` 靠文字盲猜衣服：
 *    - 只要角色需要剧情专属服（冲浪服/睡衣/礼服/病号服等）且该 lookId 尚无定妆照，自动调用 Seedream 图生图
 *      （演员资产库正脸 + 原片角色截图）合成高清欧美换装定妆照存入 remake_characters.look_sheets_json，全剧 50 集强制锁死复用！
 * 3. 一键内置音轨译制（DramaDub / SeedAudio）与角色纯净 3-6s 音色自动解析（优先继承 /assets 演员样音）。
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { and, asc, desc, eq, lt } from 'drizzle-orm'
import { db, schema } from '../../db/index.js'
import { DATA_ROOT, STORAGE_ROOT } from '../../utils/paths.js'
import { now } from '../../utils/response.js'
import { generateImageThumb } from '../../utils/storage.js'
import { extractVideoPoster } from '../../utils/video-poster.js'
import { generateImage } from '../generation.js'
import { getActiveConfig } from '../ai.js'
import { runAudioUnderstandingAndTranslation } from '../replace/audio-understand.js'
import { callMultimodalAudioVisionJson, cleanPhysicalProps, sanitizeDirectorText } from '../replace/director-analysis.js'
import { runDramaDubVideoTask } from '../replace/dramadub.js'
import {
  buildContactSheet3x3,
  detectBlackTransitions,
  detectHardSceneBreakCuts,
  detectSceneCuts,
  extractBestSceneWideFrame,
  extractSegmentAudioLiteMp3,
  extractSegmentKeyframe,
  inferAspectRatio,
  probeSourceVideo,
  runFfmpegArgs,
  trimVoiceSampleForHappyWan,
} from '../replace/ffmpeg-ops.js'
import { deriveSubShotsFromCuts, planSegments, snapCutsToBlackTransitions } from '../replace/segment-planner.js'
import { isRemakeJobActive, startRemakeJobToken, updateRemakeProjectJob } from './job-control.js'
import {
  buildRemakeVideoEditPrompt,
  normalizeSfxBeatEntry,
  stripBgmMusicMentions,
  type PromptBoundCharacter,
  type PromptBoundProp,
  type PromptBoundScene,
} from './prompt-builder.js'
import {
  isSeedance25Model,
  isSeedanceModel,
  normalizeRemakeDirectorModel,
  parseJsonSafe,
  parseRemakeSettings,
  slugifyAssetKey,
  type EpisodeContinuityMode,
  type RemakeCompiledInputsPayload,
  type RemakeContinuityLedger,
  type RemakeDialogueLine,
  type RemakeDirectorMemory,
  type RemakeDubCue,
  type RemakeEpisodeContinuityLink,
  type RemakeLookAsset,
  type RemakeSegmentAudioMode,
  type RemakeSegmentCharacterBinding,
  type RemakeSegmentDirectorPlan,
} from './types.js'
import type { ReplaceEpisodeAudioContext, ReplaceGlossaryItem } from '../replace/types.js'

function toAbsPath(rel: string): string {
  return path.isAbsolute(rel) ? rel : path.join(DATA_ROOT, rel.replace(/^\/+/, ''))
}

function toRelPath(abs: string): string {
  return path.relative(DATA_ROOT, abs).replace(/\\/g, '/')
}

function sanitizeShotBeat(raw: string): string {
  return sanitizeDirectorText(String(raw || ''))
    .replace(/[，,、；;：:\s]*(?:画面)?(?:[左右上下底顶中]*侧?)?(?:出现|带有|附带|显示|浮现|弹出)[^，,。；;]*(?:竖排|横排|人物介绍|角色介绍|人物名牌|花字|中文字幕|英文字幕|双语字幕|字幕条|字幕|系统弹窗|弹窗|浮窗|界面UI|UI面板|文字提示|文字)[^，,。；;]*/gi, '')
    .replace(/([，,；;。])\1+/g, '$1')
    .replace(/[，,；;：\s]+$/g, '')
    .trim()
}

function normalizeNonSpeechMouthEvents(raw: unknown): Array<string | { t?: string; character?: string; action?: string }> {
  if (!Array.isArray(raw)) return []
  const out: Array<string | { t?: string; character?: string; action?: string }> = []
  for (const item of raw) {
    if (typeof item === 'string') {
      const cleaned = sanitizeDirectorText(item).trim()
      if (cleaned) out.push(cleaned)
    } else if (item && typeof item === 'object') {
      const o = item as Record<string, unknown>
      const t = String(o.t || o.time || '').trim()
      const character = sanitizeDirectorText(String(o.character || o.speaker || '')).trim()
      const action = sanitizeDirectorText(String(o.action || o.event || o.desc || '')).trim()
      if (character || action) out.push({ t, character, action })
    }
  }
  return out
}

function normalizeSfxBeats(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  for (const item of raw) {
    const cleaned = normalizeSfxBeatEntry(item)
    if (cleaned) out.push(cleaned)
  }
  return out
}

function splitTextIntoClauses(text: string): string[] {
  const s = String(text || '').trim()
  if (!s) return []
  const parts = s.match(/[^。！？!?；;]+[。！？!?；;]?/g) || [s]
  return parts.map(p => p.trim()).filter(Boolean)
}

function splitEnglishSentences(text: string): string[] {
  const s = String(text || '').trim()
  if (!s) return []
  const parts = s.match(/[^.!?]+[.!?]+|[^.!?]+$/g) || [s]
  return parts.map(p => p.trim()).filter(Boolean)
}

/**
 * 将超过 maxCueSec 且包含多个句子的长 ASR cue 按句末标点与字数权重确定性预切分为细粒度单句 cue
 * （杜绝 10–18s 长块跨分段时被整段丢弃或硬塞进单一分段）
 */
export function splitOversizedDialogueCues(cues: RemakeDubCue[], maxCueSec = 6.5): RemakeDubCue[] {
  const out: RemakeDubCue[] = []
  for (const c of cues || []) {
    const s0 = Math.max(0, Number(c.startSec) || 0)
    const s1 = Math.max(s0 + 0.3, Number(c.endSec) || s0 + 0.5)
    const dur = s1 - s0
    const srcText = String(c.sourceText || '').trim()
    const tgtText = String(c.targetText || '').trim()
    const srcClauses = splitTextIntoClauses(srcText)
    const tgtSentences = splitEnglishSentences(tgtText)

    const shouldSplit = dur > maxCueSec && (srcClauses.length >= 2 || tgtSentences.length >= 2)
    if (!shouldSplit) {
      out.push({ ...c, index: out.length + 1, startSec: Math.round(s0 * 100) / 100, endSec: Math.round(s1 * 100) / 100 })
      continue
    }

    const baseUnits = srcClauses.length >= 2 ? srcClauses : tgtSentences
    const targetGroups = Math.max(2, Math.min(baseUnits.length, Math.ceil(dur / 4.2)))
    const groupedSrc: string[] = []
    const groupedTgt: string[] = []
    for (let g = 0; g < targetGroups; g++) {
      const a = Math.floor((g * srcClauses.length) / targetGroups)
      const b = Math.floor(((g + 1) * srcClauses.length) / targetGroups)
      groupedSrc.push(srcClauses.slice(a, b).join(' ').trim())
      const ta = Math.floor((g * tgtSentences.length) / targetGroups)
      const tb = Math.floor(((g + 1) * tgtSentences.length) / targetGroups)
      groupedTgt.push(tgtSentences.slice(ta, tb).join(' ').trim())
    }

    const weights = groupedSrc.map((gs, idx) => Math.max(1, gs.replace(/\s+/g, '').length || groupedTgt[idx].length || 1))
    const totalW = weights.reduce((acc, w) => acc + w, 0)
    let cursor = s0
    for (let g = 0; g < targetGroups; g++) {
      const segDur = g === targetGroups - 1 ? Math.max(0.3, s1 - cursor) : Math.max(0.3, (dur * weights[g]) / totalW)
      const gEnd = g === targetGroups - 1 ? s1 : Math.min(s1, cursor + segDur)
      const gSrc = groupedSrc[g] || undefined
      const gTgt = groupedTgt[g] || gSrc || tgtText
      if (gTgt) {
        out.push({
          ...c,
          index: out.length + 1,
          startSec: Math.round(cursor * 100) / 100,
          endSec: Math.round(gEnd * 100) / 100,
          sourceText: gSrc,
          targetText: gTgt,
        })
      }
      cursor = gEnd
    }
  }
  return out
}

function splitTextAtRatio(text: string, ratio: number, isEnglish = false): [string, string] {
  const s = String(text || '').trim()
  if (!s) return ['', '']
  const clamped = Math.max(0.15, Math.min(0.85, ratio))
  if (isEnglish) {
    const words = s.split(/\s+/).filter(Boolean)
    if (words.length <= 1) return [s, '']
    const cut = Math.max(1, Math.min(words.length - 1, Math.round(words.length * clamped)))
    return [words.slice(0, cut).join(' '), words.slice(cut).join(' ')]
  }
  const clauses = splitTextIntoClauses(s)
  if (clauses.length >= 2) {
    const totalLen = clauses.reduce((acc, x) => acc + x.length, 0)
    let acc = 0
    let bestIdx = 1
    let bestDiff = Infinity
    for (let i = 1; i < clauses.length; i++) {
      acc += clauses[i - 1].length
      const diff = Math.abs(acc / totalLen - clamped)
      if (diff < bestDiff) {
        bestDiff = diff
        bestIdx = i
      }
    }
    return [clauses.slice(0, bestIdx).join('').trim(), clauses.slice(bestIdx).join('').trim()]
  }
  const cut = Math.max(1, Math.min(s.length - 1, Math.round(s.length * clamped)))
  return [s.slice(0, cut).trim(), s.slice(cut).trim()]
}

/**
 * 将台词分配到分段：
 * - 若某条台词明显横跨两个相邻分段（在切点两侧各重叠 >= 0.55s），按比例在标点/词边界拆成前/后两段分别落入对应分段；
 * - 否则归入重叠时长最长（或中点所在）的分段，确保跨段不丢句、不错段硬塞！
 */
export function assignCuesToSegmentsWithSplit(
  cues: RemakeDubCue[],
  segments: Array<{ idx: number; startSec: number; endSec: number }>,
): Map<number, RemakeDubCue[]> {
  const map = new Map<number, RemakeDubCue[]>()
  if (!segments.length) return map

  const pushCue = (segIdx: number, cue: RemakeDubCue) => {
    const arr = map.get(segIdx) || []
    arr.push(cue)
    map.set(segIdx, arr)
  }

  for (const c of cues || []) {
    const cStart = Number(c.startSec) || 0
    const cEnd = Math.max(cStart + 0.25, Number(c.endSec) || cStart + 0.5)
    const overlapping = segments
      .map(seg => ({
        seg,
        ovStart: Math.max(cStart, seg.startSec),
        ovEnd: Math.min(cEnd, seg.endSec),
      }))
      .filter(x => x.ovEnd - x.ovStart > 0.05)

    if (!overlapping.length) {
      const mid = (cStart + cEnd) / 2
      const nearest = segments.reduce((best, s) =>
        Math.abs((s.startSec + s.endSec) / 2 - mid) < Math.abs((best.startSec + best.endSec) / 2 - mid) ? s : best,
      )
      pushCue(nearest.idx, c)
      continue
    }

    const significant = overlapping.filter(x => x.ovEnd - x.ovStart >= 0.55)
    if (significant.length <= 1) {
      const primary = overlapping.reduce((best, x) => (x.ovEnd - x.ovStart > best.ovEnd - best.ovStart ? x : best))
      pushCue(primary.seg.idx, {
        ...c,
        startSec: Math.round(primary.ovStart * 100) / 100,
        endSec: Math.round(primary.ovEnd * 100) / 100,
      })
      continue
    }

    const totalOv = significant.reduce((acc, x) => acc + (x.ovEnd - x.ovStart), 0)
    let remSrc = String(c.sourceText || '').trim()
    let remTgt = String(c.targetText || '').trim()
    let remDur = totalOv
    for (let k = 0; k < significant.length; k++) {
      const part = significant[k]
      const partDur = part.ovEnd - part.ovStart
      const isLast = k === significant.length - 1
      let pieceSrc = remSrc
      let pieceTgt = remTgt
      if (!isLast && remDur > 0) {
        const ratio = partDur / remDur
        const [sHead, sTail] = splitTextAtRatio(remSrc, ratio, false)
        const [tHead, tTail] = splitTextAtRatio(remTgt, ratio, true)
        pieceSrc = sHead
        remSrc = sTail
        pieceTgt = tHead || sHead
        remTgt = tTail
        remDur = Math.max(0.1, remDur - partDur)
      }
      if ((pieceTgt || pieceSrc).trim()) {
        pushCue(part.seg.idx, {
          ...c,
          startSec: Math.round(part.ovStart * 100) / 100,
          endSec: Math.round(part.ovEnd * 100) / 100,
          sourceText: pieceSrc || undefined,
          targetText: (pieceTgt || pieceSrc).trim(),
        })
      }
    }
  }
  return map
}

/**
 * 解析某一道具在「指定集数 episodeNo」下的历史状态，杜绝后续集状态反向污染前序集提示词与总表！
 */
export function resolveEpisodePropStateNotes(opts: {
  propKey: string
  propName: string
  fallbackNotes?: string | null
  episodeNo: number
  directorMemory?: RemakeDirectorMemory | null
  continuityLedger?: RemakeContinuityLedger | null
}): string {
  const keyLower = opts.propKey.toLowerCase()
  const nameLower = opts.propName.trim().toLowerCase()
  if (opts.continuityLedger?.propStates?.length) {
    const hitLedger = opts.continuityLedger.propStates.find(
      ps => slugifyAssetKey(ps.propKey || ps.name, 'prop') === keyLower
        || ps.propKey?.toLowerCase() === keyLower
        || ps.name?.trim().toLowerCase() === nameLower,
    )
    if (hitLedger?.notes?.trim()) return hitLedger.notes.trim()
  }
  if (opts.directorMemory?.propMemories?.length) {
    const hitMem = opts.directorMemory.propMemories.find(
      pm => pm.propKey?.toLowerCase() === keyLower || pm.name?.trim().toLowerCase() === nameLower,
    )
    if (hitMem?.stateHistory?.length) {
      const exact = hitMem.stateHistory.find(h => h.episodeNo === opts.episodeNo)
      if (exact?.notes?.trim()) return exact.notes.trim()
      const prior = hitMem.stateHistory
        .filter(h => h.episodeNo <= opts.episodeNo && h.notes?.trim())
        .sort((a, b) => b.episodeNo - a.episodeNo)[0]
      if (prior?.notes?.trim()) return prior.notes.trim()
    }
  }
  return String(opts.fallbackNotes || '').trim()
}

function parseGlossaryTextItems(raw?: string | null): ReplaceGlossaryItem[] {
  const out: ReplaceGlossaryItem[] = []
  for (const line of String(raw || '').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const parts = trimmed.split(/=|＝|->|→|:/)
    if (parts.length < 2) continue
    const src = parts[0].trim()
    const tgt = parts.slice(1).join('=').trim()
    if (src && tgt) out.push({ source: src, target: tgt })
  }
  return out
}

function emptyDirectorMemory(): RemakeDirectorMemory {
  return {
    seriesPremise: '',
    visualStyleBible: '',
    characterMemories: [],
    sceneMemories: [],
    propMemories: [],
    episodeLogs: [],
    updatedAt: now(),
  }
}

function normalizeContinuityMode(raw?: string | null, isEp1 = false): EpisodeContinuityMode {
  if (isEp1) return 'series_opening'
  const s = String(raw || '').trim().toLowerCase()
  if (s === 'seamless_continuation' || s.includes('seamless') || s.includes('无缝')) return 'seamless_continuation'
  if (s === 'flashback_or_mixed' || s.includes('flashback') || s.includes('mixed') || s.includes('闪回') || s.includes('穿插')) {
    return 'flashback_or_mixed'
  }
  return 'scene_cut_non_contiguous'
}

/**
 * 将本集拉片产出幂等合并进项目级「拉片导演剧集记忆」（支持重跑单集不重复堆叠）
 */
function mergeDirectorMemory(opts: {
  prev: RemakeDirectorMemory | null
  episodeNo: number
  episodeTitle: string
  directorModel: string
  seriesPremise?: string
  visualStyleBible?: string
  episodeGenreAndTone?: string
  continuityLink: RemakeEpisodeContinuityLink
  p1Characters: Array<{
    charKey: string
    name: string
    rolePosition?: string
    relationships?: string
    originalVisualLocator?: string
    looks?: Array<{ lookId: string; label: string; outfitDesc: string; sceneTags?: string[] }>
  }>
  p1Scenes: Array<{ sceneKey: string; name: string; spatialLayout?: string; lightingMood?: string }>
  p1Props: Array<{ propKey: string; name: string; category?: string; description?: string; status?: string; stateNotes?: string }>
  ledger: RemakeContinuityLedger
}): RemakeDirectorMemory {
  const base = opts.prev ? JSON.parse(JSON.stringify(opts.prev)) as RemakeDirectorMemory : emptyDirectorMemory()
  if (opts.seriesPremise?.trim()) base.seriesPremise = sanitizeDirectorText(opts.seriesPremise)
  if (opts.visualStyleBible?.trim()) base.visualStyleBible = sanitizeDirectorText(opts.visualStyleBible)
  else if (!base.visualStyleBible && opts.episodeGenreAndTone?.trim()) {
    base.visualStyleBible = sanitizeDirectorText(opts.episodeGenreAndTone)
  }

  // 合并角色档案与跨集造型记忆
  for (const rc of opts.p1Characters) {
    const cKey = slugifyAssetKey(rc.charKey || rc.name, 'char')
    let existing = base.characterMemories.find(x => x.charKey === cKey)
    if (!existing) {
      existing = {
        charKey: cKey,
        name: String(rc.name || cKey).trim(),
        rolePosition: sanitizeDirectorText(String(rc.rolePosition || '')),
        relationships: sanitizeDirectorText(String(rc.relationships || '')),
        originalVisualFingerprint: sanitizeDirectorText(String(rc.originalVisualLocator || '')),
        knownLooks: [],
        latestState: { episodeNo: opts.episodeNo, lookId: 'base', condition: '' },
      }
      base.characterMemories.push(existing)
    } else {
      if (rc.name?.trim()) existing.name = rc.name.trim()
      if (rc.rolePosition?.trim()) existing.rolePosition = sanitizeDirectorText(rc.rolePosition)
      if (rc.relationships?.trim()) existing.relationships = sanitizeDirectorText(rc.relationships)
      if (rc.originalVisualLocator?.trim() && rc.originalVisualLocator.length > existing.originalVisualFingerprint.length) {
        existing.originalVisualFingerprint = sanitizeDirectorText(rc.originalVisualLocator)
      }
    }

    for (const lk of (rc.looks || [])) {
      const lId = slugifyAssetKey(lk.lookId || lk.label, 'look')
      const hitLk = existing.knownLooks.find(x => x.lookId === lId)
      if (hitLk) {
        hitLk.episodes = Array.from(new Set([...hitLk.episodes, opts.episodeNo])).sort((a, b) => a - b)
        hitLk.applicableScenes = Array.from(new Set([...hitLk.applicableScenes, ...(lk.sceneTags || [])]))
      } else {
        existing.knownLooks.push({
          lookId: lId,
          label: sanitizeDirectorText(String(lk.label || lId)),
          outfitDesc: sanitizeDirectorText(String(lk.outfitDesc || lk.label || '')),
          episodes: [opts.episodeNo],
          applicableScenes: Array.isArray(lk.sceneTags) ? lk.sceneTags.map(String) : [],
        })
      }
    }

    const cs = (opts.ledger.characterStates || []).find(x => slugifyAssetKey(x.charKey || x.name, 'char') === cKey)
    if (opts.episodeNo >= (existing.latestState?.episodeNo || 0)) {
      existing.latestState = {
        episodeNo: opts.episodeNo,
        lookId: cs?.activeLookId ? slugifyAssetKey(cs.activeLookId, 'look') : (existing.knownLooks[existing.knownLooks.length - 1]?.lookId || 'base'),
        condition: sanitizeDirectorText(String(cs?.injuryOrCondition || existing.latestState?.condition || '')),
      }
    }
  }

  // 合并场景地理库记忆
  for (const sc of opts.p1Scenes) {
    const sKey = slugifyAssetKey(sc.sceneKey || sc.name, 'scene')
    const hit = base.sceneMemories.find(x => x.sceneKey === sKey)
    if (hit) {
      hit.episodes = Array.from(new Set([...hit.episodes, opts.episodeNo])).sort((a, b) => a - b)
      if (sc.spatialLayout?.trim() && sc.spatialLayout.length > hit.spatialLayout.length) {
        hit.spatialLayout = sanitizeDirectorText(sc.spatialLayout)
      }
      if (sc.lightingMood?.trim() && !hit.lightingMood) {
        hit.lightingMood = sanitizeDirectorText(sc.lightingMood)
      }
    } else {
      base.sceneMemories.push({
        sceneKey: sKey,
        name: sanitizeDirectorText(String(sc.name || sKey)),
        spatialLayout: sanitizeDirectorText(String(sc.spatialLayout || '')),
        lightingMood: sanitizeDirectorText(String(sc.lightingMood || '')),
        episodes: [opts.episodeNo],
      })
    }
  }

  // 合并道具生命周期轨迹
  for (const pr of opts.p1Props) {
    const pKey = slugifyAssetKey(pr.propKey || pr.name, 'prop')
    const cleanedName = cleanPhysicalProps([pr.name])[0]
    if (!cleanedName) continue
    const psLedger = (opts.ledger.propStates || []).find(x => slugifyAssetKey(x.propKey || x.name, 'prop') === pKey)
    const status = String(psLedger?.status || pr.status || 'active').trim()
    const notes = sanitizeDirectorText(String(psLedger?.notes || pr.stateNotes || ''))
    const hit = base.propMemories.find(x => x.propKey === pKey)
    if (hit) {
      const histIdx = hit.stateHistory.findIndex(h => h.episodeNo === opts.episodeNo)
      const entry = { episodeNo: opts.episodeNo, status, notes }
      if (histIdx >= 0) hit.stateHistory[histIdx] = entry
      else hit.stateHistory.push(entry)
      hit.stateHistory.sort((a, b) => a.episodeNo - b.episodeNo)
    } else {
      base.propMemories.push({
        propKey: pKey,
        name: sanitizeDirectorText(cleanedName),
        category: String(pr.category || 'prop'),
        appearance: sanitizeDirectorText(String(pr.description || '')),
        stateHistory: [{ episodeNo: opts.episodeNo, status, notes }],
      })
    }
  }

  // 幂等写入本集时间轴日志
  const epEntry = {
    episodeNo: opts.episodeNo,
    title: opts.episodeTitle,
    continuityMode: opts.continuityLink.mode,
    continuityReason: opts.continuityLink.reason,
    reusedFromEpisodes: opts.continuityLink.reusedFromEpisodes,
    reusedAssetsSummary: opts.continuityLink.reusedAssetsSummary,
    plotSummary: opts.continuityLink.plotSummary,
    openingState: opts.continuityLink.openingState,
    endingState: opts.continuityLink.endingState,
    directorModel: opts.directorModel,
    updatedAt: now(),
  }
  const epIdx = base.episodeLogs.findIndex(e => e.episodeNo === opts.episodeNo)
  if (epIdx >= 0) base.episodeLogs[epIdx] = epEntry
  else base.episodeLogs.push(epEntry)
  base.episodeLogs.sort((a, b) => a.episodeNo - b.episodeNo)
  base.updatedAt = now()
  return base
}

function inferImageSize(width?: number | null, height?: number | null): string {
  const w = Number(width || 720)
  const h = Number(height || 1280)
  if (h > w * 1.1) return '1440x2560'
  if (w > h * 1.1) return '2560x1440'
  return '1920x1920'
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
  throw new Error(`生图任务 #${taskId} 超时`)
}

async function copyAssetToRemakeDir(srcRel: string, projectId: number, subDir: string, fileStem: string): Promise<string> {
  const srcAbs = toAbsPath(srcRel)
  const destDir = path.join(STORAGE_ROOT, 'remake', String(projectId), subDir)
  await fsp.mkdir(destDir, { recursive: true })
  const ext = path.extname(srcAbs) || '.jpg'
  const destAbs = path.join(destDir, `${fileStem}${ext}`)
  await fsp.copyFile(srcAbs, destAbs)
  const rel = toRelPath(destAbs)
  await generateImageThumb(rel).catch(() => {})
  return rel
}

export const REMAKE_INPUT_VIDEO_SHORT_SIDE = 480

const inFlightInput480pJobs = new Map<string, Promise<string>>()

/**
 * 计算复刻工作室视频输入的目标 480p 画布尺寸（短边锁 480，等比缩放并对齐偶数；
 * 若原视频短边已 ≤ 480 则保持原尺寸偶数对齐，不反向放大）。
 */
export function resolveRemakeInput480pCanvas(
  width?: number | null,
  height?: number | null,
): { width: number; height: number } {
  const sw = Math.max(2, Number(width) || 720)
  const sh = Math.max(2, Number(height) || 1280)
  const even = (n: number) => Math.max(2, Math.round(n / 2) * 2)
  const shortSide = Math.min(sw, sh)
  if (shortSide <= REMAKE_INPUT_VIDEO_SHORT_SIDE) {
    return { width: even(sw), height: even(sh) }
  }
  if (sh >= sw) {
    return {
      width: REMAKE_INPUT_VIDEO_SHORT_SIDE,
      height: even(REMAKE_INPUT_VIDEO_SHORT_SIDE * (sh / sw)),
    }
  }
  return {
    width: even(REMAKE_INPUT_VIDEO_SHORT_SIDE * (sw / sh)),
    height: REMAKE_INPUT_VIDEO_SHORT_SIDE,
  }
}

/**
 * 切割 480p 静音（-an）原片参考视频，用于 HappyWan / Seedance 视频编辑输入
 *（降低视频输入 Token 与上传体积，同时彻底消除原片中文声与音频参考打架）
 */
export async function cutSilentEditClip(
  absSourceVideo: string,
  startSec: number,
  durationSec: number,
  absOutMp4: string,
  width: number,
  height: number,
): Promise<void> {
  await fsp.mkdir(path.dirname(absOutMp4), { recursive: true })
  const { width: outW, height: outH } = resolveRemakeInput480pCanvas(width, height)
  await runFfmpegArgs([
    '-y', '-hide_banner',
    '-ss', Math.max(0, startSec).toFixed(3),
    '-t', Math.max(0.5, durationSec).toFixed(3),
    '-i', absSourceVideo,
    '-vf', `fps=24,scale=${outW}:${outH}:force_original_aspect_ratio=decrease,pad=${outW}:${outH}:(ow-iw)/2:(oh-ih)/2,setsar=1`,
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p',
    '-an', '-movflags', '+faststart',
    absOutMp4,
  ])
}

/**
 * 确保喂给视频生成模型的参考视频已转为 480p 静音 MP4（兼容历史已拉片切出的 720p/1080p 切片，按需原地原子降采样）
 */
export async function ensureRemakeInputVideo480p(videoRelOrAbs: string): Promise<string> {
  const absPath = toAbsPath(videoRelOrAbs)
  if (!fs.existsSync(absPath)) return videoRelOrAbs

  const inflight = inFlightInput480pJobs.get(absPath)
  if (inflight) return inflight

  const task = (async () => {
    const probe = await probeSourceVideo(absPath)
    if (Math.min(probe.width, probe.height) <= REMAKE_INPUT_VIDEO_SHORT_SIDE) {
      return videoRelOrAbs
    }
    const { width: outW, height: outH } = resolveRemakeInput480pCanvas(probe.width, probe.height)
    const tmpAbs = `${absPath}.480p.${process.pid}.${Date.now()}.tmp.mp4`
    try {
      await runFfmpegArgs([
        '-y', '-hide_banner',
        '-i', absPath,
        '-vf', `fps=24,scale=${outW}:${outH}:force_original_aspect_ratio=decrease,pad=${outW}:${outH}:(ow-iw)/2:(oh-ih)/2,setsar=1`,
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p',
        '-an', '-movflags', '+faststart',
        tmpAbs,
      ])
      await fsp.rename(tmpAbs, absPath)
    } finally {
      await fsp.unlink(tmpAbs).catch(() => {})
    }
    return videoRelOrAbs
  })()

  inFlightInput480pJobs.set(absPath, task)
  try {
    return await task
  } finally {
    inFlightInput480pJobs.delete(absPath)
  }
}

/**
 * 为复刻工作室音轨译制（DramaDub）生成 480p 视频 + 高保真原声音轨输入副本，保留高分原片供关键帧裁切
 */
async function ensureRemakeDubInputVideo480p(
  sourceVideoRel: string,
  outDirAbs: string,
): Promise<string> {
  const absSrc = toAbsPath(sourceVideoRel)
  const probe = await probeSourceVideo(absSrc)
  if (Math.min(probe.width, probe.height) <= REMAKE_INPUT_VIDEO_SHORT_SIDE) {
    return sourceVideoRel
  }
  await fsp.mkdir(outDirAbs, { recursive: true })
  const dstAbs = path.join(outDirAbs, 'source_input_480p.mp4')
  const srcStat = await fsp.stat(absSrc)
  if (fs.existsSync(dstAbs)) {
    const dstStat = await fsp.stat(dstAbs)
    if (dstStat.size > 1024 && dstStat.mtimeMs >= srcStat.mtimeMs) {
      return toRelPath(dstAbs)
    }
  }
  const { width: outW, height: outH } = resolveRemakeInput480pCanvas(probe.width, probe.height)
  const tmpAbs = `${dstAbs}.${process.pid}.${Date.now()}.tmp.mp4`
  try {
    await runFfmpegArgs([
      '-y', '-hide_banner',
      '-i', absSrc,
      '-vf', `scale=${outW}:${outH}:force_original_aspect_ratio=decrease,pad=${outW}:${outH}:(ow-iw)/2:(oh-ih)/2,setsar=1`,
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '192k', '-ar', '44100', '-ac', '2',
      '-movflags', '+faststart',
      tmpAbs,
    ])
    await fsp.rename(tmpAbs, dstAbs)
  } finally {
    await fsp.unlink(tmpAbs).catch(() => {})
  }
  return toRelPath(dstAbs)
}

/**
 * 裁剪单段外部配音切片（供 OS/画外音或回退使用；Seedance 2.0 时严控 ≤ 14.95s 避开 15.2s 上限）
 */
export async function cutSegmentDubAudio(
  absDubAudio: string,
  startSec: number,
  durationSec: number,
  absOutMp3: string,
  clampForSeedance = false,
): Promise<void> {
  await fsp.mkdir(path.dirname(absOutMp3), { recursive: true })
  const cutDur = clampForSeedance ? Math.min(durationSec, 14.95) : durationSec
  await runFfmpegArgs([
    '-y', '-hide_banner',
    '-ss', Math.max(0, startSec).toFixed(3),
    '-t', Math.max(0.4, cutDur).toFixed(3),
    '-i', absDubAudio,
    '-vn', '-c:a', 'libmp3lame', '-b:a', '192k', '-ar', '44100', '-ac', '2',
    absOutMp3,
  ])
}

function parseGlossaryLines(glossaryText?: string | null): Array<{ source: string; target: string }> {
  const out: Array<{ source: string; target: string }> = []
  for (const raw of String(glossaryText || '').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const parts = line.split(/=>|=|->|:/).map(s => s.trim()).filter(Boolean)
    if (parts.length >= 2) out.push({ source: parts[0], target: parts[1] })
  }
  return out
}

/**
 * 一键调用 DramaDub（MelBand-RoFormer 人声/BGM分离 + 英语克隆配音 + 精准字幕）为复刻剧集准备音轨
 */
export async function runRemakeEpisodeDubbing(projectId: number, episodeId: number): Promise<{
  dubbedAudioPath: string
  dryVocalPath: string | null
  bgmAudioPath: string | null
  cueCount: number
}> {
  const [project] = await db.select().from(schema.remakeProjects).where(eq(schema.remakeProjects.id, projectId))
  const [episode] = await db.select().from(schema.remakeEpisodes).where(eq(schema.remakeEpisodes.id, episodeId))
  if (!project || !episode || episode.projectId !== projectId) throw new Error('剧集不存在')
  if (!episode.sourceVideoPath || !fs.existsSync(toAbsPath(episode.sourceVideoPath))) {
    throw new Error('请先上传原片视频')
  }

  const audioCfg = await getActiveConfig('audio')
  if (!audioCfg) throw new Error('未配置音频译制服务（请先在设置页启用 DramaDub / 拓途办公音频配置）')

  const token = startRemakeJobToken(projectId)
  const startedAt = now()
  await updateRemakeProjectJob(projectId, {
    type: 'dub', episodeId, status: 'running', progress: 8,
    message: '正在提交 DramaDub 音轨分离与多角色译制…', startedAt, updatedAt: startedAt,
  }, token)

  try {
    const outDir = path.join(STORAGE_ROOT, 'remake', String(projectId), `ep_${episodeId}`, 'dub')
    await fsp.mkdir(outDir, { recursive: true })
    const outMixAbs = path.join(outDir, `dubbed_mix_${Date.now()}.mp3`)
    const videoInput480p = await ensureRemakeDubInputVideo480p(episode.sourceVideoPath, outDir)

    const res = await runDramaDubVideoTask({
      config: {
        id: audioCfg.id ?? 0,
        name: audioCfg.provider || 'dramadub',
        provider: audioCfg.provider,
        baseUrl: audioCfg.baseUrl,
        apiKey: audioCfg.apiKey,
        model: 'dramadub',
      },
      projectId,
      videoInput: videoInput480p,
      targetLanguageCode: project.targetLanguage.toLowerCase().startsWith('en') ? 'en' : project.targetLanguage,
      glossaries: parseGlossaryLines(project.glossaryText),
      onProgress: async (pct, msg) => {
        await updateRemakeProjectJob(projectId, {
          type: 'dub', episodeId, status: 'running',
          progress: Math.min(92, Math.max(10, Math.round(pct))),
          message: msg || 'DramaDub 音轨译制中…', startedAt, updatedAt: now(),
        }, token)
      },
    })
    await fsp.writeFile(outMixAbs, res.audioBuffer)

    const dubbedAudioRel = toRelPath(outMixAbs)
    const cues: RemakeDubCue[] = (res.cues || []).map((c, idx) => ({
      index: idx + 1,
      startSec: c.startSec,
      endSec: c.endSec,
      sourceText: c.sourceText || undefined,
      targetText: c.targetText,
    }))

    // 若原片可抽干声，一并落盘供角色音色提取与 OS 混音
    await db.update(schema.remakeEpisodes)
      .set({
        dubbedAudioPath: dubbedAudioRel,
        dubCuesJson: JSON.stringify(cues),
        updatedAt: now(),
      })
      .where(eq(schema.remakeEpisodes.id, episodeId))

    await updateRemakeProjectJob(projectId, {
      type: 'dub', episodeId, status: 'completed', progress: 100,
      message: `译制完成，共提取 ${cues.length} 条对齐台词`, startedAt, updatedAt: now(),
    }, token)

    return {
      dubbedAudioPath: dubbedAudioRel,
      dryVocalPath: episode.dryVocalPath || null,
      bgmAudioPath: episode.bgmAudioPath || null,
      cueCount: cues.length,
    }
  } catch (err: any) {
    await updateRemakeProjectJob(projectId, {
      type: 'dub', episodeId, status: 'failed', progress: 0,
      message: err?.message || '自动译制失败', startedAt, updatedAt: now(), error: err?.message || String(err),
    }, token)
    throw err
  }
}

/**
 * 为角色生成跨集锁定的剧情换装定妆照（彻底替代 face_only 纯文字盲猜）
 */
export async function generateRemakeCharacterLookSheet(opts: {
  projectId: number
  characterId: number
  lookId: string
  label: string
  outfitDesc: string
  sceneTags?: string[]
  sourceRefPath?: string | null
  episodeNo?: number
  isCancelled?: () => boolean
}): Promise<RemakeLookAsset> {
  const [project] = await db.select().from(schema.remakeProjects).where(eq(schema.remakeProjects.id, opts.projectId))
  const [char] = await db.select().from(schema.remakeCharacters).where(eq(schema.remakeCharacters.id, opts.characterId))
  if (!project || !char || char.projectId !== opts.projectId) throw new Error('角色不存在')

  const baseImg = char.baseImagePath && fs.existsSync(toAbsPath(char.baseImagePath)) ? char.baseImagePath : null
  if (!baseImg) throw new Error(`角色「${char.name}」尚未从资产库选角或上传基准照，请先选定演员`)

  const refImgs: string[] = [baseImg]
  const hasOrigRef = Boolean(opts.sourceRefPath && fs.existsSync(toAbsPath(opts.sourceRefPath)))
  if (hasOrigRef && opts.sourceRefPath) refImgs.push(opts.sourceRefPath)

  const prompt = [
    `高品质影视剧角色换装定妆设定图（白底干净影棚灯光，左侧正脸近景特写 + 右侧全身正面站姿，${project.targetLocale || '欧美写实电影质感短剧'}）。`,
    `严格锁死参考图1中欧美演员「${char.name}」的五官骨相、瞳色、肤质、发色、身材比例与年龄感，100% 是同一个人。`,
    hasOrigRef
      ? `参考图2中人物在该场剧情里的服装版型、配色、伤痕/湿润/做旧细节，彻底去掉图1原本不合场景的日常服，为该欧美演员完整换装为：${opts.label}（${opts.outfitDesc}）。`
      : `彻底替换掉图1原本的服装，为该欧美演员完整换装为：${opts.label}（${opts.outfitDesc}）。`,
    '构图整洁，绝对不要出现任何文字、标签、编号、水印、原片东亚人脸或多余路人。',
  ].join('\n')

  const taskId = await generateImage({
    prompt,
    referenceImages: refImgs,
    size: '1920x1920',
  })
  const rawRel = await waitForSysImageTask(taskId, 180_000, opts.isCancelled)
  const cleanLookId = slugifyAssetKey(opts.lookId, 'look')
  const savedRel = await copyAssetToRemakeDir(
    rawRel,
    opts.projectId,
    'looks',
    `char_${char.id}_${cleanLookId}_${Date.now()}`,
  )

  const looks = parseJsonSafe<RemakeLookAsset[]>(char.lookSheetsJson, [])
  const existingIdx = looks.findIndex(l => l.lookId === cleanLookId)
  const epNo = opts.episodeNo || 1
  const nextLook: RemakeLookAsset = {
    lookId: cleanLookId,
    label: opts.label.trim() || cleanLookId,
    sceneTags: Array.isArray(opts.sceneTags) ? opts.sceneTags : [],
    outfitDesc: opts.outfitDesc.trim(),
    sourceRefPath: opts.sourceRefPath || (existingIdx >= 0 ? looks[existingIdx].sourceRefPath : null) || null,
    imagePath: savedRel,
    createdInEpisodeNo: existingIdx >= 0 ? looks[existingIdx].createdInEpisodeNo : epNo,
    usedEpisodes: Array.from(new Set([...(existingIdx >= 0 ? (looks[existingIdx].usedEpisodes || []) : []), epNo])),
    updatedAt: now(),
  }
  if (existingIdx >= 0) looks[existingIdx] = nextLook
  else looks.push(nextLook)

  await db.update(schema.remakeCharacters)
    .set({ lookSheetsJson: JSON.stringify(looks), updatedAt: now() })
    .where(eq(schema.remakeCharacters.id, char.id))

  return nextLook
}

/**
 * 生成跨集锁定的本土化欧美场景母版（零人物、零中文字幕/招牌）
 */
export async function generateRemakeSceneMaster(opts: {
  projectId: number
  sceneId: number
  width?: number
  height?: number
  isCancelled?: () => boolean
}): Promise<string> {
  const [project] = await db.select().from(schema.remakeProjects).where(eq(schema.remakeProjects.id, opts.projectId))
  const [scene] = await db.select().from(schema.remakeScenes).where(eq(schema.remakeScenes.id, opts.sceneId))
  if (!project || !scene || scene.projectId !== opts.projectId) throw new Error('场景不存在')

  const refImgs: string[] = []
  if (scene.sourceAnchorPath && fs.existsSync(toAbsPath(scene.sourceAnchorPath))) {
    refImgs.push(scene.sourceAnchorPath)
  }

  const prompt = [
    `电影级影视空景母版概念实拍图（${project.targetLocale || '欧美写实电影质感短剧'}${project.sceneStyle ? `，${project.sceneStyle}` : ''}）。`,
    refImgs.length
      ? '参考图仅用于提取空间建筑格局、地貌与主光方向；若参考图中包含前景人物/角色特写或底部中文硬字幕，必须彻底忽略并擦除，仅将背景环境深度欧美本土化重绘为纯净无人宽景。'
      : '生成宽广清晰的欧美电影级实景空景。',
    `场景名称与氛围：${scene.name}（${scene.lightingMood || '电影自然光影'}）。`,
    scene.enPrompt ? `细节要求：${scene.enPrompt}。` : '',
    '绝对红线：画面中严禁出现任何人物/演员/手部/倒影人像；彻底擦除全部中文字幕、中文花字、中文招牌与水印；无边框、无拼图。',
  ].filter(Boolean).join('\n')

  const taskId = await generateImage({
    prompt,
    referenceImages: refImgs.length ? refImgs : undefined,
    size: inferImageSize(opts.width, opts.height),
  })
  const rawRel = await waitForSysImageTask(taskId, 180_000, opts.isCancelled)
  const savedRel = await copyAssetToRemakeDir(
    rawRel,
    opts.projectId,
    'scenes',
    `scene_${scene.id}_${Date.now()}`,
  )

  await db.update(schema.remakeScenes)
    .set({ masterImagePath: savedRel, updatedAt: now() })
    .where(eq(schema.remakeScenes.id, scene.id))

  return savedRel
}

/**
 * 生成跨集核心三维道具标准白底参考图卡（Hero Prop Card）
 */
export async function generateRemakePropMaster(opts: {
  projectId: number
  propId: number
  isCancelled?: () => boolean
}): Promise<string> {
  const [project] = await db.select().from(schema.remakeProjects).where(eq(schema.remakeProjects.id, opts.projectId))
  const [prop] = await db.select().from(schema.remakeProps).where(eq(schema.remakeProps.id, opts.propId))
  if (!project || !prop || prop.projectId !== opts.projectId) throw new Error('道具不存在')

  const refImgs: string[] = []
  if (prop.sourceCropPath && fs.existsSync(toAbsPath(prop.sourceCropPath))) {
    refImgs.push(prop.sourceCropPath)
  }

  const prompt = [
    `影视道具标准设定参考图（纯净浅灰白摄影棚背景，三点布光，清晰呈现物体完整材质、色号、纹理与比例细节，${project.targetLocale || '欧美写实电影质感'}）。`,
    `目标三维实体道具：${prop.name}（类型：${prop.category}）。`,
    prop.description ? `外观细节：${prop.description}。` : '',
    prop.stateNotes ? `当前状态：${prop.stateNotes}。` : '',
    '绝对红线：仅画此单一道具，严禁出现人手、人物、中文文字、商标水印或杂乱背景。',
  ].filter(Boolean).join('\n')

  const taskId = await generateImage({
    prompt,
    referenceImages: refImgs.length ? refImgs : undefined,
    size: '1536x1536',
  })
  const rawRel = await waitForSysImageTask(taskId, 180_000, opts.isCancelled)
  const savedRel = await copyAssetToRemakeDir(
    rawRel,
    opts.projectId,
    'props',
    `prop_${prop.id}_${Date.now()}`,
  )

  await db.update(schema.remakeProps)
    .set({ masterImagePath: savedRel, updatedAt: now() })
    .where(eq(schema.remakeProps.id, prop.id))

  return savedRel
}

/**
 * 根据项目口型与音轨策略推导分段默认 audio_mode
 */
export function deriveRemakeSegmentAudioMode(
  audioStrategy: string | null | undefined,
  dialogueLines: RemakeDialogueLine[],
  isUnmannedShot = false,
): RemakeSegmentAudioMode {
  if (audioStrategy === 'external_dub_all' || isUnmannedShot) {
    return 'external_dub_os'
  }
  const hasOnscreenSpoken = dialogueLines.some(
    l => l.mode === 'spoken' && (l.visibility === 'onscreen' || l.visibility === 'partial_offscreen'),
  )
  return hasOnscreenSpoken ? 'native_spoken' : 'external_dub_os'
}

/**
 * 重新编译单个分段并写回 compiledPrompt（换演员/换造型/改台词/改场景/切换模式后即时同步）
 */
export async function recompileRemakeSegmentPrompt(
  segmentId: number,
  modelOverride?: string,
  refModeOverride?: 'edit' | 'reference',
  options?: { persist?: boolean },
) {
  const [segment] = await db.select().from(schema.remakeSegments).where(eq(schema.remakeSegments.id, segmentId))
  if (!segment) throw new Error('分段不存在')
  const [project] = await db.select().from(schema.remakeProjects).where(eq(schema.remakeProjects.id, segment.projectId))
  const [episode] = await db.select().from(schema.remakeEpisodes).where(eq(schema.remakeEpisodes.id, segment.episodeId))
  if (!project || !episode) throw new Error('项目或剧集不存在')

  const allChars = await db.select().from(schema.remakeCharacters).where(eq(schema.remakeCharacters.projectId, project.id))
  const allScenes = await db.select().from(schema.remakeScenes).where(eq(schema.remakeScenes.projectId, project.id))
  const allProps = await db.select().from(schema.remakeProps).where(eq(schema.remakeProps.projectId, project.id))
  const charMap = new Map(allChars.map(c => [c.id, c]))
  const sceneMap = new Map(allScenes.map(s => [s.id, s]))
  const propMap = new Map(allProps.map(p => [p.id, p]))

  const activeBindings = parseJsonSafe<RemakeSegmentCharacterBinding[]>(segment.activeCharactersJson, [])
  const boundChars: PromptBoundCharacter[] = []
  for (const ab of activeBindings) {
    const ch = charMap.get(ab.characterId)
    if (!ch) continue
    const looks = parseJsonSafe<RemakeLookAsset[]>(ch.lookSheetsJson, [])
    const matchedLook = looks.find(l => l.lookId === ab.lookId) || null
    const resolvedImg = (matchedLook?.imagePath && fs.existsSync(toAbsPath(matchedLook.imagePath)))
      ? matchedLook.imagePath
      : (ch.baseImagePath && fs.existsSync(toAbsPath(ch.baseImagePath)) ? ch.baseImagePath : null)
    const resolvedVoice = (ch.voiceSamplePath && fs.existsSync(toAbsPath(ch.voiceSamplePath)))
      ? ch.voiceSamplePath
      : null
    boundChars.push({
      characterId: ch.id,
      charKey: ch.charKey,
      name: ch.name,
      lookId: ab.lookId || 'base',
      lookAsset: matchedLook,
      imagePath: resolvedImg,
      voiceSamplePath: resolvedVoice,
      originalLocator: ab.originalLocator || ch.originalVisualLocator || ch.name,
    })
  }

  const boundScenes: PromptBoundScene[] = []
  for (const sid of [segment.primarySceneId, segment.secondarySceneId]) {
    if (!sid) continue
    const sc = sceneMap.get(sid)
    if (!sc || boundScenes.some(b => b.sceneId === sc.id)) continue
    boundScenes.push({
      sceneId: sc.id,
      sceneKey: sc.sceneKey,
      name: sc.name,
      lightingMood: sc.lightingMood || '',
      masterImagePath: sc.masterImagePath && fs.existsSync(toAbsPath(sc.masterImagePath)) ? sc.masterImagePath : null,
    })
  }

  const projectMemory = parseJsonSafe<RemakeDirectorMemory | null>(project.directorMemoryJson, null)
  const epLedger = parseJsonSafe<RemakeContinuityLedger | null>(episode.continuityLedgerJson, null)
  const propIds = parseJsonSafe<number[]>(segment.activePropIdsJson, [])
  const boundProps: PromptBoundProp[] = propIds
    .map(id => propMap.get(id))
    .filter((p): p is typeof allProps[number] => Boolean(p))
    .map(p => ({
      propId: p.id,
      propKey: p.propKey,
      name: p.name,
      category: p.category,
      description: p.description || '',
      masterImagePath: p.masterImagePath && fs.existsSync(toAbsPath(p.masterImagePath)) ? p.masterImagePath : null,
      stateNotes: resolveEpisodePropStateNotes({
        propKey: p.propKey,
        propName: p.name,
        fallbackNotes: p.stateNotes,
        episodeNo: episode.episodeNo,
        directorMemory: projectMemory,
        continuityLedger: epLedger,
      }),
    }))

  // 仅当本集判定为「紧接上集尾帧无缝衔接」时，才向开场段注入上集结尾状态约束；
  // 若为非衔接跳切/换场（如深海切回豪门客厅），严禁把上集海难/战损状态强行污染进新场！
  let continuityNote = ''
  const epLink = parseJsonSafe<RemakeEpisodeContinuityLink | null>(episode.continuityLinkJson, null)
  const shouldInheritPrevEnding = epLink
    ? epLink.mode === 'seamless_continuation'
    : (episode.episodeNo > 1 && segment.segmentIndex === 1)

  if (episode.episodeNo > 1 && segment.segmentIndex <= 2 && shouldInheritPrevEnding) {
    const primarySceneKey = boundScenes[0]?.sceneKey || ''
    const isInheritedScene = !epLink?.inheritedSceneKeys?.length
      || !primarySceneKey
      || epLink.inheritedSceneKeys.includes(primarySceneKey)
    if (segment.segmentIndex === 1 || isInheritedScene) {
      const [prevEp] = await db.select().from(schema.remakeEpisodes)
        .where(and(eq(schema.remakeEpisodes.projectId, project.id), lt(schema.remakeEpisodes.episodeNo, episode.episodeNo)))
        .orderBy(desc(schema.remakeEpisodes.episodeNo))
        .limit(1)
      if (prevEp?.continuityLedgerJson) {
        const ledger = parseJsonSafe<RemakeContinuityLedger | null>(prevEp.continuityLedgerJson, null)
        if (ledger?.endingSummary) {
          const activeCharKeys = new Set(boundChars.map(c => c.charKey.toLowerCase()))
          const injuries = (ledger.characterStates || [])
            .filter(cs => cs.injuryOrCondition && (!activeCharKeys.size || activeCharKeys.has(slugifyAssetKey(cs.charKey || cs.name, 'char'))))
            .map(cs => `${cs.name}：${cs.injuryOrCondition}`)
            .join('；')
          continuityNote = `紧接第 ${prevEp.episodeNo} 集结尾无缝延续（${ledger.endingSummary}）${injuries ? `；保留连续伤痕/造型状态：${injuries}` : ''}`
        }
      }
    }
  }

  const projSettings = parseRemakeSettings(project.settingsJson)
  const prevCompiledInputs = parseJsonSafe<RemakeCompiledInputsPayload | null>(segment.compiledInputsJson, null)
  const effectiveModel = modelOverride || project.videoModel
  const effectiveRefMode: 'edit' | 'reference' =
    refModeOverride || prevCompiledInputs?.referenceMode || projSettings.referenceMode || 'edit'
  const compiled = buildRemakeVideoEditPrompt({
    model: effectiveModel,
    referenceMode: effectiveRefMode,
    aspectRatio: episode.aspectRatio || '9:16',
    targetLanguage: project.targetLanguage || 'English',
    targetLocale: project.targetLocale || '欧美写实电影质感短剧',
    sceneStyle: project.sceneStyle || '',
    episodeGenreAndTone: episode.episodeGenreAndTone || '',
    segmentIndex: segment.segmentIndex,
    startSec: segment.startSec,
    endSec: segment.endSec,
    durationSec: segment.durationSec,
    audioMode: (segment.audioMode as RemakeSegmentAudioMode) || 'external_dub_os',
    sourceSilentClipPath: segment.sourceClipPath && fs.existsSync(toAbsPath(segment.sourceClipPath)) ? segment.sourceClipPath : null,
    characters: boundChars,
    scenes: boundScenes,
    props: boundProps,
    dialogueLines: parseJsonSafe<RemakeDialogueLine[]>(segment.dialogueLinesJson, []),
    directorPlan: parseJsonSafe<RemakeSegmentDirectorPlan | null>(segment.directorPlanJson, null),
    continuityNote,
  })

  if ((!modelOverride && !refModeOverride) || options?.persist === true) {
    const inputsPayload: RemakeCompiledInputsPayload = {
      model: effectiveModel,
      referenceMode: effectiveRefMode,
      inputs: compiled.inputs,
      missingAssets: compiled.missingAssets,
    }
    await db.update(schema.remakeSegments)
      .set({
        compiledPrompt: compiled.prompt,
        compiledInputsJson: JSON.stringify(inputsPayload),
        updatedAt: now(),
      })
      .where(eq(schema.remakeSegments.id, segment.id))
  }

  return compiled
}

/**
 * 核心入口：多模态音画拉片 + 跨集资产圣经自动查重复用（Pass 1 跨集对齐 + Pass 2 分段等拍对译）
 */
export async function analyzeRemakeEpisode(
  projectId: number,
  episodeId: number,
  opts?: { directorModelOverride?: string; forceRetranscribe?: boolean },
): Promise<{
  segmentCount: number
  reusedLooks: number
  newLooks: number
  reusedScenes: number
  newScenes: number
  reusedProps: number
  newProps: number
  directorModelUsed: string
  continuityMode: EpisodeContinuityMode
}> {
  const [project] = await db.select().from(schema.remakeProjects).where(eq(schema.remakeProjects.id, projectId))
  const [episode] = await db.select().from(schema.remakeEpisodes).where(eq(schema.remakeEpisodes.id, episodeId))
  if (!project || !episode || episode.projectId !== projectId) throw new Error('剧集不存在')
  if (!episode.sourceVideoPath || !fs.existsSync(toAbsPath(episode.sourceVideoPath))) {
    throw new Error('请先上传本集原片视频')
  }

  const directorModel = normalizeRemakeDirectorModel(opts?.directorModelOverride || project.directorModel)
  const settings = parseRemakeSettings(project.settingsJson)
  const existingMemory = parseJsonSafe<RemakeDirectorMemory | null>(project.directorMemoryJson, null)
  const glossaryItems = parseGlossaryTextItems(project.glossaryText)
  const token = startRemakeJobToken(projectId)
  const startedAt = now()
  const epDir = path.join(STORAGE_ROOT, 'remake', String(projectId), `ep_${episodeId}`)
  const segDir = path.join(epDir, 'segments')
  await fsp.mkdir(segDir, { recursive: true })

  await updateRemakeProjectJob(projectId, {
    type: 'analyze', episodeId, status: 'running', progress: 8,
    message: `[${directorModel}] 正在解析原片黑场转场与智能分段…`, startedAt, updatedAt: startedAt,
  }, token)

  try {
    const absVideo = toAbsPath(episode.sourceVideoPath)
    const probe = await probeSourceVideo(absVideo)
    const aspectRatio = inferAspectRatio(probe.width, probe.height)
    const posterRelAuto = episode.posterPath || await extractVideoPoster(episode.sourceVideoPath).catch(() => null)

    // 1) 先听写/整理细粒度单句对白时间轴（再结合 speechSpans 做对白避让分段，杜绝切点劈断角色连续说话！）
    let cues = opts?.forceRetranscribe ? [] : parseJsonSafe<RemakeDubCue[]>(episode.dubCuesJson, [])
    if (!cues.length) {
      const audioSourceAbs = (episode.dryVocalPath && fs.existsSync(toAbsPath(episode.dryVocalPath)))
        ? toAbsPath(episode.dryVocalPath)
        : (episode.dubbedAudioPath && fs.existsSync(toAbsPath(episode.dubbedAudioPath)))
          ? toAbsPath(episode.dubbedAudioPath)
          : absVideo
      await updateRemakeProjectJob(projectId, {
        type: 'analyze', episodeId, status: 'running', progress: 14,
        message: `[${directorModel}] 正在带前序记忆细粒度听写并翻译本集对白时间轴…`, startedAt, updatedAt: now(),
      }, token)
      const prevAudioCtx: ReplaceEpisodeAudioContext[] = (existingMemory?.episodeLogs || [])
        .filter(e => e.episodeNo < episode.episodeNo)
        .map(e => ({
          episode_no: e.episodeNo,
          episode_title: e.title,
          episode_summary: `${e.plotSummary}（结尾状态：${e.endingState}）`,
          characters: (existingMemory?.characterMemories || []).map(c => ({
            name: c.name,
            suggested_translation: c.name,
            role_note: c.rolePosition,
          })),
          updated_at: e.updatedAt,
        }))
      const tr = await runAudioUnderstandingAndTranslation({
        filePath: audioSourceAbs,
        mode: 'episode_translate',
        targetLanguage: project.targetLanguage,
        previousGlossary: glossaryItems,
        previousEpisodesContext: prevAudioCtx,
        includeUtterances: true,
        model: directorModel,
      }).catch(() => null)
      if (tr?.utterances?.length) {
        cues = tr.utterances.map((u, i) => ({
          index: i + 1,
          startSec: Math.max(0, Number(u.start_sec || 0)),
          endSec: Math.max(Number(u.start_sec || 0) + 0.3, Number(u.end_sec || 0)),
          speaker: u.speaker || undefined,
          sourceText: u.source_text || undefined,
          targetText: String(u.target_text || u.source_text || '').trim(),
        })).filter(c => c.targetText)
      }
    }
    if (cues.length) {
      cues = splitOversizedDialogueCues(cues, 6.5)
      await db.update(schema.remakeEpisodes)
        .set({ dubCuesJson: JSON.stringify(cues), updatedAt: now() })
        .where(eq(schema.remakeEpisodes.id, episodeId))
    }

    // 2) 黑场检测 + 镜头切点 + 场景硬切 + 对白区间避让 → 严控 Seedance 2.0/2.6 分段 ≤ maxSec
    const maxSec = (isSeedanceModel(project.videoModel) && !isSeedance25Model(project.videoModel))
      ? Math.min(14.8, settings.maxSegmentSec)
      : settings.maxSegmentSec

    const [rawCuts, blackTransitions] = await Promise.all([
      detectSceneCuts(absVideo, 0.22).catch(() => [] as number[]),
      detectBlackTransitions(absVideo, 0.08, 0.18).catch(() => []),
    ])
    const hardBreaks = await detectHardSceneBreakCuts(absVideo, rawCuts, probe.durationSec).catch(() => [] as number[])
    const snapped = snapCutsToBlackTransitions(rawCuts, hardBreaks, blackTransitions, probe.durationSec)
    const planned = planSegments(snapped.cuts, probe.durationSec, maxSec, {
      mode: 'merged',
      hardBreakCutsSec: snapped.hardBreaks,
      blackTransitions,
      speechSpans: cues.map(c => ({ startSec: c.startSec, endSec: c.endSec })),
    })

    await updateRemakeProjectJob(projectId, {
      type: 'analyze', episodeId, status: 'running', progress: 22,
      message: `正在切分 ${planned.length} 个静音编辑段与高精拼图…`, startedAt, updatedAt: now(),
    }, token)

    // 2) 为每段切静音 -an 参考视频 + 3x3 拼图 + 音频切片
    const segMedia: Array<{
      idx: number
      startSec: number
      endSec: number
      durationSec: number
      subShots: Array<{ startSec: number; endSec: number }>
      silentClipRel: string
      dubClipRel: string | null
      contactSheetRel: string
      audioLiteAbs: string | null
    }> = []

    const dubAudioAbs = (episode.dubbedAudioPath && fs.existsSync(toAbsPath(episode.dubbedAudioPath)))
      ? toAbsPath(episode.dubbedAudioPath)
      : null
    const clampSeedanceAudio = isSeedanceModel(project.videoModel) && !isSeedance25Model(project.videoModel)

    for (let i = 0; i < planned.length; i++) {
      if (!isRemakeJobActive(projectId, token)) throw new Error('任务已被取消')
      const p = planned[i]
      const segDur = Math.max(0.2, Math.round((p.endSec - p.startSec) * 1000) / 1000)
      const idx = i + 1
      const pad = String(idx).padStart(2, '0')
      const silentAbs = path.join(segDir, `seg${pad}_silent.mp4`)
      const sheetAbs = path.join(segDir, `seg${pad}_sheet.jpg`)
      const audioLiteAbs = path.join(segDir, `seg${pad}_av_lite.mp3`)
      const dubClipAbs = path.join(segDir, `seg${pad}_dub.mp3`)

      await cutSilentEditClip(absVideo, p.startSec, segDur, silentAbs, probe.width, probe.height)
      await buildContactSheet3x3(silentAbs, segDur, sheetAbs)
      const gotAudioLite = await extractSegmentAudioLiteMp3(
        dubAudioAbs || absVideo,
        p.startSec,
        segDur,
        audioLiteAbs,
      ).catch(() => false)

      let dubClipRel: string | null = null
      if (dubAudioAbs) {
        await cutSegmentDubAudio(dubAudioAbs, p.startSec, segDur, dubClipAbs, clampSeedanceAudio).catch(() => {})
        if (fs.existsSync(dubClipAbs)) dubClipRel = toRelPath(dubClipAbs)
      }

      segMedia.push({
        idx,
        startSec: p.startSec,
        endSec: p.endSec,
        durationSec: segDur,
        subShots: deriveSubShotsFromCuts(p.startSec, p.endSec, snapped.cuts),
        silentClipRel: toRelPath(silentAbs),
        dubClipRel,
        contactSheetRel: toRelPath(sheetAbs),
        audioLiteAbs: gotAudioLite ? audioLiteAbs : null,
      })
    }

    // 3) 读取现有「跨集资产圣经」（前序集已沉淀的所有角色+造型、场景、道具、连续状态账本）
    const existingChars = await db.select().from(schema.remakeCharacters)
      .where(eq(schema.remakeCharacters.projectId, projectId))
      .orderBy(asc(schema.remakeCharacters.id))
    const existingScenes = await db.select().from(schema.remakeScenes)
      .where(eq(schema.remakeScenes.projectId, projectId))
      .orderBy(asc(schema.remakeScenes.id))
    const existingProps = await db.select().from(schema.remakeProps)
      .where(eq(schema.remakeProps.projectId, projectId))
      .orderBy(asc(schema.remakeProps.id))
    const [prevEpisode] = await db.select().from(schema.remakeEpisodes)
      .where(and(eq(schema.remakeEpisodes.projectId, projectId), lt(schema.remakeEpisodes.episodeNo, episode.episodeNo)))
      .orderBy(desc(schema.remakeEpisodes.episodeNo))
      .limit(1)

    await updateRemakeProjectJob(projectId, {
      type: 'analyze', episodeId, status: 'running', progress: 42,
      message: `[${directorModel}] Pass 1：回顾跨集导演记忆、比对上集尾帧判定衔接关系与资产复用…`, startedAt, updatedAt: now(),
    }, token)

    // 提前抽取本集首帧、尾帧与轻量全集音频（让全模态导演在 Pass 1 既看清首尾衔接，又听完本集全声！）
    const headAbs = path.join(epDir, 'source_first_frame.jpg')
    const tailAbs = path.join(epDir, 'source_last_frame.jpg')
    const epAudioLiteAbs = path.join(epDir, 'ep_overview_av_lite.mp3')
    await Promise.all([
      extractSegmentKeyframe(absVideo, headAbs, Math.min(0.4, Math.max(0.05, probe.durationSec * 0.05))).catch(() => {}),
      extractSegmentKeyframe(absVideo, tailAbs, Math.max(0.1, probe.durationSec - 0.15)).catch(() => {}),
      extractSegmentAudioLiteMp3(absVideo, 0, Math.min(200, probe.durationSec), epAudioLiteAbs).catch(() => false),
    ])

    // Pass 1 视觉证据拼装：上集尾帧（仅用于首尾衔接比对，非本集画面）+ 本集首帧 + 均匀覆盖本集的最多 5 张 3×3 拼图 + 本集尾帧
    // （严禁把前序集的无关历史场景图片混入 Pass 1 图槽，避免模型误将历史档案图当成本集闪回画面）
    const p1Images: Array<{ label: string; absPath: string }> = []
    if (prevEpisode?.lastFramePath && fs.existsSync(toAbsPath(prevEpisode.lastFramePath))) {
      p1Images.push({
        label: `【非本集画面 · 仅作对照】上集 EP${prevEpisode.episodeNo} 结尾尾帧（仅用来判断本集首帧是否衔接，严禁当成本集出现的画面或角色）`,
        absPath: toAbsPath(prevEpisode.lastFramePath),
      })
    }
    if (fs.existsSync(headAbs)) {
      p1Images.push({
        label: `【本集 EP${episode.episodeNo} 开场首帧 (0.4s) · 与上集尾帧比对时空衔接】`,
        absPath: headAbs,
      })
    }
    const maxOverviewSheets = 5
    const stepOverview = Math.max(1, Math.ceil(segMedia.length / maxOverviewSheets))
    let addedSheets = 0
    for (let i = 0; i < segMedia.length && addedSheets < maxOverviewSheets; i += stepOverview) {
      p1Images.push({
        label: `【本集画面】第${segMedia[i].idx}段 3×3 分镜拼图 (${segMedia[i].startSec.toFixed(1)}s-${segMedia[i].endSec.toFixed(1)}s)`,
        absPath: toAbsPath(segMedia[i].contactSheetRel),
      })
      addedSheets += 1
    }
    if (fs.existsSync(tailAbs)) {
      p1Images.push({
        label: `【本集 EP${episode.episodeNo} 结尾尾帧 · 记录留给下一集】`,
        absPath: tailAbs,
      })
    }

    const bibleContext = {
      director_series_memory: existingMemory
        ? {
            seriesPremise: existingMemory.seriesPremise,
            visualStyleBible: existingMemory.visualStyleBible,
            characterMemories: existingMemory.characterMemories,
            sceneMemories: existingMemory.sceneMemories,
            propMemories: existingMemory.propMemories,
            recentEpisodes: existingMemory.episodeLogs.filter(e => e.episodeNo < episode.episodeNo).slice(-8),
          }
        : null,
      existing_characters: existingChars.map(c => ({
        charKey: c.charKey,
        name: c.name,
        speakerLabel: c.speakerLabel,
        gender: c.gender,
        originalVisualLocator: c.originalVisualLocator,
        existingLooks: parseJsonSafe<RemakeLookAsset[]>(c.lookSheetsJson, []).map(l => ({
          lookId: l.lookId,
          label: l.label,
          outfitDesc: l.outfitDesc,
          sceneTags: l.sceneTags,
          usedEpisodes: l.usedEpisodes || [l.createdInEpisodeNo],
        })),
      })),
      existing_scenes: existingScenes.map(s => ({
        sceneKey: s.sceneKey,
        name: s.name,
        lightingMood: s.lightingMood,
        firstEpisodeNo: s.firstEpisodeNo,
        usedEpisodes: parseJsonSafe<number[]>(s.usedEpisodesJson, [s.firstEpisodeNo]),
      })),
      existing_props: existingProps.map(p => ({
        propKey: p.propKey,
        name: p.name,
        category: p.category,
        description: p.description,
        stateNotes: p.stateNotes,
      })),
      previous_episode_ledger: prevEpisode?.continuityLedgerJson
        ? parseJsonSafe<RemakeContinuityLedger | null>(prevEpisode.continuityLedgerJson, null)
        : null,
    }

    const p1ImageB64s: string[] = []
    const p1LabelLines: string[] = []
    for (const img of p1Images) {
      if (fs.existsSync(img.absPath)) {
        p1ImageB64s.push((await fsp.readFile(img.absPath)).toString('base64'))
        p1LabelLines.push(`图${p1ImageB64s.length}：${img.label}`)
      }
    }
    const p1AudioB64 = fs.existsSync(epAudioLiteAbs)
      ? (await fsp.readFile(epAudioLiteAbs)).toString('base64')
      : null

    const p1FullPrompt =
      '你是工业级出海短剧跨集连续性总导演（Pass 1 剧集记忆回顾 + 跨集衔接判定 + 资产圣经建档）。'
      + '你同时具备视觉与听觉能力（下方附带本集关键帧/3×3拼图、上集尾帧、历史场景锚点图以及本集完整音频）。\n'
      + '核心导演职责：\n'
      + '1. 【严格区分衔接与非衔接】：\n'
      + '   - 若本集是第 1 集，continuityFromPrev.mode 设为 "series_opening"。\n'
      + '   - 若本集开场紧接上一集尾帧的同一时空/同一场景（人物衣着、伤痕、光影、地点直接延续），设为 "seamless_continuation"，并**必须原样沿用**上一集结尾的 sceneKey 与人物 lookId。\n'
      + '   - 若本集开场发生时空跳切/换场（例如从前序集的户外危急场切到室内会客厅或另一条支线），设为 "scene_cut_non_contiguous"：**严禁盲目继承上集末尾的场景与衣服**，应为换装后的角色建新 lookId（或复用历史同场景旧 lookId）；但若本集中出现前序集出现过的任何历史角色、服装、场景、核心道具，仍必须跨集复用其已有 key！\n'
      + '   - 若本集包含回忆闪回或双线交织（部分段落回到前序集历史场景/服装，部分为新场），设为 "flashback_or_mixed"。\n'
      + '2. 【全剧人物/造型/场景/道具死锁复用与严禁幻觉】：\n'
      + '   - 严禁把标注为【非本集画面】的上集尾帧或历史文字记忆中未在本集真实出镜的角色/场景/道具登记到本集！仅登记在本集首帧、本集3×3分镜拼图、本集尾帧或本集音频中**真实出现**的人物、场景与道具。\n'
      + '   - 人物英文名必须严格遵循【术语表】，charKey 统一用小写英文名（如 char_a / char_b），严禁同一人物在不同集改名或建重复 charKey！\n'
      + '   - 若同一角色在本集或跨集存在明显不同的服装/战损状态（如日常正装 vs 特定场景装 vs 受伤战损装），应分别登记清晰独立的 lookId；只要与【已有剧集资产圣经】中的同角色同款服装/地点/核心道具一致，**必须原样沿用已有 charKey / lookId / sceneKey / propKey 并设 reuseExisting=true**！\n'
      + '   - 严禁把屏幕 2D 中文字幕、人物名牌花字、系统弹窗登记为道具。\n'
      + '严格输出合法 JSON，不要 markdown 代码块。\n\n'
      + `输入图片索引：\n${p1LabelLines.join('\n')}\n\n`
      + `项目：${project.title} · 第 ${episode.episodeNo} 集（${episode.title}），总时长 ${probe.durationSec.toFixed(1)}s，共 ${segMedia.length} 段（编号 1..${segMedia.length}）。\n`
      + `全剧官方术语表（人名/地名必须严格一致）：\n${project.glossaryText || '(无)'}\n`
      + `导演对本剧的已有记忆与资产圣经（跨集必须优先查重复用！）：\n${JSON.stringify(bibleContext, null, 2)}\n`
      + `本集台词时间轴摘要：\n${JSON.stringify(cues.slice(0, 48), null, 2)}\n\n`
      + '请输出严格 JSON：\n'
      + '{\n'
      + '  "seriesPremise": "整部剧核心主线与人物冲突总记忆（2-3句，可基于前序记忆迭代补全）",\n'
      + '  "visualStyleBible": "全剧统一的欧美化电影摄影、色调与光影视觉规范",\n'
      + '  "episodeGenreAndTone": "本集题材与光影氛围一句话",\n'
      + '  "continuityFromPrev": {\n'
      + '    "mode": "series_opening | seamless_continuation | scene_cut_non_contiguous | flashback_or_mixed",\n'
      + '    "reason": "结合上集尾帧与本集首帧/音频证据，说明为何判定为衔接、非衔接跳切或闪回复用",\n'
      + '    "inheritsPrevEndingLook": true,\n'
      + '    "inheritedSceneKeys": ["scene_loc_a"],\n'
      + '    "reusedFromEpisodes": [1],\n'
      + '    "reusedAssetsSummary": "具体说明复用了哪几集的哪些造型/场景/道具"\n'
      + '  },\n'
      + '  "plotSummary": "本集完整剧情梗概（2-4句）",\n'
      + '  "openingState": "本集开场时空、地点、出场人物及服装状态",\n'
      + '  "endingState": "本集结尾定格时空、人物伤痕/服装/持物及悬念状态（留给下一集判断衔接）",\n'
      + '  "characters": [{"charKey":"lead_a","name":"LeadA","speakerLabel":"lead_a","gender":"female","rolePosition":"核心主角定位","relationships":"与其他核心角色的关系脉络","originalVisualLocator":"原片稳定外貌特征","anchorSec":10.5,"looks":[{"lookId":"look_scene_a","reuseExisting":true,"label":"本场专属造型名称","outfitDesc":"具体衣着配色、款式与伤痕/湿润状态","sceneTags":["scene_a"],"anchorSec":12.0}]}],\n'
      + '  "scenes": [{"sceneKey":"scene_loc_a","reuseExisting":true,"name":"主要场景中文名","spatialLayout":"空间格局、景深层次与核心环境元素","lightingMood":"电影光影与色温氛围","enPrompt":"Cinematic wide establishing shot of the target Westernized location, atmospheric lighting, realistic film texture, no people, no text","isCloseupOnly":false,"segmentIndices":[1,2,4]}],\n'
      + '  "props": [{"propKey":"prop_key_item","reuseExisting":true,"name":"核心三维实体道具名","category":"prop | vehicle | creature | injury_state","description":"核心道具外观、材质与尺度描述","status":"active","stateNotes":"当前完好/破损/被持有状态","anchorSec":15.0}],\n'
      + '  "continuityLedger": {"episodeNo":1,"characterStates":[{"charKey":"lead_a","name":"LeadA","activeLookId":"look_scene_a","injuryOrCondition":"体表状态与伤痕记录","holdingProps":["prop_key_item"]}],"propStates":[{"propKey":"prop_key_item","name":"核心三维实体道具名","status":"active","notes":"本集结束时道具状态"}],"endingSummary":"本集结尾画面状态一句话"}\n'
      + '}'

    const { data: p1, modelUsed: p1ModelUsed } = await callMultimodalAudioVisionJson<{
      seriesPremise?: string
      visualStyleBible?: string
      episodeGenreAndTone?: string
      continuityFromPrev?: {
        mode?: string
        reason?: string
        inheritsPrevEndingLook?: boolean
        inheritedSceneKeys?: string[]
        reusedFromEpisodes?: number[]
        reusedAssetsSummary?: string
      }
      plotSummary?: string
      openingState?: string
      endingState?: string
      characters?: Array<{
        charKey: string
        name: string
        speakerLabel?: string
        gender?: string
        rolePosition?: string
        relationships?: string
        originalVisualLocator?: string
        anchorSec?: number
        looks?: Array<{
          lookId: string
          reuseExisting?: boolean
          label: string
          outfitDesc: string
          sceneTags?: string[]
          anchorSec?: number
        }>
      }>
      scenes?: Array<{
        sceneKey: string
        reuseExisting?: boolean
        name: string
        spatialLayout?: string
        lightingMood?: string
        enPrompt?: string
        isCloseupOnly?: boolean
        segmentIndices?: number[]
      }>
      props?: Array<{
        propKey: string
        reuseExisting?: boolean
        name: string
        category?: string
        description?: string
        status?: string
        stateNotes?: string
        anchorSec?: number
      }>
      continuityLedger?: RemakeContinuityLedger
    }>(p1FullPrompt, p1ImageB64s, p1AudioB64, null, {
      preferredModel: directorModel,
      maxTokens: 10240,
      retries: 2,
      strictModel: true,
    })

    const continuityMode = normalizeContinuityMode(p1.continuityFromPrev?.mode, episode.episodeNo <= 1)
    const continuityLink: RemakeEpisodeContinuityLink = {
      mode: continuityMode,
      reason: sanitizeDirectorText(String(p1.continuityFromPrev?.reason || (episode.episodeNo <= 1 ? '全剧第 1 集开篇建档，建立全剧核心人物、造型、场景与道具基准记忆。' : '已完成跨集衔接与资产复用比对。'))),
      prevEpisodeNo: prevEpisode?.episodeNo ?? null,
      inheritsPrevEndingLook: episode.episodeNo > 1 && continuityMode === 'seamless_continuation'
        ? p1.continuityFromPrev?.inheritsPrevEndingLook !== false
        : Boolean(p1.continuityFromPrev?.inheritsPrevEndingLook),
      inheritedSceneKeys: Array.isArray(p1.continuityFromPrev?.inheritedSceneKeys)
        ? p1.continuityFromPrev!.inheritedSceneKeys.map(k => slugifyAssetKey(String(k), 'scene'))
        : [],
      reusedFromEpisodes: Array.isArray(p1.continuityFromPrev?.reusedFromEpisodes)
        ? Array.from(new Set(p1.continuityFromPrev!.reusedFromEpisodes.map(Number).filter(n => Number.isInteger(n) && n > 0 && n < episode.episodeNo))).sort((a, b) => a - b)
        : [],
      reusedAssetsSummary: sanitizeDirectorText(String(p1.continuityFromPrev?.reusedAssetsSummary || '')),
      openingState: sanitizeDirectorText(String(p1.openingState || '')),
      endingState: sanitizeDirectorText(String(p1.endingState || p1.continuityLedger?.endingSummary || '')),
      plotSummary: sanitizeDirectorText(String(p1.plotSummary || '')),
      directorModel: p1ModelUsed || directorModel,
      updatedAt: now(),
    }

    let reusedLooks = 0
    let newLooks = 0
    let reusedScenes = 0
    let newScenes = 0
    let reusedProps = 0
    let newProps = 0

    // 4) 合并写入跨集角色与造型注册表（remake_characters）
    const charByKey = new Map(existingChars.map(c => [c.charKey.toLowerCase(), c]))
    const activeCharRecords: Array<typeof schema.remakeCharacters.$inferSelect> = []

    for (const rc of (p1.characters || [])) {
      const cKey = slugifyAssetKey(rc.charKey || rc.name, 'char')
      const rcNameLower = String(rc.name || '').trim().toLowerCase()
      let charRow = charByKey.get(cKey)
        || (rcNameLower ? Array.from(charByKey.values()).find(c => c.name.trim().toLowerCase() === rcNameLower || (c.speakerLabel || '').trim().toLowerCase() === cKey) : undefined)
      const anchorSec = Math.max(0.2, Math.min(probe.durationSec - 0.2, Number(rc.anchorSec ?? 2.0)))

      if (!charRow) {
        const thumbAbs = path.join(STORAGE_ROOT, 'remake', String(projectId), 'chars', `${cKey}_src.jpg`)
        await fsp.mkdir(path.dirname(thumbAbs), { recursive: true })
        await extractSegmentKeyframe(absVideo, thumbAbs, anchorSec).catch(() => {})
        const thumbRel = fs.existsSync(thumbAbs) ? toRelPath(thumbAbs) : null
        if (thumbRel) await generateImageThumb(thumbRel).catch(() => {})

        const [inserted] = await db.insert(schema.remakeCharacters).values({
          projectId,
          charKey: cKey,
          name: String(rc.name || cKey).trim(),
          speakerLabel: String(rc.speakerLabel || cKey).trim().toLowerCase(),
          gender: ['male', 'female'].includes(String(rc.gender || '').toLowerCase()) ? String(rc.gender).toLowerCase() : 'unknown',
          originalVisualLocator: sanitizeDirectorText(String(rc.originalVisualLocator || '')),
          sourceThumbPath: thumbRel,
          lookSheetsJson: '[]',
          firstEpisodeNo: episode.episodeNo,
          createdAt: now(),
          updatedAt: now(),
        }).returning()
        charRow = inserted
        charByKey.set(cKey, charRow)
      }

      // 合并本集识别到的造型 lookId（已有 lookId 直接复用并追加 usedEpisodes，绝不覆盖已有定妆照！）
      const looks = parseJsonSafe<RemakeLookAsset[]>(charRow.lookSheetsJson, [])
      let looksDirty = false
      for (const lk of (rc.looks || [])) {
        const lId = slugifyAssetKey(lk.lookId || lk.label, 'look')
        const lLabelLower = sanitizeDirectorText(String(lk.label || '')).trim().toLowerCase()
        const idxExist = looks.findIndex(x => x.lookId === lId || (lLabelLower && x.label.trim().toLowerCase() === lLabelLower))
        if (idxExist >= 0) {
          reusedLooks += 1
          const prev = looks[idxExist]
          const used = Array.from(new Set([...(prev.usedEpisodes || [prev.createdInEpisodeNo]), episode.episodeNo]))
          looks[idxExist] = { ...prev, usedEpisodes: used, updatedAt: now() }
          looksDirty = true
        } else {
          newLooks += 1
          const lSec = Math.max(0.2, Math.min(probe.durationSec - 0.2, Number(lk.anchorSec ?? anchorSec)))
          const refAbs = path.join(STORAGE_ROOT, 'remake', String(projectId), 'looks', `src_${charRow.id}_${lId}_ep${episode.episodeNo}.jpg`)
          await fsp.mkdir(path.dirname(refAbs), { recursive: true })
          await extractSegmentKeyframe(absVideo, refAbs, lSec).catch(() => {})
          const refRel = fs.existsSync(refAbs) ? toRelPath(refAbs) : null
          if (refRel) await generateImageThumb(refRel).catch(() => {})

          looks.push({
            lookId: lId,
            label: sanitizeDirectorText(String(lk.label || lId)),
            sceneTags: Array.isArray(lk.sceneTags) ? lk.sceneTags.map(String) : [],
            outfitDesc: sanitizeDirectorText(String(lk.outfitDesc || lk.label || '')),
            sourceRefPath: refRel,
            imagePath: null, // 待「备齐资产圣经」一步用 Seedream 图生图锁定为高清定妆照
            createdInEpisodeNo: episode.episodeNo,
            usedEpisodes: [episode.episodeNo],
            updatedAt: now(),
          })
          looksDirty = true
        }
      }
      if (looksDirty) {
        const [updated] = await db.update(schema.remakeCharacters)
          .set({ lookSheetsJson: JSON.stringify(looks), updatedAt: now() })
          .where(eq(schema.remakeCharacters.id, charRow.id))
          .returning()
        charRow = updated
        charByKey.set(cKey, charRow)
      }
      activeCharRecords.push(charRow)
    }

    // 5) 合并写入跨集场景母版注册表（remake_scenes）
    const sceneByKey = new Map(existingScenes.map(s => [s.sceneKey.toLowerCase(), s]))
    const segToSceneId = new Map<number, number>()
    for (const rs of (p1.scenes || [])) {
      const sKey = slugifyAssetKey(rs.sceneKey || rs.name, 'scene')
      const rsNameLower = sanitizeDirectorText(String(rs.name || '')).trim().toLowerCase()
      let sceneRow = sceneByKey.get(sKey)
        || (rsNameLower ? Array.from(sceneByKey.values()).find(s => s.name.trim().toLowerCase() === rsNameLower) : undefined)
      const segIdxs = Array.isArray(rs.segmentIndices) ? rs.segmentIndices.map(Number).filter(n => n >= 1 && n <= segMedia.length) : []
      if (sceneRow) {
        reusedScenes += 1
        const used = Array.from(new Set([...parseJsonSafe<number[]>(sceneRow.usedEpisodesJson, [sceneRow.firstEpisodeNo]), episode.episodeNo]))
        await db.update(schema.remakeScenes)
          .set({ usedEpisodesJson: JSON.stringify(used), updatedAt: now() })
          .where(eq(schema.remakeScenes.id, sceneRow.id))
      } else {
        newScenes += 1
        const intervals = (segIdxs.length ? segIdxs : [1])
          .map(idx => segMedia[idx - 1])
          .filter(Boolean)
          .map(m => ({ startSec: m.startSec, endSec: m.endSec }))
        const anchorAbs = path.join(STORAGE_ROOT, 'remake', String(projectId), 'scenes', `anchor_${sKey}_ep${episode.episodeNo}.jpg`)
        await extractBestSceneWideFrame(absVideo, intervals, anchorAbs).catch(() => null)
        const anchorRel = fs.existsSync(anchorAbs) ? toRelPath(anchorAbs) : null

        const [inserted] = await db.insert(schema.remakeScenes).values({
          projectId,
          sceneKey: sKey,
          name: sanitizeDirectorText(String(rs.name || sKey)),
          lightingMood: sanitizeDirectorText(String(rs.lightingMood || '')),
          sourceAnchorPath: anchorRel,
          enPrompt: String(rs.enPrompt || '').trim(),
          isCloseupOnly: Boolean(rs.isCloseupOnly),
          firstEpisodeNo: episode.episodeNo,
          usedEpisodesJson: JSON.stringify([episode.episodeNo]),
          createdAt: now(),
          updatedAt: now(),
        }).returning()
        sceneRow = inserted
        sceneByKey.set(sKey, sceneRow)
      }
      for (const idx of segIdxs) segToSceneId.set(idx, sceneRow.id)
    }

    // 6) 合并写入跨集核心道具注册表（remake_props）
    const propByKey = new Map(existingProps.map(p => [p.propKey.toLowerCase(), p]))
    for (const rp of (p1.props || [])) {
      const pKey = slugifyAssetKey(rp.propKey || rp.name, 'prop')
      const cleanedName = cleanPhysicalProps([rp.name])[0]
      if (!cleanedName) continue
      const pNameLower = sanitizeDirectorText(cleanedName).trim().toLowerCase()
      const exist = propByKey.get(pKey)
        || Array.from(propByKey.values()).find(p => p.name.trim().toLowerCase() === pNameLower)
      if (exist) {
        reusedProps += 1
        if (rp.stateNotes && rp.stateNotes !== exist.stateNotes) {
          await db.update(schema.remakeProps)
            .set({ stateNotes: sanitizeDirectorText(rp.stateNotes), updatedAt: now() })
            .where(eq(schema.remakeProps.id, exist.id))
        }
      } else {
        newProps += 1
        const pSec = Math.max(0.2, Math.min(probe.durationSec - 0.2, Number(rp.anchorSec ?? 3.0)))
        const cropAbs = path.join(STORAGE_ROOT, 'remake', String(projectId), 'props', `src_${pKey}_ep${episode.episodeNo}.jpg`)
        await fsp.mkdir(path.dirname(cropAbs), { recursive: true })
        await extractSegmentKeyframe(absVideo, cropAbs, pSec).catch(() => {})
        const cropRel = fs.existsSync(cropAbs) ? toRelPath(cropAbs) : null
        if (cropRel) await generateImageThumb(cropRel).catch(() => {})

        const [inserted] = await db.insert(schema.remakeProps).values({
          projectId,
          propKey: pKey,
          name: sanitizeDirectorText(cleanedName),
          category: ['prop', 'vehicle', 'creature', 'injury_state'].includes(String(rp.category || '')) ? String(rp.category) : 'prop',
          description: sanitizeDirectorText(String(rp.description || '')),
          sourceCropPath: cropRel,
          stateNotes: sanitizeDirectorText(String(rp.stateNotes || '')),
          firstEpisodeNo: episode.episodeNo,
          createdAt: now(),
          updatedAt: now(),
        }).returning()
        propByKey.set(pKey, inserted)
      }
    }

    // 7) Pass 2：逐段多模态音画精析 + 等拍口型台词重写（isochronicText）
    await updateRemakeProjectJob(projectId, {
      type: 'analyze', episodeId, status: 'running', progress: 62,
      message: `Pass 2：逐段音画精析与等拍口型对译（0/${segMedia.length}）…`, startedAt, updatedAt: now(),
    }, token)

    // 先清理旧分段记录（重跑拉片幂等）
    const oldSegs = await db.select({ id: schema.remakeSegments.id }).from(schema.remakeSegments)
      .where(eq(schema.remakeSegments.episodeId, episodeId))
    for (const os of oldSegs) {
      await db.delete(schema.remakeTakes).where(eq(schema.remakeTakes.segmentId, os.id))
    }
    await db.delete(schema.remakeSegments).where(eq(schema.remakeSegments.episodeId, episodeId))

    const allSceneList = Array.from(sceneByKey.values())
    const allPropList = Array.from(propByKey.values())
    const allCharList = Array.from(charByKey.values())
    const defaultSceneId = allSceneList[0]?.id ?? null

    // 跨切点精准归属分配每条台词（横跨切点 >= 0.55s 自动按比例拆入相邻两段，绝不丢句、不跨段硬塞！）
    const cuesBySeg = assignCuesToSegmentsWithSplit(cues, segMedia)

    let doneP2 = 0
    const createdSegmentIds: number[] = []
    const charSummaryForP2 = allCharList.map(c => ({
      charKey: c.charKey,
      name: c.name,
      originalVisualLocator: c.originalVisualLocator,
      availableLooks: parseJsonSafe<RemakeLookAsset[]>(c.lookSheetsJson, []).map(l => ({
        lookId: l.lookId,
        label: l.label,
        outfitDesc: l.outfitDesc,
        sceneTags: l.sceneTags,
      })),
    }))
    const sceneListForP2 = allSceneList.map(s => ({
      sceneKey: s.sceneKey,
      name: s.name,
      lightingMood: s.lightingMood,
    }))
    const propListForP2 = allPropList.map(p => ({
      propKey: p.propKey,
      name: p.name,
      category: p.category,
      stateNotes: p.stateNotes,
    }))

    // 并发度 = 4 的多模态 Pass 2 精析池（使用所选全模态导演模型，随后按原段序 1..N 落库保证确定性顺序）
    const p2Results: any[] = new Array(segMedia.length).fill(null)
    let cursorP2 = 0
    const p2Concurrency = Math.min(4, Math.max(1, segMedia.length))
    await Promise.all(
      Array.from({ length: p2Concurrency }, async () => {
        while (true) {
          const i = cursorP2++
          if (i >= segMedia.length) break
          if (!isRemakeJobActive(projectId, token)) throw new Error('任务已被取消')
          const m = segMedia[i]
          const segCues = cuesBySeg.get(m.idx) || []
          let p2: any = {}
          try {
            const sheetB64 = (await fsp.readFile(toAbsPath(m.contactSheetRel))).toString('base64')
            const audioB64 = (m.audioLiteAbs && fs.existsSync(m.audioLiteAbs))
              ? (await fsp.readFile(m.audioLiteAbs)).toString('base64')
              : null
            const p2FullPrompt =
              '你是视频编辑复刻执行导演（Pass 2 单段音画精析 + 场景/造型核验 + 等拍口型台词重写）。'
              + '你同时看到本段 3×3 分镜拼图与同步音频，并持有全剧导演记忆，请精准输出：\n'
              + '1) 本段真正露脸出镜的角色 activeCharacters：每名角色必须绑定与当前时空/场景完全匹配的已有 lookId（如本段已换场/闪回，严禁把场景A的专属服装强绑到场景B或反之！）。如无真人出镜设 isUnmannedShot=true 且 activeCharacters=[]；\n'
              + '2) 本段主/副场景 primarySceneKey / secondarySceneKey（单段内跨空间正反打/闪回时填 secondarySceneKey）及涉及的三维实体道具 activePropKeys，并在 sceneTransitionNote 中用一句话说明本段是承接上段、场景切换还是回忆闪回；\n'
              + '3) **结合本段同步音频与 3×3 画面精准校准每条台词**：核查 mode（spoken/os）、visibility（onscreen/partial_offscreen/offscreen）、真实可见说话人 visibleSpeakerKey、emotion，并**精确校准 startSec/endSec 使其严格对齐说话人真正在镜头中张嘴说话的 shotBeat 区间**（如本段音频里确有开口说话但归属列表遗漏了前/后半句，必须补全本段真实发声的台词；若某句已落入镜头外或倾听者特写，则设 offscreen/partial_offscreen！）。针对 onscreen 开口台词写出**等拍口型英文 isochronicText**（约每秒 2.4-3.2 词，停顿用 ... 分隔，人名严守术语表）；\n'
              + '4) 逐镜物理画面节拍 shotBeats（按相对秒数 [0.0-2.4s] 写清景别、运镜、人物动作与眼神交互）：**严禁把 2D 字幕/人物花字/系统弹窗写进 shotBeats，且严禁把原片人物与目标定妆照冲突的旧衣服/旧发型/旧配饰（如原片旧裙装颜色、原片发髻/马尾或原片旧饰品）写进 shotBeats 或 keyPropsSummary**（服装与发型统一以绑定定妆照为准）；\n'
              + '5) **audioAtmosphere 与 sfxBeats 严禁写入任何背景音乐/配乐/弦乐/管弦乐/鼓点/BGM**，只能写纯净的物理环境声与动作拟音（如海浪、风声、脚步声、衣料摩擦、呼吸声）；每条 sfxBeats 必须含具体声音描述，严禁输出仅有时间码的空项；nonSpeechMouthEvents 仅写非对白生理动作；chineseTextToErase 列出画面内需抹除的中文文字。\n'
              + '严格输出合法 JSON，不要 markdown。\n\n'
              + `全剧主线记忆：${p1.seriesPremise || existingMemory?.seriesPremise || ''}\n`
              + `本集（EP${episode.episodeNo}）跨集衔接判定：${continuityLink.mode} — ${continuityLink.reason}\n`
              + `本集剧情摘要：${continuityLink.plotSummary}\n`
              + `术语表：${project.glossaryText || '(无)'}\n`
              + `当前第 ${m.idx}/${segMedia.length} 段 [${m.startSec.toFixed(2)}s - ${m.endSec.toFixed(2)}s]（时长 ${m.durationSec.toFixed(2)}s），子镜头切点：${JSON.stringify(m.subShots)}\n`
              + `已登记角色与跨集造型：${JSON.stringify(charSummaryForP2)}\n`
              + `已登记场景：${JSON.stringify(sceneListForP2)}\n`
              + `已登记核心道具：${JSON.stringify(propListForP2)}\n`
              + `本段归属台词：${JSON.stringify(segCues)}\n\n`
              + '请输出严格 JSON：\n'
              + '{"isUnmannedShot":false,"primarySceneKey":"","secondarySceneKey":"","sceneTransitionNote":"承接上段同场景/或切入新空间/或回忆闪回","activeCharacters":[{"charKey":"lead_a","lookId":"look_scene_a","originalLocator":"原片对应角色外貌与衣着定位"}],"activePropKeys":[],"dialogueLines":[{"id":1,"startSec":0,"endSec":2,"speaker":"lead_a","mode":"spoken","visibility":"onscreen","visibleSpeakerKey":"lead_a","sourceText":"","targetText":"","isochronicText":"","emotion":""}],"shotBeats":["[0.0-2.0s] 近景：..."],"sfxBeats":[],"nonSpeechMouthEvents":[{"t":"1.5s","character":"LeadA","action":"大口喘息"}],"visualToneShifts":"","audioAtmosphere":"","keyPropsSummary":"","chineseTextToErase":"底部中文字幕","actionSummary":""}'
            try {
              const p2Res = await callMultimodalAudioVisionJson(p2FullPrompt, [sheetB64], audioB64, null, {
                preferredModel: directorModel,
                maxTokens: 6144,
                retries: 2,
                strictModel: true,
              })
              p2 = p2Res.data || {}
            } catch {
              // 音画联合失败时立刻退回纯视觉 3×3 拼图重试一次（仍严守所选全模态导演模型），绝不留空分镜！
              const p2Retry = await callMultimodalAudioVisionJson(p2FullPrompt, [sheetB64], null, null, {
                preferredModel: directorModel,
                maxTokens: 4096,
                retries: 2,
                strictModel: true,
              })
              p2 = p2Retry.data || {}
            }
          } catch {
            p2 = {}
          }
          p2Results[i] = p2
          doneP2 += 1
          await updateRemakeProjectJob(projectId, {
            type: 'analyze', episodeId, status: 'running',
            progress: 62 + Math.round((doneP2 / Math.max(1, segMedia.length)) * 30),
            message: `[${directorModel}] Pass 2：已完成 ${doneP2}/${segMedia.length} 段音画精析与等拍对译（4路并发）…`, startedAt, updatedAt: now(),
          }, token)
        }
      }),
    )

    const observedCharKeys = new Set<string>()
    const observedCharLooks = new Set<string>()
    const observedSceneIds = new Set<number>()
    const observedPropIds = new Set<number>()

    for (let i = 0; i < segMedia.length; i++) {
      const m = segMedia[i]
      const segCues = cuesBySeg.get(m.idx) || []
      const fallbackSceneId = segToSceneId.get(m.idx) || defaultSceneId
      const p2 = p2Results[i] || {}

      const primScene = sceneByKey.get(slugifyAssetKey(String(p2.primarySceneKey || ''), 'scene'))
        || sceneByKey.get(String(p2.primarySceneKey || '').toLowerCase())
      const secScene = p2.secondarySceneKey
        ? (sceneByKey.get(slugifyAssetKey(String(p2.secondarySceneKey || ''), 'scene'))
          || sceneByKey.get(String(p2.secondarySceneKey || '').toLowerCase()))
        : undefined

      const activeChars: RemakeSegmentCharacterBinding[] = []
      if (!p2.isUnmannedShot && Array.isArray(p2.activeCharacters)) {
        for (const ac of p2.activeCharacters) {
          const ch = charByKey.get(slugifyAssetKey(String(ac.charKey || ''), 'char'))
            || charByKey.get(String(ac.charKey || '').toLowerCase())
          if (!ch || activeChars.some(x => x.characterId === ch.id)) continue
          const looks = parseJsonSafe<RemakeLookAsset[]>(ch.lookSheetsJson, [])
          const reqLook = slugifyAssetKey(String(ac.lookId || ''), 'look')
          const chosenLook = looks.find(l => l.lookId === reqLook)?.lookId || looks[0]?.lookId || 'base'
          activeChars.push({
            characterId: ch.id,
            charKey: ch.charKey,
            lookId: chosenLook,
            originalLocator: sanitizeDirectorText(String(ac.originalLocator || ch.originalVisualLocator || ch.name)),
          })
        }
      }

      const activePropIds: number[] = Array.from(new Set(
        Array.isArray(p2.activePropKeys)
          ? p2.activePropKeys
              .map((k: string) => propByKey.get(slugifyAssetKey(String(k || ''), 'prop'))?.id ?? propByKey.get(String(k || '').toLowerCase())?.id)
              .filter((id: number | undefined): id is number => Boolean(id))
          : [],
      ))

      const dialogueLines: RemakeDialogueLine[] = []
      const rawDlgs = Array.isArray(p2.dialogueLines) && p2.dialogueLines.length
        ? p2.dialogueLines
        : segCues.map(c => ({
            id: c.index,
            startSec: c.startSec,
            endSec: c.endSec,
            speaker: c.speaker || (activeChars[0]?.charKey || 'speaker'),
            mode: c.mode || 'spoken',
            visibility: 'onscreen',
            visibleSpeakerKey: c.speaker || activeChars[0]?.charKey || '',
            sourceText: c.sourceText || '',
            targetText: c.targetText,
            isochronicText: c.targetText,
            emotion: '',
          }))

      for (const dl of rawDlgs) {
        const spkKeyRaw = String(dl.visibleSpeakerKey || dl.speaker || '').trim().toLowerCase()
        const spkChar = charByKey.get(slugifyAssetKey(spkKeyRaw, 'char'))
          || charByKey.get(spkKeyRaw)
          || allCharList.find(c => (c.speakerLabel || '').toLowerCase() === spkKeyRaw || c.name.toLowerCase() === spkKeyRaw)
        const mode: 'spoken' | 'os' = String(dl.mode || '').toLowerCase() === 'os' ? 'os' : 'spoken'
        const rawVis = String(dl.visibility || 'onscreen').toLowerCase()
        const visibility: 'onscreen' | 'partial_offscreen' | 'offscreen' = mode === 'os'
          ? 'offscreen'
          : (rawVis === 'offscreen' || rawVis === 'partial_offscreen' ? rawVis : 'onscreen')
        // 校验并归一化绝对秒数到本段区间内（兼容模型偶尔填相对秒数 0..durationSec）
        let s0 = Number(dl.startSec)
        let s1 = Number(dl.endSec)
        if (!Number.isFinite(s0)) s0 = m.startSec
        if (!Number.isFinite(s1)) s1 = Math.min(m.endSec, s0 + 2.0)
        if (m.startSec > 1 && s0 >= 0 && s0 <= m.durationSec + 0.2 && s1 <= m.durationSec + 0.5) {
          s0 = m.startSec + s0
          s1 = m.startSec + s1
        }
        s0 = Math.max(m.startSec, Math.min(m.endSec - 0.1, s0))
        s1 = Math.max(s0 + 0.2, Math.min(m.endSec, s1))

        dialogueLines.push({
          id: Number(dl.id || dialogueLines.length + 1),
          startSec: Math.round(s0 * 100) / 100,
          endSec: Math.round(s1 * 100) / 100,
          speaker: String(spkChar?.name || dl.speaker || 'speaker').trim(),
          mode,
          visibility,
          visibleSpeakerCharId: spkChar?.id ?? null,
          sourceText: String(dl.sourceText || '').trim(),
          targetText: String(dl.targetText || '').trim(),
          isochronicText: String(dl.isochronicText || dl.targetText || '').trim(),
          emotion: sanitizeDirectorText(String(dl.emotion || '')),
        })

        // 确定性守卫：若某句被明确判为 onscreen 开口对白，确保其可见说话人已被纳入本段 activeChars（避免提示词有嘴型但无参考图）
        if (!p2.isUnmannedShot && mode === 'spoken' && visibility === 'onscreen' && spkChar && !activeChars.some(x => x.characterId === spkChar.id)) {
          const looks = parseJsonSafe<RemakeLookAsset[]>(spkChar.lookSheetsJson, [])
          activeChars.push({
            characterId: spkChar.id,
            charKey: spkChar.charKey,
            lookId: looks[0]?.lookId || 'base',
            originalLocator: spkChar.originalVisualLocator || spkChar.name,
          })
        }
      }

      const isUnmanned = Boolean(p2.isUnmannedShot) && activeChars.length === 0
      const hasOnscreenSpoken = !isUnmanned && dialogueLines.some(
        l => l.mode === 'spoken' && (l.visibility === 'onscreen' || l.visibility === 'partial_offscreen'),
      )
      let audioMode: RemakeSegmentAudioMode = 'external_dub_os'
      if (isUnmanned) audioMode = 'external_dub_os'
      else if (project.audioStrategy === 'native_all') audioMode = 'native_spoken'
      else if (project.audioStrategy === 'external_dub_all') audioMode = 'external_dub_os'
      else audioMode = hasOnscreenSpoken ? 'native_spoken' : 'external_dub_os'

      let shotBeats = Array.isArray(p2.shotBeats)
        ? p2.shotBeats.map((x: any) => sanitizeShotBeat(String(x))).filter(Boolean)
        : []
      if (!shotBeats.length) {
        shotBeats = m.subShots.length
          ? m.subShots.map((ss, idx2) => `[${Math.max(0, ss.startSec - m.startSec).toFixed(1)}-${Math.min(m.durationSec, ss.endSec - m.startSec).toFixed(1)}s] 镜头${idx2 + 1}：紧跟原片机位与人物动作节拍自然推进`).slice(0, 6)
          : [`[0.0-${m.durationSec.toFixed(1)}s] 紧跟原片景别、运镜与人物肢体动作节拍自然推进`]
      }
      const directorPlan: RemakeSegmentDirectorPlan = {
        isUnmannedShot: isUnmanned,
        shotBeats,
        sfxBeats: normalizeSfxBeats(p2.sfxBeats),
        nonSpeechMouthEvents: normalizeNonSpeechMouthEvents(p2.nonSpeechMouthEvents),
        visualToneShifts: sanitizeDirectorText(String(p2.visualToneShifts || '')),
        sceneTransitionNote: sanitizeDirectorText(String(p2.sceneTransitionNote || '')),
        audioAtmosphere: stripBgmMusicMentions(sanitizeDirectorText(String(p2.audioAtmosphere || ''))),
        keyPropsSummary: cleanPhysicalProps(typeof p2.keyPropsSummary === 'string' ? p2.keyPropsSummary.split(/[、,，]/) : []).join('、'),
        chineseTextToErase: sanitizeDirectorText(String(p2.chineseTextToErase || '')),
        actionSummary: sanitizeDirectorText(String(p2.actionSummary || '')),
        usedMultimodalAudio: Boolean(m.audioLiteAbs),
        directorModelUsed: directorModel,
      }

      const finalPrimSceneId = primScene?.id ?? fallbackSceneId
      const finalSecSceneId = (secScene && secScene.id !== finalPrimSceneId) ? secScene.id : null
      if (finalPrimSceneId) observedSceneIds.add(finalPrimSceneId)
      if (finalSecSceneId) observedSceneIds.add(finalSecSceneId)
      for (const pid of activePropIds) observedPropIds.add(pid)
      for (const ac of activeChars) {
        observedCharKeys.add(ac.charKey.toLowerCase())
        observedCharLooks.add(`${ac.charKey.toLowerCase()}#${ac.lookId}`)
      }

      const [segRow] = await db.insert(schema.remakeSegments).values({
        projectId,
        episodeId,
        segmentIndex: m.idx,
        startSec: m.startSec,
        endSec: m.endSec,
        durationSec: m.durationSec,
        primarySceneId: finalPrimSceneId,
        secondarySceneId: finalSecSceneId,
        sourceClipPath: m.silentClipRel,
        sourceDubClipPath: m.dubClipRel,
        contactSheetPath: m.contactSheetRel,
        subShotsJson: JSON.stringify(m.subShots),
        activeCharactersJson: JSON.stringify(activeChars),
        activePropIdsJson: JSON.stringify(activePropIds),
        dialogueLinesJson: JSON.stringify(dialogueLines),
        directorPlanJson: JSON.stringify(directorPlan),
        audioMode,
        createdAt: now(),
        updatedAt: now(),
      }).returning()
      createdSegmentIds.push(segRow.id)
    }

    // 7.5) 确定性对账：用 Pass 2 逐段真实观测结果校准本集的 usedEpisodes 与导演记忆（杜绝 Pass 1 把非本集历史对照误记为本集出场）
    const observedSceneKeys = new Set<string>(
      allSceneList.filter(s => observedSceneIds.has(s.id)).map(s => s.sceneKey.toLowerCase()),
    )
    if (observedCharKeys.size > 0) {
      for (const ch of allCharList) {
        const looks = parseJsonSafe<RemakeLookAsset[]>(ch.lookSheetsJson, [])
        let dirty = false
        for (let li = 0; li < looks.length; li++) {
          const lk = looks[li]
          const used = Array.isArray(lk.usedEpisodes) ? lk.usedEpisodes : [lk.createdInEpisodeNo]
          const isObserved = observedCharLooks.has(`${ch.charKey.toLowerCase()}#${lk.lookId}`)
          if (!isObserved && used.includes(episode.episodeNo) && used.length > 1) {
            looks[li] = { ...lk, usedEpisodes: used.filter(e => e !== episode.episodeNo), updatedAt: now() }
            dirty = true
          }
        }
        if (dirty) {
          await db.update(schema.remakeCharacters)
            .set({ lookSheetsJson: JSON.stringify(looks), updatedAt: now() })
            .where(eq(schema.remakeCharacters.id, ch.id))
        }
      }
    }
    if (observedSceneIds.size > 0) {
      for (const sc of allSceneList) {
        const used = parseJsonSafe<number[]>(sc.usedEpisodesJson, [sc.firstEpisodeNo])
        if (!observedSceneIds.has(sc.id) && used.includes(episode.episodeNo) && used.length > 1) {
          await db.update(schema.remakeScenes)
            .set({ usedEpisodesJson: JSON.stringify(used.filter(e => e !== episode.episodeNo)), updatedAt: now() })
            .where(eq(schema.remakeScenes.id, sc.id))
        }
      }
    }

    const observedPropKeys = new Set<string>(
      allPropList.filter(p => observedPropIds.has(p.id)).map(p => p.propKey.toLowerCase()),
    )
    const reconciledP1Chars = observedCharKeys.size > 0
      ? (p1.characters || []).filter(rc => observedCharKeys.has(slugifyAssetKey(rc.charKey || rc.name, 'char')))
      : (p1.characters || [])
    const reconciledP1Scenes = observedSceneKeys.size > 0
      ? (p1.scenes || []).filter(rs => observedSceneKeys.has(slugifyAssetKey(rs.sceneKey || rs.name, 'scene')))
      : (p1.scenes || [])
    const reconciledP1Props = observedPropKeys.size > 0
      ? (p1.props || []).filter(rp => observedPropKeys.has(slugifyAssetKey(rp.propKey || rp.name, 'prop')))
      : (p1.props || [])

    // 8) 落盘尾帧、跨集衔接判定、连续状态账本、更新项目级「拉片导演剧集记忆」，并编译每段提示词 + 槽位映射
    const tailRel = fs.existsSync(tailAbs) ? toRelPath(tailAbs) : null
    const ledger: RemakeContinuityLedger = p1.continuityLedger
      ? { ...p1.continuityLedger, episodeNo: episode.episodeNo, updatedAt: now() }
      : { episodeNo: episode.episodeNo, characterStates: [], propStates: [], endingSummary: continuityLink.endingState, updatedAt: now() }

    const updatedMemory = mergeDirectorMemory({
      prev: existingMemory,
      episodeNo: episode.episodeNo,
      episodeTitle: episode.title,
      directorModel: p1ModelUsed || directorModel,
      seriesPremise: p1.seriesPremise,
      visualStyleBible: p1.visualStyleBible,
      episodeGenreAndTone: p1.episodeGenreAndTone,
      continuityLink,
      p1Characters: reconciledP1Chars,
      p1Scenes: reconciledP1Scenes,
      p1Props: reconciledP1Props,
      ledger,
    })

    await db.update(schema.remakeProjects)
      .set({
        directorMemoryJson: JSON.stringify(updatedMemory),
        updatedAt: now(),
      })
      .where(eq(schema.remakeProjects.id, projectId))

    await db.update(schema.remakeEpisodes)
      .set({
        posterPath: posterRelAuto || episode.posterPath,
        durationSec: probe.durationSec,
        width: probe.width,
        height: probe.height,
        fps: probe.fps,
        aspectRatio,
        episodeGenreAndTone: sanitizeDirectorText(String(p1.episodeGenreAndTone || '')),
        continuityLedgerJson: JSON.stringify(ledger),
        continuityLinkJson: JSON.stringify(continuityLink),
        directorModelUsed: p1ModelUsed || directorModel,
        lastFramePath: episode.lastFramePath || tailRel,
        status: 'analyzed',
        updatedAt: now(),
      })
      .where(eq(schema.remakeEpisodes.id, episodeId))

    for (const sid of createdSegmentIds) {
      await recompileRemakeSegmentPrompt(sid)
    }

    const modeZh = continuityMode === 'seamless_continuation'
      ? '无缝衔接上集'
      : continuityMode === 'scene_cut_non_contiguous'
        ? '非衔接换场'
        : continuityMode === 'flashback_or_mixed'
          ? '闪回/多线穿插'
          : '首集建档'

    await updateRemakeProjectJob(projectId, {
      type: 'analyze', episodeId, status: 'completed', progress: 100,
      message: `[${directorModel}] 拉片完成（${modeZh}）：${createdSegmentIds.length} 段（复用造型 ${reusedLooks} / 新建 ${newLooks}，复用场景 ${reusedScenes} / 新建 ${newScenes}，复用道具 ${reusedProps} / 新建 ${newProps}）`,
      startedAt, updatedAt: now(),
    }, token)

    return {
      segmentCount: createdSegmentIds.length,
      reusedLooks, newLooks, reusedScenes, newScenes, reusedProps, newProps,
      directorModelUsed: p1ModelUsed || directorModel,
      continuityMode,
    }
  } catch (err: any) {
    await updateRemakeProjectJob(projectId, {
      type: 'analyze', episodeId, status: 'failed', progress: 0,
      message: err?.message || '多模态拉片分析失败', startedAt, updatedAt: now(), error: err?.message || String(err),
    }, token)
    throw err
  }
}

/**
 * 一键备齐本集所需的全部缺失跨集资产（已生成的跨集造型/场景/道具/样音 100% 跳过直接复用！）
 */
export async function prepareRemakeEpisodeAssets(projectId: number, episodeId: number): Promise<{
  looksGenerated: number
  looksReused: number
  scenesGenerated: number
  scenesReused: number
  propsGenerated: number
  propsReused: number
  voicesResolved: number
  errors: string[]
}> {
  const [project] = await db.select().from(schema.remakeProjects).where(eq(schema.remakeProjects.id, projectId))
  const [episode] = await db.select().from(schema.remakeEpisodes).where(eq(schema.remakeEpisodes.id, episodeId))
  if (!project || !episode || episode.projectId !== projectId) throw new Error('剧集不存在')

  const settings = parseRemakeSettings(project.settingsJson)
  const token = startRemakeJobToken(projectId)
  const isCancelled = () => !isRemakeJobActive(projectId, token)
  const startedAt = now()

  await updateRemakeProjectJob(projectId, {
    type: 'prepare_assets', episodeId, status: 'running', progress: 5,
    message: '正在核对跨集资产圣经（已有造型/场景/道具将直接复用）…', startedAt, updatedAt: startedAt,
  }, token)

  let looksGenerated = 0
  let looksReused = 0
  let scenesGenerated = 0
  let scenesReused = 0
  let propsGenerated = 0
  let propsReused = 0
  let voicesResolved = 0
  const errors: string[] = []

  try {
    const segs = await db.select().from(schema.remakeSegments)
      .where(eq(schema.remakeSegments.episodeId, episodeId))
      .orderBy(asc(schema.remakeSegments.segmentIndex))

    const usedCharLooks = new Map<number, Set<string>>()
    const usedSceneIds = new Set<number>()
    const usedPropIds = new Set<number>()
    for (const s of segs) {
      if (s.primarySceneId) usedSceneIds.add(s.primarySceneId)
      if (s.secondarySceneId) usedSceneIds.add(s.secondarySceneId)
      for (const pid of parseJsonSafe<number[]>(s.activePropIdsJson, [])) usedPropIds.add(pid)
      for (const ac of parseJsonSafe<RemakeSegmentCharacterBinding[]>(s.activeCharactersJson, [])) {
        if (!usedCharLooks.has(ac.characterId)) usedCharLooks.set(ac.characterId, new Set())
        usedCharLooks.get(ac.characterId)!.add(ac.lookId || 'base')
      }
    }

    // 1) 解析角色纯净 3-6s 音色样音（优先继承资产库演员样音 → 其次从本集干声/译制音轨裁剪）
    const chars = await db.select().from(schema.remakeCharacters)
      .where(eq(schema.remakeCharacters.projectId, projectId))
    const vocalSrcRel = episode.dryVocalPath || episode.dubbedAudioPath
    const vocalSrcAbs = (vocalSrcRel && fs.existsSync(toAbsPath(vocalSrcRel))) ? toAbsPath(vocalSrcRel) : null
    const cues = parseJsonSafe<RemakeDubCue[]>(episode.dubCuesJson, [])

    for (const ch of chars) {
      if (ch.voiceSamplePath && fs.existsSync(toAbsPath(ch.voiceSamplePath))) {
        voicesResolved += 1
      } else if (ch.castAssetId) {
        const [ca] = await db.select().from(schema.castAssets).where(eq(schema.castAssets.id, ch.castAssetId))
        if (ca?.voiceAudioPath && fs.existsSync(toAbsPath(ca.voiceAudioPath))) {
          await db.update(schema.remakeCharacters)
            .set({ voiceSamplePath: ca.voiceAudioPath, updatedAt: now() })
            .where(eq(schema.remakeCharacters.id, ch.id))
          voicesResolved += 1
          continue
        }
      }
      // 无资产库样音时，若本集有译制音轨且能匹配到该角色对白，自动裁剪 3.5-4.2s 纯净样音供全剧复用
      if ((!ch.voiceSamplePath || !fs.existsSync(toAbsPath(ch.voiceSamplePath))) && vocalSrcAbs) {
        const spkKeys = new Set([ch.charKey.toLowerCase(), (ch.speakerLabel || '').toLowerCase(), ch.name.toLowerCase()].filter(Boolean))
        const hitCue = cues.find(c => c.speaker && spkKeys.has(c.speaker.toLowerCase()) && (c.endSec - c.startSec) >= 1.5)
          || cues.find(c => (c.endSec - c.startSec) >= 2.0)
        if (hitCue) {
          const voiceDir = path.join(STORAGE_ROOT, 'remake', String(projectId), 'voices')
          await fsp.mkdir(voiceDir, { recursive: true })
          const outMp3 = path.join(voiceDir, `char_${ch.id}_voice_${Date.now()}.mp3`)
          const ok = await trimVoiceSampleForHappyWan(vocalSrcAbs, hitCue.startSec, Math.min(4.2, Math.max(2.5, hitCue.endSec - hitCue.startSec + 1.2)), outMp3).catch(() => false)
          if (ok) {
            await db.update(schema.remakeCharacters)
              .set({ voiceSamplePath: toRelPath(outMp3), updatedAt: now() })
              .where(eq(schema.remakeCharacters.id, ch.id))
            voicesResolved += 1
          }
        }
      }
    }

    // 2) 合成缺失的角色跨集换装定妆照（彻底锁死服饰，不走 face_only 文字盲猜！）
    if (settings.autoGenerateLookSheets) {
      await updateRemakeProjectJob(projectId, {
        type: 'prepare_assets', episodeId, status: 'running', progress: 25,
        message: '正在合成跨集锁定造型定妆照（已生成造型自动复用）…', startedAt, updatedAt: now(),
      }, token)

      for (const ch of chars) {
        const neededLookIds = usedCharLooks.get(ch.id)
        if (!neededLookIds?.size) continue
        const looks = parseJsonSafe<RemakeLookAsset[]>(ch.lookSheetsJson, [])
        for (const lk of looks) {
          if (!neededLookIds.has(lk.lookId) || lk.lookId === 'base') continue
          if (lk.imagePath && fs.existsSync(toAbsPath(lk.imagePath))) {
            looksReused += 1
            continue
          }
          if (!ch.baseImagePath || !fs.existsSync(toAbsPath(ch.baseImagePath))) {
            errors.push(`角色「${ch.name}」未绑定资产库演员图，跳过造型「${lk.label}」生成`)
            continue
          }
          try {
            await generateRemakeCharacterLookSheet({
              projectId,
              characterId: ch.id,
              lookId: lk.lookId,
              label: lk.label,
              outfitDesc: lk.outfitDesc,
              sceneTags: lk.sceneTags,
              sourceRefPath: lk.sourceRefPath,
              episodeNo: episode.episodeNo,
              isCancelled,
            })
            looksGenerated += 1
          } catch (e: any) {
            errors.push(`角色「${ch.name}」造型「${lk.label}」定妆生成失败：${e?.message || e}`)
          }
        }
      }
    }

    // 3) 合成缺失的跨集场景母版
    await updateRemakeProjectJob(projectId, {
      type: 'prepare_assets', episodeId, status: 'running', progress: 58,
      message: '正在合成缺失的欧美场景母版（跨集已有场景自动复用）…', startedAt, updatedAt: now(),
    }, token)

    const scenes = await db.select().from(schema.remakeScenes)
      .where(eq(schema.remakeScenes.projectId, projectId))
    for (const sc of scenes) {
      if (!usedSceneIds.has(sc.id)) continue
      if (sc.masterImagePath && fs.existsSync(toAbsPath(sc.masterImagePath))) {
        scenesReused += 1
        continue
      }
      try {
        await generateRemakeSceneMaster({
          projectId, sceneId: sc.id, width: episode.width || 720, height: episode.height || 1280, isCancelled,
        })
        scenesGenerated += 1
      } catch (e: any) {
        errors.push(`场景「${sc.name}」母版生成失败：${e?.message || e}`)
      }
    }

    // 4) 合成缺失的跨集核心道具参考图卡
    if (settings.autoGenerateProps) {
      await updateRemakeProjectJob(projectId, {
        type: 'prepare_assets', episodeId, status: 'running', progress: 80,
        message: '正在合成跨集核心道具参考图卡…', startedAt, updatedAt: now(),
      }, token)

      const props = await db.select().from(schema.remakeProps)
        .where(eq(schema.remakeProps.projectId, projectId))
      for (const pr of props) {
        if (!usedPropIds.has(pr.id)) continue
        if (pr.masterImagePath && fs.existsSync(toAbsPath(pr.masterImagePath))) {
          propsReused += 1
          continue
        }
        try {
          await generateRemakePropMaster({ projectId, propId: pr.id, isCancelled })
          propsGenerated += 1
        } catch (e: any) {
          errors.push(`道具「${pr.name}」图卡生成失败：${e?.message || e}`)
        }
      }
    }

    // 5) 资产齐备后重新编译全部本集分段提示词
    for (const s of segs) {
      await recompileRemakeSegmentPrompt(s.id)
    }

    await db.update(schema.remakeEpisodes)
      .set({ status: 'ready', updatedAt: now() })
      .where(eq(schema.remakeEpisodes.id, episodeId))

    await updateRemakeProjectJob(projectId, {
      type: 'prepare_assets', episodeId, status: 'completed', progress: 100,
      message: `资产圣经就绪：定妆照新出 ${looksGenerated}/复用 ${looksReused}，场景新出 ${scenesGenerated}/复用 ${scenesReused}，道具新出 ${propsGenerated}/复用 ${propsReused}，音色就绪 ${voicesResolved}`,
      startedAt, updatedAt: now(),
    }, token)

    return {
      looksGenerated, looksReused, scenesGenerated, scenesReused, propsGenerated, propsReused, voicesResolved, errors,
    }
  } catch (err: any) {
    await updateRemakeProjectJob(projectId, {
      type: 'prepare_assets', episodeId, status: 'failed', progress: 0,
      message: err?.message || '资产圣经备齐失败', startedAt, updatedAt: now(), error: err?.message || String(err),
    }, token)
    throw err
  }
}
