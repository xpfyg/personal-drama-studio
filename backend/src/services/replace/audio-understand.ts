/**
 * 中转站多模态音频理解与翻译服务（默认 seed-2-2-turbo-261215）
 *
 * 为外部 Agent（尤其是不具备原生音频听觉能力的纯文本/视觉 Agent）提供标准化的音视频理解与翻译能力：
 * - 自动从视频或纯音频文件抽取 16kHz 单声道 32kbps MP3（单次窗口上限 600s），以 OpenAI 标准 `input_audio` 协议发送
 * - 默认优先走 TokenSatu 中转站的 `seed-2-2-turbo-261215`（自动启用 `reasoning_effort: "minimal"` 零思考开销 + `max_tokens: 16384`，杜绝长思考耗尽输出预算）
 * - 支持三种模式：
 *   1. `episode_translate`（默认）：听懂本集对白、识别出场角色并生成「本集推荐术语表（≤20 词）」
 *      （剧集五步工作流默认跳过冗余整集逐句 `utterances` 实现 ~4s 极速返回；独立调用或传 `includeUtterances: true` 时输出完整逐句转写译文）
 *   2. `transcribe`：仅转写原声对白、说话人与时间轴
 *   3. `ask`：按自定义 prompt 自由问答音频内容（口音/情绪/BGM/剧情分析等）
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { desc, inArray } from 'drizzle-orm'
import { v4 as uuid } from 'uuid'
import { db, schema } from '../../db/index.js'
import { checkFfmpegSuite, ffmpeg } from '../../utils/ffmpeg.js'
import { STORAGE_ROOT } from '../../utils/paths.js'
import { joinProviderUrl } from '../adapters/url.js'
import { isTokensatuBaseUrl } from '../firemux-pricing.js'
import { parseConfigModels } from './estimate.js'
import { runFfmpegArgs } from './ffmpeg-ops.js'
import {
  MAX_EPISODE_GLOSSARY_ITEMS,
  resolveDubLanguageOption,
  type ReplaceEpisodeAudioContext,
  type ReplaceGlossaryItem,
} from './types.js'

export const DEFAULT_AUDIO_UNDERSTAND_MODEL = 'seed-2-2-turbo-261215'
export const FALLBACK_AUDIO_UNDERSTAND_MODELS = ['qwen3.8-omni-flash', 'qwen3.5-omni-plus', 'coze-2-2-turbo'] as const
export const MAX_AUDIO_UNDERSTAND_WINDOW_SEC = 600
const AUDIO_UNDERSTAND_TIMEOUT_MS = 180_000
const AUDIO_UNDERSTAND_MAX_TOKENS = 16384

export const SUPPORTED_AUDIO_UNDERSTAND_EXT = new Set([
  '.mp4', '.mov', '.m4v', '.webm', '.mkv',
  '.mp3', '.wav', '.m4a', '.aac', '.ogg', '.flac',
])

export type AudioUnderstandMode = 'episode_translate' | 'transcribe' | 'ask'

export interface ResolvedAudioUnderstandConfig {
  id: number
  name: string
  provider: string
  baseUrl: string
  apiKey: string
  model: string
  isTokensatu: boolean
}

export interface AudioUnderstandingCapabilityStatus {
  available: boolean
  model: string
  channel_id: number | null
  channel_name: string | null
  provider: string | null
  is_tokensatu: boolean
  reason?: string
}

export interface AudioUnderstandCharacter {
  name: string
  suggested_translation?: string
  gender?: string
  role_note?: string
}

export interface AudioUnderstandUtterance {
  index: number
  start_sec: number | null
  end_sec: number | null
  speaker: string
  source_text: string
  target_text?: string
}

export interface ExtractedAudioTrackResult {
  audio_abs_path: string
  duration_sec: number
  source_duration_sec: number
  start_sec: number
  size_bytes: number
  format: 'mp3'
  sample_rate: number
  channels: number
  bitrate_kbps: number
  truncated?: boolean
  cached: boolean
}

export interface AudioUnderstandOptions {
  filePath: string
  extractedAudioPath?: string
  mode?: AudioUnderstandMode
  targetLanguage?: string
  previousGlossary?: ReplaceGlossaryItem[]
  previousEpisodesContext?: ReplaceEpisodeAudioContext[]
  previousContextText?: string
  prompt?: string
  startSec?: number
  durationSec?: number
  includeUtterances?: boolean
  model?: string
  configId?: number | null
}

export interface AudioUnderstandResult {
  model: string
  config_id: number
  channel_name: string
  mode: AudioUnderstandMode
  target_language?: string
  start_sec: number
  duration_sec: number
  source_duration_sec: number
  truncated?: boolean
  detected_language?: string
  episode_summary?: string
  characters?: AudioUnderstandCharacter[]
  recommended_glossary?: ReplaceGlossaryItem[]
  utterances?: AudioUnderstandUtterance[]
  answer?: string
  reasoning?: string
  usage?: {
    prompt_tokens?: number
    completion_tokens?: number
    total_tokens?: number
  }
}

function isOpenAiCompatibleProvider(provider?: string | null): boolean {
  const p = String(provider || '').trim().toLowerCase()
  if (!p) return true
  return !['anthropic', 'claude', 'gemini', 'google'].includes(p)
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000
}

async function probeMediaAudio(absPath: string): Promise<{ durationSec: number; hasAudio: boolean }> {
  const suite = await checkFfmpegSuite()
  if (!suite.ffmpeg || !suite.ffprobe) {
    throw new Error('FFmpeg/FFprobe 不可用，请检查内置二进制或设置 FFMPEG_BIN / FFPROBE_BIN')
  }
  return new Promise((resolve, reject) => {
    ffmpeg.ffprobe(absPath, (err, meta) => {
      if (err) return reject(new Error(`无法解析音视频文件: ${err.message}`))
      const aStream = (meta?.streams || []).find(s => s.codec_type === 'audio')
      const vStream = (meta?.streams || []).find(s => s.codec_type === 'video')
      const durCandidates = [
        Number(meta?.format?.duration),
        Number(aStream?.duration),
        Number(vStream?.duration),
      ]
      const durationSec = round3(durCandidates.find(d => Number.isFinite(d) && d > 0) || 0)
      resolve({
        durationSec,
        hasAudio: Boolean(aStream),
      })
    })
  })
}

export async function resolveAudioUnderstandingConfig(opts?: {
  configId?: number | null
  model?: string | null
}): Promise<ResolvedAudioUnderstandConfig> {
  const requestedModel = String(opts?.model || '').trim()
  const targetModel = requestedModel || DEFAULT_AUDIO_UNDERSTAND_MODEL

  const rows = await db.select().from(schema.aiServiceConfigs)
    .where(inArray(schema.aiServiceConfigs.serviceType, ['text', 'audio']))
    .orderBy(desc(schema.aiServiceConfigs.priority), desc(schema.aiServiceConfigs.id))

  const usable = rows.filter(r =>
    Boolean(String(r.apiKey || '').trim())
    && Boolean(String(r.baseUrl || '').trim())
    && isOpenAiCompatibleProvider(r.provider),
  )

  // 1. 显式指定 configId
  if (opts?.configId) {
    const explicit = usable.find(r => r.id === opts.configId)
    if (!explicit) {
      throw new Error(`未找到可用的音频理解渠道配置 #${opts.configId}（请确认已填写 API Key 与 Base URL）`)
    }
    const models = parseConfigModels(explicit.model)
    const pickedModel = requestedModel
      || models.find(m => m.toLowerCase() === DEFAULT_AUDIO_UNDERSTAND_MODEL)
      || (isTokensatuBaseUrl(explicit.baseUrl) ? DEFAULT_AUDIO_UNDERSTAND_MODEL : models[0] || DEFAULT_AUDIO_UNDERSTAND_MODEL)
    return {
      id: explicit.id,
      name: String(explicit.name || pickedModel).trim(),
      provider: String(explicit.provider || 'openai').trim(),
      baseUrl: String(explicit.baseUrl || '').trim(),
      apiKey: String(explicit.apiKey || '').trim(),
      model: pickedModel,
      isTokensatu: isTokensatuBaseUrl(explicit.baseUrl),
    }
  }

  const activeRows = usable.filter(r => Boolean(r.isActive))
  const pool = activeRows.length ? activeRows : usable

  // 2. 已启用且模型列表明确包含目标模型（优先 TokenSatu 中转站）
  const exactHits = pool.filter(r =>
    parseConfigModels(r.model).some(m => m.toLowerCase() === targetModel.toLowerCase()),
  )
  const exactPick = exactHits.find(r => isTokensatuBaseUrl(r.baseUrl)) || exactHits[0]
  if (exactPick) {
    return {
      id: exactPick.id,
      name: String(exactPick.name || targetModel).trim(),
      provider: String(exactPick.provider || 'openai').trim(),
      baseUrl: String(exactPick.baseUrl || '').trim(),
      apiKey: String(exactPick.apiKey || '').trim(),
      model: targetModel,
      isTokensatu: isTokensatuBaseUrl(exactPick.baseUrl),
    }
  }

  // 3. 已启用的 TokenSatu 渠道（TokenSatu 全量 Key 在 default 分组均可调用 seed-2-2-turbo-261215）
  const tokensatuPick = pool.find(r => isTokensatuBaseUrl(r.baseUrl) && r.serviceType === 'text')
    || pool.find(r => isTokensatuBaseUrl(r.baseUrl))
  if (tokensatuPick) {
    return {
      id: tokensatuPick.id,
      name: String(tokensatuPick.name || targetModel).trim(),
      provider: String(tokensatuPick.provider || 'openai').trim(),
      baseUrl: String(tokensatuPick.baseUrl || '').trim(),
      apiKey: String(tokensatuPick.apiKey || '').trim(),
      model: targetModel,
      isTokensatu: true,
    }
  }

  // 4. 回退：包含 qwen3.8-omni-flash / qwen3.5-omni-plus 的兼容渠道（仅在未显式指定其他模型时）
  if (!requestedModel) {
    for (const fallbackModel of FALLBACK_AUDIO_UNDERSTAND_MODELS) {
      const hit = pool.find(r =>
        parseConfigModels(r.model).some(m => m.toLowerCase() === fallbackModel.toLowerCase()),
      )
      if (hit) {
        return {
          id: hit.id,
          name: String(hit.name || fallbackModel).trim(),
          provider: String(hit.provider || 'openai').trim(),
          baseUrl: String(hit.baseUrl || '').trim(),
          apiKey: String(hit.apiKey || '').trim(),
          model: fallbackModel,
          isTokensatu: isTokensatuBaseUrl(hit.baseUrl),
        }
      }
    }
  }

  throw new Error(
    `未检测到可用的中转站多模态音频理解配置（默认 ${DEFAULT_AUDIO_UNDERSTAND_MODEL}）。请前往「设置 → AI 模型」启用 TokenSatu 拓途办公渠道或配置支持 input_audio 的兼容模型。`,
  )
}

export async function getAudioUnderstandingCapabilityStatus(): Promise<AudioUnderstandingCapabilityStatus> {
  try {
    const cfg = await resolveAudioUnderstandingConfig()
    return {
      available: true,
      model: cfg.model,
      channel_id: cfg.id,
      channel_name: cfg.name,
      provider: cfg.provider,
      is_tokensatu: cfg.isTokensatu,
    }
  } catch (err: any) {
    return {
      available: false,
      model: DEFAULT_AUDIO_UNDERSTAND_MODEL,
      channel_id: null,
      channel_name: null,
      provider: null,
      is_tokensatu: false,
      reason: err?.message || '未配置可用渠道',
    }
  }
}

export function normalizeAudioUnderstandMode(raw?: string | null): AudioUnderstandMode {
  const s = String(raw || '').trim().toLowerCase()
  if (s === 'transcribe' || s === 'asr') return 'transcribe'
  if (s === 'ask' || s === 'qa' || s === 'chat') return 'ask'
  return 'episode_translate'
}

function buildPreviousEpisodesContextBlock(
  episodesContext?: ReplaceEpisodeAudioContext[],
  previousContextText?: string,
): string {
  const parts: string[] = []
  const list = Array.isArray(episodesContext) ? episodesContext.filter(Boolean) : []
  if (list.length) {
    // 最近 8 集保留完整摘要与人物，更早剧集浓缩为单行剧情纪要，确保 80+ 集长剧上下文既完整又不爆 Token
    const recentCutoff = Math.max(0, list.length - 8)
    const older = list.slice(0, recentCutoff)
    const recent = list.slice(recentCutoff)

    const lines: string[] = [
      '【前序剧集剧情与人物上下文（用于同音字消歧、代词/称谓指代判断与剧情连贯，严禁把未在本集出场的人物塞进本集术语表）】',
    ]
    if (older.length) {
      for (const ep of older) {
        if (ep.episode_summary) {
          lines.push(`- 第 ${ep.episode_no} 集（${ep.episode_title}）：${ep.episode_summary.slice(0, 140)}`)
        }
      }
    }
    for (const ep of recent) {
      const charSummary = (ep.characters || [])
        .slice(0, 10)
        .map((c) => {
          const trans = c.suggested_translation ? `=>${c.suggested_translation}` : ''
          const meta = [c.gender, c.role_note].filter(Boolean).join('/')
          return `${c.name}${trans}${meta ? `(${meta})` : ''}`
        })
        .join('，')
      lines.push(
        `- 第 ${ep.episode_no} 集（${ep.episode_title}）：${ep.episode_summary || '（无剧情摘要）'}${charSummary ? ` ｜ 出场人物：${charSummary}` : ''}`,
      )
    }
    parts.push(lines.join('\n'))
  }

  const extraText = String(previousContextText || '').trim()
  if (extraText) {
    parts.push(`【补充前情上下文】\n${extraText.slice(0, 3000)}`)
  }
  return parts.join('\n\n')
}

function buildAudioPrompt(opts: {
  mode: AudioUnderstandMode
  targetLanguage?: string
  previousGlossary?: ReplaceGlossaryItem[]
  previousEpisodesContext?: ReplaceEpisodeAudioContext[]
  previousContextText?: string
  includeUtterances?: boolean
  prompt?: string
}): string {
  const customPrompt = String(opts.prompt || '').trim()
  if (opts.mode === 'ask') {
    return customPrompt || '请仔细听这段音频，用中文总结说话人、核心对白内容、情绪语气与背景音效。'
  }

  if (opts.mode === 'transcribe') {
    return [
      '请仔细聆听这段音频，按**单句/短分句（每条约 1.5–6.0 秒）**逐句准确转写全部人声对白，严禁把多句话合并成超过 8 秒的整段长块！遇换人说话、停顿或句号/问号/感叹号处必须拆分新条目，并给出精确到 0.1 秒的起止时间。',
      customPrompt ? `补充要求：${customPrompt}` : '',
      '请仅输出严格合法的 JSON（不要输出 Markdown 代码块或任何多余解释），格式如下：',
      '{',
      '  "detected_language": "zh",',
      '  "episode_summary": "一句话概括本段剧情或主要对话内容",',
      '  "utterances": [',
      '    { "index": 1, "start_sec": 0.5, "end_sec": 3.2, "speaker": "说话人1", "source_text": "原声单句台词" }',
      '  ]',
      '}',
    ].filter(Boolean).join('\n')
  }

  const langOpt = resolveDubLanguageOption(opts.targetLanguage || 'en')
  // 默认启用极速精简模式（不输出整集逐句 utterances，仅提取剧情摘要 + 人物 + 关键专名术语表 ≤20 词）；仅显式传 includeUtterances: true 时才输出逐句转写
  const withUtterances = opts.includeUtterances === true
  // 前序剧集累计已确立术语库可超过 20 条（上限 80 条供跨集隔集复出角色对齐译名），但要求本集输出的 recommended_glossary 严格 ≤ 20 条
  const prevGlossary = (opts.previousGlossary || [])
    .filter(g => String(g?.source || '').trim())
    .slice(0, 80)

  const prevContextBlock = buildPreviousEpisodesContextBlock(
    opts.previousEpisodesContext,
    opts.previousContextText,
  )

  const prevBlock = prevGlossary.length
    ? [
      '【前序剧集已确立的人名与术语译名表（跨集一致性重要约束）】',
      ...prevGlossary.map(g => `- ${g.source} => ${g.target || '(待定)'}`),
      '规则：1) 若上述人名/专有名词在本集音频中继续出现（含同音字指代），必须严格沿用上述已定 target 译名以保证全剧前后一致；2) 若未在本集音频中出现，必须从本集 recommended_glossary 中剔除，把宝贵的 20 词配额留给本集实际出现的角色与核心术语。',
    ].join('\n')
    : '【本集为首集或暂无前序术语表】请为本集出现的人名、称谓、地名、组织、道具和核心台词专名给出地道且一致的目标语译名。'

  if (!withUtterances) {
    return [
      `你是专业的短剧多语种本地化听译总监。请仔细聆听本段音视频原声，结合前序剧集上下文，快速完成本集剧情摘要、出场人物识别与关键专名术语表提炼（目标语种：${langOpt.label} / ${langOpt.code}）。不要输出逐句台词转写。`,
      prevContextBlock,
      prevBlock,
      customPrompt ? `【用户补充要求】${customPrompt}` : '',
      '【输出约束】',
      `1. recommended_glossary 仅收录真正需要跨集统一译名的专有名词（出场角色姓名、特定称谓/外号、公司/门派/组织、虚构地名、关键剧情道具/核心梗），上限 ${MAX_EPISODE_GLOSSARY_ITEMS} 条；严禁为了凑数塞入“老板/总裁/助理/实习生/先生/游乐园”等普通日常词汇（本集实际有几条专名就输出几条，宁精勿滥）。`,
      '2. 请直接仅输出严格合法的 JSON（不要输出思考过程、不要输出 Markdown 代码块或任何多余解释），结构如下：',
      '{',
      '  "detected_language": "zh",',
      '  "episode_summary": "1-3 句中文概括本集核心剧情、人物关系进展与冲突钩子（将作为下一集理解的前情上下文）",',
      '  "characters": [',
      '    { "name": "原声角色名或称呼", "suggested_translation": "目标语译名", "gender": "female|male|unknown", "role_note": "身份关系或说话特征" }',
      '  ],',
      '  "recommended_glossary": [',
      '    { "source": "专名原词", "target": "目标语固定译词" }',
      '  ]',
      '}',
    ].filter(Boolean).join('\n\n')
  }

  return [
    `你是专业的短剧多语种本地化听译总监。请仔细聆听本段音视频原声，结合前序剧集上下文，完成听懂本集剧情、角色识别、逐句转写翻译（目标语种：${langOpt.label} / ${langOpt.code}），并总结提炼本集专属术语表。`,
    prevContextBlock,
    prevBlock,
    customPrompt ? `【用户补充要求】${customPrompt}` : '',
    `【输出约束】`,
    `1. recommended_glossary 最多 ${MAX_EPISODE_GLOSSARY_ITEMS} 条，按本集重要度排序（优先本集出场角色人名、专属称谓、核心组织/道具/地名），每条仅含 source 和 target，严禁塞入普通高频日常词。`,
    `2. utterances 必须按**单句/短分句（每条约 1.5–6.0 秒）**细粒度切分列出全部对白，严禁把连续多句台词合并为 10–18 秒的长段落！每次换人说话、明显换气停顿或句末标点（。！？）均须独立成条，提供尽量准确的 start_sec / end_sec（秒）、speaker、source_text（原声文本）和 target_text（自然口语化的 ${langOpt.shortLabel} 译文，且严格遵守 recommended_glossary 中的译名）。`,
    '3. 请仅输出严格合法的 JSON（不要输出 Markdown 代码块或任何多余解释），结构如下：',
    '{',
    '  "detected_language": "zh",',
    '  "episode_summary": "1-3 句中文概括本集核心剧情、人物关系进展与冲突钩子（将作为下一集理解的前情上下文）",',
    '  "characters": [',
    '    { "name": "原声角色名或称呼", "suggested_translation": "目标语译名", "gender": "female|male|unknown", "role_note": "身份关系或说话特征" }',
    '  ],',
    '  "recommended_glossary": [',
    '    { "source": "原词", "target": "目标语译词" }',
    '  ],',
    '  "utterances": [',
    '    { "index": 1, "start_sec": 0.5, "end_sec": 3.2, "speaker": "角色名", "source_text": "原声台词", "target_text": "目标语译文" }',
    '  ]',
    '}',
  ].filter(Boolean).join('\n\n')
}

function extractJsonObject(raw: string): Record<string, any> | null {
  const text = String(raw || '').trim()
  if (!text) return null
  const tryParse = (s: string): Record<string, any> | null => {
    try {
      const parsed = JSON.parse(s)
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
    } catch {
      return null
    }
  }

  const direct = tryParse(text)
  if (direct) return direct

  const fenceMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fenceMatch?.[1]) {
    const fenced = tryParse(fenceMatch[1].trim())
    if (fenced) return fenced
  }

  const firstBrace = text.indexOf('{')
  const lastBrace = text.lastIndexOf('}')
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return tryParse(text.slice(firstBrace, lastBrace + 1))
  }
  return null
}

function normalizeGlossaryList(raw: unknown): ReplaceGlossaryItem[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: ReplaceGlossaryItem[] = []
  for (const item of raw) {
    const source = String((item as any)?.source ?? (item as any)?.src ?? '').trim().slice(0, 80)
    const target = String((item as any)?.target ?? (item as any)?.dst ?? '').trim().slice(0, 120)
    if (!source) continue
    const key = source.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ source, target })
    if (out.length >= MAX_EPISODE_GLOSSARY_ITEMS) break
  }
  return out
}

function normalizeUtterances(raw: unknown, startOffsetSec: number): AudioUnderstandUtterance[] {
  if (!Array.isArray(raw)) return []
  return raw
    .map((u: any, idx: number) => {
      const startRaw = Number(u?.start_sec ?? u?.startSec ?? u?.start)
      const endRaw = Number(u?.end_sec ?? u?.endSec ?? u?.end)
      const startSec = Number.isFinite(startRaw) && startRaw >= 0 ? round3(startRaw + startOffsetSec) : null
      const endSec = Number.isFinite(endRaw) && endRaw >= 0 ? round3(endRaw + startOffsetSec) : null
      const sourceText = String(u?.source_text ?? u?.sourceText ?? u?.text ?? '').trim()
      const targetText = String(u?.target_text ?? u?.targetText ?? u?.translation ?? '').trim()
      const out: AudioUnderstandUtterance = {
        index: Number.isFinite(Number(u?.index)) ? Number(u.index) : idx + 1,
        start_sec: startSec,
        end_sec: endSec,
        speaker: String(u?.speaker || 'Speaker').trim(),
        source_text: sourceText,
      }
      if (targetText) out.target_text = targetText
      return out
    })
    .filter(u => Boolean(u.source_text || u.target_text))
}

function normalizeCharacters(raw: unknown): AudioUnderstandCharacter[] {
  if (!Array.isArray(raw)) return []
  return raw
    .map((c: any) => ({
      name: String(c?.name || '').trim(),
      suggested_translation: String(c?.suggested_translation ?? c?.translation ?? '').trim() || undefined,
      gender: String(c?.gender || '').trim() || undefined,
      role_note: String(c?.role_note ?? c?.note ?? '').trim() || undefined,
    }))
    .filter(c => Boolean(c.name))
}

export async function extractAudioTrackFromMedia(opts: {
  filePath: string
  outputMp3Path?: string
  startSec?: number
  durationSec?: number
  force?: boolean
}): Promise<ExtractedAudioTrackResult> {
  const absFile = path.resolve(String(opts.filePath || '').trim())
  if (!absFile || !fs.existsSync(absFile)) {
    throw new Error(`音视频文件不存在: ${opts.filePath}`)
  }
  const ext = path.extname(absFile).toLowerCase()
  if (!SUPPORTED_AUDIO_UNDERSTAND_EXT.has(ext)) {
    throw new Error(`不支持的文件格式 ${ext || '(无扩展名)'}，支持视频（mp4/mov/m4v/webm/mkv）与音频（mp3/wav/m4a/aac/ogg/flac）`)
  }

  const probe = await probeMediaAudio(absFile)
  if (!probe.hasAudio) {
    throw new Error('该媒体文件不包含有效音轨，无法提取音频文件')
  }

  const startSec = Math.max(0, Number.isFinite(Number(opts.startSec)) ? Number(opts.startSec) : 0)
  if (probe.durationSec > 0 && startSec >= probe.durationSec) {
    throw new Error(`起始时间 ${startSec}s 超过媒体总时长 ${probe.durationSec}s`)
  }

  const remainingSec = probe.durationSec > 0 ? Math.max(0.5, probe.durationSec - startSec) : MAX_AUDIO_UNDERSTAND_WINDOW_SEC
  const requestedDur = Number(opts.durationSec)
  const effectiveDuration = Number.isFinite(requestedDur) && requestedDur > 0
    ? Math.min(requestedDur, remainingSec, MAX_AUDIO_UNDERSTAND_WINDOW_SEC)
    : Math.min(remainingSec, MAX_AUDIO_UNDERSTAND_WINDOW_SEC)
  const truncated = !(Number.isFinite(requestedDur) && requestedDur > 0) && remainingSec > MAX_AUDIO_UNDERSTAND_WINDOW_SEC

  const destMp3 = opts.outputMp3Path
    ? path.resolve(opts.outputMp3Path)
    : path.join(STORAGE_ROOT, 'temp', `extracted_audio_${uuid().slice(0, 8)}.mp3`)

  if (!opts.force && opts.outputMp3Path && startSec === 0 && !(Number.isFinite(requestedDur) && requestedDur > 0) && fs.existsSync(destMp3)) {
    try {
      const [srcSt, dstSt] = await Promise.all([fsp.stat(absFile), fsp.stat(destMp3)])
      if (dstSt.isFile() && dstSt.size > 256 && dstSt.mtimeMs >= srcSt.mtimeMs) {
        return {
          audio_abs_path: destMp3,
          duration_sec: round3(effectiveDuration),
          source_duration_sec: probe.durationSec,
          start_sec: round3(startSec),
          size_bytes: dstSt.size,
          format: 'mp3',
          sample_rate: 16000,
          channels: 1,
          bitrate_kbps: 32,
          ...(truncated ? { truncated: true } : {}),
          cached: true,
        }
      }
    } catch {
      // ignore stat error and re-extract
    }
  }

  await fsp.mkdir(path.dirname(destMp3), { recursive: true })
  const tempPart = `${destMp3}.${uuid().slice(0, 6)}.tmp.mp3`
  try {
    const ffArgs: string[] = ['-y']
    if (startSec > 0) ffArgs.push('-ss', String(round3(startSec)))
    ffArgs.push('-i', absFile)
    if (effectiveDuration > 0 && (startSec > 0 || truncated || (Number.isFinite(requestedDur) && requestedDur > 0))) {
      ffArgs.push('-t', String(round3(effectiveDuration)))
    }
    ffArgs.push(
      '-vn',
      '-ar', '16000',
      '-ac', '1',
      '-c:a', 'libmp3lame',
      '-b:a', '32k',
      '-f', 'mp3',
      tempPart,
    )
    await runFfmpegArgs(ffArgs)
    const dstSt = await fsp.stat(tempPart)
    if (!dstSt.size) {
      throw new Error('FFmpeg 抽取出的音频为空，请检查原文件音轨')
    }
    await fsp.rename(tempPart, destMp3)
    return {
      audio_abs_path: destMp3,
      duration_sec: round3(effectiveDuration),
      source_duration_sec: probe.durationSec,
      start_sec: round3(startSec),
      size_bytes: dstSt.size,
      format: 'mp3',
      sample_rate: 16000,
      channels: 1,
      bitrate_kbps: 32,
      ...(truncated ? { truncated: true } : {}),
      cached: false,
    }
  } finally {
    await fsp.unlink(tempPart).catch(() => {})
  }
}

export async function runAudioUnderstandingAndTranslation(
  opts: AudioUnderstandOptions,
): Promise<AudioUnderstandResult> {
  const absFile = path.resolve(String(opts.filePath || '').trim())
  if (!absFile || !fs.existsSync(absFile)) {
    throw new Error(`音视频文件不存在: ${opts.filePath}`)
  }
  const ext = path.extname(absFile).toLowerCase()
  if (!SUPPORTED_AUDIO_UNDERSTAND_EXT.has(ext)) {
    throw new Error(`不支持的文件格式 ${ext || '(无扩展名)'}，支持视频（mp4/mov/m4v/webm/mkv）与音频（mp3/wav/m4a/aac/ogg/flac）`)
  }

  const startSec = Math.max(0, Number.isFinite(Number(opts.startSec)) ? Number(opts.startSec) : 0)
  const requestedDur = Number(opts.durationSec)
  const hasCustomWindow = startSec > 0 || (Number.isFinite(requestedDur) && requestedDur > 0)

  const cfg = await resolveAudioUnderstandingConfig({
    configId: opts.configId,
    model: opts.model,
  })
  const mode = normalizeAudioUnderstandMode(opts.mode)
  const langOpt = mode === 'episode_translate' ? resolveDubLanguageOption(opts.targetLanguage || 'en') : null

  let rawB64 = ''
  let effectiveDuration = 0
  let sourceDurationSec = 0
  let truncated = false

  // 若步骤 1 已提取好标准化 16kHz MP3 且未指定自定义时间窗，直接零开销读取该音频，不再重复跑 FFmpeg
  const preExtractedAbs = opts.extractedAudioPath ? path.resolve(opts.extractedAudioPath) : ''
  if (!hasCustomWindow && preExtractedAbs && fs.existsSync(preExtractedAbs)) {
    const [buf, probe] = await Promise.all([
      fsp.readFile(preExtractedAbs),
      probeMediaAudio(absFile),
    ])
    if (buf.length > 256) {
      rawB64 = buf.toString('base64')
      sourceDurationSec = probe.durationSec
      effectiveDuration = Math.min(probe.durationSec || MAX_AUDIO_UNDERSTAND_WINDOW_SEC, MAX_AUDIO_UNDERSTAND_WINDOW_SEC)
      truncated = probe.durationSec > MAX_AUDIO_UNDERSTAND_WINDOW_SEC
    }
  }

  if (!rawB64) {
    const tempMp3 = path.join(STORAGE_ROOT, 'temp', `audio_understand_${uuid().slice(0, 8)}.mp3`)
    try {
      const extracted = await extractAudioTrackFromMedia({
        filePath: absFile,
        outputMp3Path: tempMp3,
        startSec: opts.startSec,
        durationSec: opts.durationSec,
        force: true,
      })
      const buf = await fsp.readFile(extracted.audio_abs_path)
      rawB64 = buf.toString('base64')
      effectiveDuration = extracted.duration_sec
      sourceDurationSec = extracted.source_duration_sec
      truncated = Boolean(extracted.truncated)
    } finally {
      await fsp.unlink(tempMp3).catch(() => {})
    }
  }

  const promptText = buildAudioPrompt({
    mode,
    targetLanguage: langOpt?.code,
    previousGlossary: opts.previousGlossary,
    previousEpisodesContext: opts.previousEpisodesContext,
    previousContextText: opts.previousContextText,
    includeUtterances: opts.includeUtterances,
    prompt: opts.prompt,
  })

  const endpoint = joinProviderUrl(cfg.baseUrl, '/v1', '/chat/completions')
  // DashScope Qwen-Omni 适配层要求 input_audio.data 带 data:audio/mp3;base64, URI 前缀，Seed / Coze / 标准 OpenAI 走裸 base64
  const needsDataUri = /qwen.*omni/i.test(cfg.model)
  const audioPayloadData = needsDataUri ? `data:audio/mp3;base64,${rawB64}` : rawB64
  // Seed 2.2 Turbo / Coze 等推理多模态模型默认开启 minimal 思考力度，避免思考链占满 completion_tokens 导致 JSON 截断
  const prefersMinimalReasoning = /^(?:seed-|doubao-seed|coze-)/i.test(cfg.model)

  const sendChatRequest = async (withReasoningEffort: boolean) => {
    const reqBody: Record<string, any> = {
      model: cfg.model,
      temperature: 0.2,
      max_tokens: AUDIO_UNDERSTAND_MAX_TOKENS,
      ...(withReasoningEffort ? { reasoning_effort: 'minimal' } : {}),
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: promptText },
            {
              type: 'input_audio',
              input_audio: {
                data: audioPayloadData,
                format: 'mp3',
              },
            },
          ],
        },
      ],
    }
    return await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfg.apiKey}`,
      },
      body: JSON.stringify(reqBody),
      signal: AbortSignal.timeout(AUDIO_UNDERSTAND_TIMEOUT_MS),
    })
  }

  let resp = await sendChatRequest(prefersMinimalReasoning)
  let rawText = await resp.text()
  if (!resp.ok && prefersMinimalReasoning && resp.status === 400 && /reasoning_effort/i.test(rawText)) {
    resp = await sendChatRequest(false)
    rawText = await resp.text()
  }
  if (!resp.ok) {
    throw new Error(`音频理解接口调用失败 (${resp.status}): ${rawText.slice(0, 400)}`)
  }

  let data: any
  try {
    data = JSON.parse(rawText)
  } catch {
    throw new Error(`音频理解接口返回非 JSON 内容: ${rawText.slice(0, 300)}`)
  }

  const msg = data?.choices?.[0]?.message || {}
  const contentText = typeof msg.content === 'string'
    ? msg.content.trim()
    : Array.isArray(msg.content)
      ? msg.content.map((p: any) => (typeof p === 'string' ? p : p?.text || '')).join('\n').trim()
      : ''
  const reasoningText = typeof msg.reasoning_content === 'string' ? msg.reasoning_content.trim() : undefined

  const baseResult: AudioUnderstandResult = {
    model: cfg.model,
    config_id: cfg.id,
    channel_name: cfg.name,
    mode,
    ...(langOpt ? { target_language: langOpt.code } : {}),
    start_sec: round3(startSec),
    duration_sec: round3(effectiveDuration),
    source_duration_sec: sourceDurationSec,
    ...(truncated ? { truncated: true } : {}),
    ...(data?.usage ? {
      usage: {
        prompt_tokens: Number(data.usage.prompt_tokens) || undefined,
        completion_tokens: Number(data.usage.completion_tokens) || undefined,
        total_tokens: Number(data.usage.total_tokens) || undefined,
      },
    } : {}),
  }

  if (mode === 'ask') {
    return {
      ...baseResult,
      answer: contentText || reasoningText || '',
      ...(reasoningText ? { reasoning: reasoningText } : {}),
    }
  }

  const finishReason = String(data?.choices?.[0]?.finish_reason || '').trim()
  let parsed = extractJsonObject(contentText)
  if (!parsed && reasoningText) {
    const candidate = extractJsonObject(reasoningText)
    if (
      candidate
      && (
        typeof candidate.episode_summary === 'string'
        || Array.isArray(candidate.recommended_glossary)
        || Array.isArray(candidate.utterances)
      )
    ) {
      parsed = candidate
    }
  }
  if (!parsed) {
    const usedCompletion = Number(data?.usage?.completion_tokens) || 0
    throw new Error(
      `音频理解模型 (${cfg.model}) 未返回有效结构化 JSON（finish_reason=${finishReason || 'unknown'}, completion_tokens=${usedCompletion}），请重试或切换其他音频理解模型`,
    )
  }

  const utterances = normalizeUtterances(parsed.utterances, startSec)
  const common = {
    ...baseResult,
    detected_language: String(parsed.detected_language || '').trim() || undefined,
    episode_summary: String(parsed.episode_summary || '').trim() || undefined,
    utterances,
  }

  if (mode === 'transcribe') {
    return common
  }

  return {
    ...common,
    characters: normalizeCharacters(parsed.characters),
    recommended_glossary: normalizeGlossaryList(parsed.recommended_glossary),
  }
}
