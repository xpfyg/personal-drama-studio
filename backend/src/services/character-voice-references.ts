import { and, eq, isNull } from 'drizzle-orm'
import { db, schema } from '../db/index.js'
import { probeMediaAudioInfo } from './clay-audio.js'

type VoiceCharacter = { name: string; voiceAudioUrl: string | null; bound?: boolean }
const voiceToken = /#[^\s#@，。！？；、：,.!?;:「」“”"'（）()[\]{}<>]{1,100}/u

/** Only explicitly mentioned voices are sent; indices follow the audio array, not image order. */
export function resolveVoiceMentions(prompt: string, characters: VoiceCharacter[], existingAudio: string[] = []) {
  const audioUrls = [...new Set(existingAudio.map(url => url.trim()))]
  const names = [...new Set(characters.map(c => c.name).filter(Boolean))].sort((a, b) => b.length - a.length)
  let hasVoiceReferences = false
  let result = ''
  for (let pos = 0; pos < prompt.length;) {
    if (prompt[pos] !== '#') { result += prompt[pos++]; continue }
    const tail = prompt.slice(pos)
    const name = names.find(name => tail.startsWith(`#${name}`))
    if (name === undefined) {
      const unknown = tail.match(voiceToken)
      // Numeric shot labels such as #01 are not voice mentions.
      if (unknown?.index === 0 && !/^#\d+$/.test(unknown[0])) throw new Error(`音色引用「${unknown[0]}」无效，请选择当前分镜已绑定角色的音色`)
      result += prompt[pos++]
      continue
    }
    const matches = characters.filter(c => c.name === name && c.bound !== false)
    if (!matches.length) throw new Error(`音色引用「#${name}」无效，该角色未绑定到当前分镜`)
    if (matches.length > 1) throw new Error(`当前分镜存在同名角色「${name}」，请先修改角色名称再引用音色`)
    const url = matches[0].voiceAudioUrl?.trim()
    if (!url) throw new Error(`角色「${name}」尚未上传音色或音色已移除，请重新上传后生成`)
    let index = audioUrls.indexOf(url)
    if (index < 0) { index = audioUrls.length; audioUrls.push(url) }
    hasVoiceReferences = true
    result += `${name}（音色参考音频${index + 1}）`
    pos += name.length + 1
    // Keep saved prompts using the previous #Name音色 spelling functional.
    if (prompt.slice(pos).startsWith('音色')) pos += 2
  }
  return { prompt: result, audioUrls, hasVoiceReferences }
}

export async function resolveStoryboardVoiceReferences(prompt: string, storyboardId: number | undefined, existingAudio: string[]) {
  if (!prompt.includes('#')) return { prompt, audioUrls: existingAudio, hasVoiceReferences: false }
  if (!storyboardId) {
    if ([...prompt.matchAll(new RegExp(voiceToken, 'gu'))].some(match => !/^#\d+$/.test(match[0]))) throw new Error('引用角色音色时必须指定当前分镜')
    return { prompt, audioUrls: existingAudio, hasVoiceReferences: false }
  }
  const characters = await db.select({ name: schema.characters.name, voiceAudioUrl: schema.characters.voiceAudioUrl, boundId: schema.storyboardCharacters.characterId })
    .from(schema.storyboards)
    .innerJoin(schema.episodes, eq(schema.storyboards.episodeId, schema.episodes.id))
    .innerJoin(schema.characters, eq(schema.characters.dramaId, schema.episodes.dramaId))
    .leftJoin(schema.storyboardCharacters, and(eq(schema.storyboardCharacters.storyboardId, schema.storyboards.id), eq(schema.storyboardCharacters.characterId, schema.characters.id)))
    .where(and(eq(schema.storyboards.id, storyboardId), isNull(schema.storyboards.deletedAt), isNull(schema.episodes.deletedAt), isNull(schema.characters.deletedAt)))
  return resolveVoiceMentions(prompt, characters.map(c => ({ ...c, bound: c.boundId !== null })), existingAudio)
}

/**
 * 唇形与音色双保险：
 * 当分镜绑定了「有声白模」（hasAudioClay=true）时，即使提示词采用极简白模映射未写全 #角色名，
 * 也在严格遵守 15s 总参考音频时长上限与模型条数上限的前提下，自动补齐该分镜已绑定角色的 3-4.6s 纯净音色卡，
 * 让 HappyWan / Seedance 同时拿到「视频1对白时序」与「音频1..N纯净声线」。
 */
export async function resolveStoryboardVoicesWithAudioClayFallback(
  prompt: string,
  storyboardId: number | undefined,
  existingAudio: string[],
  opts: {
    hasAudioClay?: boolean
    maxAudioCount?: number
    maxTotalDurationSec?: number
  } = {},
): Promise<{
  prompt: string
  audioUrls: string[]
  hasVoiceReferences: boolean
  autoAttachedCharacters: string[]
}> {
  const base = await resolveStoryboardVoiceReferences(prompt, storyboardId, existingAudio)
  if (!opts.hasAudioClay || !storyboardId) {
    return { ...base, autoAttachedCharacters: [] }
  }

  const maxAudioCount = Math.max(1, opts.maxAudioCount ?? 3)
  const maxTotalDur = Math.max(4, opts.maxTotalDurationSec ?? 14.9)

  const boundChars = await db.select({
    name: schema.characters.name,
    voiceAudioUrl: schema.characters.voiceAudioUrl,
  })
    .from(schema.storyboardCharacters)
    .innerJoin(schema.characters, eq(schema.characters.id, schema.storyboardCharacters.characterId))
    .where(and(
      eq(schema.storyboardCharacters.storyboardId, storyboardId),
      isNull(schema.characters.deletedAt),
    ))

  const audioUrls = [...base.audioUrls]
  let totalDur = 0
  for (const url of audioUrls) {
    const info = await probeMediaAudioInfo(url)
    totalDur += info.durationSec > 0 ? info.durationSec : 4.2
  }

  const autoNotes: string[] = []
  const autoAttachedCharacters: string[] = []
  for (const c of boundChars) {
    if (audioUrls.length >= maxAudioCount) break
    const url = String(c.voiceAudioUrl || '').trim()
    if (!url || audioUrls.includes(url)) continue
    const info = await probeMediaAudioInfo(url)
    if (info.exists && (info.durationSec < 1.0 || info.durationSec > 15.0)) continue
    const estDur = info.durationSec > 0 ? info.durationSec : 4.2
    if (totalDur + estDur > maxTotalDur) continue
    audioUrls.push(url)
    totalDur += estDur
    const idx = audioUrls.length
    autoAttachedCharacters.push(c.name)
    autoNotes.push(`${c.name}（音色参考音频${idx}）`)
  }

  if (!autoNotes.length) {
    return { ...base, audioUrls, autoAttachedCharacters: [] }
  }

  const bindingLine = `【角色纯净音色卡绑定】${autoNotes.join('、')}，请保持与各角色参考音频一致的声线音色。`
  const nextPrompt = base.prompt ? `${base.prompt}\n${bindingLine}` : bindingLine
  return {
    prompt: nextPrompt,
    audioUrls,
    hasVoiceReferences: true,
    autoAttachedCharacters,
  }
}
