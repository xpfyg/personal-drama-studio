/**
 * 分镜台词解析与 SRT / ASS 字幕生成服务
 * 支持：
 * - 按标点与气口自动拆短句（适配 9:16 竖屏单行排版，避免遮挡画面）
 * - 多套短剧 ASS 视觉样式预设（comic_cinema / drama_karaoke / clean_minimal）
 * - 自动避让竖屏短视频平台底部 UI 安全区
 */
import type { SubtitlePresetId } from './timeline-types.js'

export interface DialogueSegment {
  speaker?: string
  text: string
}

export interface SubtitleCue {
  index: number
  startSec: number
  endSec: number
  speaker?: string
  /** dialogue（主台词轨，底部）或 narration（旁白/防重叠上浮轨） */
  track?: 'dialogue' | 'narration'
  text: string
  /** 可选双语副行字幕（如译文下方展示的浅灰原文） */
  secondaryText?: string
}

export interface ShotSubtitleInput {
  storyboardNumber: number
  description?: string | null
  durationSec: number
}

/**
 * 从分镜画面描述中提取角色台词与旁白。
 * 兼容常见格式：
 * - 角色名说：「台词」 / 角色名说：“台词” / 角色名：「台词」
 * - 旁白：「内容」 / 旁白：内容
 */
export function extractDialogueFromDescription(description?: string | null): DialogueSegment[] {
  if (!description || !description.trim()) return []
  const segments: DialogueSegment[] = []
  const seen = new Set<string>()

  // 1. 优先提取带引号的角色台词：兼容英文/海外多词姓名（Arthur Lynn (softly) says: "..."）与中文（XXX说：「...」）
  const nonSpeakerRe = /^(镜头\d+|画面|动作|环境|氛围|音效|BGM|景别|Shot\s*\d+|Scene\s*\d+|Visuals?|Action|Camera|Environment|Atmosphere|Mood|SFX|Sound|Angle|says?|said|whispers?|whispered|shouts?|shouted|yells?|yelled|asks?|asked|replies?|replied|murmurs?|snaps?|growls?|laughs?|cries?)$/i

  // 1a. 英文/拉丁语多词人名台词优先匹配，避免被单 token 正则误截为 "says"
  const latinQuotedRe = /(?:^|[\n.。！？!?\]】])\s*([A-Z][A-Za-z0-9'’.-]+(?:\s+[A-Z][A-Za-z0-9'’.-]+){0,3})(?:\s*\([^)]*\))?(?:\s+(?:softly|coldly|quietly|angrily|gently|calmly|sharply|smilingly))?(?:\s+(?:says?|said|whispers?|whispered|shouts?|shouted|yells?|yelled|asks?|asked|replies?|replied|murmurs?|snaps?|growls?|laughs?|cries?))?\s*:\s*["“「]([^"”」\n]+)["”」]/gu
  for (const m of description.matchAll(latinQuotedRe)) {
    const rawSpeaker = m[1]?.trim()
    const text = m[2]?.trim()
    if (!text) continue
    if (rawSpeaker && nonSpeakerRe.test(rawSpeaker)) continue
    const speaker = /^(Narration|Narrator|Voiceover|VO)$/i.test(rawSpeaker || '') ? undefined : rawSpeaker
    const key = `${speaker || ''}:${text}`
    if (!seen.has(key)) {
      seen.add(key)
      segments.push({ speaker, text })
    }
  }

  // 1b. 中文/CJK 角色台词：XXX（表情）说：「...」 或 XXX：“...”
  const cjkQuotedRe = /([^\s，。！？；：、【】\[\]()（）「」“”"'\n]{1,20}?)(?:（[^）]*）)?(?:轻声|大声|冷声|低声|颤声|微笑着|怒吼道|开口)?(?:说|道|喊|问|答)?\s*[：:]\s*[「“"]([^」”"\n]+)[」”"]/gu
  for (const m of description.matchAll(cjkQuotedRe)) {
    const rawSpeaker = m[1]?.trim()
    const text = m[2]?.trim()
    if (!text) continue
    if (rawSpeaker && nonSpeakerRe.test(rawSpeaker)) continue
    const anySameText = [...seen].some(k => k.endsWith(`:${text}`))
    if (!anySameText) {
      const speaker = /^(旁白|画外音|OS|Narration|Narrator|Voiceover|VO)$/i.test(rawSpeaker || '') ? undefined : rawSpeaker
      seen.add(`${speaker || ''}:${text}`)
      segments.push({ speaker, text })
    }
  }

  // 2. 提取无引号的旁白行：兼容中文（旁白/画外音/OS）与英文（Narration/Narrator/Voiceover/VO）
  const narrationRe = /(?:旁白|画外音|OS|Narration|Narrator|Voiceover|V\.?O\.?)\s*[：:]\s*[「“"]?([^」”"\n。！？!?]+(?:[。！？!?]|\.{3})?)[」”"]?/giu
  for (const m of description.matchAll(narrationRe)) {
    const text = m[1]?.trim().replace(/[」”"]$/, '')
    if (!text) continue
    const anyExisting = [...seen].some(k => k.endsWith(`:${text}`))
    if (!anyExisting) {
      seen.add(`:${text}`)
      segments.push({ text })
    }
  }

  return segments
}

/**
 * 根据分镜序列与各镜头时长构建时间轴对齐的整集字幕列表
 */
export function buildEpisodeSubtitleCues(shots: ShotSubtitleInput[], includeSpeakerPrefix = false): SubtitleCue[] {
  const cues: SubtitleCue[] = []
  let timelineSec = 0
  let cueIndex = 1

  for (const shot of shots) {
    const dur = Math.max(0.5, Number(shot.durationSec) || 5)
    const lines = extractDialogueFromDescription(shot.description)
    if (lines.length > 0) {
      const usableStart = timelineSec + Math.min(0.15, dur * 0.05)
      const usableEnd = timelineSec + dur - Math.min(0.15, dur * 0.05)
      const totalSpan = Math.max(0.3, usableEnd - usableStart)
      const totalChars = lines.reduce((sum, l) => sum + Math.max(2, l.text.length), 0)

      let cursor = usableStart
      lines.forEach((line, idx) => {
        const weight = Math.max(2, line.text.length) / totalChars
        const segDur = idx === lines.length - 1 ? usableEnd - cursor : totalSpan * weight
        const end = Math.min(usableEnd, cursor + Math.max(0.4, segDur))
        const display = includeSpeakerPrefix && line.speaker ? `${line.speaker}：${line.text}` : line.text
        cues.push({
          index: cueIndex++,
          startSec: Number(cursor.toFixed(3)),
          endSec: Number(end.toFixed(3)),
          speaker: line.speaker,
          text: display,
        })
        cursor = end
      })
    }
    timelineSec += dur
  }

  return cues
}

function formatSrtTimestamp(sec: number): string {
  const totalMs = Math.max(0, Math.round(sec * 1000))
  const h = Math.floor(totalMs / 3_600_000)
  const m = Math.floor((totalMs % 3_600_000) / 60_000)
  const s = Math.floor((totalMs % 60_000) / 1000)
  const ms = totalMs % 1000
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(ms).padStart(3, '0')}`
}

function formatAssTimestamp(sec: number): string {
  const totalCs = Math.max(0, Math.round(sec * 100))
  const h = Math.floor(totalCs / 360_000)
  const m = Math.floor((totalCs % 360_000) / 6000)
  const s = Math.floor((totalCs % 6000) / 100)
  const cs = totalCs % 100
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`
}

export function formatSrt(cues: SubtitleCue[]): string {
  if (!cues.length) return ''
  return cues
    .map(c => `${c.index}\n${formatSrtTimestamp(c.startSec)} --> ${formatSrtTimestamp(c.endSec)}\n${c.text}\n`)
    .join('\n')
}

/**
 * 解析标准 SRT 字幕文本（兼容 UTF-8 BOM、CRLF、逗号/句点毫秒分隔符及多行字幕）
 */
export function parseSrt(raw: string): SubtitleCue[] {
  const normalized = String(raw || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim()
  if (!normalized) return []
  const timeRe = /^(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})\s*-->\s*(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})/
  const toSec = (h: string, m: string, s: string, ms: string) => {
    const msNum = Number(ms.padEnd(3, '0').slice(0, 3))
    return Number((Number(h) * 3600 + Number(m) * 60 + Number(s) + msNum / 1000).toFixed(3))
  }

  const blocks = normalized.split(/\n{2,}/)
  const cues: SubtitleCue[] = []
  let idx = 1

  for (const block of blocks) {
    const lines = block.split('\n').map(l => l.trimEnd())
    const timeLineIdx = lines.findIndex(l => timeRe.test(l.trim()))
    if (timeLineIdx < 0) continue
    const m = lines[timeLineIdx].trim().match(timeRe)
    if (!m) continue
    const startSec = toSec(m[1], m[2], m[3], m[4])
    const endSec = Math.max(startSec + 0.05, toSec(m[5], m[6], m[7], m[8]))
    const text = lines
      .slice(timeLineIdx + 1)
      .join('\n')
      .replace(/<\/?[ibu]>/gi, '')
      .trim()
    if (!text) continue
    cues.push({
      index: idx++,
      startSec,
      endSec,
      text,
    })
  }
  return cues
}

function isPredominantlyLatin(text: string): boolean {
  const nonSpace = text.replace(/\s+/g, '')
  if (!nonSpace) return false
  const cjkCount = (nonSpace.match(/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/gu) || []).length
  return cjkCount / nonSpace.length < 0.25
}

/**
 * 按自然标点与气口将长台词拆分为适合短剧单行显示的短句：
 * - CJK（中/日/韩）默认每句 ≤ 14 字
 * - 拉丁语系（英/西等海外短剧）严格按单词空格切分，每行 ≤ 38 字符（约 6-8 词），绝不截断英文单词
 */
export function splitDialogueIntoShortClauses(text: string, maxChars = 14): string[] {
  const cleaned = String(text || '').replace(/\s+/g, ' ').trim()
  if (!cleaned) return []

  if (isPredominantlyLatin(cleaned)) {
    const limit = maxChars <= 20 ? 38 : maxChars
    if (cleaned.length <= limit) return [cleaned]

    const sentenceParts = cleaned
      .split(/(?<=[.!?;—])\s+/u)
      .map(p => p.trim())
      .filter(Boolean)

    const result: string[] = []
    for (const part of sentenceParts) {
      if (part.length <= limit) {
        result.push(part)
        continue
      }
      const words = part.split(/\s+/).filter(Boolean)
      let line = ''
      for (const word of words) {
        const candidate = line ? `${line} ${word}` : word
        if (candidate.length <= limit || !line) {
          line = candidate
        } else {
          result.push(line)
          line = word
        }
      }
      if (line) result.push(line)
    }

    // 合并末尾过短的孤儿单词行（如仅 1 个短词）
    if (result.length >= 2 && result[result.length - 1].length <= 6 && !/[.!?]$/.test(result[result.length - 2])) {
      const tail = result.pop()!
      if (result[result.length - 1].length + tail.length + 1 <= limit + 6) {
        result[result.length - 1] = `${result[result.length - 1]} ${tail}`
      } else {
        result.push(tail)
      }
    }
    return result.length ? result : [cleaned]
  }

  if (cleaned.length <= maxChars) return [cleaned]

  // 先按主要标点切分（保留句末感叹/问号以维持语气，剥离句尾普通逗号）
  const rawParts = cleaned
    .split(/(?<=[。！？；…!?;，、—])\s*/u)
    .map(p => p.trim())
    .filter(Boolean)

  const merged: string[] = []
  for (const part of rawParts) {
    const normalized = part.replace(/[，、,]+$/u, '').trim()
    if (!normalized) continue
    // 若与上一句合并后仍 ≤ maxChars 且上一句非句末强停顿，优先合并避免碎片化
    if (
      merged.length > 0 &&
      !/[。！？!?…]$/u.test(merged[merged.length - 1]) &&
      merged[merged.length - 1].length + normalized.length + 1 <= maxChars
    ) {
      merged[merged.length - 1] = `${merged[merged.length - 1]} ${normalized}`
    } else if (normalized.length <= maxChars) {
      merged.push(normalized)
    } else {
      // 超长无标点句按均衡中点切分
      const chunks = Math.ceil(normalized.length / maxChars)
      const step = Math.ceil(normalized.length / chunks)
      for (let i = 0; i < normalized.length; i += step) {
        const slice = normalized.slice(i, i + step).trim()
        if (slice) merged.push(slice)
      }
    }
  }

  // 合并末尾过短的孤儿尾巴（≤ 2 字）
  if (merged.length >= 2 && merged[merged.length - 1].length <= 2) {
    const tail = merged.pop()!
    merged[merged.length - 1] = `${merged[merged.length - 1]}${tail}`
  }

  return merged.length ? merged : [cleaned]
}

export function formatAss(
  cues: SubtitleCue[],
  options: {
    width?: number
    height?: number
    title?: string
    preset?: SubtitlePresetId
    fontScale?: number
    marginVPct?: number | null
  } = {},
): string {
  const width = options.width || 1280
  const height = options.height || 720
  const isPortrait = height > width
  const preset: SubtitlePresetId = options.preset || 'comic_cinema'
  const allText = cues.map(c => c.text).join(' ')
  const hasCjk = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/u.test(allText)
  const hasLatin = /[A-Za-z]{2,}/.test(allText)
  const hasSecondary = cues.some(c => Boolean(c.secondaryText && c.secondaryText.trim()))
  const isBilingual = (hasCjk && hasLatin) || hasSecondary
  const latinMode = !hasCjk && isPredominantlyLatin(allText)
  const fontName = hasCjk ? 'PingFang SC' : 'Arial'
  const scale = Number.isFinite(Number(options.fontScale))
    ? Math.min(1.6, Math.max(0.65, Number(options.fontScale)))
    : 1

  // 竖屏 9:16 抬高到底部 15.5% 安全区，避开 TikTok/Reels/抖音 底部文案栏
  const baseRatio = isBilingual ? 0.043 : (latinMode ? 0.046 : 0.054)
  const rawFontSize = preset === 'drama_karaoke'
    ? (isPortrait ? Math.round(width * (baseRatio + 0.004)) : Math.round(height * (baseRatio + 0.002)))
    : preset === 'clean_minimal'
      ? (isPortrait ? Math.round(width * (baseRatio - 0.005)) : Math.round(height * (baseRatio - 0.005)))
      : (isPortrait ? Math.round(width * baseRatio) : Math.round(height * (baseRatio - 0.002)))
  const fontSize = Math.max(16, Math.round(rawFontSize * scale))
  const defaultMarginV = isPortrait ? Math.round(height * 0.155) : Math.round(height * 0.07)
  const marginV = Number.isFinite(Number(options.marginVPct)) && Number(options.marginVPct) > 0
    ? Math.round(height * (Math.min(35, Math.max(3, Number(options.marginVPct))) / 100))
    : defaultMarginV

  let styleLine: string
  if (preset === 'drama_karaoke') {
    // 短剧逐词高光：已读高亮暖金(&H0038D9FF)，未读纯白(&H00FFFFFF)，粗黑墨线描边
    styleLine = `Style: Default,${fontName},${fontSize},&H0038D9FF,&H00FFFFFF,&H00101010,&H78000000,1,0,0,0,100,100,0.6,0,1,3.6,1.4,2,36,36,${marginV},1`
  } else if (preset === 'clean_minimal') {
    // 极简影视白字
    styleLine = `Style: Default,${fontName},${fontSize},&H00FFFFFF,&H00FFFFFF,&H00181818,&H50000000,0,0,0,0,100,100,0.4,0,1,2.0,0.8,2,40,40,${marginV},1`
  } else {
    // comic_cinema：美漫/电影克制厚黑描边
    styleLine = `Style: Default,${fontName},${fontSize},&H00FFFFFF,&H0000D4FF,&H000D0D0D,&H70000000,1,0,0,0,100,100,0.5,0,1,3.4,1.5,2,36,36,${marginV},1`
  }

  // 旁白 / 防重叠第二轨（自动抬高一行半，避免与角色台词重叠打架）
  const narrFontSize = Math.max(18, Math.round(fontSize * 0.9))
  const narrMarginV = marginV + Math.round(fontSize * 1.55)
  const narrationStyleLine = `Style: Narration,${fontName},${narrFontSize},&H00E8F6FF,&H00FFFFFF,&H00121212,&H68000000,1,1,0,0,100,100,0.4,0,1,2.8,1.2,2,36,36,${narrMarginV},1`

  // 双语对照副行样式（主译文下方浅灰原文小字）
  const secFontSize = Math.max(14, Math.round(fontSize * 0.76))
  const secondaryStyleLine = `Style: SubSecondary,PingFang SC,${secFontSize},&H00DCDCDC,&H00FFFFFF,&H00101010,&H68000000,0,0,0,0,100,100,0.3,0,1,2.2,1.0,2,36,36,${marginV},1`

  const header = [
    '[Script Info]',
    `Title: ${options.title || 'Tuotu Drama Studio Subtitles'}`,
    'ScriptType: v4.00+',
    `PlayResX: ${width}`,
    `PlayResY: ${height}`,
    'WrapStyle: 0',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    styleLine,
    narrationStyleLine,
    secondaryStyleLine,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ]

  let lastDefaultEndSec = -1
  const events = cues.map(c => {
    const cleanText = c.text.replace(/\r?\n/g, '\\N').replace(/[{}]/g, '')
    const cleanSecondary = (c.secondaryText || '').trim().replace(/\r?\n/g, ' ').replace(/[{}]/g, '')
    const speaker = (c.speaker || '').replace(/,/g, ' ')
    const isNarrationOrOverlap = c.track === 'narration' || (c.startSec < lastDefaultEndSec - 0.05)
    const styleName = isNarrationOrOverlap ? 'Narration' : 'Default'
    const layer = isNarrationOrOverlap ? 1 : 0
    if (!isNarrationOrOverlap) {
      lastDefaultEndSec = Math.max(lastDefaultEndSec, c.endSec)
    }

    let formattedBody = `{\\fad(60,50)}${cleanText}`
    if (preset === 'drama_karaoke' && styleName === 'Default') {
      const totalCs = Math.max(10, Math.round((c.endSec - c.startSec) * 100))
      if (isPredominantlyLatin(cleanText)) {
        // 英文/西语按词级高亮（逐词扫光），符合 ReelShort / CapCut 海外短剧观感
        const tokens = cleanText.split(/(\s+)/)
        const words = tokens.filter(t => t.trim().length > 0)
        const totalChars = words.reduce((s, w) => s + w.length, 0) || 1
        const karaoke = tokens.map(tok => {
          if (!tok.trim()) return tok
          const cs = Math.max(4, Math.round((tok.length / totalChars) * totalCs))
          return `{\\kf${cs}}${tok}`
        }).join('')
        formattedBody = `{\\fad(70,50)}${karaoke}`
      } else {
        const chars = Array.from(cleanText)
        const perChar = Math.max(2, Math.floor(totalCs / Math.max(1, chars.length)))
        const karaoke = chars.map(ch => `{\\kf${perChar}}${ch}`).join('')
        formattedBody = `{\\fad(70,50)}${karaoke}`
      }
    }
    if (cleanSecondary) {
      formattedBody = `${formattedBody}\\N{\\rSubSecondary}${cleanSecondary}`
    }
    return `Dialogue: ${layer},${formatAssTimestamp(c.startSec)},${formatAssTimestamp(c.endSec)},${styleName},${speaker},0,0,0,,${formattedBody}`
  })

  return [...header, ...events, ''].join('\n')
}
