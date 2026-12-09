import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isOfficialProvider, officialProviders } from '../src/services/ai.js'
import { inferMoodFromSceneText } from '../src/services/bgm-library.js'

const root = new URL('..', import.meta.url)
const read = (p: string) => readFileSync(new URL(p, root), 'utf8')

test('AI service types include tts and music with Volcengine primary support', () => {
  assert.ok(officialProviders.tts.includes('volcengine'))
  assert.ok(officialProviders.tts.includes('mimo'))
  assert.ok(officialProviders.music.includes('volcengine'))
  assert.ok(officialProviders.music.includes('minimax'))
  assert.ok(officialProviders.music.includes('suno'))
  assert.equal(isOfficialProvider('tts', 'volcengine'), true)
  assert.equal(isOfficialProvider('music', 'volcengine'), true)
  assert.equal(isOfficialProvider('music', 'unknown_vendor'), false)
})

test('BGM library has completely removed local procedural synth fallback', () => {
  const bgmSrc = read('src/services/bgm-library.ts')
  assert.doesNotMatch(bgmSrc, /synthesizeCinematicMp3/)
  assert.doesNotMatch(bgmSrc, /BUILTIN_BGM_SEEDS/)
  assert.doesNotMatch(bgmSrc, /ensureBuiltinBgmLibrary/)
  assert.match(bgmSrc, /purgeLegacyBuiltinBgmTracks/)
  assert.match(bgmSrc, /runVolcengineArkAudioTask/)
  assert.equal(inferMoodFromSceneText('医院病房里小男孩破涕为笑'), 'warm_healing')
  assert.equal(inferMoodFromSceneText('地下室暗夜霓虹面具觉醒'), 'dark_suspense')
})

test('Multimodal QA and pds CLI enforce retry caps, voice gate, and contact sheet layout', () => {
  const qaSrc = read('src/services/multimodal-qa.ts')
  const cliSrc = read('src/cli/pds.ts')
  const ttsSrc = read('src/services/tts-voice.ts')
  assert.match(qaSrc, /inspectEpisodeAssets/)
  assert.match(qaSrc, /inspectEpisodeVideos/)
  assert.match(qaSrc, /salvageable_by_trim/)
  assert.match(qaSrc, /PingFang SC/)
  assert.match(cliSrc, /checkpoint_asset_lock/)
  assert.match(cliSrc, /blocked_voice_design/)
  assert.match(cliSrc, /handleVoiceList/)
  assert.match(cliSrc, /handleVoiceBind/)
  assert.match(cliSrc, /circuit_broken/)
  assert.match(ttsSrc, /normalizeReferenceVoiceDuration/)
  assert.match(ttsSrc, /detectCharacterLanguage/)
})
