import test from 'node:test'
import assert from 'node:assert/strict'
import {
  clampRemakeConcurrency,
  DEFAULT_REMAKE_AUDIO_STRATEGY,
  DEFAULT_REMAKE_SETTINGS,
  DEFAULT_REMAKE_VIDEO_MODEL,
  isHappyWanModel,
  isIpInfringementError,
  isPrivacyRealPersonError,
  isSeedanceAudioDurationError,
  isSeedanceModel,
  normalizeRemakeDirectorModel,
  normalizeRemakeVideoModel,
  parseRemakeSettings,
  REMAKE_MAX_CONCURRENCY,
  slugifyAssetKey,
  SUPPORTED_DIRECTOR_MODELS,
} from '../src/services/remake/types.js'
import {
  buildRemakeVideoEditPrompt,
  formatRemakePromptsMarkdown,
  normalizeSfxBeatEntry,
  stripBgmMusicMentions,
} from '../src/services/remake/prompt-builder.js'
import {
  assignCuesToSegmentsWithSplit,
  deriveRemakeSegmentAudioMode,
  resolveEpisodePropStateNotes,
  splitOversizedDialogueCues,
} from '../src/services/remake/series-bible.js'
import { planSegments } from '../src/services/replace/segment-planner.js'
import { evaluateNativeSpeechQuality } from '../src/services/remake/audio-qa.js'

test('Remake model & four-tier fallback classifiers work accurately', () => {
  assert.equal(normalizeRemakeVideoModel('seedance-2-6-flash-261215'), 'seedance-2-6-flash-261215')
  assert.equal(normalizeRemakeVideoModel('seedance-2-6-261215'), 'seedance-2-6-261215')
  assert.equal(normalizeRemakeVideoModel('doubao-seedance-2-6-flash-261215'), 'seedance-2-6-flash-261215')
  assert.equal(normalizeRemakeVideoModel('seedance-2-0-260128'), 'seedance-2-0-260128')
  assert.equal(normalizeRemakeVideoModel('seedance-2-0-fast-260128'), 'seedance-2-0-fast-260128')
  assert.equal(normalizeRemakeVideoModel('seedance-2-0-mini-260615'), 'seedance-2-0-mini-260615')
  assert.equal(normalizeRemakeVideoModel('seedance-2-5-260628'), 'seedance-2-5-260628')
  assert.equal(normalizeRemakeVideoModel('happywan'), 'happywan')
  assert.equal(isSeedanceModel('seedance-2-0-fast-260128'), true)
  assert.equal(isHappyWanModel('happywan'), true)

  assert.equal(isPrivacyRealPersonError('HTTP 400 PrivacyInformation: input may contain real person'), true)
  assert.equal(isPrivacyRealPersonError('random timeout error'), false)
  assert.equal(
    isSeedanceAudioDurationError('InvalidParameter: audio duration (seconds) must be less than or equal to 15.2 for doubao-seedance-2-0-fast'),
    true,
  )
  assert.equal(
    isIpInfringementError('{"code":"IPInfringementSuspect","internal_name":"IPRError"}'),
    true,
  )

  const def = parseRemakeSettings(null)
  assert.equal(def.maxSegmentSec, 14.8)
  assert.equal(def.resolution, '480p')
  assert.equal(parseRemakeSettings(JSON.stringify({ resolution: '480P' })).resolution, '480p')
  assert.equal(parseRemakeSettings(JSON.stringify({ resolution: '720p' })).resolution, '720p')
  assert.equal(def.enableAudioQa, true)
  assert.equal(def.enableVisualQa, true)
  assert.equal(slugifyAssetKey('Ocean Surfwear!', 'look'), 'ocean_surfwear')
})

test('Prompt compiler binds locked cross-episode Look Sheets, Scene Masters, Hero Props, silent video & clean voice refs', () => {
  const resHwEdit = buildRemakeVideoEditPrompt({
    model: 'happywan',
    referenceMode: 'edit',
    aspectRatio: '9:16',
    targetLanguage: 'English',
    targetLocale: '欧美写实电影质感短剧',
    sceneStyle: '',
    episodeGenreAndTone: '现代海洋鲨鱼求生复仇短剧，冷蓝阴天远海',
    segmentIndex: 5,
    startSec: 39.5,
    endSec: 44.2,
    durationSec: 4.7,
    audioMode: 'native_spoken',
    sourceSilentClipPath: 'static/remake/1/ep_1/segments/seg05_silent.mp4',
    characters: [
      {
        characterId: 1,
        charKey: 'ava',
        name: 'Ava',
        lookId: 'ocean_surfwear',
        lookAsset: {
          lookId: 'ocean_surfwear',
          label: '白蓝冲浪防晒服套装',
          sceneTags: ['ocean'],
          outfitDesc: '白色拉链长袖冲浪防晒服+深蓝高腰冲浪长裤+左肩擦伤',
          imagePath: 'static/cast-assets/ava_surf.png',
          createdInEpisodeNo: 1,
          updatedAt: '2026-12-25T00:00:00Z',
        },
        imagePath: 'static/cast-assets/ava_surf.png',
        voiceSamplePath: 'static/cast-assets/voices/ava.wav',
        originalLocator: '海水中扶艇的冲浪服女主',
      },
      {
        characterId: 2,
        charKey: 'chloe',
        name: 'Chloe',
        lookId: 'yacht_dress',
        lookAsset: {
          lookId: 'yacht_dress',
          label: '浅蓝扎染挂脖裙',
          sceneTags: ['yacht'],
          outfitDesc: '浅蓝白扎染挂脖度假裙',
          imagePath: 'static/cast-assets/chloe_yacht.png',
          createdInEpisodeNo: 1,
          updatedAt: '2026-12-25T00:00:00Z',
        },
        imagePath: 'static/cast-assets/chloe_yacht.png',
        voiceSamplePath: 'static/cast-assets/voices/chloe.mp3',
        originalLocator: '游艇甲板蹲着的蓝裙女反',
      },
    ],
    scenes: [
      {
        sceneId: 10,
        sceneKey: 'scene_yacht',
        name: '海上豪华游艇甲板',
        lightingMood: '阴天冷蓝自然光',
        masterImagePath: 'static/cast-assets/yacht.png',
      },
    ],
    props: [
      {
        propId: 20,
        propKey: 'prop_shark',
        name: '大白鲨',
        category: 'creature',
        description: '巨型灰背白腹大白鲨',
        masterImagePath: 'static/cast-assets/shark.png',
        stateNotes: '环伺游艇周围',
      },
    ],
    dialogueLines: [
      {
        id: 9,
        startSec: 39.96,
        endSec: 43.2,
        speaker: 'chloe',
        mode: 'spoken',
        visibility: 'onscreen',
        visibleSpeakerCharId: 2,
        sourceText: '这可是我特意为你准备的新婚礼物。',
        targetText: 'A wedding gift, just for you.',
        isochronicText: 'This is a special wedding gift... prepared just for you.',
        emotion: '阴狠得意冷笑',
      },
    ],
    directorPlan: {
      isUnmannedShot: false,
      shotBeats: ['[0.0-3.8s] 游艇甲板近景：Chloe 蹲身冷笑开口', '[3.8-4.7s] 切镜：Ava 抓紧船舷震惊抬头'],
      sfxBeats: ['[0.2s] 海浪拍打船身'],
      nonSpeechMouthEvents: [],
      visualToneShifts: '',
      audioAtmosphere: '阴天海风与海浪拍击声',
      keyPropsSummary: '白蓝冲浪板、大白鲨',
      chineseTextToErase: '底部白色中文字幕',
      actionSummary: 'Chloe 居高临下挑衅 Ava',
    },
  })

  assert.equal(resHwEdit.usedReferenceVideo, true)
  assert.equal(resHwEdit.refVideoPath, 'static/remake/1/ep_1/segments/seg05_silent.mp4')
  assert.equal(resHwEdit.refImagePaths.length, 4) // 2 locked looks + 1 scene master + 1 hero prop
  // 视频编辑模式（edit）不传任何音色参考音频，直接改说目标语种并重绘嘴型！
  assert.equal(resHwEdit.refAudioPaths.length, 0)
  assert.equal(resHwEdit.inputs.filter(i => i.kind === 'audio').length, 0)
  assert.match(resHwEdit.prompt, /图1/)
  assert.match(resHwEdit.prompt, /视频1/)
  assert.doesNotMatch(resHwEdit.prompt, /音频1/)
  assert.match(resHwEdit.prompt, /This is a special wedding gift\.\.\. prepared just for you\./)
  assert.match(resHwEdit.prompt, /直接将开口角色的说话语言改为英文并彻底重绘嘴唇开合与下颌动作/)
  assert.match(resHwEdit.prompt, /直接开口改说自然地道英文并同步重绘嘴型/)
  assert.match(resHwEdit.prompt, /严禁重复念同一句台词/)

  // 切换到纯分镜复刻模式（reference）时：去掉 视频1、提示词切换为纯分镜复刻，且仅按需绑定说话人样音
  const resHwRefSpoken = buildRemakeVideoEditPrompt({
    model: 'happywan',
    referenceMode: 'reference',
    aspectRatio: '9:16',
    targetLanguage: 'English',
    targetLocale: '欧美写实电影质感短剧',
    sceneStyle: '',
    episodeGenreAndTone: '现代海洋鲨鱼求生复仇短剧，冷蓝阴天远海',
    segmentIndex: 5,
    startSec: 39.5,
    endSec: 44.2,
    durationSec: 4.7,
    audioMode: 'native_spoken',
    sourceSilentClipPath: 'static/remake/1/ep_1/segments/seg05_silent.mp4',
    characters: [
      {
        characterId: 1,
        charKey: 'ava',
        name: 'Ava',
        lookId: 'ocean_surfwear',
        lookAsset: null,
        imagePath: 'static/cast-assets/ava_surf.png',
        voiceSamplePath: 'static/cast-assets/voices/ava.wav',
        originalLocator: '海水中女主',
      },
      {
        characterId: 2,
        charKey: 'chloe',
        name: 'Chloe',
        lookId: 'yacht_dress',
        lookAsset: null,
        imagePath: 'static/cast-assets/chloe_yacht.png',
        voiceSamplePath: 'static/cast-assets/voices/chloe.mp3',
        originalLocator: '游艇女反',
      },
    ],
    scenes: [
      { sceneId: 10, sceneKey: 'scene_yacht', name: '海上豪华游艇甲板', lightingMood: '阴天', masterImagePath: 'static/cast-assets/yacht.png' },
    ],
    props: [],
    dialogueLines: [
      {
        id: 9,
        startSec: 39.96,
        endSec: 43.2,
        speaker: 'chloe',
        mode: 'spoken',
        visibility: 'onscreen',
        visibleSpeakerCharId: 2,
        sourceText: '新婚礼物。',
        targetText: 'A wedding gift.',
        isochronicText: 'This is a special wedding gift for you.',
        emotion: '冷笑',
      },
    ],
    directorPlan: null,
  })
  assert.equal(resHwRefSpoken.usedReferenceVideo, false)
  assert.equal(resHwRefSpoken.refVideoPath, null)
  assert.equal(resHwRefSpoken.refAudioPaths.length, 1)
  assert.equal(resHwRefSpoken.refAudioPaths[0], 'static/cast-assets/voices/chloe.mp3')
  assert.doesNotMatch(resHwRefSpoken.prompt, /视频1/)
  assert.match(resHwRefSpoken.prompt, /纯分镜复刻模式（无参考视频输入）/)
  assert.match(resHwRefSpoken.prompt, /音频1/)

  // Verify HappyWan Reference IP-fallback drops reference_video completely!
  const resHwRefFallback = buildRemakeVideoEditPrompt({
    model: 'happywan',
    referenceMode: 'reference',
    aspectRatio: '9:16',
    targetLanguage: 'English',
    targetLocale: '欧美写实电影质感短剧',
    sceneStyle: '',
    episodeGenreAndTone: '深海鲨鱼求生',
    segmentIndex: 11,
    startSec: 66.88,
    endSec: 81.32,
    durationSec: 14.44,
    audioMode: 'external_dub_os',
    sourceSilentClipPath: 'static/remake/1/ep_1/segments/seg11_silent.mp4',
    characters: [],
    scenes: [
      { sceneId: 11, sceneKey: 'underwater', name: '禁区水下', lightingMood: '深海冷蓝', masterImagePath: 'static/cast-assets/underwater.png' },
    ],
    props: [],
    dialogueLines: [],
    directorPlan: {
      isUnmannedShot: true,
      shotBeats: ['[0.0-4.0s] 深海大白鲨张口咬向冲浪板'],
      sfxBeats: [],
      nonSpeechMouthEvents: [],
      visualToneShifts: '',
      audioAtmosphere: '水下低频压迫',
      keyPropsSummary: '',
      chineseTextToErase: '',
      actionSummary: '水下鲨鱼袭板',
    },
  })
  assert.equal(resHwRefFallback.usedReferenceVideo, false)
  assert.equal(resHwRefFallback.refVideoPath, null)
  assert.equal(resHwRefFallback.refAudioPaths.length, 0)
  assert.ok(!resHwRefFallback.prompt.includes('视频1'))

  // Verify Seedance <=9 image budget never truncates Scene Masters even with 9 characters!
  const manyChars = Array.from({ length: 9 }, (_, i) => ({
    characterId: i + 1,
    charKey: `c${i + 1}`,
    name: `Char ${i + 1}`,
    lookId: 'base',
    lookAsset: null,
    imagePath: `static/c${i + 1}.png`,
    voiceSamplePath: null,
    originalLocator: `原片角色${i + 1}`,
  }))
  const resSeedance = buildRemakeVideoEditPrompt({
    model: 'seedance-2-0-fast-260128',
    referenceMode: 'edit',
    aspectRatio: '9:16',
    targetLanguage: 'English',
    targetLocale: '欧美短剧',
    sceneStyle: '',
    episodeGenreAndTone: '',
    segmentIndex: 1,
    startSec: 0,
    endSec: 10,
    durationSec: 10,
    audioMode: 'external_dub_os',
    sourceSilentClipPath: 'static/seg01.mp4',
    characters: manyChars,
    scenes: [
      { sceneId: 1, sceneKey: 's1', name: 'Scene 1', lightingMood: '', masterImagePath: 'static/s1.png' },
      { sceneId: 2, sceneKey: 's2', name: 'Scene 2', lightingMood: '', masterImagePath: 'static/s2.png' },
    ],
    props: [],
    dialogueLines: [],
    directorPlan: null,
  })
  assert.equal(resSeedance.refImagePaths.length, 9)
  assert.ok(resSeedance.refImagePaths.includes('static/s1.png'))
  assert.ok(resSeedance.refImagePaths.includes('static/s2.png'))
  assert.match(resSeedance.prompt, /@图片1/)
  assert.match(resSeedance.prompt, /@视频1/)
})

test('Native speech WER Audio QA passes clean probeB speech and flags garbled/repeated speech', () => {
  const clean = evaluateNativeSpeechQuality(
    'This is a special wedding gift... prepared just for you.',
    'This is a special wedding gift, prepared just for you.',
  )
  assert.equal(clean.pass, true)
  assert.equal(clean.wordOverlapScore, 1)
  assert.deepEqual(clean.detectedGlitches, [])

  const garbled = evaluateNativeSpeechQuality(
    'Even Marcus... He was mine first!',
    'Even Marcus. Swin eningst the war dead!',
  )
  assert.equal(garbled.pass, false)
  assert.ok(garbled.detectedGlitches.includes('missing_or_garbled_words'))

  const repeated = evaluateNativeSpeechQuality(
    'He was mine first!',
    'He was mine first! He was mine first!',
  )
  assert.equal(repeated.pass, false)
  assert.ok(repeated.detectedGlitches.includes('excess_or_repeated_speech'))
})

test('Markdown prompt exporter includes Series Continuity Bible & dual QA metadata', () => {
  const md = formatRemakePromptsMarkdown({
    projectTitle: '鲨口逃生',
    episodeNo: 2,
    episodeTitle: '第2集',
    targetLanguage: 'English',
    videoModel: 'seedance-2-0-fast-260128',
    episodeGenreAndTone: '深海求生',
    characters: [{
      charKey: 'ava',
      name: 'Ava',
      voiceSamplePath: 'static/ava.wav',
      looks: [{
        lookId: 'ocean_surfwear',
        label: '冲浪服',
        sceneTags: ['ocean'],
        outfitDesc: '白蓝冲浪服',
        imagePath: 'static/ava_surf.png',
        createdInEpisodeNo: 1,
        updatedAt: '2026-12-25T00:00:00Z',
      }],
    }],
    scenes: [{ sceneKey: 'underwater', name: '禁区水下', masterImagePath: 'static/uw.png', firstEpisodeNo: 1 }],
    props: [{ propKey: 'shark', name: '大白鲨', category: 'creature', stateNotes: '追击', masterImagePath: 'static/shark.png' }],
    segments: [{
      segmentIndex: 1,
      startSec: 0,
      endSec: 12,
      durationSec: 12,
      audioMode: 'native_spoken',
      compiledPrompt: 'TEST PROMPT',
      adoptedModel: 'happywan',
      fallbackReason: 'PrivacyInformation -> happywan',
      visualQaScore: 9,
      audioQaScore: 0.95,
    }],
  })
  assert.match(md, /ava#ocean_surfwear/)
  assert.match(md, /语音WER匹配=95%/)
  assert.match(md, /视觉QA=9\/10/)
  assert.match(md, /TEST PROMPT/)
})

test('Prompt compiler normalizes string nonSpeechMouthEvents and strips 2D chyron/subtitle clauses from shotBeats', () => {
  const res = buildRemakeVideoEditPrompt({
    model: 'happywan',
    referenceMode: 'edit',
    aspectRatio: '9:16',
    targetLanguage: 'English',
    targetLocale: '欧美写实电影质感短剧',
    sceneStyle: '',
    episodeGenreAndTone: '现代海洋求生',
    segmentIndex: 3,
    startSec: 20,
    endSec: 30,
    durationSec: 10,
    audioMode: 'native_spoken',
    sourceSilentClipPath: 'static/seg03_silent.mp4',
    characters: [],
    scenes: [],
    props: [],
    dialogueLines: [],
    directorPlan: {
      isUnmannedShot: false,
      shotBeats: [
        '[0.0-4.0s] 近景：Elena 挣扎浮出水面，画面右侧出现竖排人物介绍文字',
        '[4.0-10.0s] 特写：海水拍打脸颊，底部带有白色中文字幕提示',
      ],
      sfxBeats: [],
      nonSpeechMouthEvents: [
        '[3.4s] Elena 大口喘息',
        { t: '6.2s', character: 'Elena', action: '惊恐倒吸冷气' },
        { t: '', character: '', action: '' },
      ],
      visualToneShifts: '',
      audioAtmosphere: '海浪声',
      keyPropsSummary: '',
      chineseTextToErase: '竖排人物介绍、中文字幕',
      actionSummary: 'Elena 在海面挣扎',
    },
  })

  assert.ok(!res.prompt.includes('undefined'), 'prompt must never contain literal undefined')
  assert.match(res.prompt, /\[3\.4s\] Elena 大口喘息/)
  assert.match(res.prompt, /\[6\.2s\] Elena 惊恐倒吸冷气/)
  assert.ok(!res.prompt.includes('画面右侧出现竖排人物介绍文字'), '2D chyron should be stripped from shotBeats')
  assert.ok(!res.prompt.includes('白色中文字幕提示'), '2D subtitle mention should be stripped from shotBeats')
  assert.match(res.prompt, /Elena 挣扎浮出水面/)
})

test('Remake runner strictly uses selected model with zero automatic model/mode downgrade and zero automatic reroll', async () => {
  const fs = await import('node:fs')
  const path = await import('node:path')
  const runnerSrc = fs.readFileSync(
    path.resolve(import.meta.dirname, '../src/services/remake/runner.ts'),
    'utf-8',
  )
  assert.ok(!runnerSrc.includes('episodeFallbackState'), 'must not auto-switch episode to HappyWan')
  assert.ok(!runnerSrc.includes("videoModelOverride: 'happywan'"), 'must not auto-downgrade Seedance to HappyWan')
  assert.ok(!runnerSrc.includes("referenceModeOverride: 'reference'"), 'must not auto-downgrade edit to reference')
  assert.ok(!runnerSrc.includes('trySameModelTransientRetry'), 'must not auto-retry failed or timed-out takes')
  assert.ok(!runnerSrc.includes('attemptNo + 1'), 'must not auto-reroll on QA failure or transient error')
  assert.equal(parseRemakeSettings(null).maxQaAttempts, 1)
  assert.match(runnerSrc, /resolveVideoConfigForExactModel/)
})

test('Four Omni Director Models (incl. Coze 2.2 Turbo) and 1:1 compiled reference slot metadata work accurately', () => {
  assert.equal(SUPPORTED_DIRECTOR_MODELS.length, 4)
  assert.deepEqual(
    SUPPORTED_DIRECTOR_MODELS.map(m => m.id),
    ['seed-2-2-turbo-261215', 'coze-2-2-turbo', 'qwen3.8-omni-flash', 'qwen3.5-omni-plus'],
  )
  assert.equal(normalizeRemakeDirectorModel('coze-2-2-turbo'), 'coze-2-2-turbo')
  assert.equal(normalizeRemakeDirectorModel('qwen3.8-omni-flash'), 'qwen3.8-omni-flash')
  assert.equal(normalizeRemakeDirectorModel('qwen3.5-omni-plus'), 'qwen3.5-omni-plus')
  assert.equal(normalizeRemakeDirectorModel('seed-2-2-turbo-261215'), 'seed-2-2-turbo-261215')

  const compiled = buildRemakeVideoEditPrompt({
    model: 'seedance-2-6-flash-261215',
    referenceMode: 'edit',
    aspectRatio: '9:16',
    targetLanguage: 'English',
    targetLocale: '欧美写实电影质感短剧',
    sceneStyle: '',
    episodeGenreAndTone: '海洋求生',
    segmentIndex: 1,
    startSec: 0,
    endSec: 8,
    durationSec: 8,
    audioMode: 'native_spoken',
    sourceSilentClipPath: 'static/seg01_silent.mp4',
    characters: [
      {
        characterId: 1,
        charKey: 'ava',
        name: 'Ava',
        lookId: 'ocean_surfwear',
        lookAsset: null,
        imagePath: 'static/ava.png',
        voiceSamplePath: null,
        originalLocator: '冲浪服女主',
      },
    ],
    scenes: [
      { sceneId: 2, sceneKey: 'ocean', name: '阴天远海', lightingMood: '阴冷', masterImagePath: null },
    ],
    props: [],
    dialogueLines: [
      {
        id: 1,
        startSec: 1,
        endSec: 4,
        speaker: 'Ava',
        mode: 'spoken',
        visibility: 'onscreen',
        visibleSpeakerCharId: 1,
        sourceText: '救命！',
        targetText: 'Help me!',
        isochronicText: 'Somebody help me, please!',
        emotion: '惊恐',
      },
    ],
    directorPlan: null,
  })
  assert.equal(compiled.inputs.filter(i => i.kind === 'image').length, 1)
  assert.equal(compiled.inputs[0].tag, '@图片1')
  assert.equal(compiled.inputs[0].slot, 1)
  assert.equal(compiled.inputs[0].entityId, 1)
  assert.ok(compiled.missingAssets.some(w => w.role === 'scene' && w.entityId === 2))
  // edit 模式下无需音色参考，不应报 voice 缺失告警！
  assert.ok(!compiled.missingAssets.some(w => w.role === 'voice'))
})

test('Prompt compiler excludes silent bystanders from @音频N slots and normalizes object sfxBeats cleanly', () => {
  const compiled = buildRemakeVideoEditPrompt({
    model: 'seedance-2-6-flash-261215',
    referenceMode: 'edit',
    aspectRatio: '9:16',
    targetLanguage: 'English',
    targetLocale: '欧美写实电影质感短剧',
    sceneStyle: '',
    episodeGenreAndTone: '豪门对峙',
    segmentIndex: 4,
    startSec: 40,
    endSec: 48,
    durationSec: 8,
    audioMode: 'native_spoken',
    sourceSilentClipPath: 'static/seg04_silent.mp4',
    characters: [
      {
        characterId: 5,
        charKey: 'char_richard',
        name: 'Richard',
        lookId: 'look_suit',
        lookAsset: null,
        imagePath: 'static/richard.png',
        voiceSamplePath: null, // 说话人尚无样音
        originalLocator: '客厅中年男主',
      },
      {
        characterId: 4,
        charKey: 'char_chloe',
        name: 'Chloe',
        lookId: 'look_dress',
        lookAsset: null,
        imagePath: 'static/chloe.png',
        voiceSamplePath: 'static/chloe_voice.mp3', // 旁观者有样音但本段不说话，绝不能绑定为 @音频1！
        originalLocator: '客厅女配',
      },
    ],
    scenes: [
      { sceneId: 7, sceneKey: 'living_room', name: '豪华客厅', lightingMood: '暖光', masterImagePath: 'static/lr.png' },
    ],
    props: [],
    dialogueLines: [
      {
        id: 1,
        startSec: 41,
        endSec: 45,
        speaker: 'Richard',
        mode: 'spoken',
        visibility: 'onscreen',
        visibleSpeakerCharId: 5,
        sourceText: '你说什么？',
        targetText: 'What did you say?',
        isochronicText: 'What did you just say?',
        emotion: '震惊',
      },
    ],
    directorPlan: {
      isUnmannedShot: false,
      shotBeats: ['[0.0-4.0s] 近景：Richard 震惊质问'],
      sfxBeats: [
        { t: '0.5s', sfx: '沉重脚步声。' } as unknown as string,
        '[2.0s] 室内低频压迫环境声。',
      ],
      nonSpeechMouthEvents: [],
      visualToneShifts: '',
      audioAtmosphere: '安静紧张的室内声场',
      keyPropsSummary: '',
      chineseTextToErase: '底部中文字幕',
      actionSummary: '客厅质问',
    },
  })
  assert.equal(compiled.refAudioPaths.length, 0)
  assert.equal(compiled.inputs.filter(i => i.kind === 'audio').length, 0)
  assert.doesNotMatch(compiled.prompt, /\[object Object\]/)
  assert.doesNotMatch(compiled.prompt, /。；/)
  assert.match(compiled.prompt, /\[0\.5s\] 沉重脚步声；\[2\.0s\] 室内低频压迫环境声/)
})

test('P0-1: Speech-aware segment planner avoids mid-sentence cuts and cross-cut cues split cleanly across both segments', () => {
  // Speech spans 11.0s–16.0s; raw cuts at 5.0, 10.2, 13.5, 18.0 -> merged maxSec=14.8 should pick 10.2 (speech-safe) instead of 13.5 (mid-speech!)
  const planned = planSegments([5.0, 10.2, 13.5, 18.0], 24.0, 14.8, {
    mode: 'merged',
    speechSpans: [{ startSec: 11.0, endSec: 16.0 }],
  })
  assert.equal(planned[0].endSec, 10.2)

  // Multi-sentence 14s block splits into fine-grained single-sentence cues
  const fine = splitOversizedDialogueCues([
    {
      index: 1,
      startSec: 37.0,
      endSec: 51.0,
      speaker: 'Chloe',
      sourceText: '为什么？这可是我特意为你准备的新婚礼物。你回来之前，我是唯一的女儿。',
      targetText: 'Why? This wedding gift was made just for you. Before you came back, I was the only daughter.',
    },
  ], 6.5)
  assert.ok(fine.length >= 2)
  assert.equal(fine[0].startSec, 37.0)
  assert.equal(fine[fine.length - 1].endSec, 51.0)

  // Cross-boundary single cue (straddling cut 43.5s by >0.55s on both sides) splits onto BOTH Seg 4 and Seg 5
  const segMap = assignCuesToSegmentsWithSplit(
    [{
      index: 1,
      startSec: 40.0,
      endSec: 47.0,
      speaker: 'Chloe',
      sourceText: '这可是我为你准备的新婚礼物。你回来之前我是唯一的女儿。',
      targetText: 'This is my wedding gift for you. Before you returned I was the only daughter.',
    }],
    [
      { idx: 4, startSec: 29.0, endSec: 43.5 },
      { idx: 5, startSec: 43.5, endSec: 55.7 },
    ],
  )
  assert.equal((segMap.get(4) || []).length, 1)
  assert.equal((segMap.get(5) || []).length, 1)
  assert.ok((segMap.get(4) || [])[0].endSec <= 43.5)
  assert.ok((segMap.get(5) || [])[0].startSec >= 43.5)
})

test('P0-2 & P1-2: Deduplicates identical image paths, uses face-only clause for character_base, and neutralizes conflicting old attire', () => {
  const compiled = buildRemakeVideoEditPrompt({
    model: 'seedance-2-6-flash-261215',
    referenceMode: 'edit',
    aspectRatio: '9:16',
    targetLanguage: 'English',
    targetLocale: '欧美写实电影质感短剧',
    sceneStyle: '',
    episodeGenreAndTone: '海洋求生',
    segmentIndex: 5,
    startSec: 43.5,
    endSec: 55.7,
    durationSec: 12.2,
    audioMode: 'external_dub_os',
    sourceSilentClipPath: 'static/seg05_silent.mp4',
    characters: [
      {
        characterId: 1,
        charKey: 'char_ava',
        name: 'Ava',
        lookId: 'look_surf',
        lookAsset: {
          lookId: 'look_surf',
          label: '冲浪服战损版',
          sceneTags: ['ocean'],
          outfitDesc: '棕色侧编麻花辫、白蓝冲浪防晒服、黑色运动手表',
          imagePath: 'static/ava_surf.png',
          createdInEpisodeNo: 1,
          updatedAt: '2026-12-25T00:00:00Z',
        },
        imagePath: 'static/ava_surf.png',
        voiceSamplePath: null,
        originalLocator: '黑发发髻冲浪服女主',
      },
      {
        characterId: 2,
        charKey: 'char_guest',
        name: 'Guest',
        lookId: 'look_new_gown',
        lookAsset: {
          lookId: 'look_new_gown',
          label: '晚宴红礼服',
          sceneTags: ['gala'],
          outfitDesc: '酒红色露肩丝绒晚礼服',
          imagePath: null, // 未定妆！应退回 character_base 仅锁五官！
          createdInEpisodeNo: 2,
          updatedAt: '2026-12-25T00:00:00Z',
        },
        imagePath: 'static/guest_base.png',
        voiceSamplePath: null,
        originalLocator: '晚宴女配',
      },
    ],
    scenes: [
      { sceneId: 1, sceneKey: 'sc_a', name: '海面A', lightingMood: '阴冷', masterImagePath: 'static/same_ocean.png' },
      { sceneId: 2, sceneKey: 'sc_b', name: '海面B', lightingMood: '阴冷', masterImagePath: 'static/same_ocean.png' }, // 重复图！
    ],
    props: [
      { propId: 1, propKey: 'pr_a', name: '道具A', category: 'vehicle', description: '', masterImagePath: 'static/same_ocean.png', stateNotes: '' }, // 重复图！
    ],
    dialogueLines: [],
    directorPlan: {
      isUnmannedShot: false,
      shotBeats: ['[0.0-4.0s] 近景：Ava 湿乱发髻贴脸，左手戴白色表盘玫瑰金腕表，Chloe 高马尾与蓝灰挂脖裙在风中摇曳'],
      sfxBeats: [],
      nonSpeechMouthEvents: [],
      visualToneShifts: '',
      audioAtmosphere: '',
      keyPropsSummary: 'Ava 白色表盘玫瑰金腕表',
      chineseTextToErase: '',
      actionSummary: '',
    },
  })
  // 2 characters + 1 deduped scene (sc_b & pr_a share same_ocean.png -> 0 extra image slots!)
  assert.equal(compiled.refImagePaths.length, 3)
  assert.equal(new Set(compiled.refImagePaths).size, 3)
  assert.doesNotMatch(compiled.prompt, /跨空间双场景绑定/)
  // P1-2: Guest has imagePath=null on look -> must use face-only lock, NOT "严格锁死 @图片2 所示的跨集专属造型定妆照"
  assert.match(compiled.prompt, /仅锁定 @图片2 欧美演员的五官面容/)
  assert.match(compiled.prompt, /严禁带入 @图片1 参考图自带的背景环境或与本段无关的手持物/)
  // Conflicting source attire neutralized in shotBeats/keyPropsSummary
  assert.doesNotMatch(compiled.prompt, /湿乱发髻|蓝灰挂脖裙|玫瑰金腕表|高马尾/)
})

test('P1-3: Strips BGM/music contradictions from audioAtmosphere & sfxBeats and drops bare timestamps', () => {
  assert.equal(normalizeSfxBeatEntry('[0.0s]'), '')
  assert.equal(normalizeSfxBeatEntry('[1.2s] 紧张弦乐与低频鼓点持续推进'), '')
  assert.equal(normalizeSfxBeatEntry('[2.4s] 海浪拍击礁石声，叠加低频紧张配乐。'), '[2.4s] 海浪拍击礁石声')
  const atmo = stripBgmMusicMentions('豪华客厅空间安静，背景悬疑弦乐低沉推进，窗外微风吹动。')
  assert.doesNotMatch(atmo, /弦乐|配乐|BGM|音乐/)
  assert.match(atmo, /豪华客厅空间安静/)
})

test('P1-4: Isolates per-episode prop stateNotes and hides future-episode entities from earlier episode markdown', () => {
  const ep1Note = resolveEpisodePropStateNotes({
    propKey: 'prop_shark_giant',
    propName: '巨型食人鲨',
    fallbackNotes: '第5集状态：在礁石旁张口扑向Ava',
    episodeNo: 1,
    directorMemory: {
      seriesPremise: '',
      visualStyleBible: '',
      characterMemories: [],
      sceneMemories: [],
      propMemories: [{
        propKey: 'prop_shark_giant',
        name: '巨型食人鲨',
        category: 'creature',
        appearance: '',
        stateHistory: [
          { episodeNo: 1, status: 'active', notes: '第1集状态：咬裂白色桨板' },
          { episodeNo: 5, status: 'active', notes: '第5集状态：在礁石旁张口扑向Ava' },
        ],
      }],
      episodeLogs: [],
      updatedAt: '',
    },
    continuityLedger: null,
  })
  assert.equal(ep1Note, '第1集状态：咬裂白色桨板')

  const md = formatRemakePromptsMarkdown({
    projectTitle: '测试剧',
    episodeNo: 1,
    episodeTitle: '第1集',
    targetLanguage: 'English',
    videoModel: 'seedance-2-6-flash-261215',
    episodeGenreAndTone: '求生',
    characters: [
      { charKey: 'ava', name: 'Ava', looks: [], firstEpisodeNo: 1 },
      { charKey: 'richard', name: 'Richard', looks: [], firstEpisodeNo: 4 },
    ],
    scenes: [
      { sceneKey: 'ocean', name: '远海', firstEpisodeNo: 1 },
      { sceneKey: 'mansion', name: '豪门客厅', firstEpisodeNo: 4 },
    ],
    props: [
      { propKey: 'shark', name: '大白鲨', category: 'creature', stateNotes: ep1Note, firstEpisodeNo: 1 },
      { propKey: 'sofa', name: '米色沙发', category: 'prop', stateNotes: '客厅沙发', firstEpisodeNo: 4 },
    ],
    segments: [],
  })
  assert.match(md, /Ava/)
  assert.doesNotMatch(md, /Richard|豪门客厅|米色沙发|礁石/)
})

test('Remake runner blocks duplicate render submissions for segments already in queue and self-heals stale takes', async () => {
  const fsp = await import('node:fs/promises')
  const os = await import('node:os')
  const path = await import('node:path')
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'huobao-remake-dedup-'))
  process.env.SQLITE_PATH = path.join(root, 'huobao.sqlite3')
  process.env.HUOBAO_DATA_DIR = root
  process.env.STORAGE_PATH = path.join(root, 'static')
  process.env.MYSQL_AUTO_IMPORT = 'false'

  let createdProjId: number | null = null
  let createdSysTaskId: number | null = null
  try {
    const { db, schema } = await import('../src/db/index.js')
    const {
      RemakeSegmentBusyError,
      enqueueRemakeEpisodeBatch,
      enqueueRemakeSegmentTakes,
      findActiveRemakeSegmentTake,
    } = await import('../src/services/remake/runner.js')

    const ts = new Date().toISOString()
    const [proj] = await db.insert(schema.remakeProjects).values({
      title: '防重复渲染测试项目',
      targetLanguage: 'English',
      targetLocale: '欧美短剧',
      videoModel: 'happywan',
      directorModel: 'seed-2-2-turbo-261215',
      audioStrategy: 'hybrid_native_spoken',
      createdAt: ts,
      updatedAt: ts,
    }).returning()
    createdProjId = proj.id

    const [ep] = await db.insert(schema.remakeEpisodes).values({
      projectId: proj.id,
      episodeNo: 4,
      title: '第4集',
      status: 'rendering',
      createdAt: ts,
      updatedAt: ts,
    }).returning()

    const [seg1] = await db.insert(schema.remakeSegments).values({
      projectId: proj.id,
      episodeId: ep.id,
      segmentIndex: 1,
      startSec: 0,
      endSec: 6,
      durationSec: 6,
      audioMode: 'external_dub_os',
      createdAt: ts,
      updatedAt: ts,
    }).returning()

    const [sysActive] = await db.insert(schema.sysTask).values({
      type: 'video',
      provider: 'openai',
      prompt: 'test prompt',
      model: 'happywan',
      stage: 'queued',
      status: 'processing',
      createdAt: ts,
      updatedAt: ts,
    }).returning()
    createdSysTaskId = sysActive.id

    const [activeTake] = await db.insert(schema.remakeTakes).values({
      projectId: proj.id,
      episodeId: ep.id,
      segmentId: seg1.id,
      sysTaskId: sysActive.id,
      videoModelRequested: 'happywan',
      videoModelActual: 'happywan',
      referenceModeActual: 'edit',
      attemptNo: 1,
      status: 'processing',
      prompt: 'test prompt',
      audioTrackChoice: 'external_dub',
      createdAt: ts,
      updatedAt: ts,
    }).returning()

    // 1) 单段提交在已有活跃渲染队列时必须拒绝重复提交
    const found = await findActiveRemakeSegmentTake(seg1.id)
    assert.equal(found?.id, activeTake.id)
    await assert.rejects(
      () => enqueueRemakeSegmentTakes(proj.id, ep.id, [seg1.id]),
      (err: any) => {
        assert.ok(err instanceof RemakeSegmentBusyError)
        assert.match(err.message, /第 1 段已有任务在渲染队列中/)
        return true
      },
    )

    // 2) 批量提交在所选分段全部已在队列中时必须拒绝重复入队
    await assert.rejects(
      () => enqueueRemakeEpisodeBatch(proj.id, ep.id, [seg1.id]),
      /所选分段均已在渲染队列中/,
    )

    // 3) 若底层 sys_task 已失败，findActiveRemakeSegmentTake 自动将陈旧 Take 收敛为 failed，不永久锁死分段
    const { eq } = await import('drizzle-orm')
    await db.update(schema.sysTask)
      .set({ status: 'failed', errorMsg: 'upstream failed' })
      .where(eq(schema.sysTask.id, sysActive.id))

    const afterFail = await findActiveRemakeSegmentTake(seg1.id)
    assert.equal(afterFail, null)
    const [healedTake] = await db.select().from(schema.remakeTakes).where(eq(schema.remakeTakes.id, activeTake.id))
    assert.equal(healedTake.status, 'failed')
  } finally {
    try {
      const { db, schema } = await import('../src/db/index.js')
      const { eq } = await import('drizzle-orm')
      if (createdProjId) {
        await db.delete(schema.remakeTakes).where(eq(schema.remakeTakes.projectId, createdProjId))
        await db.delete(schema.remakeSegments).where(eq(schema.remakeSegments.projectId, createdProjId))
        await db.delete(schema.remakeEpisodes).where(eq(schema.remakeEpisodes.projectId, createdProjId))
        await db.delete(schema.remakeProjects).where(eq(schema.remakeProjects.id, createdProjId))
      }
      if (createdSysTaskId) {
        await db.delete(schema.sysTask).where(eq(schema.sysTask.id, createdSysTaskId))
      }
    } catch {}
    await fsp.rm(root, { recursive: true, force: true }).catch(() => {})
  }
})

test('Remake video input pipeline converts 1080p/720p source videos to 480p silent clips for new and historical segments', async () => {
  const fsp = await import('node:fs/promises')
  const os = await import('node:os')
  const path = await import('node:path')
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'huobao-remake-480p-'))

  try {
    const {
      cutSilentEditClip,
      ensureRemakeInputVideo480p,
      resolveRemakeInput480pCanvas,
    } = await import('../src/services/remake/series-bible.js')
    const { probeSourceVideo, runFfmpegArgs } = await import('../src/services/replace/ffmpeg-ops.js')

    assert.deepEqual(resolveRemakeInput480pCanvas(1080, 1920), { width: 480, height: 854 })
    assert.deepEqual(resolveRemakeInput480pCanvas(720, 1280), { width: 480, height: 854 })
    assert.deepEqual(resolveRemakeInput480pCanvas(1920, 1080), { width: 854, height: 480 })
    assert.deepEqual(resolveRemakeInput480pCanvas(1080, 1440), { width: 480, height: 640 })
    assert.deepEqual(resolveRemakeInput480pCanvas(1080, 1080), { width: 480, height: 480 })
    assert.deepEqual(resolveRemakeInput480pCanvas(360, 640), { width: 360, height: 640 })

    // 1) 新拉片切片：1080x1920 原视频切段后直接为 480x854 静音 MP4
    const src1080p = path.join(tmpDir, 'src_1080p.mp4')
    await runFfmpegArgs([
      '-y', '-hide_banner',
      '-f', 'lavfi', '-i', 'color=c=navy:s=1080x1920:r=25:d=1.2',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1.2',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-shortest',
      src1080p,
    ])
    const cutOut = path.join(tmpDir, 'seg01_silent.mp4')
    await cutSilentEditClip(src1080p, 0, 1.0, cutOut, 1080, 1920)
    const cutProbe = await probeSourceVideo(cutOut)
    assert.equal(cutProbe.width, 480)
    assert.equal(cutProbe.height, 854)

    // 2) 历史 720x1280 切片：提交渲染前自动原地降采样为 480x854
    const legacy720p = path.join(tmpDir, 'legacy_720p.mp4')
    await runFfmpegArgs([
      '-y', '-hide_banner',
      '-f', 'lavfi', '-i', 'color=c=teal:s=720x1280:r=24:d=1.0',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      legacy720p,
    ])
    await ensureRemakeInputVideo480p(legacy720p)
    const convertedProbe = await probeSourceVideo(legacy720p)
    assert.equal(convertedProbe.width, 480)
    assert.equal(convertedProbe.height, 854)
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
  }
})

test('Remake concurrent video submission strictly caps concurrency under 5 (1..4) and Remake pages define bounded scroll containers', async () => {
  const fsp = await import('node:fs/promises')
  const path = await import('node:path')
  const { fileURLToPath } = await import('node:url')
  const { runWithRemakeConcurrency } = await import('../src/services/remake/runner.js')

  // 1) 硬上限严格 < 5（最高 4）
  assert.equal(REMAKE_MAX_CONCURRENCY, 4)
  assert.ok(REMAKE_MAX_CONCURRENCY < 5)
  assert.equal(clampRemakeConcurrency(undefined), 4)
  assert.equal(clampRemakeConcurrency(0), 4)
  assert.equal(clampRemakeConcurrency(-2), 4)
  assert.equal(clampRemakeConcurrency(1), 1)
  assert.equal(clampRemakeConcurrency(2), 2)
  assert.equal(clampRemakeConcurrency(3), 3)
  assert.equal(clampRemakeConcurrency(4), 4)
  assert.equal(clampRemakeConcurrency(5), 4)
  assert.equal(clampRemakeConcurrency(8), 4)
  assert.equal(clampRemakeConcurrency(20), 4)
  assert.equal(parseRemakeSettings(JSON.stringify({ concurrency: 5 })).concurrency, 4)
  assert.equal(parseRemakeSettings(JSON.stringify({ concurrency: 8 })).concurrency, 4)
  assert.equal(parseRemakeSettings(JSON.stringify({ concurrency: 2 })).concurrency, 2)

  // 2) 并发池实跑：传入 10 个分段且请求并发 8 时，实际峰值并发严格 === 4（< 5），且输出按原索引保序
  let active = 0
  let peakActive = 0
  const items = Array.from({ length: 10 }, (_, i) => i + 1)
  const out = await runWithRemakeConcurrency(items, 8, async (segNo, idx) => {
    active += 1
    if (active > peakActive) peakActive = active
    assert.ok(active < 5, `active concurrency must stay < 5, got ${active}`)
    await new Promise(r => setTimeout(r, 15 + ((idx % 3) * 5)))
    active -= 1
    return `seg-${segNo}`
  })
  assert.equal(peakActive, 4)
  assert.ok(peakActive < 5)
  assert.deepEqual(out, items.map(n => `seg-${n}`))

  // 3) 复刻工作室大厅与工作台滚动容器契约（防止被 default.vue 的 .content { overflow: hidden } 裁切无法滚动）
  const here = path.dirname(fileURLToPath(import.meta.url))
  const hubVue = await fsp.readFile(path.resolve(here, '../../frontend/app/pages/remake/index.vue'), 'utf8')
  const studioVue = await fsp.readFile(path.resolve(here, '../../frontend/app/views/remake/studio.vue'), 'utf8')
  assert.match(hubVue, /\.remake-hub-page\s*\{[\s\S]*?height:\s*100%;[\s\S]*?min-height:\s*0;[\s\S]*?overflow-y:\s*auto;/)
  assert.match(studioVue, /\.remake-studio\s*\{[\s\S]*?height:\s*100%;[\s\S]*?min-height:\s*0;[\s\S]*?overflow:\s*hidden;/)
  assert.match(studioVue, /\.studio-body\s*\{[^}]*min-height:\s*0;[^}]*overflow:\s*hidden;/)
  assert.match(studioVue, /\.studio-main\s*\{[\s\S]*?min-height:\s*0;[\s\S]*?overflow-y:\s*auto;/)

  // 4) 复刻工作室默认配置：happywan + edit 视频编辑模式 + 480p + native_all 全程原生语音+BGM，且禁用自动重抽
  assert.equal(DEFAULT_REMAKE_VIDEO_MODEL, 'happywan')
  assert.equal(normalizeRemakeVideoModel(undefined), 'happywan')
  assert.equal(normalizeRemakeVideoModel(''), 'happywan')
  assert.equal(DEFAULT_REMAKE_AUDIO_STRATEGY, 'native_all')
  assert.equal(DEFAULT_REMAKE_SETTINGS.referenceMode, 'edit')
  assert.equal(DEFAULT_REMAKE_SETTINGS.resolution, '480p')
  assert.equal(DEFAULT_REMAKE_SETTINGS.concurrency, 4)
  assert.equal(DEFAULT_REMAKE_SETTINGS.maxQaAttempts, 1)
  assert.equal(deriveRemakeSegmentAudioMode('native_all', [], false), 'native_spoken')
  assert.equal(deriveRemakeSegmentAudioMode('native_all', [], true), 'native_spoken')
  assert.equal(deriveRemakeSegmentAudioMode('external_dub_all', [], false), 'external_dub_os')

  // 5) pds CLI & 前端创建表单同步默认 happywan / edit / 480p / native_all 与 --concurrency (<5)
  const pdsSrc = await fsp.readFile(path.resolve(here, '../src/cli/pds.ts'), 'utf8')
  assert.match(pdsSrc, /video_model:\s*flagStr\(flags,\s*'video-model'\)\s*\|\|\s*'happywan'/)
  assert.match(pdsSrc, /audio_strategy:\s*flagStr\(flags,\s*'audio-strategy'\)\s*\|\|\s*'native_all'/)
  assert.match(pdsSrc, /flagNum\(flags,\s*'concurrency'\)/)
  assert.match(hubVue, /video_model:\s*'happywan'/)
  assert.match(hubVue, /reference_mode:\s*'edit'/)
  assert.match(hubVue, /resolution:\s*'480p'/)
  assert.match(hubVue, /audio_strategy:\s*'native_all'/)

  // 6) native_all（原生对嘴+原片BGM，暂不用外部音轨）保护：audio-qa 与 exporter 不得切回 external_dub
  const audioQaSrc = await fsp.readFile(path.resolve(here, '../src/services/remake/audio-qa.ts'), 'utf8')
  const exporterSrc = await fsp.readFile(path.resolve(here, '../src/services/remake/exporter.ts'), 'utf8')
  assert.match(audioQaSrc, /const keepNativeOnly = project\?\.audioStrategy === 'native_all'/)
  assert.match(exporterSrc, /project\.audioStrategy === 'native_all'\s*\?\s*'native'/)
})
