/**
 * 情绪标签配乐库与真实 AI 音乐生成服务（无本地程序化合成兜底）
 * - 自动清理历史上由本地和弦合成器生成的 `source = 'builtin'` 占位曲目
 * - 支持用户上传自定义 BGM 并打标签入库
 * - 音乐生成严格调用「设置 → AI 服务 → 音乐生成 (music)」配置的真实模型：
 *   火山方舟 Seed Audio 1.5（volcengine）、MiniMax Music（minimax）、Suno 中转（suno）、OpenAI 音频端点（openai）
 *   未配置或调用失败时直接抛出明确错误，绝不用本地合成器伪造
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { v4 as uuid } from 'uuid'
import { desc, eq } from 'drizzle-orm'
import { db, getInsertId, schema } from '../db/index.js'
import { DATA_ROOT, STORAGE_ROOT } from '../utils/paths.js'
import { now } from '../utils/response.js'
import { ffmpeg, checkFfmpegSuite } from '../utils/ffmpeg.js'
import { saveAudioUpload } from '../utils/audio-upload.js'
import { getActiveConfig, getConfigById, type AIConfig } from './ai.js'
import { joinProviderUrl } from './adapters/url.js'
import { runVolcengineArkAudioTask } from './volcengine-ark-audio.js'
import { logTaskProgress, logTaskWarn } from '../utils/task-logger.js'

const MOOD_PRESETS: Record<string, { titlePrefix: string; tags: string; defaultBpm: number }> = {
  warm_healing: { titlePrefix: '温情微光', tags: '温情,治愈,病房,日常,希望,钢琴', defaultBpm: 76 },
  conflict_tension: { titlePrefix: '压迫冲突', tags: '冲突,对抗,威胁,暴力,紧迫,反派,打斗', defaultBpm: 112 },
  dark_suspense: { titlePrefix: '霓虹暗夜', tags: '悬疑,暗夜,黑化,小丑,雨夜,面具,觉醒,美漫', defaultBpm: 84 },
  sad_destiny: { titlePrefix: '灰烬宿命', tags: '悲伤,落魄,回忆,告别,孤独,雨夜', defaultBpm: 68 },
  quirky_irony: { titlePrefix: '荒诞假面', tags: '荒诞,讽刺,魔术,小丑,圆舞曲,诡异', defaultBpm: 98 },
  climax_epic: { titlePrefix: '终幕审判', tags: '高潮,反转,高燃,决战,追逐,爆发', defaultBpm: 124 },
}

let purgedLegacyBuiltin = false

/** 一次性清理历史遗留的本地合成器 `builtin` 曲目与静态文件 */
export async function purgeLegacyBuiltinBgmTracks(): Promise<number> {
  if (purgedLegacyBuiltin) return 0
  purgedLegacyBuiltin = true
  try {
    const legacyRows = await db.select().from(schema.bgmTracks).where(eq(schema.bgmTracks.source, 'builtin'))
    if (legacyRows.length > 0) {
      await db.delete(schema.bgmTracks).where(eq(schema.bgmTracks.source, 'builtin'))
      logTaskProgress('BGMLibrary', 'purged-legacy-builtin', { count: legacyRows.length })
    }
    const builtinDir = path.join(STORAGE_ROOT, 'bgm', 'builtin')
    if (fs.existsSync(builtinDir)) {
      await fsp.rm(builtinDir, { recursive: true, force: true }).catch(() => {})
    }
    return legacyRows.length
  } catch (err: any) {
    logTaskWarn('BGMLibrary', 'purge-legacy-builtin-failed', { error: String(err?.message || err) })
    return 0
  }
}

async function probeAudioDurationSec(absPath: string, fallback: number): Promise<number> {
  try {
    const suite = await checkFfmpegSuite()
    if (!suite.ffprobe) return fallback
    return await new Promise<number>((resolve) => {
      ffmpeg.ffprobe(absPath, (err, md) => {
        const d = Number(md?.format?.duration)
        resolve(!err && Number.isFinite(d) && d > 0 ? Math.round(d * 10) / 10 : fallback)
      })
    })
  } catch {
    return fallback
  }
}

export async function listBgmTracks() {
  await purgeLegacyBuiltinBgmTracks()
  return db.select().from(schema.bgmTracks).orderBy(desc(schema.bgmTracks.id))
}

async function generateViaMinimaxMusic(cfg: AIConfig, prompt: string): Promise<{ buffer: Buffer; ext: 'mp3' | 'wav' }> {
  const endpoint = joinProviderUrl(cfg.baseUrl || 'https://api.minimaxi.com', '/v1', '/music_generation')
  const resp = await fetch(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${cfg.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: cfg.model || 'music-1.5',
      prompt,
      lyrics: '[Inst]',
      audio_setting: { sample_rate: 44100, bitrate: 128000, format: 'mp3' },
    }),
    signal: AbortSignal.timeout(90_000),
  })
  const text = await resp.text()
  if (!resp.ok) throw new Error(`MiniMax 音乐生成失败 (${resp.status}): ${text.slice(0, 240)}`)
  let json: any = null
  try { json = JSON.parse(text) } catch {}
  const hexAudio = json?.data?.audio
  if (typeof hexAudio === 'string' && hexAudio.length > 1000) {
    return { buffer: Buffer.from(hexAudio, 'hex'), ext: 'mp3' }
  }
  const audioUrl = json?.data?.audio_url || json?.audio_url
  if (typeof audioUrl === 'string' && /^https?:\/\//.test(audioUrl)) {
    const dl = await fetch(audioUrl, { signal: AbortSignal.timeout(30_000) })
    if (!dl.ok) throw new Error(`下载 MiniMax 音乐失败 (${dl.status})`)
    return { buffer: Buffer.from(await dl.arrayBuffer()), ext: 'mp3' }
  }
  throw new Error(`MiniMax 音乐响应未包含音频数据: ${text.slice(0, 240)}`)
}

async function generateViaSunoMusic(cfg: AIConfig, prompt: string): Promise<{ buffer: Buffer; ext: 'mp3' | 'wav' }> {
  const base = (cfg.baseUrl || 'https://api.suno.ai').replace(/\/+$/, '')
  const headers = {
    Authorization: `Bearer ${cfg.apiKey}`,
    'Content-Type': 'application/json',
  }
  const submitResp = await fetch(`${base}/suno/submit/music`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      mv: cfg.model || 'chirp-v4',
      make_instrumental: true,
      gpt_description_prompt: prompt,
    }),
    signal: AbortSignal.timeout(30_000),
  })
  const submitText = await submitResp.text()
  if (!submitResp.ok) throw new Error(`Suno 音乐任务提交失败 (${submitResp.status}): ${submitText.slice(0, 240)}`)
  let submitJson: any = null
  try { submitJson = JSON.parse(submitText) } catch {}
  const taskId = String(submitJson?.data || submitJson?.id || submitJson?.task_id || '').trim()
  if (!taskId) throw new Error(`Suno 未返回任务 ID: ${submitText.slice(0, 240)}`)

  const deadline = Date.now() + 180_000
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 3000))
    const pollResp = await fetch(`${base}/suno/fetch/${taskId}`, {
      headers: { Authorization: `Bearer ${cfg.apiKey}` },
      signal: AbortSignal.timeout(20_000),
    })
    if (!pollResp.ok) continue
    const pollJson: any = await pollResp.json().catch(() => null)
    const status = String(pollJson?.data?.status || pollJson?.status || '').toUpperCase()
    if (status === 'FAILURE' || status === 'FAILED') {
      throw new Error(`Suno 音乐生成失败: ${pollJson?.data?.fail_reason || pollJson?.message || status}`)
    }
    const items = Array.isArray(pollJson?.data?.data) ? pollJson.data.data : []
    const audioUrl = items[0]?.audio_url || pollJson?.data?.audio_url
    if ((status === 'SUCCESS' || status === 'COMPLETED') && typeof audioUrl === 'string' && /^https?:\/\//.test(audioUrl)) {
      const dl = await fetch(audioUrl, { signal: AbortSignal.timeout(45_000) })
      if (!dl.ok) throw new Error(`下载 Suno 音乐失败 (${dl.status})`)
      return { buffer: Buffer.from(await dl.arrayBuffer()), ext: 'mp3' }
    }
  }
  throw new Error(`Suno 音乐生成轮询超时 (${taskId})`)
}

async function generateViaOpenaiMusic(cfg: AIConfig, prompt: string): Promise<{ buffer: Buffer; ext: 'mp3' | 'wav' }> {
  const url = joinProviderUrl(cfg.baseUrl || 'https://api.openai.com', '/v1', '/chat/completions')
  const resp = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${cfg.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: cfg.model || 'gpt-4o-audio-preview',
      modalities: ['text', 'audio'],
      audio: { format: 'mp3' },
      messages: [
        { role: 'user', content: `Generate pure instrumental cinematic background music, no vocals: ${prompt}` },
      ],
    }),
    signal: AbortSignal.timeout(90_000),
  })
  const text = await resp.text()
  if (!resp.ok) throw new Error(`OpenAI 兼容音乐端点失败 (${resp.status}): ${text.slice(0, 240)}`)
  let json: any = null
  try { json = JSON.parse(text) } catch {}
  const b64 = json?.choices?.[0]?.message?.audio?.data
  if (typeof b64 === 'string' && b64.length > 1000) {
    return { buffer: Buffer.from(b64, 'base64'), ext: 'mp3' }
  }
  throw new Error(`OpenAI 兼容音乐端点未返回音频数据: ${text.slice(0, 240)}`)
}

/**
 * 调用真实 AI 音乐模型生成一首定制 BGM 并自动沉淀入 `bgm_tracks` 曲库。
 * 绝不使用本地程序化合成器兜底；未配置或调用失败时直接抛错。
 */
export async function generateBgmTrack(params: {
  title?: string
  mood?: string
  prompt?: string
  durationSec?: number
  bpm?: number
  configId?: number
  model?: string
}) {
  await purgeLegacyBuiltinBgmTracks()

  const baseCfg = params.configId
    ? await getConfigById(params.configId)
    : await getActiveConfig('music')
  if (!baseCfg || !baseCfg.apiKey) {
    throw new Error('未配置启用的音乐生成（Music）服务，请先在「设置 → AI 服务 → 音乐生成」中添加火山方舟或其他音乐模型')
  }

  const cfg: AIConfig = {
    ...baseCfg,
    model: params.model?.trim() || baseCfg.model,
  }
  const provider = cfg.provider.toLowerCase()
  const mood = (params.mood || 'dark_suspense').trim()
  const preset = MOOD_PRESETS[mood] || MOOD_PRESETS.dark_suspense
  const durationSec = Math.max(10, Math.min(180, Number(params.durationSec) || 35))
  const bpm = Number(params.bpm) || preset.defaultBpm
  const prompt = (params.prompt || `${mood} cinematic short drama underscore, rich texture, seamless background mood`).trim()
  const title = (params.title || `${preset.titlePrefix} · AI 配乐`).trim()

  logTaskProgress('BGMLibrary', 'generate-start', { provider, model: cfg.model, mood, durationSec, bpm })

  let audioResult: { buffer: Buffer; ext: 'mp3' | 'wav' }
  if (provider === 'volcengine') {
    const mm = String(Math.floor(durationSec / 60)).padStart(2, '0')
    const ss = String(durationSec % 60).padStart(2, '0')
    const arkPrompt = `[00:00-${mm}:${ss}] Pure instrumental cinematic background music soundtrack for short drama, strictly no vocals, no speech, no dialogue. Mood: ${mood}. Tempo: ${bpm} BPM. Musical direction: ${prompt}`
    const res = await runVolcengineArkAudioTask(cfg, {
      prompt: arkPrompt,
      preferStem: 'music',
      durationSec,
      outputFormat: 'mp3',
    })
    audioResult = { buffer: res.buffer, ext: res.ext }
  } else if (provider === 'minimax') {
    audioResult = await generateViaMinimaxMusic(cfg, `${mood}, ${bpm} BPM, instrumental only: ${prompt}`)
  } else if (provider === 'suno') {
    audioResult = await generateViaSunoMusic(cfg, `${mood}, ${bpm} BPM, instrumental cinematic underscore: ${prompt}`)
  } else if (provider === 'openai') {
    audioResult = await generateViaOpenaiMusic(cfg, `${mood}, ${bpm} BPM: ${prompt}`)
  } else {
    throw new Error(`不支持的音乐生成服务商：${cfg.provider}`)
  }

  const aiDir = path.join(STORAGE_ROOT, 'bgm', 'ai')
  await fsp.mkdir(aiDir, { recursive: true })
  const filename = `${uuid()}.${audioResult.ext}`
  const relUrl = `static/bgm/ai/${filename}`
  const absPath = path.join(DATA_ROOT, relUrl)
  await fsp.writeFile(absPath, audioResult.buffer)

  const actualDuration = await probeAudioDurationSec(absPath, durationSec)

  const ts = now()
  const res = await db.insert(schema.bgmTracks).values({
    title,
    mood,
    tags: `${preset.tags},AI生成,${provider}`,
    bpm,
    durationSec: actualDuration,
    audioUrl: relUrl,
    source: 'ai_generated',
    prompt,
    createdAt: ts,
    updatedAt: ts,
  })
  const id = getInsertId(res)
  const [createdRow] = await db.select().from(schema.bgmTracks).where(eq(schema.bgmTracks.id, id))
  return createdRow
}

export async function uploadBgmTrack(file: unknown, meta: { title?: string; mood?: string; tags?: string }) {
  const saved = await saveAudioUpload(file)
  const absPath = path.join(DATA_ROOT, saved.path)
  const durationSec = await probeAudioDurationSec(absPath, 30)

  const ts = now()
  const title = (meta.title || saved.name.replace(/\.[^.]+$/, '') || '自定义配乐').trim()
  const mood = (meta.mood || 'custom').trim()
  const res = await db.insert(schema.bgmTracks).values({
    title,
    mood,
    tags: (meta.tags || mood).trim(),
    bpm: 90,
    durationSec,
    audioUrl: saved.path,
    source: 'upload',
    prompt: null,
    createdAt: ts,
    updatedAt: ts,
  })
  const id = getInsertId(res)
  const [createdRow] = await db.select().from(schema.bgmTracks).where(eq(schema.bgmTracks.id, id))
  return createdRow
}

/** 按场景描述/氛围文本匹配最合适的情绪标签 */
export function inferMoodFromSceneText(text: string): string {
  const s = String(text || '')
  if (/踹|冲|闯|推开|暴力|抢|拆迁|打|骂|怒|保安|压迫|威慑|冷笑|羞辱|踩碎|碾碎/u.test(s)) return 'conflict_tension'
  if (/面具|地下室|黑化|暗夜|霓虹|悬疑|秘密|低笑|冷峻|觉醒|血|火/u.test(s)) return 'dark_suspense'
  if (/小丑|滑稽|魔术|气球|圆舞|荒诞/u.test(s) && /笑|闹|诡/u.test(s) && !/病床|重症/u.test(s)) return 'quirky_irony'
  if (/悲|泪|哭|孤独|雨|灰烬|死|告别|疲惫|落魄/u.test(s) && !/病房|男孩|破涕为笑/u.test(s)) return 'sad_destiny'
  if (/高潮|决战|追逐|爆发|逃|枪|炸/u.test(s)) return 'climax_epic'
  if (/病房|孩子|男孩|温情|微笑|破涕为笑|温柔|阳光|希望|治愈/u.test(s)) return 'warm_healing'
  return 'dark_suspense'
}
