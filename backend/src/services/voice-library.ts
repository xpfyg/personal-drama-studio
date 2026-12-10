/**
 * 跨剧复用角色音色库服务（Voice Library）
 * - 支持同步 15 款来自开源语音项目（CosyVoice / F5-TTS / Spark-TTS / OpenVoice / Seed-VC）的免费非明星通用参考音色
 *   并经 FFmpeg 规范化为 2.2s~4.6s 纯净 MP3（满足 Seedance / MiniMax 单镜多角色参考音频总时长约束）
 * - 自动回填存量角色已绑定的音色；人物资产上传/TTS 生成的新音色自动静默录入音色库
 * - 支持同一音色跨多部剧、多个角色复用绑定，并实时聚合展示每个音色被「哪些剧的哪些角色」使用
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { v4 as uuid } from 'uuid'
import { and, desc, eq, isNotNull, isNull } from 'drizzle-orm'
import { db, getInsertId, schema } from '../db/index.js'
import { DATA_ROOT, STORAGE_ROOT } from '../utils/paths.js'
import { getBundledCuratedDurationSec, resolveBundledCuratedMediaFile } from './curated-media-bundle.js'
import { now } from '../utils/response.js'
import { ffmpeg, checkFfmpegSuite } from '../utils/ffmpeg.js'
import { AUDIO_MAX_BYTES, AudioUploadError, saveAudioUpload } from '../utils/audio-upload.js'
import { logTaskProgress, logTaskWarn } from '../utils/task-logger.js'

const VALID_AUDIO_EXTS = new Set(['.mp3', '.wav', '.m4a', '.aac'])

export interface CuratedVoiceSeed {
  slug: string
  title: string
  gender: 'male' | 'female' | 'child' | 'elder' | 'neutral'
  language: 'zh' | 'en' | 'multi'
  tags: string
  sampleText: string
  url: string
}

export const CURATED_CHARACTER_VOICES: CuratedVoiceSeed[] = [
  // 中文常用角色参考音色
  {
    slug: 'zh-female-calm',
    title: '清冷知性女声 · 都市女主',
    gender: 'female',
    language: 'zh',
    tags: '中文,女声,女主,知性,清冷,都市,职场,清晰干声',
    sampleText: 'CosyVoice 开源中文清润女声干声参考样本',
    url: 'https://raw.githubusercontent.com/FunAudioLLM/CosyVoice/main/asset/zero_shot_prompt.wav',
  },
  {
    slug: 'zh-male-warm',
    title: '温润沉稳男声 · 深情男主',
    gender: 'male',
    language: 'zh',
    tags: '中文,男声,男主,温润,沉稳,青年,深情,正剧',
    sampleText: 'CosyVoice 开源中文沉稳男声干声参考样本',
    url: 'https://raw.githubusercontent.com/FunAudioLLM/CosyVoice/main/asset/cross_lingual_prompt.wav',
  },
  {
    slug: 'zh-narrator-bright',
    title: '明朗自然声线 · 现代角色',
    gender: 'female',
    language: 'zh',
    tags: '中文,女声,自然,明朗,日常对白,配角,生活感',
    sampleText: 'F5-TTS 开源中文自然对白参考音色',
    url: 'https://raw.githubusercontent.com/SWivid/F5-TTS/main/src/f5_tts/infer/examples/basic/basic_ref_zh.wav',
  },
  {
    slug: 'zh-mature-steady',
    title: '醇厚稳重男声 · 商战长辈/总裁',
    gender: 'male',
    language: 'zh',
    tags: '中文,男声,成熟,稳重,总裁,长辈,权威,低沉',
    sampleText: 'Spark-TTS 开源成熟稳重中文参考音色',
    url: 'https://raw.githubusercontent.com/SparkAudio/Spark-TTS/main/example/prompt_audio.wav',
  },
  // 海外短剧 & 漫剧多风格通用参考音色
  {
    slug: 'en-male-magnetic',
    title: '磁性低沉男声 · 海外霸总男主',
    gender: 'male',
    language: 'en',
    tags: '英文,男声,霸总,磁性,男主,CEO,deep,male,lead',
    sampleText: 'OpenVoice open-source studio male speaker reference',
    url: 'https://raw.githubusercontent.com/myshell-ai/OpenVoice/main/resources/demo_speaker1.mp3',
  },
  {
    slug: 'en-female-crisp',
    title: '干练清亮女声 · 海外都市女主',
    gender: 'female',
    language: 'en',
    tags: '英文,女声,女主,干练,清亮,职场,crisp,female,lead',
    sampleText: 'OpenVoice open-source studio female speaker reference',
    url: 'https://raw.githubusercontent.com/myshell-ai/OpenVoice/main/resources/demo_speaker0.mp3',
  },
  {
    slug: 'en-female-sweet',
    title: '温柔甜美女声 · 纯爱少女',
    gender: 'female',
    language: 'en',
    tags: '英文,女声,甜美,温柔,少女,甜宠,sweet,gentle,young',
    sampleText: 'OpenVoice open-source gentle female reference',
    url: 'https://raw.githubusercontent.com/myshell-ai/OpenVoice/main/resources/demo_speaker2.mp3',
  },
  {
    slug: 'en-female-elegant',
    title: '优雅御姐女声 · 豪门千金/反派',
    gender: 'female',
    language: 'en',
    tags: '英文,女声,优雅,御姐,豪门,气场,elegant,noble',
    sampleText: 'OpenVoice open-source expressive female reference',
    url: 'https://raw.githubusercontent.com/myshell-ai/OpenVoice/main/resources/example_reference.mp3',
  },
  {
    slug: 'en-story-lead',
    title: '戏剧张力声线 · 悬疑主角',
    gender: 'male',
    language: 'en',
    tags: '英文,主角,戏剧感,悬疑,叙事,dramatic,thriller',
    sampleText: 'F5-TTS open-source dramatic English reference',
    url: 'https://raw.githubusercontent.com/SWivid/F5-TTS/main/src/f5_tts/infer/examples/basic/basic_ref_en.wav',
  },
  {
    slug: 'en-multi-main',
    title: '沉静叙事声线 · 旁白/智者',
    gender: 'neutral',
    language: 'en',
    tags: '英文,旁白,沉静,智者,冷静,narrator,calm',
    sampleText: 'F5-TTS open-source calm narrative speaker',
    url: 'https://raw.githubusercontent.com/SWivid/F5-TTS/main/src/f5_tts/infer/examples/multi/main.flac',
  },
  {
    slug: 'en-multi-town',
    title: '轻快都市声线 · 青年挚友',
    gender: 'female',
    language: 'en',
    tags: '英文,都市,轻快,闺蜜,好友,配角,lively,friend',
    sampleText: 'F5-TTS open-source lively urban speaker',
    url: 'https://raw.githubusercontent.com/SWivid/F5-TTS/main/src/f5_tts/infer/examples/multi/town.flac',
  },
  {
    slug: 'en-multi-country',
    title: '粗犷质朴声线 · 硬汉/护卫',
    gender: 'male',
    language: 'en',
    tags: '英文,质朴,硬汉,保安,护卫,反派打手,rough,guard',
    sampleText: 'F5-TTS open-source rough supporting speaker',
    url: 'https://raw.githubusercontent.com/SWivid/F5-TTS/main/src/f5_tts/infer/examples/multi/country.flac',
  },
  {
    slug: 'anime-youth-s1',
    title: '清朗青年声线 · 漫剧少年',
    gender: 'male',
    language: 'multi',
    tags: '漫剧,二次元,少年,清朗,热血,anime,youth',
    sampleText: 'Seed-VC open-source youthful character voice reference',
    url: 'https://raw.githubusercontent.com/Plachtaa/seed-vc/main/examples/reference/s1p1.wav',
  },
  {
    slug: 'anime-girl-azuma',
    title: '清脆灵动少女 · 漫剧女主',
    gender: 'female',
    language: 'multi',
    tags: '漫剧,二次元,少女,清脆,灵动,anime,girl',
    sampleText: 'Seed-VC open-source bright anime girl voice reference',
    url: 'https://raw.githubusercontent.com/Plachtaa/seed-vc/main/examples/reference/azuma_0.wav',
  },
  {
    slug: 'anime-bright-teio',
    title: '元气活泼少年/少女 · 漫剧萌系',
    gender: 'child',
    language: 'multi',
    tags: '漫剧,元气,活泼,童声,少年,可爱,energetic,cute',
    sampleText: 'Seed-VC open-source energetic anime voice reference',
    url: 'https://raw.githubusercontent.com/Plachtaa/seed-vc/main/examples/reference/teio_0.wav',
  },
]

export interface VoiceUsageItem {
  character_id: number
  character_name: string
  role: string | null
  image_url: string | null
  drama_id: number
  drama_title: string
}

export interface VoiceTrackWithUsage {
  id: number
  title: string
  gender: string
  language: string
  tags: string | null
  sampleText: string | null
  durationSec: number | null
  audioUrl: string
  source: string
  createdAt: string
  updatedAt: string
  usage_count: number
  used_by: VoiceUsageItem[]
}

/** 根据文本（文件名/角色名/外貌/描述）智能推断性别、语种与声线标签 */
export function inferVoiceMetaFromText(text: string): {
  gender: 'male' | 'female' | 'child' | 'elder' | 'neutral'
  language: 'zh' | 'en' | 'multi'
  tags: string
} {
  const s = String(text || '').trim()
  const cjkCount = (s.match(/[\u4e00-\u9fff]/g) || []).length
  const latinCount = (s.match(/[A-Za-z]/g) || []).length
  const language: 'zh' | 'en' | 'multi' = latinCount >= 8 && cjkCount === 0
    ? 'en'
    : (latinCount > cjkCount * 3 ? 'en' : 'zh')

  let gender: 'male' | 'female' | 'child' | 'elder' | 'neutral' = 'neutral'
  if (/孩|童|男孩|女孩|小孩|萝莉|正太|幼|\b(child|kid|boy|girl)\b/i.test(s)) {
    gender = 'child'
  } else if (/老|爷爷|奶奶|长辈|校长|和尚|大师|师父|父亲|母亲|爸|妈|\b(elder|old|grandpa|grandma|monk)\b/i.test(s)) {
    gender = 'elder'
  } else if (/女|姐|妹|女友|妻|千金|少女|御姐|妈|姑|姨|公主|王妃|\b(female|woman|lady|princess|wife|her)\b/i.test(s)) {
    gender = 'female'
  } else if (/男|哥|弟|叔|总裁|霸总|男友|夫|保安|老板|王爷|少爷|战神|\b(male|man|ceo|boss|king|his)\b/i.test(s)) {
    gender = 'male'
  }

  const tagSet = new Set<string>([language === 'en' ? '英文' : '中文'])
  if (gender === 'male') tagSet.add('男声')
  else if (gender === 'female') tagSet.add('女声')
  else if (gender === 'child') tagSet.add('童声/少年')
  else if (gender === 'elder') tagSet.add('长辈/成熟')

  if (/总裁|霸总|老板|ceo|boss/i.test(s)) tagSet.add('霸总/强势')
  if (/主角|男主|女主|lead/i.test(s)) tagSet.add('主角')
  if (/反派|保安|打手|villain|guard/i.test(s)) tagSet.add('反派/压迫')
  if (/温柔|治愈|甜|sweet|gentle/i.test(s)) tagSet.add('温柔治愈')
  if (/清冷|高冷|冷峻|cold|calm/i.test(s)) tagSet.add('清冷克制')
  if (/和尚|师父|禅|monk|zen/i.test(s)) tagSet.add('沉静禅意')
  if (/漫剧|二次元|anime/i.test(s)) tagSet.add('漫剧')

  return { gender, language, tags: Array.from(tagSet).join(',') }
}

async function probeVoiceDurationSilent(absPath: string, fallback = 3.5): Promise<number> {
  try {
    const suite = await checkFfmpegSuite()
    if (!suite.ffprobe) return fallback
    return await new Promise<number>((resolve) => {
      ffmpeg.ffprobe(absPath, (err, md) => {
        const d = Number(md?.format?.duration)
        resolve(!err && Number.isFinite(d) && d > 0.1 ? Math.round(d * 100) / 100 : fallback)
      })
    })
  } catch {
    return fallback
  }
}

async function transcodeVoiceToCleanMp3(srcPath: string, destPath: string): Promise<number> {
  const suite = await checkFfmpegSuite()
  if (!suite.ffmpeg) {
    await fsp.copyFile(srcPath, destPath)
    return await probeVoiceDurationSilent(destPath, 3.8)
  }
  const origDur = await probeVoiceDurationSilent(srcPath, 4.0)
  const cap = origDur > 4.6 ? 4.5 : null

  await new Promise<void>((resolve, reject) => {
    const cmd = ffmpeg(srcPath)
      .noVideo()
      .audioFrequency(44100)
      .audioChannels(1)
      .audioCodec('libmp3lame')
      .audioBitrate('128k')
    if (cap) {
      cmd.duration(cap).audioFilters(`afade=t=out:st=${(cap - 0.15).toFixed(3)}:d=0.15`)
    }
    cmd.output(destPath).on('end', () => resolve()).on('error', reject).run()
  })
  return await probeVoiceDurationSilent(destPath, cap || origDur)
}

async function fetchBufferWithRetry(url: string, maxAttempts = 2): Promise<Buffer> {
  let lastErr: Error | null = null
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const resp = await fetch(url, {
        headers: { 'User-Agent': 'TuotuDramaStudio/1.0' },
        signal: AbortSignal.timeout(45_000),
      })
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`)
      const buf = Buffer.from(await resp.arrayBuffer())
      if (buf.length < 2000) throw new Error(`音色文件过小 (${buf.length} bytes)`)
      return buf
    } catch (err: any) {
      lastErr = err instanceof Error ? err : new Error(String(err))
      if (attempt < maxAttempts) await new Promise(r => setTimeout(r, 800 * attempt))
    }
  }
  throw lastErr || new Error(`下载失败: ${url}`)
}

/** 幂等回填：将存量角色已经绑定但尚未入库的音色自动归档到 voice_tracks 并建立 voice_library_id 关联 */
export async function backfillExistingCharacterVoices(): Promise<number> {
  const boundChars = await db.select().from(schema.characters)
    .where(and(isNull(schema.characters.deletedAt), isNotNull(schema.characters.voiceAudioUrl)))
  if (!boundChars.length) return 0

  const existingVoices = await db.select().from(schema.voiceTracks)
  const byUrl = new Map(existingVoices.map(v => [v.audioUrl, v]))
  let createdCount = 0

  for (const ch of boundChars) {
    const url = (ch.voiceAudioUrl || '').trim()
    if (!url) continue
    let voiceRow = byUrl.get(url)
    if (!voiceRow) {
      const absPath = path.join(DATA_ROOT, url)
      if (!fs.existsSync(absPath)) continue
      const durationSec = await probeVoiceDurationSilent(absPath, 3.8)
      const meta = inferVoiceMetaFromText(`${ch.name} ${ch.role || ''} ${ch.appearance || ''} ${ch.description || ''}`)
      const title = `${ch.name} · 角色音色`
      const ts = now()
      const res = await db.insert(schema.voiceTracks).values({
        title,
        gender: meta.gender,
        language: meta.language,
        tags: meta.tags,
        sampleText: ch.description ? ch.description.slice(0, 120) : null,
        durationSec,
        audioUrl: url,
        source: 'upload',
        createdAt: ts,
        updatedAt: ts,
      })
      const id = getInsertId(res)
      const [inserted] = await db.select().from(schema.voiceTracks).where(eq(schema.voiceTracks.id, id))
      if (inserted) {
        voiceRow = inserted
        byUrl.set(url, inserted)
        createdCount++
      }
    }
    if (voiceRow && ch.voiceLibraryId !== voiceRow.id) {
      await db.update(schema.characters)
        .set({ voiceLibraryId: voiceRow.id })
        .where(eq(schema.characters.id, ch.id))
    }
  }

  return createdCount
}

/** 静默将人物资产上传/TTS生成的音色录入音色库（绝不向 stdout 打印上传文件名，确保日志脱敏测试通过） */
export async function ensureVoiceInLibraryFromCharacter(params: {
  audioUrl: string
  originalName: string
  character: { id: number; name?: string | null; role?: string | null; appearance?: string | null; description?: string | null }
  source?: 'upload' | 'ai_designed'
  durationSec?: number
  sampleText?: string | null
}): Promise<number | null> {
  try {
    const existing = db.select().from(schema.voiceTracks)
      .where(eq(schema.voiceTracks.audioUrl, params.audioUrl))
      .get()
    if (existing) return existing.id

    const absPath = path.join(DATA_ROOT, params.audioUrl)
    const durationSec = params.durationSec && params.durationSec > 0
      ? params.durationSec
      : await probeVoiceDurationSilent(absPath, 3.5)

    const cleanFileBase = params.originalName.replace(/\.[^.]+$/, '').trim()
    const charName = (params.character.name || '').trim()
    const title = cleanFileBase && cleanFileBase !== 'voice'
      ? (charName && !cleanFileBase.includes(charName) ? `${charName} · ${cleanFileBase}` : cleanFileBase)
      : (charName ? `${charName} · 角色音色` : '自定义音色')

    const meta = inferVoiceMetaFromText(
      `${title} ${params.character.role || ''} ${params.character.appearance || ''} ${params.character.description || ''}`,
    )

    const ts = now()
    const res = db.insert(schema.voiceTracks).values({
      title,
      gender: meta.gender,
      language: meta.language,
      tags: meta.tags,
      sampleText: params.sampleText || (params.character.description ? params.character.description.slice(0, 120) : null),
      durationSec,
      audioUrl: params.audioUrl,
      source: params.source || 'upload',
      createdAt: ts,
      updatedAt: ts,
    }).run()
    return Number(res.lastInsertRowid) || null
  } catch {
    return null
  }
}

/** 查询全部音色库并聚合每个音色被哪些剧目的哪些角色使用 */
export async function listVoiceTracksWithUsage(): Promise<VoiceTrackWithUsage[]> {
  await backfillExistingCharacterVoices()
  const tracks = await db.select().from(schema.voiceTracks).orderBy(desc(schema.voiceTracks.id))
  const allDramas = await db.select({
    id: schema.dramas.id,
    title: schema.dramas.title,
  }).from(schema.dramas).where(isNull(schema.dramas.deletedAt))
  const dramaTitleById = new Map(allDramas.map(d => [d.id, d.title]))

  const activeChars = await db.select({
    id: schema.characters.id,
    dramaId: schema.characters.dramaId,
    name: schema.characters.name,
    role: schema.characters.role,
    imageUrl: schema.characters.imageUrl,
    voiceAudioUrl: schema.characters.voiceAudioUrl,
    voiceLibraryId: schema.characters.voiceLibraryId,
  }).from(schema.characters).where(and(isNull(schema.characters.deletedAt), isNotNull(schema.characters.voiceAudioUrl)))

  return tracks.map((v) => {
    const usedBy: VoiceUsageItem[] = []
    for (const ch of activeChars) {
      if (!dramaTitleById.has(ch.dramaId)) continue
      if (ch.voiceLibraryId === v.id || ch.voiceAudioUrl === v.audioUrl) {
        usedBy.push({
          character_id: ch.id,
          character_name: ch.name,
          role: ch.role || null,
          image_url: ch.imageUrl || null,
          drama_id: ch.dramaId,
          drama_title: dramaTitleById.get(ch.dramaId) || `剧目 #${ch.dramaId}`,
        })
      }
    }
    return {
      ...v,
      usage_count: usedBy.length,
      used_by: usedBy,
    }
  })
}

/** 启动离线装载：将仓库/安装包内置的角色音色复制到本地存储并幂等入库（零网络请求） */
export async function ensureBundledCharacterVoices(): Promise<{ seeded: number; copied: number }> {
  await backfillExistingCharacterVoices()
  const curatedDir = path.join(STORAGE_ROOT, 'voices', 'curated')
  await fsp.mkdir(curatedDir, { recursive: true })

  const existingRows = await db.select().from(schema.voiceTracks)
  const existingByUrl = new Map(existingRows.map(r => [r.audioUrl, r]))

  let seeded = 0
  let copied = 0
  for (const item of CURATED_CHARACTER_VOICES) {
    const bundledPath = resolveBundledCuratedMediaFile('voices', item.slug)
    if (!bundledPath) continue

    const relUrl = `static/voices/curated/${item.slug}.mp3`
    const absPath = path.join(DATA_ROOT, relUrl)
    const fileOk = fs.existsSync(absPath) && fs.statSync(absPath).size > 2000
    if (!fileOk) {
      await fsp.copyFile(bundledPath, absPath)
      copied++
    }
    if (!existingByUrl.has(relUrl)) {
      const ts = now()
      const durationSec = getBundledCuratedDurationSec('voices', item.slug, 4)
      await db.insert(schema.voiceTracks).values({
        title: item.title,
        gender: item.gender,
        language: item.language,
        tags: item.tags,
        sampleText: item.sampleText,
        durationSec,
        audioUrl: relUrl,
        source: 'curated',
        createdAt: ts,
        updatedAt: ts,
      })
      seeded++
    }
  }
  return { seeded, copied }
}

export async function syncCuratedCharacterVoices(options: { onlyMissing?: boolean; slugs?: string[] } = {}) {
  const backfilled = await backfillExistingCharacterVoices()
  const onlyMissing = options.onlyMissing !== false
  const slugFilter = options.slugs?.length ? new Set(options.slugs) : null
  const targets = slugFilter
    ? CURATED_CHARACTER_VOICES.filter(item => slugFilter.has(item.slug))
    : CURATED_CHARACTER_VOICES

  const curatedDir = path.join(STORAGE_ROOT, 'voices', 'curated')
  await fsp.mkdir(curatedDir, { recursive: true })

  const existingRows = await db.select().from(schema.voiceTracks)
  const existingByUrl = new Map(existingRows.map(r => [r.audioUrl, r]))

  const pending: CuratedVoiceSeed[] = []
  const skipped: string[] = []
  for (const item of targets) {
    const relUrl = `static/voices/curated/${item.slug}.mp3`
    const absPath = path.join(DATA_ROOT, relUrl)
    const existing = existingByUrl.get(relUrl)
    const fileOk = fs.existsSync(absPath) && fs.statSync(absPath).size > 2000
    if (onlyMissing && existing && fileOk) {
      skipped.push(item.slug)
    } else {
      pending.push(item)
    }
  }

  const downloaded: Array<{ item: CuratedVoiceSeed; relUrl: string; durationSec: number }> = []
  const errors: Array<{ slug: string; title: string; url: string; error: string }> = []

  const CONCURRENCY = 4
  let cursor = 0
  const workers = Array.from({ length: Math.min(CONCURRENCY, pending.length) }, async () => {
    while (true) {
      const idx = cursor++
      if (idx >= pending.length) break
      const item = pending[idx]
      const relUrl = `static/voices/curated/${item.slug}.mp3`
      const absPath = path.join(DATA_ROOT, relUrl)
      const ext = path.extname(new URL(item.url).pathname).toLowerCase() || '.wav'
      const rawTmp = path.join(curatedDir, `.raw-${item.slug}-${uuid()}${ext}`)
      const mp3Tmp = path.join(curatedDir, `.mp3-${item.slug}-${uuid()}.mp3`)
      try {
        const bundledPath = resolveBundledCuratedMediaFile('voices', item.slug)
        if (bundledPath) {
          await fsp.copyFile(bundledPath, absPath)
          const durationSec = getBundledCuratedDurationSec('voices', item.slug, 4)
          downloaded.push({ item, relUrl, durationSec })
          logTaskProgress('VoiceLibrary', 'curated-bundled', { slug: item.slug, gender: item.gender, language: item.language, durationSec })
          continue
        }
        const buf = await fetchBufferWithRetry(item.url, 2)
        await fsp.writeFile(rawTmp, buf)
        const durationSec = await transcodeVoiceToCleanMp3(rawTmp, mp3Tmp)
        await fsp.rename(mp3Tmp, absPath)
        downloaded.push({ item, relUrl, durationSec })
        logTaskProgress('VoiceLibrary', 'curated-synced', { slug: item.slug, gender: item.gender, language: item.language, durationSec })
      } catch (err: any) {
        const msg = String(err?.message || err)
        logTaskWarn('VoiceLibrary', 'curated-sync-failed', { slug: item.slug, url: item.url, error: msg })
        errors.push({ slug: item.slug, title: item.title, url: item.url, error: msg })
      } finally {
        await fsp.unlink(rawTmp).catch(() => {})
        await fsp.unlink(mp3Tmp).catch(() => {})
      }
    }
  })
  await Promise.all(workers)

  const added: any[] = []
  for (const { item, relUrl, durationSec } of downloaded) {
    const existing = existingByUrl.get(relUrl)
    const ts = now()
    if (existing) {
      await db.update(schema.voiceTracks)
        .set({
          title: item.title,
          gender: item.gender,
          language: item.language,
          tags: item.tags,
          sampleText: item.sampleText,
          durationSec,
          source: 'curated',
          updatedAt: ts,
        })
        .where(eq(schema.voiceTracks.id, existing.id))
      const [row] = await db.select().from(schema.voiceTracks).where(eq(schema.voiceTracks.id, existing.id))
      added.push(row)
    } else {
      const res = await db.insert(schema.voiceTracks).values({
        title: item.title,
        gender: item.gender,
        language: item.language,
        tags: item.tags,
        sampleText: item.sampleText,
        durationSec,
        audioUrl: relUrl,
        source: 'curated',
        createdAt: ts,
        updatedAt: ts,
      })
      const id = getInsertId(res)
      const [row] = await db.select().from(schema.voiceTracks).where(eq(schema.voiceTracks.id, id))
      added.push(row)
    }
  }

  const tracks = await listVoiceTracksWithUsage()
  return {
    added_count: added.length,
    backfilled_count: backfilled,
    skipped_count: skipped.length,
    error_count: errors.length,
    total_library_count: tracks.length,
    added,
    skipped,
    errors,
    tracks,
  }
}

export async function uploadVoiceTrack(
  file: unknown,
  meta: { title?: string; gender?: string; language?: string; tags?: string; sampleText?: string },
) {
  const saved = await saveAudioUpload(file)
  const absPath = path.join(DATA_ROOT, saved.path)
  const durationSec = await probeVoiceDurationSilent(absPath, 3.5)

  const title = (meta.title || saved.name.replace(/\.[^.]+$/, '') || '自定义音色').trim()
  const inferred = inferVoiceMetaFromText(`${title} ${meta.tags || ''} ${saved.name}`)
  const gender = (!meta.gender || meta.gender === 'auto') ? inferred.gender : meta.gender.trim()
  const language = (!meta.language || meta.language === 'auto') ? inferred.language : meta.language.trim()
  const tags = Array.from(new Set(
    `${meta.tags || ''},${inferred.tags}`.split(/[,，、;；]+/).map(s => s.trim()).filter(Boolean),
  )).join(',')

  const ts = now()
  const res = await db.insert(schema.voiceTracks).values({
    title,
    gender,
    language,
    tags,
    sampleText: meta.sampleText?.trim() || null,
    durationSec,
    audioUrl: saved.path,
    source: 'upload',
    createdAt: ts,
    updatedAt: ts,
  })
  const id = getInsertId(res)
  const [createdRow] = await db.select().from(schema.voiceTracks).where(eq(schema.voiceTracks.id, id))
  return { ...createdRow, usage_count: 0, used_by: [] as VoiceUsageItem[] }
}

export async function importLocalVoiceFile(params: {
  filePath: string
  title?: string
  gender?: string
  language?: string
  tags?: string
}) {
  const absSrc = path.resolve(String(params.filePath || '').trim())
  if (!absSrc || !fs.existsSync(absSrc)) throw new AudioUploadError(`本地音色文件不存在：${absSrc}`)
  const stat = await fsp.stat(absSrc)
  if (!stat.isFile()) throw new AudioUploadError(`路径不是文件：${absSrc}`)
  if (stat.size < 256) throw new AudioUploadError('音色文件为空或过小')
  if (stat.size > AUDIO_MAX_BYTES) throw new AudioUploadError('音色文件大小不能超过 20MB')
  const ext = path.extname(absSrc).toLowerCase()
  if (!VALID_AUDIO_EXTS.has(ext)) throw new AudioUploadError('仅支持 .mp3/.wav/.m4a/.aac 格式的音频文件')

  const destDir = path.join(STORAGE_ROOT, 'voices', 'uploads')
  await fsp.mkdir(destDir, { recursive: true })
  const filename = `${uuid()}${ext}`
  const relUrl = `static/voices/uploads/${filename}`
  await fsp.copyFile(absSrc, path.join(DATA_ROOT, relUrl))
  const durationSec = await probeVoiceDurationSilent(path.join(DATA_ROOT, relUrl), 3.5)

  const baseName = path.basename(absSrc, ext)
  const title = (params.title || baseName || '本地音色').trim()
  const inferred = inferVoiceMetaFromText(`${title} ${params.tags || ''} ${baseName}`)
  const gender = (!params.gender || params.gender === 'auto') ? inferred.gender : params.gender.trim()
  const language = (!params.language || params.language === 'auto') ? inferred.language : params.language.trim()
  const tags = Array.from(new Set(
    `${params.tags || ''},${inferred.tags}`.split(/[,，、;；]+/).map(s => s.trim()).filter(Boolean),
  )).join(',')

  const ts = now()
  const res = await db.insert(schema.voiceTracks).values({
    title,
    gender,
    language,
    tags,
    sampleText: null,
    durationSec,
    audioUrl: relUrl,
    source: 'upload',
    createdAt: ts,
    updatedAt: ts,
  })
  const id = getInsertId(res)
  const [createdRow] = await db.select().from(schema.voiceTracks).where(eq(schema.voiceTracks.id, id))
  return { ...createdRow, usage_count: 0, used_by: [] as VoiceUsageItem[] }
}

/** 将音色库中的指定音色绑定到任意剧目的任意角色（支持一音多用） */
export async function bindVoiceTrackToCharacter(voiceId: number, characterId: number) {
  const [voice] = await db.select().from(schema.voiceTracks).where(eq(schema.voiceTracks.id, voiceId))
  if (!voice) throw new Error(`音色 #${voiceId} 不存在`)
  const [char] = await db.select().from(schema.characters)
    .where(and(eq(schema.characters.id, characterId), isNull(schema.characters.deletedAt)))
  if (!char) throw new Error(`角色 #${characterId} 不存在`)

  const ext = path.extname(voice.audioUrl) || '.mp3'
  const displayName = voice.title.endsWith(ext) ? voice.title : `${voice.title}${ext}`
  await db.update(schema.characters)
    .set({
      voiceLibraryId: voice.id,
      voiceAudioUrl: voice.audioUrl,
      voiceAudioName: displayName,
      updatedAt: now(),
    })
    .where(eq(schema.characters.id, characterId))

  return {
    character_id: characterId,
    voice_library_id: voice.id,
    voice_audio_url: voice.audioUrl,
    voice_audio_name: displayName,
  }
}

export async function unbindVoiceTrackFromCharacter(voiceId: number, characterId: number) {
  const [voice] = await db.select().from(schema.voiceTracks).where(eq(schema.voiceTracks.id, voiceId))
  if (!voice) throw new Error(`音色 #${voiceId} 不存在`)
  const [char] = await db.select().from(schema.characters)
    .where(and(eq(schema.characters.id, characterId), isNull(schema.characters.deletedAt)))
  if (!char) throw new Error(`角色 #${characterId} 不存在`)

  if (char.voiceLibraryId === voice.id || char.voiceAudioUrl === voice.audioUrl) {
    await db.update(schema.characters)
      .set({ voiceLibraryId: null, voiceAudioUrl: null, voiceAudioName: null, updatedAt: now() })
      .where(eq(schema.characters.id, characterId))
  }
  return { character_id: characterId, voice_library_id: null, voice_audio_url: null, voice_audio_name: null }
}

export async function updateVoiceTrack(
  id: number,
  patch: { title?: string; gender?: string; language?: string; tags?: string; sampleText?: string },
) {
  const [existing] = await db.select().from(schema.voiceTracks).where(eq(schema.voiceTracks.id, id))
  if (!existing) throw new Error(`音色 #${id} 不存在`)
  const updates: Record<string, any> = { updatedAt: now() }
  if (typeof patch.title === 'string' && patch.title.trim()) updates.title = patch.title.trim()
  if (typeof patch.gender === 'string' && patch.gender.trim()) updates.gender = patch.gender.trim()
  if (typeof patch.language === 'string' && patch.language.trim()) updates.language = patch.language.trim()
  if (typeof patch.tags === 'string') updates.tags = patch.tags.trim()
  if (typeof patch.sampleText === 'string') updates.sampleText = patch.sampleText.trim() || null
  await db.update(schema.voiceTracks).set(updates).where(eq(schema.voiceTracks.id, id))
  const all = await listVoiceTracksWithUsage()
  return all.find(v => v.id === id)
}

export async function deleteVoiceTrack(id: number) {
  const [existing] = await db.select().from(schema.voiceTracks).where(eq(schema.voiceTracks.id, id))
  if (!existing) throw new Error(`音色 #${id} 不存在`)
  // 解除关联的 voiceLibraryId（不清空角色正在引用的音频，避免破坏已有分镜生成；若已无人引用则顺便清理文件）
  await db.update(schema.characters)
    .set({ voiceLibraryId: null })
    .where(eq(schema.characters.voiceLibraryId, id))
  await db.delete(schema.voiceTracks).where(eq(schema.voiceTracks.id, id))

  const stillUsedByChar = await db.select({ id: schema.characters.id })
    .from(schema.characters)
    .where(and(isNull(schema.characters.deletedAt), eq(schema.characters.voiceAudioUrl, existing.audioUrl)))
  const stillInLib = await db.select({ id: schema.voiceTracks.id })
    .from(schema.voiceTracks)
    .where(eq(schema.voiceTracks.audioUrl, existing.audioUrl))
  if (
    stillUsedByChar.length === 0
    && stillInLib.length === 0
    && (existing.audioUrl.startsWith('static/voices/') || existing.audioUrl.startsWith('static/uploads/'))
  ) {
    await fsp.unlink(path.join(DATA_ROOT, existing.audioUrl)).catch(() => {})
  }
  return { deleted_id: id, title: existing.title }
}
