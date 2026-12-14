import test from 'node:test'
import assert from 'node:assert/strict'
import { eq } from 'drizzle-orm'
import { db, schema } from '../src/db/index.js'
import {
  buildVolcengineArkAudioContent,
  extractAudioUrlFromPayload,
  extractStemsFromArkPayload,
} from '../src/services/volcengine-ark-audio.js'
import {
  DEFAULT_CLAY_SPEECH_RATE,
  applyAudioClayVideoGuard,
  buildPrelaySeedAudioPrompt,
  buildSeedAudioPromptFromPlan,
  inferSeedAudioBgmDescription,
  normalizeSeedAudioSpeechRate,
  parseSeedAudioSubtitlesJsonl,
  parseStoryboardDialogueAndFoleyPlan,
  shouldAttachClayVideoToSeedAudio,
} from '../src/services/clay-audio.js'
import { resolveStoryboardVoicesWithAudioClayFallback } from '../src/services/character-voice-references.js'
import { assembleStoryboardVideoPayload } from '../src/services/video-chain.js'

test('buildVolcengineArkAudioContent includes text, max 1 video_url, and max 6 audio_url', () => {
  const content = buildVolcengineArkAudioContent({
    prompt: '为白模视频配角色对白与物理动作音效，不要配乐。',
    resolvedVideoUrls: [
      'https://example.com/clay-1.mp4',
      'https://example.com/clay-2.mp4',
    ],
    resolvedAudioUrls: [
      'https://example.com/v1.wav',
      'https://example.com/v2.wav',
      'https://example.com/v3.wav',
      'https://example.com/v4.wav',
      'https://example.com/v5.wav',
      'https://example.com/v6.wav',
      'https://example.com/v7.wav',
    ],
  })

  assert.equal(content[0].type, 'text')
  const videos = content.filter(item => item.type === 'video_url')
  const audios = content.filter(item => item.type === 'audio_url')
  assert.equal(videos.length, 1)
  assert.equal(videos[0].video_url?.url, 'https://example.com/clay-1.mp4')
  assert.equal(videos[0].role, 'reference_video')
  assert.equal(audios.length, 6)
  assert.equal(audios[0].audio_url?.url, 'https://example.com/v1.wav')
  assert.equal(audios[0].role, 'reference_audio')
})

test('extractAudioUrlFromPayload prefers dialogue stem over music when preferStem=dialogue', () => {
  const payload = {
    content: {
      stems: [
        { type: 'music', url: 'https://example.com/bgm.mp3' },
        { type: 'dialogue', url: 'https://example.com/dialogue-dry.wav' },
        { type: 'sfx', url: 'https://example.com/foley.wav' },
      ],
    },
  }
  const stems = extractStemsFromArkPayload(payload)
  assert.equal(stems.length, 3)
  assert.equal(extractAudioUrlFromPayload(payload, 'dialogue'), 'https://example.com/dialogue-dry.wav')
  assert.equal(extractAudioUrlFromPayload(payload, 'music'), 'https://example.com/bgm.mp3')
})

test('parseStoryboardDialogueAndFoleyPlan & buildSeedAudioPromptFromPlan enforce no-BGM and verbatim lines', () => {
  const prompt = [
    '[0s-4s] 推门进入走廊，脚步声急促。陈默（低沉咬牙）：“别碰那份文件！”',
    '[4s-12s] 手机响起，林晚（电话听筒音，焦急）：“他们已经在楼下了！”',
  ].join('\n')

  const segments = parseStoryboardDialogueAndFoleyPlan(prompt, 12, ['陈默', '林晚'])
  assert.equal(segments.length, 2)
  assert.equal(segments[0].lines.length, 1)
  assert.equal(segments[0].lines[0].speaker, '陈默')
  assert.equal(segments[0].lines[0].text, '别碰那份文件！')
  assert.equal(segments[0].lines[0].isPhone, false)
  assert.ok(segments[0].foley.length >= 1)

  assert.equal(segments[1].lines.length, 1)
  assert.equal(segments[1].lines[0].speaker, '林晚')
  assert.equal(segments[1].lines[0].isPhone, true)

  // Default (includeVideoRef=false): omits @视频1 so no unattached video reference is hallucinated
  const seedPrompt = buildSeedAudioPromptFromPlan(
    segments,
    12,
    new Map([['陈默', 1], ['林晚', 2]]),
  )
  assert.match(seedPrompt, /不要背景音乐/)
  assert.doesNotMatch(seedPrompt, /@视频1/)
  assert.match(seedPrompt, /@音频1/)
  assert.match(seedPrompt, /别碰那份文件！/)
  assert.match(seedPrompt, /电话听筒/)

  // Explicit includeVideoRef=true: includes @视频1
  const seedPromptWithVideo = buildSeedAudioPromptFromPlan(
    segments,
    12,
    new Map([['陈默', 1], ['林晚', 2]]),
    { includeVideoRef: true },
  )
  assert.match(seedPromptWithVideo, /@视频1/)

  // Explicit includeBgm=true: omits 不要背景音乐 and includes time-spanned BGM layer with vocal clearance
  const seedPromptWithBgm = buildSeedAudioPromptFromPlan(
    segments,
    12,
    new Map([['陈默', 1], ['林晚', 2]]),
    { includeBgm: true, bgmStyle: 'tense' },
  )
  assert.doesNotMatch(seedPromptWithBgm, /不要背景音乐/)
  assert.match(seedPromptWithBgm, /\[0\.0s:12\.0s\] 背景配乐：/)
  assert.match(seedPromptWithBgm, /纯器乐背景配乐/)
  assert.match(seedPromptWithBgm, /@音频1/)
  assert.match(seedPromptWithBgm, /别碰那份文件！/)
})

test('inferSeedAudioBgmDescription supports presets, auto mood inference, and custom user style', () => {
  assert.match(inferSeedAudioBgmDescription('任意剧情', 'warm'), /柔和原声钢琴/)
  assert.match(inferSeedAudioBgmDescription('任意剧情', 'tense'), /合成器脉冲低音/)
  assert.match(inferSeedAudioBgmDescription('任意剧情', 'melancholy'), /疏朗忧郁的钢琴单音/)
  assert.match(inferSeedAudioBgmDescription('任意剧情', 'kinetic'), /紧凑低频打击乐/)
  assert.match(inferSeedAudioBgmDescription('林建国拎着排骨温和带笑说回家吃饭', 'auto'), /柔和原声钢琴/)
  assert.match(inferSeedAudioBgmDescription('许念提分手，暮色黄昏背影', 'auto'), /疏朗忧郁的钢琴单音/)
  assert.match(inferSeedAudioBgmDescription('工头当众讥诮白面书生', 'auto'), /合成器脉冲低音/)
  assert.match(inferSeedAudioBgmDescription('任意剧情', '低沉大提琴独奏与极轻雨夜钢琴'), /低沉大提琴独奏与极轻雨夜钢琴/)
})

test('parseSeedAudioSubtitlesJsonl groups character timestamps into sentence utterances & buildPrelaySeedAudioPrompt supports optional BGM', () => {
  const sampleJsonl = [
    JSON.stringify({ char: '注', start: 1.24, end: 1.36 }),
    JSON.stringify({ char: '册', start: 1.52, end: 1.64 }),
    JSON.stringify({ char: '司', start: 1.8, end: 1.96 }),
    JSON.stringify({ char: '机', start: 1.96, end: 2.12 }),
    JSON.stringify({ char: '？', start: 2.12, end: 2.12 }),
    JSON.stringify({ char: '通', start: 2.48, end: 2.56 }),
    JSON.stringify({ char: '道', start: 2.76, end: 2.8 }),
    JSON.stringify({ char: '关', start: 2.96, end: 3.08 }),
    JSON.stringify({ char: '了', start: 3.24, end: 3.36 }),
    JSON.stringify({ char: '。', start: 3.36, end: 3.36 }),
  ].join('\n')

  const parsed = parseSeedAudioSubtitlesJsonl(sampleJsonl)
  assert.equal(parsed.first_speech_sec, 1.24)
  assert.equal(parsed.last_speech_sec, 3.36)
  assert.equal(parsed.utterances.length, 2)
  assert.deepEqual(parsed.utterances[0], { text: '注册司机？', start_sec: 1.24, end_sec: 2.12 })
  assert.deepEqual(parsed.utterances[1], { text: '通道关了。', start_sec: 2.48, end_sec: 3.36 })

  const rawText = '脚步声响起。林建国（随和）：“注册司机？”林小舟（低声）：“通道关了。”'
  const dryPrelay = buildPrelaySeedAudioPrompt(rawText, new Map([['林建国', 1], ['林小舟', 2]]), {
    includeBgm: false,
    knownSpeakers: ['林建国', '林小舟'],
  })
  assert.match(dryPrelay, /不要背景音乐/)
  assert.match(dryPrelay, /林建国（@音频1）/)
  assert.doesNotMatch(dryPrelay, /\[0\.0s:/)

  const bgmPrelay = buildPrelaySeedAudioPrompt(rawText, new Map([['林建国', 1], ['林小舟', 2]]), {
    includeBgm: true,
    bgmStyle: 'warm',
    knownSpeakers: ['林建国', '林小舟'],
  })
  assert.doesNotMatch(bgmPrelay, /不要背景音乐/)
  assert.match(bgmPrelay, /背景配乐：柔和原声钢琴/)
})

test('shouldAttachClayVideoToSeedAudio skips video on dialogue shots and attaches on pure kinetic action shots', () => {
  const dialoguePrompt = '[0s-4s] 推门进入走廊，陈默（低沉）：“别碰那份文件！”'
  const dialogueSegs = parseStoryboardDialogueAndFoleyPlan(dialoguePrompt, 6, ['陈默'])
  assert.equal(shouldAttachClayVideoToSeedAudio(dialogueSegs, dialoguePrompt, 'auto'), false)
  assert.equal(shouldAttachClayVideoToSeedAudio(dialogueSegs, dialoguePrompt, 'always'), true)
  assert.equal(shouldAttachClayVideoToSeedAudio(dialogueSegs, dialoguePrompt, 'none'), false)

  const actionPrompt = '[0s-4s] 机甲双臂格挡巨兽扑击，随后挥拳重击击飞巨兽，巨兽撞毁残墙坍塌。'
  const actionSegs = parseStoryboardDialogueAndFoleyPlan(actionPrompt, 8, [])
  assert.equal(shouldAttachClayVideoToSeedAudio(actionSegs, actionPrompt, 'auto'), true)
  assert.equal(shouldAttachClayVideoToSeedAudio(actionSegs, actionPrompt, 'none'), false)

  const calmPrompt = '[0s-4s] 空荡走廊安静镜头，灯光微微闪烁。'
  const calmSegs = parseStoryboardDialogueAndFoleyPlan(calmPrompt, 6, [])
  assert.equal(shouldAttachClayVideoToSeedAudio(calmSegs, calmPrompt, 'auto'), false)
})

test('normalizeSeedAudioSpeechRate defaults to 1.3x (30) and supports multiplier + Ark integer offset', () => {
  assert.equal(DEFAULT_CLAY_SPEECH_RATE, 30)
  assert.equal(normalizeSeedAudioSpeechRate(undefined), 30)
  assert.equal(normalizeSeedAudioSpeechRate(null), 30)
  assert.equal(normalizeSeedAudioSpeechRate(1.3), 30)
  assert.equal(normalizeSeedAudioSpeechRate(1.0), 0)
  assert.equal(normalizeSeedAudioSpeechRate(0), 0)
  assert.equal(normalizeSeedAudioSpeechRate(30), 30)
  assert.equal(normalizeSeedAudioSpeechRate(0.8), -20)
  assert.equal(normalizeSeedAudioSpeechRate(1.5), 50)
})

test('applyAudioClayVideoGuard injects lip-sync & no-BGM guard only when clay video has audio (idempotent)', async () => {
  const base = '参考 @白模预演 的主体动作。'
  const noVideoRes = await applyAudioClayVideoGuard(base, [])
  assert.equal(noVideoRes.applied, false)
  assert.equal(noVideoRes.hasAudioClay, false)
  assert.equal(noVideoRes.prompt, base)

  const [sb284] = await db.select().from(schema.storyboards).where(eq(schema.storyboards.id, 284))
  assert.ok(sb284?.clayVideoUrl, 'Expected storyboard 284 to have an audio-equipped clayVideoUrl')

  const guarded = await applyAudioClayVideoGuard(base, [sb284.clayVideoUrl])
  assert.equal(guarded.hasAudioClay, true)
  assert.equal(guarded.applied, true)
  assert.match(guarded.prompt, /【有声白模声画对齐与无BGM守卫】/)
  assert.match(guarded.prompt, /不要背景配乐（无BGM）/)

  // Idempotent on second call
  const second = await applyAudioClayVideoGuard(guarded.prompt, [sb284.clayVideoUrl])
  assert.equal(second.hasAudioClay, true)
  assert.equal(second.applied, false)
  assert.equal(second.prompt, guarded.prompt)
})

test('Episode 30 Shot 1 (id=284) auto-attaches voice cards and lip-sync guard for audio-equipped clay video', async () => {
  // Verify fallback works even when prompt has no explicit #角色名 tags
  const voiceRes = await resolveStoryboardVoicesWithAudioClayFallback(
    '参考 @白模预演 的主体动作，全程无明确井号人名标签。',
    284,
    [],
    { hasAudioClay: true, maxAudioCount: 6, maxTotalDurationSec: 15 },
  )
  assert.ok(voiceRes.audioUrls.length > 0, 'Expected bound character voice_audio_url to be auto-attached for audio clay')
  assert.ok(voiceRes.autoAttachedCharacters.length > 0, 'Expected autoAttachedCharacters to be non-empty')
  assert.match(voiceRes.prompt, /【角色纯净音色卡绑定】/)

  // Verify assembleStoryboardVideoPayload integrates both guard and referenceAudioUrls
  const payload = await assembleStoryboardVideoPayload(284, { model: 'happywan-prime' })
  assert.equal(payload.referenceVideoUrls.length, 1, 'Expected assembleStoryboardVideoPayload to include clay reference video')
  assert.match(payload.prompt, /【有声白模声画对齐与无BGM守卫】/)
  assert.ok(payload.referenceAudioUrls.length > 0, 'Expected assembleStoryboardVideoPayload to carry referenceAudioUrls')
})
