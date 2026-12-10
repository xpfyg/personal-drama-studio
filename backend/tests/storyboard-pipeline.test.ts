import test from 'node:test'
import assert from 'node:assert/strict'
import {
  calibrateStoryboardDuration,
  diversifyUniformDurations,
  resolveVideoModelCapabilityBySpec,
} from '../src/services/video-model-capabilities.js'
import {
  countStoryboardPanels,
  resolveStoryboardSheetSize,
  sanitizeRewrittenVideoPrompt,
} from '../src/services/storyboard-pipeline.js'
import { resolveVoiceMentions } from '../src/services/character-voice-references.js'

test('resolveVideoModelCapabilityBySpec resolves exact limits for Seedance 2.0, Seedance 2.5, Wan 3.0, and MiniMax H3', () => {
  const s20 = resolveVideoModelCapabilityBySpec('openai', 'seedance-2-0-mini-260615')
  assert.equal(s20.minDurationSec, 4)
  assert.equal(s20.maxDurationSec, 15)
  assert.equal(s20.maxReferenceImages, 9)

  const s25 = resolveVideoModelCapabilityBySpec('openai', 'seedance-2-5-260628')
  assert.equal(s25.minDurationSec, 4)
  assert.equal(s25.maxDurationSec, 30)
  assert.equal(s25.recommendedMaxSec, 18)

  const wan = resolveVideoModelCapabilityBySpec('aliyun', 'wan3.0-video')
  assert.equal(wan.minDurationSec, 2)
  assert.equal(wan.maxDurationSec, 30)
  assert.equal(wan.maxReferenceImages, 10)

  const mm = resolveVideoModelCapabilityBySpec('minimax', 'MiniMax-H3')
  assert.equal(mm.minDurationSec, 4)
  assert.equal(mm.maxDurationSec, 15)
})

test('calibrateStoryboardDuration allows compact 4-6s beats and enforces dialogue speech floor', () => {
  const s20 = resolveVideoModelCapabilityBySpec('openai', 'seedance-2-0-mini-260615')

  const fastDur = calibrateStoryboardDuration({
    requestedDuration: 5,
    description: '【镜头1】特写雨滴砸在头盔面罩上。【镜头2】主角猛然抬头直视镜头。',
    capability: s20,
  })
  assert.equal(fastDur, 5)

  const heavyDialogueDur = calibrateStoryboardDuration({
    requestedDuration: 4,
    description: '【镜头1】Leo says: "You edited out the three minutes where you watched the bridge collapse and waited for the cameras to turn on before you jumped in."',
    capability: s20,
  })
  assert.ok(heavyDialogueDur >= 11 && heavyDialogueDur <= 15, `expected 11..15, got ${heavyDialogueDur}`)
})

test('diversifyUniformDurations breaks monotonous uniform 9s arrays into varied organic durations', () => {
  const s20 = resolveVideoModelCapabilityBySpec('openai', 'seedance-2-0-mini-260615')
  const uniformShots = [
    { duration: 9, description: '【镜头1】空镜：霓虹雨夜高楼天台。【镜头2】闪电划过。' },
    { duration: 9, description: '【镜头1】Leo says: "Play the raw tape right now."【镜头2】Clara hands over the drive while sirens echo outside.' },
    { duration: 9, description: '【镜头1】镜头急推面罩裂纹。【镜头2】人群哗然举起手机。【镜头3】反派冷笑转身。' },
    { duration: 9, description: '【镜头1】Vanguard says: "You think the city wants the truth? They want a savior they can applaud in thirty seconds flat, not a mirror."【镜头2】慢镜头披风翻飞。【镜头3】特写拳头紧握。【镜头4】全城巨幕黑屏闪爆。' },
  ]
  const diversified = diversifyUniformDurations(uniformShots, s20)
  const uniqueSet = new Set(diversified.map(s => s.duration))
  assert.ok(uniqueSet.size >= 3, `expected >=3 distinct durations, got ${[...uniqueSet].join(',')}`)
  assert.ok(diversified[0].duration <= 6, `expected fast beat <=6s, got ${diversified[0].duration}`)
  assert.ok(diversified[3].duration >= 12, `expected climax beat >=12s, got ${diversified[3].duration}`)
})

test('resolveStoryboardSheetSize computes optimal multi-panel canvas sizes for 9:16 and 16:9 dramas', () => {
  assert.equal(countStoryboardPanels('【镜头1】起幅\n【镜头2】推镜\n【镜头3】落幅'), 3)
  assert.equal(countStoryboardPanels('【镜头1】单镜头'), 2)

  assert.equal(resolveStoryboardSheetSize('9:16', 2), '1920x1080')
  assert.equal(resolveStoryboardSheetSize('9:16', 3), '1920x1080')
  assert.equal(resolveStoryboardSheetSize('9:16', 4), '1080x1920')

  assert.equal(resolveStoryboardSheetSize('16:9', 2), '1080x1920')
  assert.equal(resolveStoryboardSheetSize('16:9', 4), '1920x1080')
})

test('sanitizeRewrittenVideoPrompt strips invalid #tokens while preserving valid bound voice #CharacterName and @Storyboard anchor', () => {
  const raw = [
    '```text',
    '### Shot Breakdown',
    '#Panel1 [0s-2.5s] Low angle push-in on @Leo in @Rooftop rain.',
    '#Panel2 [2.5s-6s] #Leo says: "Cut the broadcast." while #GhostChar whispers offscreen.',
    '```',
  ].join('\n')

  const clean = sanitizeRewrittenVideoPrompt(raw, {
    validVoiceNames: new Set(['Leo']),
    hasStoryboardImage: true,
    language: 'en',
  })

  assert.ok(clean.includes('@Storyboard'))
  assert.ok(clean.includes('#Leo'))
  assert.ok(!clean.includes('#Panel1'))
  assert.ok(!clean.includes('#Panel2'))
  assert.ok(!clean.includes('#GhostChar'))
  assert.ok(!clean.includes('###'))

  const resolved = resolveVoiceMentions(clean, [
    { name: 'Leo', voiceAudioUrl: 'static/voices/leo.mp3', bound: true },
    { name: 'GhostChar', voiceAudioUrl: null, bound: false },
  ])
  assert.equal(resolved.hasVoiceReferences, true)
  assert.deepEqual(resolved.audioUrls, ['static/voices/leo.mp3'])
})

test('sanitizeRewrittenVideoPrompt auto-restores missing #CharacterName voice tags when VLM omits #', () => {
  const raw = '@故事板，@出租屋，@小舟\n[0s-5s] 小舟（发干）说：「……什么叫对人类的最后确认？」\n[5s-10s] AI面试官说：「依法告知：该岗位取消。」'
  const clean = sanitizeRewrittenVideoPrompt(raw, {
    validVoiceNames: new Set(['小舟', 'AI面试官']),
    hasStoryboardImage: true,
    language: 'zh',
    description: '【镜头1】小舟说：「……什么叫对人类的最后确认？」【镜头2】AI面试官说：「依法告知：该岗位取消。」',
  })
  assert.ok(clean.includes('#小舟'), `expected #小舟 restored in: ${clean}`)
  assert.ok(clean.includes('#AI面试官'), `expected #AI面试官 restored in: ${clean}`)
  const resolved = resolveVoiceMentions(clean, [
    { name: '小舟', voiceAudioUrl: 'static/uploads/xiaozhou.mp3', bound: true },
    { name: 'AI面试官', voiceAudioUrl: 'static/uploads/ai.mp3', bound: true },
  ])
  assert.equal(resolved.hasVoiceReferences, true)
  assert.equal(resolved.audioUrls.length, 2)
})
