/**
 * 角色参考音色设计服务（TTS VoiceDesign）
 * - 支持火山方舟 Seed Audio 1.5（volcengine）、小米 MiMo VoiceDesign（mimo）、MiniMax（minimax）、OpenAI（openai）
 * - 生成纯净干声参考音频 -> ffprobe 校验有效时长 -> 自动落盘并绑定到 characters.voiceAudioUrl
 */
import fsp from 'node:fs/promises'
import path from 'node:path'
import { v4 as uuid } from 'uuid'
import { and, eq, isNull } from 'drizzle-orm'
import { db, schema } from '../db/index.js'
import { DATA_ROOT, STORAGE_ROOT } from '../utils/paths.js'
import { now } from '../utils/response.js'
import { ffmpeg, checkFfmpegSuite } from '../utils/ffmpeg.js'
import { getActiveConfig, getConfigById, type AIConfig } from './ai.js'
import { joinProviderUrl } from './adapters/url.js'
import { runVolcengineArkAudioTask } from './volcengine-ark-audio.js'
import { logTaskProgress } from '../utils/task-logger.js'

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

function buildDefaultVoicePrompt(char: typeof schema.characters.$inferSelect): string {
  const parts = [
    char.role ? `角色定位：${char.role}` : '',
    char.description ? `人物性格与背景：${char.description.slice(0, 180)}` : '',
    char.appearance ? `外形年龄特征：${char.appearance.slice(0, 120)}` : '',
  ].filter(Boolean)
  return parts.length
    ? `${char.name}，${parts.join('；')}。声音清晰有辨识度，带自然戏剧表现力，纯人声干声无背景音乐无混响。`
    : `${char.name}，自然清晰、富有影视戏剧张力的人声参考音色，纯人声干声无背景音乐。`
}

function buildDefaultSampleText(char: typeof schema.characters.$inferSelect): string {
  const roleHint = `${char.role || ''} ${char.description || ''}`
  if (/孩|童|小男孩|小女孩|儿|少年/u.test(roleHint)) {
    return '叔叔，你画的笑脸真的好好看，明天你还会来给我变魔术吗？'
  }
  if (/反派|boss|保安|霸|恶|冷酷|总裁|黑帮|资本/u.test(roleHint)) {
    return '看清楚自己的位置，这里不是你该待的地方，立刻带着你的东西滚出去。'
  }
  return '别急，真正的演出才刚刚开始，今晚这座城市会记住我的声音。'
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

async function synthesizeViaMimo(
  cfg: AIConfig,
  voicePrompt: string,
  sampleText: string,
): Promise<{ buffer: Buffer; ext: 'mp3' | 'wav' }> {
  const model = cfg.model || 'mimo-v2.5-tts-voicedesign'
  const url = joinProviderUrl(cfg.baseUrl || 'https://api.xiaomimimo.com', '/v1', '/chat/completions')
  const resp = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${cfg.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model,
      modalities: ['text', 'audio'],
      audio: { format: 'mp3' },
      messages: [
        {
          role: 'system',
          content: `请严格按照以下音色设定合成纯净人声干声（无背景音乐、无音效）：${voicePrompt}`,
        },
        {
          role: 'user',
          content: sampleText,
        },
      ],
    }),
    signal: AbortSignal.timeout(60_000),
  })
  const text = await resp.text()
  if (!resp.ok) {
    throw new Error(`MiMo 音色合成失败 (${resp.status}): ${text.slice(0, 240)}`)
  }
  let json: any = null
  try { json = JSON.parse(text) } catch {}
  const b64 = json?.choices?.[0]?.message?.audio?.data || json?.data?.audio
  if (typeof b64 === 'string' && b64.length > 100) {
    return { buffer: Buffer.from(b64, 'base64'), ext: 'mp3' }
  }
  throw new Error(`MiMo 响应未包含音频数据: ${text.slice(0, 240)}`)
}

async function synthesizeViaMinimax(
  cfg: AIConfig,
  voicePrompt: string,
  sampleText: string,
): Promise<{ buffer: Buffer; ext: 'mp3' | 'wav' }> {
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
    return { buffer: Buffer.from(hexAudio, 'hex'), ext: 'mp3' }
  }
  const audioUrl = json?.data?.audio_url || json?.audio_url
  if (typeof audioUrl === 'string' && /^https?:\/\//.test(audioUrl)) {
    const dl = await fetch(audioUrl, { signal: AbortSignal.timeout(30_000) })
    if (!dl.ok) throw new Error(`下载 MiniMax 音频失败 (${dl.status})`)
    return { buffer: Buffer.from(await dl.arrayBuffer()), ext: 'mp3' }
  }
  throw new Error(`MiniMax 响应未包含音频数据: ${text.slice(0, 240)}`)
}

async function synthesizeViaOpenai(
  cfg: AIConfig,
  voicePrompt: string,
  sampleText: string,
): Promise<{ buffer: Buffer; ext: 'mp3' | 'wav' }> {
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
  const buf = Buffer.from(await resp.arrayBuffer())
  if (buf.length <= 1024) throw new Error('OpenAI TTS 返回的音频内容为空')
  return { buffer: buf, ext: 'mp3' }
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

  const baseCfg = options.configId
    ? await getConfigById(options.configId)
    : await getActiveConfig('tts')
  if (!baseCfg || !baseCfg.apiKey) {
    throw new Error('未配置启用的音色设计（TTS）服务，请先在「设置 → AI 服务 → 音色设计」中添加并启用模型')
  }

  const cfg: AIConfig = {
    ...baseCfg,
    model: options.model?.trim() || baseCfg.model,
  }
  const provider = cfg.provider.toLowerCase()
  const voicePrompt = (options.voicePrompt || buildDefaultVoicePrompt(char)).trim()
  const sampleText = (options.sampleText || buildDefaultSampleText(char)).trim()

  logTaskProgress('VoiceDesign', 'start', { characterId, name: char.name, provider, model: cfg.model })

  let audioResult: { buffer: Buffer; ext: 'mp3' | 'wav' }
  if (provider === 'volcengine') {
    const arkPrompt = `[00:00-00:08] Pure dry human voice recording, studio clean vocal, strictly no background music, no sound effects, no echo. Speaker persona (${voicePrompt}): "${sampleText}"`
    const res = await runVolcengineArkAudioTask(cfg, {
      prompt: arkPrompt,
      preferStem: 'dialogue',
      durationSec: 8,
      outputFormat: 'mp3',
    })
    audioResult = { buffer: res.buffer, ext: res.ext }
  } else if (provider === 'mimo') {
    audioResult = await synthesizeViaMimo(cfg, voicePrompt, sampleText)
  } else if (provider === 'minimax') {
    audioResult = await synthesizeViaMinimax(cfg, voicePrompt, sampleText)
  } else if (provider === 'openai') {
    audioResult = await synthesizeViaOpenai(cfg, voicePrompt, sampleText)
  } else {
    throw new Error(`不支持的 TTS 音色设计服务商：${cfg.provider}`)
  }

  const uploadDir = path.join(STORAGE_ROOT, 'uploads')
  await fsp.mkdir(uploadDir, { recursive: true })
  const filename = `${uuid()}.${audioResult.ext}`
  const relPath = `static/uploads/${filename}`
  const absPath = path.join(DATA_ROOT, relPath)
  await fsp.writeFile(absPath, audioResult.buffer)

  const durationSec = await probeAudioDurationSec(absPath)
  if (durationSec > 0 && durationSec < 1.0) {
    await fsp.rm(absPath, { force: true }).catch(() => {})
    throw new Error(`生成的参考音色音频过短（${durationSec}s < 1.0s），请调整提示词后重试`)
  }

  const displayName = `${char.name}_voice.${audioResult.ext}`
  await db.update(schema.characters)
    .set({
      voiceAudioUrl: relPath,
      voiceAudioName: displayName,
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
    provider,
    model: cfg.model,
    voice_prompt: voicePrompt,
    sample_text: sampleText,
  }
}
