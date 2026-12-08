/**
 * 情绪标签配乐库与 AI 音乐生成服务
 * - 内置 6 套免版权短剧氛围配乐（首次启动按真实和弦进行合成 36s 立体声 MP3，零外部网络依赖）
 * - 支持用户上传自定义 BGM 并打标签入库
 * - 支持对接 AI 音乐生成 API（MiniMax Music / 自定义中转接口），未配置或超时时自动用定制和声引擎生成并沉淀入库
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
import { logTaskProgress, logTaskWarn } from '../utils/task-logger.js'

export interface BgmSeedSpec {
  mood: string
  title: string
  tags: string
  bpm: number
  chords: number[][] // MIDI note numbers per bar
  arpeggio: boolean
  pulse: boolean
  brightness: number // 0.2 ~ 1.0
}

export const BUILTIN_BGM_SEEDS: BgmSeedSpec[] = [
  {
    mood: 'warm_healing',
    title: '温情微光 · 钢琴弦乐',
    tags: '温情,治愈,病房,日常,希望,钢琴',
    bpm: 76,
    chords: [
      [48, 55, 60, 64, 67], // Cmaj
      [45, 52, 57, 60, 64], // Am7
      [41, 48, 53, 57, 60], // Fmaj7
      [43, 50, 55, 59, 62], // G
    ],
    arpeggio: true,
    pulse: false,
    brightness: 0.45,
  },
  {
    mood: 'conflict_tension',
    title: '压迫冲突 · 工业暗潮',
    tags: '冲突,对抗,威胁,暴力,紧迫,反派,打斗',
    bpm: 112,
    chords: [
      [38, 45, 50, 53, 57], // Dm
      [34, 41, 46, 50, 53], // Bb
      [31, 38, 43, 46, 50], // Gm
      [33, 40, 45, 49, 55], // A7
    ],
    arpeggio: false,
    pulse: true,
    brightness: 0.72,
  },
  {
    mood: 'dark_suspense',
    title: '霓虹暗夜 · 悬疑低频',
    tags: '悬疑,暗夜,黑化,小丑,雨夜,面具,觉醒,美漫',
    bpm: 84,
    chords: [
      [36, 43, 48, 51, 55], // Cm
      [32, 39, 44, 48, 51], // Abmaj7
      [29, 36, 41, 44, 48], // Fm7
      [31, 38, 43, 47, 50], // G
    ],
    arpeggio: true,
    pulse: true,
    brightness: 0.55,
  },
  {
    mood: 'sad_destiny',
    title: '灰烬宿命 · 弦乐慢板',
    tags: '悲伤,落魄,回忆,告别,孤独,雨夜',
    bpm: 68,
    chords: [
      [40, 47, 52, 55, 59], // Em
      [36, 43, 48, 52, 55], // Cmaj7
      [33, 40, 45, 48, 52], // Am
      [35, 42, 47, 51, 54], // B
    ],
    arpeggio: true,
    pulse: false,
    brightness: 0.35,
  },
  {
    mood: 'quirky_irony',
    title: '荒诞假面 · 黑色幽默',
    tags: '荒诞,讽刺,魔术,小丑,圆舞曲,诡异',
    bpm: 98,
    chords: [
      [45, 52, 57, 60, 64], // Am
      [40, 47, 52, 56, 59], // E7
      [45, 52, 57, 60, 64], // Am
      [38, 45, 50, 53, 57], // Dm
    ],
    arpeggio: true,
    pulse: true,
    brightness: 0.62,
  },
  {
    mood: 'climax_epic',
    title: '终幕审判 · 高燃节奏',
    tags: '高潮,反转,高燃,决战,追逐,爆发',
    bpm: 124,
    chords: [
      [36, 43, 48, 51, 55], // Cm
      [34, 41, 46, 50, 53], // Bb
      [32, 39, 44, 48, 51], // Ab
      [31, 38, 43, 47, 55], // G
    ],
    arpeggio: true,
    pulse: true,
    brightness: 0.85,
  },
]

function midiToHz(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12)
}

/**
 * 在内存中合成带和声铺底 + 柔和钢琴/八音盒琶音 + 低频脉冲的立体声 44.1kHz WAV，
 * 再由内置 FFmpeg 压成 192kbps 立体声 MP3（无杂音、自然可循环）。
 */
async function synthesizeCinematicMp3(spec: BgmSeedSpec, durationSec: number, outMp3Path: string): Promise<void> {
  const sampleRate = 44100
  const totalSamples = Math.floor(sampleRate * durationSec)
  const left = new Float32Array(totalSamples)
  const right = new Float32Array(totalSamples)

  const beatSec = 60 / Math.max(55, Math.min(150, spec.bpm))
  const barSec = beatSec * 4
  const numChords = spec.chords.length

  // 预计算每个小节的频率数组，避免内循环重复 pow
  const chordFreqs = spec.chords.map(notes => notes.map(midiToHz))

  for (let i = 0; i < totalSamples; i++) {
    const t = i / sampleRate
    const barPos = t / barSec
    const barIdx = Math.floor(barPos) % numChords
    const barFrac = barPos - Math.floor(barPos)
    const freqs = chordFreqs[barIdx]

    // 小节衔接柔和包络（避免切和弦咔哒声）
    const barEnv = Math.min(1, barFrac * 16) * Math.min(1, (1 - barFrac) * 14 + 0.15)

    // 1. 温暖立体声弦乐 Pad（基频 + 柔和二次谐波 + 微失谐立体声展宽）
    let padL = 0
    let padR = 0
    for (let n = 0; n < freqs.length; n++) {
      const f = freqs[n]
      const gain = n === 0 ? 0.24 : 0.11 / Math.sqrt(n)
      const detune = (n % 2 === 0 ? 1 : -1) * 0.0022
      padL += Math.sin(2 * Math.PI * f * (1 + detune) * t) * gain
      padR += Math.sin(2 * Math.PI * f * (1 - detune) * t) * gain
      if (spec.brightness > 0.4) {
        const harm = gain * 0.22 * spec.brightness
        padL += Math.sin(2 * Math.PI * f * 2 * t + 0.4) * harm
        padR += Math.sin(2 * Math.PI * f * 2 * t + 0.9) * harm
      }
    }
    padL *= barEnv * 0.55
    padR *= barEnv * 0.55

    // 2. 钢琴 / 八音盒式柔和琶音（每半拍一个音，自然指数衰减）
    let arpL = 0
    let arpR = 0
    if (spec.arpeggio) {
      const stepSec = beatSec * 0.5
      const stepIdx = Math.floor(t / stepSec)
      const stepT = t - stepIdx * stepSec
      const noteFreq = freqs[1 + (stepIdx % (freqs.length - 1))] * (spec.mood === 'dark_suspense' || spec.mood === 'quirky_irony' ? 2 : 1)
      const env = Math.min(1, stepT / 0.012) * Math.exp(-stepT * (spec.mood === 'warm_healing' ? 3.2 : 4.6))
      const tone = (Math.sin(2 * Math.PI * noteFreq * t) + 0.28 * Math.sin(2 * Math.PI * noteFreq * 2 * t)) * env * 0.16
      const pan = 0.5 + 0.28 * Math.sin(stepIdx * 1.1)
      arpL = tone * (1 - pan * 0.5)
      arpR = tone * (0.5 + pan * 0.5)
    }

    // 3. 低频鼓点/心跳脉冲（用于冲突/悬疑/高潮张力）
    let sub = 0
    if (spec.pulse) {
      const pulseStep = beatSec * 0.5
      const pIdx = Math.floor(t / pulseStep)
      const pT = t - pIdx * pulseStep
      const accent = pIdx % 4 === 0 ? 1.0 : pIdx % 2 === 0 ? 0.65 : 0.35
      const rootHz = freqs[0]
      const kickEnv = Math.exp(-pT * 11.5) * accent
      // 低沉底鼓滑频 + 根音低音脉冲
      const kickSweep = Math.sin(2 * Math.PI * (52 + 45 * Math.exp(-pT * 28)) * pT) * Math.exp(-pT * 18) * (pIdx % 2 === 0 ? 0.26 : 0.08)
      sub = Math.sin(2 * Math.PI * rootHz * t) * kickEnv * 0.16 + kickSweep
    }

    // 首尾 0.8s 淡入淡出便于循环
    const globalFade = Math.min(1, t / 0.8) * Math.min(1, (durationSec - t) / 0.8)
    left[i] = Math.tanh((padL + arpL + sub) * 0.92) * globalFade * 0.85
    right[i] = Math.tanh((padR + arpR + sub) * 0.92) * globalFade * 0.85
  }

  // 写 16-bit PCM WAV 临时文件
  const dataSize = totalSamples * 4
  const wav = Buffer.alloc(44 + dataSize)
  wav.write('RIFF', 0)
  wav.writeUInt32LE(36 + dataSize, 4)
  wav.write('WAVE', 8)
  wav.write('fmt ', 12)
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20) // PCM
  wav.writeUInt16LE(2, 22) // Stereo
  wav.writeUInt32LE(sampleRate, 24)
  wav.writeUInt32LE(sampleRate * 4, 28)
  wav.writeUInt16LE(4, 32)
  wav.writeUInt16LE(16, 34)
  wav.write('data', 36)
  wav.writeUInt32LE(dataSize, 40)

  let offset = 44
  for (let i = 0; i < totalSamples; i++) {
    const l = Math.max(-1, Math.min(1, left[i]))
    const r = Math.max(-1, Math.min(1, right[i]))
    wav.writeInt16LE(Math.round(l * 32767), offset)
    wav.writeInt16LE(Math.round(r * 32767), offset + 2)
    offset += 4
  }

  const tmpWav = `${outMp3Path}.${uuid()}.wav`
  await fsp.mkdir(path.dirname(outMp3Path), { recursive: true })
  await fsp.writeFile(tmpWav, wav)
  try {
    const suite = await checkFfmpegSuite()
    if (!suite.ffmpeg) {
      // 无 FFmpeg 时直接保留 WAV
      await fsp.rename(tmpWav, outMp3Path)
      return
    }
    await new Promise<void>((resolve, reject) => {
      ffmpeg(tmpWav)
        .audioCodec('libmp3lame')
        .audioBitrate('192k')
        .audioFrequency(48000)
        .output(outMp3Path)
        .on('end', () => resolve())
        .on('error', reject)
        .run()
    })
  } finally {
    await fsp.rm(tmpWav, { force: true }).catch(() => {})
  }
}

let seedPromise: Promise<void> | null = null

/** 幂等初始化内置 6 首情绪标签免版权 BGM 曲库 */
export async function ensureBuiltinBgmLibrary(): Promise<void> {
  if (seedPromise) return seedPromise
  seedPromise = (async () => {
    const existing = await db.select().from(schema.bgmTracks)
    const existingByMood = new Map<string, typeof existing[number]>()
    for (const row of existing) {
      if (row.source === 'builtin') existingByMood.set(row.mood, row)
    }

    const builtinDir = path.join(STORAGE_ROOT, 'bgm', 'builtin')
    await fsp.mkdir(builtinDir, { recursive: true })

    for (const seed of BUILTIN_BGM_SEEDS) {
      const relUrl = `static/bgm/builtin/${seed.mood}.mp3`
      const absPath = path.join(DATA_ROOT, relUrl)
      const hasRow = existingByMood.has(seed.mood)
      const hasFile = fs.existsSync(absPath) && fs.statSync(absPath).size > 4096

      if (!hasFile) {
        logTaskProgress('BGMLibrary', 'synthesize-builtin', { mood: seed.mood, title: seed.title })
        await synthesizeCinematicMp3(seed, 36, absPath)
      }
      if (!hasRow) {
        const ts = now()
        await db.insert(schema.bgmTracks).values({
          title: seed.title,
          mood: seed.mood,
          tags: seed.tags,
          bpm: seed.bpm,
          durationSec: 36,
          audioUrl: relUrl,
          source: 'builtin',
          prompt: `内置免版权情绪配乐：${seed.title}`,
          createdAt: ts,
          updatedAt: ts,
        })
      }
    }
  })().catch((err) => {
    seedPromise = null
    logTaskWarn('BGMLibrary', 'seed-failed', { error: String(err?.message || err) })
    throw err
  })
  return seedPromise
}

export async function listBgmTracks() {
  await ensureBuiltinBgmLibrary()
  return db.select().from(schema.bgmTracks).orderBy(desc(schema.bgmTracks.id))
}

/** 尝试调用外部 AI 音乐生成接口（MiniMax Music 或自定义中转），不可用则返回 null 走兜底 */
async function tryExternalAiMusicApi(prompt: string): Promise<Buffer | null> {
  const customUrl = (process.env.BGM_API_URL || process.env.SUNO_API_URL || '').trim()
  const customKey = (process.env.BGM_API_KEY || process.env.MINIMAX_MUSIC_API_KEY || '').trim()

  // 1. 优先尝试已配置的 MiniMax 音乐端点（若用户在环境变量或 AI 配置中提供了 MiniMax Key）
  let minimaxKey = customKey
  let minimaxBase = customUrl
  if (!minimaxKey) {
    const configs = await db.select().from(schema.aiServiceConfigs)
    const mm = configs.find(c => c.isActive && String(c.provider || '').toLowerCase() === 'minimax' && c.apiKey)
    if (mm) {
      minimaxKey = mm.apiKey
      minimaxBase = mm.baseUrl
    }
  }

  if (minimaxKey && /minimax/i.test(minimaxBase || 'https://api.minimax.chat')) {
    try {
      const endpoint = `${(minimaxBase || 'https://api.minimax.chat').replace(/\/+$/, '')}/v1/music_generation`
      const resp = await fetch(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${minimaxKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: 'music-01',
          prompt,
          lyrics: '[Inst]',
          audio_setting: { sample_rate: 44100, bitrate: 128000, format: 'mp3' },
        }),
        signal: AbortSignal.timeout(45_000),
      })
      if (resp.ok) {
        const json: any = await resp.json()
        const hexAudio = json?.data?.audio
        if (typeof hexAudio === 'string' && hexAudio.length > 1000) {
          return Buffer.from(hexAudio, 'hex')
        }
        const audioUrl = json?.data?.audio_url || json?.audio_url
        if (typeof audioUrl === 'string' && /^https?:\/\//.test(audioUrl)) {
          const dl = await fetch(audioUrl, { signal: AbortSignal.timeout(20_000) })
          if (dl.ok) return Buffer.from(await dl.arrayBuffer())
        }
      }
    } catch (err: any) {
      logTaskWarn('BGMLibrary', 'external-music-api-fallback', { error: err?.message })
    }
  }

  return null
}

/**
 * 生成一首定制 BGM 并自动沉淀入 `bgm_tracks` 曲库：
 * 若配置了外部 AI 音乐 API 则优先调用，否则使用定制和声引擎生成并保存。
 */
export async function generateBgmTrack(params: {
  title?: string
  mood?: string
  prompt?: string
  durationSec?: number
  bpm?: number
}) {
  await ensureBuiltinBgmLibrary()
  const mood = (params.mood || 'dark_suspense').trim()
  const prompt = (params.prompt || `${mood} cinematic short drama underscore`).trim()
  const baseSeed = BUILTIN_BGM_SEEDS.find(s => s.mood === mood) || BUILTIN_BGM_SEEDS[2]
  const durationSec = Math.max(15, Math.min(90, Number(params.durationSec) || 40))
  const title = (params.title || `${baseSeed.title.split('·')[0].trim()} · 定制版`).trim()

  const aiDir = path.join(STORAGE_ROOT, 'bgm', 'ai')
  await fsp.mkdir(aiDir, { recursive: true })
  const filename = `${uuid()}.mp3`
  const relUrl = `static/bgm/ai/${filename}`
  const absPath = path.join(DATA_ROOT, relUrl)

  const externalBuf = await tryExternalAiMusicApi(prompt)
  if (externalBuf && externalBuf.length > 4096) {
    await fsp.writeFile(absPath, externalBuf)
  } else {
    // 依据 prompt 微微调整 BPM 与亮度，生成专属变体
    const bpmOffset = /快|燃|紧|冲|追|打/u.test(prompt) ? 10 : /慢|悲|静|柔/u.test(prompt) ? -8 : 4
    const customSpec: BgmSeedSpec = {
      ...baseSeed,
      bpm: Number(params.bpm) || Math.max(60, Math.min(138, baseSeed.bpm + bpmOffset)),
      brightness: /暗|压|黑|冷/u.test(prompt) ? Math.max(0.3, baseSeed.brightness - 0.1) : Math.min(0.9, baseSeed.brightness + 0.1),
    }
    await synthesizeCinematicMp3(customSpec, durationSec, absPath)
  }

  const ts = now()
  const res = await db.insert(schema.bgmTracks).values({
    title,
    mood,
    tags: `${baseSeed.tags},定制`,
    bpm: Number(params.bpm) || baseSeed.bpm,
    durationSec,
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
  let durationSec = 30
  try {
    const suite = await checkFfmpegSuite()
    if (suite.ffprobe) {
      durationSec = await new Promise<number>((resolve) => {
        ffmpeg.ffprobe(absPath, (err, md) => {
          const d = Number(md?.format?.duration)
          resolve(!err && Number.isFinite(d) && d > 0 ? Math.round(d * 10) / 10 : 30)
        })
      })
    }
  } catch {}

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
