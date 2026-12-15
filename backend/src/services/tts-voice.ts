/**
 * 角色参考音色设计服务（TTS VoiceDesign）
 * - 支持小米 MiMo VoiceDesign（mimo）、火山方舟 Seed Audio 1.5（volcengine）、MiniMax（minimax）、OpenAI（openai）
 * - 支持多 TTS 配置按优先级自动容灾切换（如首选渠道 ModelNotOpen/503 时自动切换下一个可用 TTS 配置）
 * - 自动按角色语种（英文/中文）构造人设描述与试听台词
 * - 生成纯净干声参考音频 -> 自动规范化时长至 2.2s~4.8s（满足单镜 3 角色合计 <= 15s 的硬约束）-> 自动落盘并绑定到 characters.voiceAudioUrl
 */
import fsp from 'node:fs/promises'
import path from 'node:path'
import { v4 as uuid } from 'uuid'
import { and, eq, isNull } from 'drizzle-orm'
import { db, schema } from '../db/index.js'
import { DATA_ROOT, STORAGE_ROOT } from '../utils/paths.js'
import { now } from '../utils/response.js'
import { ffmpeg, checkFfmpegSuite } from '../utils/ffmpeg.js'
import { getConfigById, isOfficialProvider, type AIConfig } from './ai.js'
import { joinProviderUrl } from './adapters/url.js'
import { runVolcengineArkAudioTask, VolcengineModelNotOpenError } from './volcengine-ark-audio.js'
import { logTaskProgress, logTaskWarn } from '../utils/task-logger.js'
import { ensureVoiceInLibraryFromCharacter } from './voice-library.js'

export interface DesignCharacterVoiceOptions {
  voicePrompt?: string
  sampleText?: string
  configId?: number
  model?: string
}

export interface DesignCharacterVoiceResult {
  character_id: number
  name: string
  voice_audio_url: string
  voice_audio_name: string
  abs_path: string
  duration_sec: number
  provider: string
  model: string
  voice_prompt: string
  sample_text: string
}

function detectCharacterLanguage(char: typeof schema.characters.$inferSelect): 'en' | 'zh' {
  const sample = `${char.name || ''} ${char.description || ''} ${char.appearance || ''}`.trim()
  const cjkCount = (sample.match(/[\u4e00-\u9fff]/g) || []).length
  const latinCount = (sample.match(/[A-Za-z]/g) || []).length
  if (latinCount >= 8 && cjkCount === 0) return 'en'
  if (latinCount > cjkCount * 3) return 'en'
  return 'zh'
}

export function buildDefaultVoicePrompt(char: typeof schema.characters.$inferSelect): string {
  const lang = detectCharacterLanguage(char)
  if (lang === 'en') {
    const parts = [
      char.role ? `Role: ${char.role}` : '',
      char.description ? `Persona: ${char.description.slice(0, 180)}` : '',
      char.appearance ? `Appearance/Age: ${char.appearance.slice(0, 140)}` : '',
    ].filter(Boolean)
    return parts.length
      ? `Studio close-mic dry vocal recording, strictly no background music, no reverb, no sound effects. Natural expressive cinematic voice for ${char.name}. ${parts.join('. ')}.`
      : `Studio close-mic dry vocal recording, strictly no background music, no reverb. Clear, expressive dramatic voice for ${char.name}.`
  }

  const parts = [
    char.role ? `角色定位：${char.role}` : '',
    char.description ? `人物性格与背景：${char.description.slice(0, 180)}` : '',
    char.appearance ? `外形年龄特征：${char.appearance.slice(0, 120)}` : '',
  ].filter(Boolean)
  return parts.length
    ? `${char.name}，${parts.join('；')}。声音清晰有辨识度，带自然戏剧表现力，录音棚近讲纯净干声，无背景音乐与混响。`
    : `${char.name}，自然清晰、富有影视戏剧张力的人声参考音色，录音棚纯净干声，无背景音乐。`
}

export function buildDefaultSampleText(char: typeof schema.characters.$inferSelect): string {
  const lang = detectCharacterLanguage(char)
  const roleHint = `${char.role || ''} ${char.description || ''} ${char.appearance || ''}`
  if (lang === 'en') {
    if (/\b(child|boy|girl|kid|young son|daughter)\b/i.test(roleHint)) {
      return 'Are you sure everything will be alright? Promise me you will come back before midnight.'
    }
    if (/\b(villain|antagonist|embezzl|accomplice|ceo|boss|guard|ruthless|arrogant)\b/i.test(roleHint)) {
      return 'Sign the agreement tonight, and make sure nobody in this room questions who is in charge.'
    }
    return 'Raise your glass and listen closely. Before midnight strikes, everyone here will learn the truth.'
  }

  if (/孩|童|小男孩|小女孩|儿|少年/u.test(roleHint)) {
    return '叔叔，你画的笑脸真的好好看，明天你还会来给我变魔术吗？'
  }
  if (/反派|boss|保安|霸|恶|冷酷|总裁|黑帮|资本/u.test(roleHint)) {
    return '看清楚自己的位置，这里不是你该待的地方，立刻带着你的东西滚出去。'
  }
  return '别急，真正的演出才刚刚开始，今晚这座城市会记住我的声音。'
}

function detectAudioExt(buf: Buffer, fallback: 'mp3' | 'wav' = 'mp3'): 'mp3' | 'wav' {
  if (buf.length >= 4 && buf.subarray(0, 4).toString('ascii') === 'RIFF') return 'wav'
  if (buf.length >= 3 && buf.subarray(0, 3).toString('ascii') === 'ID3') return 'mp3'
  if (buf.length >= 2 && buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) return 'mp3'
  return fallback
}

async function probeAudioDurationSec(absPath: string): Promise<number> {
  const suite = await checkFfmpegSuite()
  if (!suite.ffprobe) return 0
  return new Promise<number>((resolve) => {
    ffmpeg.ffprobe(absPath, (err, md) => {
      const d = Number(md?.format?.duration)
      resolve(!err && Number.isFinite(d) && d > 0 ? Math.round(d * 100) / 100 : 0)
    })
  })
}

/**
 * 裁剪超过 4.8s 的参考音色至 4.6s（带 0.15s 平滑淡出），确保单镜 3 角色同时引用时总时长 <= 13.8s < 15.05s 上限
 */
async function normalizeReferenceVoiceDuration(absPath: string, currentDurationSec: number, ext: 'mp3' | 'wav'): Promise<number> {
  if (currentDurationSec <= 4.8) return currentDurationSec
  const suite = await checkFfmpegSuite()
  if (!suite.ffmpeg) return currentDurationSec

  const targetSec = 4.6
  const fadeStart = 4.45
  const tmpPath = `${absPath}.trim.${ext}`
  try {
    await new Promise<void>((resolve, reject) => {
      const cmd = ffmpeg(absPath)
        .noVideo()
        .duration(targetSec)
        .audioFilters(`afade=t=out:st=${fadeStart}:d=0.15`)
      if (ext === 'mp3') {
        cmd.audioCodec('libmp3lame').audioBitrate('128k')
      } else {
        cmd.audioCodec('pcm_s16le')
      }
      cmd
        .output(tmpPath)
        .on('end', () => resolve())
        .on('error', reject)
        .run()
    })
    await fsp.rename(tmpPath, absPath)
    const nextDur = await probeAudioDurationSec(absPath)
    return nextDur > 0 ? nextDur : targetSec
  } catch (err: any) {
    await fsp.rm(tmpPath, { force: true }).catch(() => {})
    logTaskWarn('VoiceDesign', 'trim-fallback', { error: err?.message })
    return currentDurationSec
  }
}

async function listActiveTtsConfigs(explicitConfigId?: number): Promise<AIConfig[]> {
  if (explicitConfigId) {
    const one = await getConfigById(explicitConfigId)
    return one ? [one] : []
  }
  const rows = (await db.select().from(schema.aiServiceConfigs))
    .filter(r =>
      (r.serviceType === 'tts' || r.serviceType === 'audio')
      && r.isActive
      && isOfficialProvider(r.serviceType, r.provider)
      && Boolean(String(r.apiKey || '').trim()),
    )
    .sort((a, b) => (b.priority || 0) - (a.priority || 0))

  return rows.map(r => {
    let models: string[] = []
    try { models = r.model ? JSON.parse(r.model) : [] } catch {}
    return {
      id: r.id,
      provider: r.provider || '',
      baseUrl: r.baseUrl,
      apiKey: r.apiKey,
      model: models[0] || '',
    }
  })
}

async function callMimoEndpoint(
  url: string,
  apiKey: string,
  modelId: string,
  voicePrompt: string,
  sampleText: string,
): Promise<Buffer> {
  const resp = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'api-key': apiKey,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: modelId,
      messages: [
        { role: 'user', content: voicePrompt },
        { role: 'assistant', content: sampleText },
      ],
      audio: { format: 'mp3' },
    }),
    signal: AbortSignal.timeout(60_000),
  })
  const text = await resp.text()
  if (!resp.ok) {
    throw new Error(`MiMo 音色合成失败 (${resp.status}, ${modelId}): ${text.slice(0, 240)}`)
  }
  let json: any = null
  try { json = JSON.parse(text) } catch {}
  const b64 = json?.choices?.[0]?.message?.audio?.data || json?.data?.audio
  if (typeof b64 === 'string' && b64.length > 100) {
    return Buffer.from(b64, 'base64')
  }
  throw new Error(`MiMo 响应未包含音频数据 (${modelId}): ${text.slice(0, 240)}`)
}

async function synthesizeViaMimo(
  cfg: AIConfig,
  voicePrompt: string,
  sampleText: string,
): Promise<{ buffer: Buffer; ext: 'mp3' | 'wav'; modelUsed: string }> {
  const primaryModel = (cfg.model || 'mimo-v2.5-tts-voicedesign').trim()
  const url = joinProviderUrl(cfg.baseUrl || 'https://api.xiaomimimo.com', '/v1', '/chat/completions')
  try {
    const buffer = await callMimoEndpoint(url, cfg.apiKey, primaryModel, voicePrompt, sampleText)
    return { buffer, ext: detectAudioExt(buffer, 'mp3'), modelUsed: primaryModel }
  } catch (err: any) {
    const altModel = primaryModel === 'mimo-v2.5-tts-voicedesign'
      ? 'MiMo-V2.5-TTS-VoiceDesign'
      : 'mimo-v2.5-tts-voicedesign'
    if (/(404|model)/i.test(String(err?.message || ''))) {
      logTaskWarn('VoiceDesign', 'mimo-model-case-retry', { from: primaryModel, to: altModel })
      const buffer = await callMimoEndpoint(url, cfg.apiKey, altModel, voicePrompt, sampleText)
      return { buffer, ext: detectAudioExt(buffer, 'mp3'), modelUsed: altModel }
    }
    throw err
  }
}

async function synthesizeViaMinimax(
  cfg: AIConfig,
  voicePrompt: string,
  sampleText: string,
): Promise<{ buffer: Buffer; ext: 'mp3' | 'wav'; modelUsed: string }> {
  const model = cfg.model || 'speech-02-hd'
  const url = joinProviderUrl(cfg.baseUrl || 'https://api.minimaxi.com', '/v1', '/t2a_v2')
  const resp = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${cfg.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model,
      text: sampleText,
      voice_setting: {
        voice_id: 'male-qn-qingse',
        speed: 1.0,
        vol: 1.0,
        pitch: 0,
      },
      audio_setting: {
        sample_rate: 32000,
        bitrate: 128000,
        format: 'mp3',
      },
      extra_prompt: voicePrompt,
    }),
    signal: AbortSignal.timeout(60_000),
  })
  const text = await resp.text()
  if (!resp.ok) throw new Error(`MiniMax 音色合成失败 (${resp.status}): ${text.slice(0, 240)}`)
  let json: any = null
  try { json = JSON.parse(text) } catch {}
  const hexAudio = json?.data?.audio
  if (typeof hexAudio === 'string' && hexAudio.length > 200) {
    const buffer = Buffer.from(hexAudio, 'hex')
    return { buffer, ext: detectAudioExt(buffer, 'mp3'), modelUsed: model }
  }
  const audioUrl = json?.data?.audio_url || json?.audio_url
  if (typeof audioUrl === 'string' && /^https?:\/\//.test(audioUrl)) {
    const dl = await fetch(audioUrl, { signal: AbortSignal.timeout(30_000) })
    if (!dl.ok) throw new Error(`下载 MiniMax 音频失败 (${dl.status})`)
    const buffer = Buffer.from(await dl.arrayBuffer())
    return { buffer, ext: detectAudioExt(buffer, 'mp3'), modelUsed: model }
  }
  throw new Error(`MiniMax 响应未包含音频数据: ${text.slice(0, 240)}`)
}

async function synthesizeViaOpenai(
  cfg: AIConfig,
  voicePrompt: string,
  sampleText: string,
): Promise<{ buffer: Buffer; ext: 'mp3' | 'wav'; modelUsed: string }> {
  const model = cfg.model || 'gpt-4o-mini-tts'
  const url = joinProviderUrl(cfg.baseUrl || 'https://api.openai.com', '/v1', '/audio/speech')
  const resp = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${cfg.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model,
      voice: 'alloy',
      input: sampleText,
      instructions: voicePrompt,
      response_format: 'mp3',
    }),
    signal: AbortSignal.timeout(60_000),
  })
  if (!resp.ok) {
    const errText = await resp.text()
    throw new Error(`OpenAI TTS 音色合成失败 (${resp.status}): ${errText.slice(0, 240)}`)
  }
  const buffer = Buffer.from(await resp.arrayBuffer())
  if (buffer.length <= 1024) throw new Error('OpenAI TTS 返回的音频内容为空')
  return { buffer, ext: detectAudioExt(buffer, 'mp3'), modelUsed: model }
}

async function synthesizeWithConfig(
  cfg: AIConfig,
  voicePrompt: string,
  sampleText: string,
): Promise<{ buffer: Buffer; ext: 'mp3' | 'wav'; modelUsed: string }> {
  const provider = cfg.provider.toLowerCase()
  if (provider === 'volcengine' || /seed-audio/i.test(cfg.model || '')) {
    const hasCjk = /[\u4e00-\u9fff]/.test(`${voicePrompt} ${sampleText}`)
    const arkPrompt = hasCjk
      ? `录音棚近讲纯净人声干声，严格无背景音乐、无环境音效、无混响。说话人（${voicePrompt}）清晰自然地说道：[0.2s:4.6s]“${sampleText}”`
      : `Studio close-mic pure dry human vocal recording, strictly no background music, no sound effects, no reverb. Speaker (${voicePrompt}) says clearly and naturally: [0.2s:4.6s]"${sampleText}"`
    const res = await runVolcengineArkAudioTask(cfg, {
      prompt: arkPrompt,
      preferStem: 'dialogue',
      outputFormat: 'mp3',
    })
    return { buffer: res.buffer, ext: res.ext, modelUsed: res.model }
  }
  if (provider === 'mimo') {
    return synthesizeViaMimo(cfg, voicePrompt, sampleText)
  }
  if (provider === 'minimax') {
    return synthesizeViaMinimax(cfg, voicePrompt, sampleText)
  }
  if (provider === 'openai') {
    return synthesizeViaOpenai(cfg, voicePrompt, sampleText)
  }
  throw new Error(`不支持的 TTS 音色设计服务商：${cfg.provider}`)
}

export async function designAndBindCharacterVoice(
  characterId: number,
  options: DesignCharacterVoiceOptions = {},
): Promise<DesignCharacterVoiceResult> {
  const [char] = await db.select().from(schema.characters)
    .where(and(eq(schema.characters.id, characterId), isNull(schema.characters.deletedAt)))
  if (!char) {
    throw new Error(`角色 #${characterId} 不存在`)
  }

  const candidateConfigs = await listActiveTtsConfigs(options.configId)
  if (!candidateConfigs.length) {
    throw new Error('未配置启用的音色设计（TTS）服务，请先在「设置 → AI 服务 → 音色设计」中添加并启用模型')
  }

  const voicePrompt = (options.voicePrompt || buildDefaultVoicePrompt(char)).trim()
  const sampleText = (options.sampleText || buildDefaultSampleText(char)).trim()

  let chosenCfg: AIConfig | null = null
  let audioResult: { buffer: Buffer; ext: 'mp3' | 'wav'; modelUsed: string } | null = null
  let lastError: any = null

  for (let i = 0; i < candidateConfigs.length; i++) {
    const rawCfg = candidateConfigs[i]
    const cfg: AIConfig = {
      ...rawCfg,
      model: (i === 0 && options.model?.trim()) ? options.model.trim() : rawCfg.model,
    }
    logTaskProgress('VoiceDesign', 'start', { characterId, name: char.name, provider: cfg.provider, model: cfg.model })
    try {
      audioResult = await synthesizeWithConfig(cfg, voicePrompt, sampleText)
      chosenCfg = cfg
      break
    } catch (err: any) {
      lastError = err
      const isFailoverEligible =
        err instanceof VolcengineModelNotOpenError ||
        /(ModelNotOpen|404|503|502|No available channel)/i.test(String(err?.message || ''))
      if (isFailoverEligible && i < candidateConfigs.length - 1) {
        logTaskWarn('VoiceDesign', 'provider-failover', {
          failedProvider: cfg.provider,
          nextProvider: candidateConfigs[i + 1].provider,
          error: err?.message,
        })
        continue
      }
      throw err
    }
  }

  if (!audioResult || !chosenCfg) {
    throw lastError || new Error('音色合成失败')
  }

  const uploadDir = path.join(STORAGE_ROOT, 'uploads')
  await fsp.mkdir(uploadDir, { recursive: true })
  const filename = `${uuid()}.${audioResult.ext}`
  const relPath = `static/uploads/${filename}`
  const absPath = path.join(DATA_ROOT, relPath)
  await fsp.writeFile(absPath, audioResult.buffer)

  let durationSec = await probeAudioDurationSec(absPath)
  if (durationSec > 0 && durationSec < 2.0) {
    await fsp.rm(absPath, { force: true }).catch(() => {})
    throw new Error(`生成的参考音色音频过短（${durationSec}s < 2.0s，不满足 Seedance/MiniMax 2–15s 校验要求），请适当加长试听台词后重试`)
  }
  if (durationSec > 4.8) {
    durationSec = await normalizeReferenceVoiceDuration(absPath, durationSec, audioResult.ext)
  }

  const displayName = `${char.name}_voice.${audioResult.ext}`
  const voiceLibraryId = await ensureVoiceInLibraryFromCharacter({
    audioUrl: relPath,
    originalName: displayName,
    character: char,
    source: 'ai_designed',
    durationSec,
    sampleText,
  })
  await db.update(schema.characters)
    .set({
      voiceAudioUrl: relPath,
      voiceAudioName: displayName,
      voiceLibraryId,
      updatedAt: now(),
    })
    .where(eq(schema.characters.id, characterId))

  return {
    character_id: characterId,
    name: char.name,
    voice_audio_url: relPath,
    voice_audio_name: displayName,
    abs_path: absPath,
    duration_sec: durationSec,
    provider: chosenCfg.provider.toLowerCase(),
    model: audioResult.modelUsed,
    voice_prompt: voicePrompt,
    sample_text: sampleText,
  }
}

/**
 * 为白模预演配声等场景合成单句角色台词（不做 2.0s 最短时长报错或 4.6s 音色卡截断），
 * 自动沿用角色人设声线并走多 TTS 配置容灾。
 */
export async function synthesizeDialogueLineViaActiveTts(params: {
  speakerName: string
  character?: typeof schema.characters.$inferSelect | null
  emotionHint?: string
  text: string
  configId?: number
}): Promise<{ buffer: Buffer; ext: 'mp3' | 'wav'; provider: string; model: string }> {
  const cleanText = String(params.text || '').trim()
  if (!cleanText) throw new Error('台词文本为空，无法合成语音')

  const candidateConfigs = await listActiveTtsConfigs(params.configId)
  if (!candidateConfigs.length) {
    throw new Error('未配置启用的音色设计（TTS）服务，请先在「设置 → AI 服务 → 音色设计」中添加并启用模型')
  }

  const basePersona = params.character
    ? buildDefaultVoicePrompt(params.character)
    : `${params.speakerName}，自然清晰、富有影视戏剧表现力的中文对话人声，录音棚近讲纯净干声，无背景音乐与混响。`
  const emotion = String(params.emotionHint || '').trim()
  const voicePrompt = emotion
    ? `${basePersona} 当句表演要求：${emotion}。严格只朗读给出的台词原文，不增字不改字。`
    : `${basePersona} 严格只朗读给出的台词原文，不增字不改字。`

  let lastError: any = null
  for (let i = 0; i < candidateConfigs.length; i++) {
    const cfg = candidateConfigs[i]
    try {
      const res = await synthesizeWithConfig(cfg, voicePrompt, cleanText)
      return {
        buffer: res.buffer,
        ext: res.ext,
        provider: cfg.provider.toLowerCase(),
        model: res.modelUsed,
      }
    } catch (err: any) {
      lastError = err
      const isFailoverEligible =
        err instanceof VolcengineModelNotOpenError ||
        /(ModelNotOpen|404|503|502|No available channel)/i.test(String(err?.message || ''))
      if (isFailoverEligible && i < candidateConfigs.length - 1) {
        logTaskWarn('ClayAudioTTS', 'provider-failover', {
          speaker: params.speakerName,
          failedProvider: cfg.provider,
          nextProvider: candidateConfigs[i + 1].provider,
          error: err?.message,
        })
        continue
      }
      throw err
    }
  }
  throw lastError || new Error(`角色「${params.speakerName}」台词合成失败`)
}
