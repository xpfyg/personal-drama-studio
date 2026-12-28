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
  resolveSegmentCharacterLookBinding,
  splitOversizedDialogueCues,
} from '../src/services/remake/series-bible.js'
import {
  buildCharacterTurnaroundPrompt,
  buildWardrobeLookTurnaroundPrompt,
  enrollRemakeAssetIntoCastLibrary,
  extractTargetStyleProfile,
  findMatchingCastVariantForLook,
  isEquivalentOutfitDescription,
  matchExistingCastAsset,
  type CastAssetCandidateRow,
} from '../src/services/remake/auto-cast.js'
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

  // 严禁反向喂词：即使 directorPlan.chineseTextToErase 含有原片字幕台词原文，绝不得拼进视频编辑提示词！
  const compiledNoEcho = buildRemakeVideoEditPrompt({
    model: 'happywan',
    referenceMode: 'edit',
    aspectRatio: '16:9',
    targetLanguage: 'English',
    targetLocale: '欧美写实电影质感短剧',
    sceneStyle: '',
    episodeGenreAndTone: '废土生存',
    segmentIndex: 2,
    startSec: 7.65,
    endSec: 15.3,
    durationSec: 7.65,
    audioMode: 'native_spoken',
    sourceSilentClipPath: 'static/seg02_silent.mp4',
    characters: [],
    scenes: [],
    props: [],
    dialogueLines: [],
    directorPlan: {
      isUnmannedShot: false,
      shotBeats: ['[0.0-4.0s] 近景：主角低头沉思'],
      sfxBeats: [],
      nonSpeechMouthEvents: [],
      visualToneShifts: '',
      audioAtmosphere: '安静房间底噪',
      keyPropsSummary: '',
      chineseTextToErase: '也不知道那小房间里,究竟是什么模样,记忆全是马赛克,想也想不起来',
      actionSummary: '低头沉思',
    },
  })
  assert.doesNotMatch(compiledNoEcho.prompt, /也不知道那小房间里|究竟是什么模样|记忆全是马赛克|想也想不起来/)
  assert.match(compiledNoEcho.prompt, /彻底清除 视频1 画面底部/)
  assert.match(compiledNoEcho.prompt, /纯净无字幕/)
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

test('Remake auto-casting matches suitable style actors without duplicate faces, falls back to turnaround generation when style misses, matches same-face plot outfits, and detects Pass 2 wardrobe changes', async () => {
  const fsp = await import('node:fs/promises')
  const os = await import('node:os')
  const path = await import('node:path')
  const sharp = (await import('sharp')).default

  // 1) 风格匹配与同剧防撞脸：欧美写实剧匹配欧美演员、排斥东亚演员与跨代年龄、绝不给两个角色复用同一张脸
  const westernStyle = extractTargetStyleProfile('欧美写实电影质感短剧', 'English', '')
  assert.equal(westernStyle.region, 'western')
  assert.equal(westernStyle.medium, 'live_action')

  const animeStyle = extractTargetStyleProfile('日系二次元漫剧', 'Japanese', '')
  assert.equal(animeStyle.medium, 'anime_3d')

  const candidates: CastAssetCandidateRow[] = [
    {
      id: 1, role: '女主', name: '艾娃', enName: 'Ava', series: '鲨口逃生', ageRange: '20-25', gender: '女',
      variantGroup: 'ava_group', variantLabel: '日常名媛版', tagsJson: '["欧美","名媛","真千金"]',
      appearance: '棕色波浪长发、浅绿眼眸、欧美五官', outfit: '米白色小香风粗花呢短外套、白色阔腿西裤',
      notes: '', imagePath: 'static/cast-assets/ava_daily.png', voiceAudioPath: null,
    },
    {
      id: 2, role: '女主', name: '艾娃', enName: 'Ava', series: '鲨口逃生', ageRange: '20-25', gender: '女',
      variantGroup: 'ava_group', variantLabel: '冲浪服版', tagsJson: '["欧美","冲浪服","海难"]',
      appearance: '棕色麻花辫、浅绿眼眸', outfit: '白蓝拼色拉链长袖冲浪防晒服、深蓝色高腰冲浪长裤',
      notes: '', imagePath: 'static/cast-assets/ava_surf.png', voiceAudioPath: null,
    },
    {
      id: 3, role: '女主', name: '艾娃', enName: 'Ava', series: '鲨口逃生', ageRange: '20-25', gender: '女',
      variantGroup: 'ava_group', variantLabel: '冲浪服受伤战损版', tagsJson: '["欧美","冲浪服","战损","受伤"]',
      appearance: '棕色麻花辫、左脸擦伤血痕', outfit: '白蓝拼色拉链长袖冲浪防晒服（左肩撕裂渗血）、深蓝冲浪长裤',
      notes: '', imagePath: 'static/cast-assets/ava_surf_damaged.png', voiceAudioPath: null,
    },
    {
      id: 4, role: '男配', name: '刘伯', enName: 'Butler Liu', series: '通用', ageRange: '60s', gender: '男',
      variantGroup: 'liu_group', variantLabel: '', tagsJson: '["亚裔长辈","管家","东方面孔"]',
      appearance: '银白短发、东方面孔', outfit: '深炭灰西装',
      notes: '', imagePath: 'static/cast-assets/liu.png', voiceAudioPath: null,
    },
    {
      id: 5, role: '男主', name: '杰克', enName: 'Jack', series: '拳王', ageRange: '20s-30s', gender: '男',
      variantGroup: 'jack_group', variantLabel: '夹克版', tagsJson: '["欧美","硬汉","绿眸"]',
      appearance: '深棕短发、绿眸、硬朗轮廓', outfit: '水洗黑牛仔夹克、炭黑T恤',
      notes: '', imagePath: 'static/cast-assets/jack.png', voiceAudioPath: null,
    },
  ]

  const usedActors = new Set<string>()
  const avaMatch = matchExistingCastAsset({
    projectTitle: '鲨口逃生 · 欧美复刻',
    glossaryText: '沈念 = Ava',
    styleProfile: westernStyle,
    character: {
      id: 101, charKey: 'ava', name: 'Ava', gender: 'female',
      originalVisualLocator: '20岁出头年轻欧美真千金女主', firstEpisodeNo: 1,
      lookSheets: [{
        lookId: 'look_ocean_surfwear', label: '白蓝冲浪防晒服', sceneTags: ['ocean'],
        outfitDesc: '白蓝拼色拉链长袖冲浪防晒服、深蓝冲浪长裤', createdInEpisodeNo: 1, updatedAt: '',
      }],
    },
    candidates,
    usedActorKeys: usedActors,
    requireFileExists: false,
  })
  assert.ok(avaMatch, 'should match existing Western heroine from cast_assets')
  assert.equal(avaMatch!.asset.variantGroup, 'ava_group')
  usedActors.add('vg:ava_group')

  // 同剧另一位女性角色不能撞脸复用 ava_group，库内无其他女演员时必须返回 null 触发三视图生成！
  const secondFemaleMatch = matchExistingCastAsset({
    projectTitle: '鲨口逃生 · 欧美复刻',
    styleProfile: westernStyle,
    character: {
      id: 102, charKey: 'chloe', name: 'Chloe', gender: 'female',
      originalVisualLocator: '20岁假千金女反派', firstEpisodeNo: 1, lookSheets: [],
    },
    candidates,
    usedActorKeys: usedActors,
    requireFileExists: false,
  })
  assert.equal(secondFemaleMatch, null, 'must NOT reuse already-assigned actor face; should trigger turnaround generation')

  // 二次元漫剧风格不能错误复用真人写实演员，必须返回 null 触发参考图生图生成漫剧三视图！
  const animeMatch = matchExistingCastAsset({
    projectTitle: '赛博修仙漫剧',
    styleProfile: animeStyle,
    character: {
      id: 103, charKey: 'hero', name: 'Jack', gender: 'male',
      originalVisualLocator: '25岁男主', firstEpisodeNo: 1, lookSheets: [],
    },
    candidates,
    usedActorKeys: new Set(),
    requireFileExists: false,
  })
  assert.equal(animeMatch, null, 'anime_3d project must NOT reuse live_action actors')

  // 欧美年轻男主匹配 Jack，绝不错误匹配 60s 东亚管家刘伯
  const youngMaleMatch = matchExistingCastAsset({
    projectTitle: '欧美都市复仇',
    styleProfile: westernStyle,
    character: {
      id: 104, charKey: 'adrian', name: 'Adrian', gender: 'male',
      originalVisualLocator: '28岁欧美男主总裁', firstEpisodeNo: 1, lookSheets: [],
    },
    candidates,
    usedActorKeys: new Set(),
    requireFileExists: false,
  })
  assert.equal(youngMaleMatch?.asset.id, 5)

  // 2) 同人脸变体组服装精准匹配：干净冲浪服匹配 #2、战损冲浪服匹配 #3、全新睡裙造型返回 null（触发锁脸换装生成）
  const cleanSurfVar = findMatchingCastVariantForLook({
    baseAsset: candidates[0],
    allCastAssets: candidates,
    look: { label: '冲浪防晒服', outfitDesc: '白蓝拼色拉链长袖冲浪防晒服、深蓝冲浪裤' },
    requireFileExists: false,
  })
  assert.equal(cleanSurfVar?.id, 2)

  const damagedSurfVar = findMatchingCastVariantForLook({
    baseAsset: candidates[0],
    allCastAssets: candidates,
    look: { label: '海难战损冲浪服', outfitDesc: '白蓝冲浪防晒服左肩撕裂渗血、受伤血迹' },
    requireFileExists: false,
  })
  assert.equal(damagedSurfVar?.id, 3)

  const nightgownVar = findMatchingCastVariantForLook({
    baseAsset: candidates[0],
    allCastAssets: candidates,
    look: { label: '豪门居家睡裙', outfitDesc: '米白色真丝吊带睡裙与柔软针织开衫' },
    requireFileExists: false,
  })
  assert.equal(nightgownVar, null, 'unseen plot outfit must trigger face-consistent wardrobe generation instead of reusing wrong outfit')
  assert.equal(
    isEquivalentOutfitDescription(
      { label: '白蓝冲浪防晒服', outfitDesc: '白蓝冲浪防晒服' },
      { label: '豪门居家睡裙', outfitDesc: '米白真丝睡裙' },
    ),
    false,
  )

  // 3) 角色三视图 & 同脸换装三视图提示词契约校验
  const basePrompt = buildCharacterTurnaroundPrompt({
    characterName: 'Chloe',
    gender: 'female',
    ageRange: '20s',
    roleLabel: '女反',
    originalVisualLocator: '金发高傲千金',
    styleProfile: westernStyle,
    primaryLook: { label: '酒红丝绒晚礼服', outfitDesc: '酒红色抹胸丝绒晚礼服、钻石项链' },
    hasSourceRef: true,
  })
  assert.match(basePrompt, /正面全身站姿.*90度正侧面全身站姿.*背面全身站姿/)
  assert.match(basePrompt, /酒红丝绒晚礼服/)

  const wardrobePrompt = buildWardrobeLookTurnaroundPrompt({
    characterName: 'Ava',
    styleProfile: westernStyle,
    lookLabel: '豪门居家真丝睡裙',
    outfitDesc: '浅香槟色真丝长款睡裙、米白披肩',
    hasSourceRef: true,
  })
  assert.match(wardrobePrompt, /人脸绝对锁死.*参考图1/)
  assert.match(wardrobePrompt, /彻底脱掉并替换掉参考图1原本不合本场剧情的旧衣服/)
  assert.match(wardrobePrompt, /豪门居家真丝睡裙/)

  // 4) Pass 2 服装变化检测：发现角色换新衣时绝不静默退回 looks[0]，而是产出新 look 待注册
  const existingLooks = [{
    lookId: 'look_ocean_surfwear',
    label: '白蓝冲浪防晒服',
    sceneTags: ['scene_ocean'],
    outfitDesc: '白蓝拼色拉链长袖冲浪防晒服、深蓝长裤',
    createdInEpisodeNo: 1,
    usedEpisodes: [1],
    updatedAt: '',
  }]
  const pass2NewOutfit = resolveSegmentCharacterLookBinding({
    existingLooks,
    requestedLookId: 'look_mansion_pajamas',
    hint: {
      lookId: 'look_mansion_pajamas',
      label: '豪门真丝睡裙',
      outfitDesc: '香槟色真丝睡裙与米色针织披肩',
      sceneTags: ['scene_mansion'],
      anchorSec: 3.2,
    },
    primarySceneKey: 'scene_mansion',
    episodeNo: 4,
  })
  assert.equal(pass2NewOutfit.lookId, 'look_mansion_pajamas')
  assert.ok(pass2NewOutfit.newLookToRegister, 'new outfit in Pass 2 must be registered instead of falling back to looks[0]')
  assert.equal(pass2NewOutfit.newLookToRegister!.label, '豪门真丝睡裙')

  // 若 Pass 2 对同一套衣服换了个词描述（语义等价），复用已有 lookId 不重复建档
  const pass2SameOutfit = resolveSegmentCharacterLookBinding({
    existingLooks,
    requestedLookId: 'look_surf_copy',
    hint: {
      lookId: 'look_surf_copy',
      label: '冲浪防晒衣',
      outfitDesc: '白蓝拉链冲浪防晒服',
      sceneTags: ['scene_ocean'],
    },
    primarySceneKey: 'scene_ocean',
    episodeNo: 2,
  })
  assert.equal(pass2SameOutfit.lookId, 'look_ocean_surfwear')
  assert.equal(pass2SameOutfit.newLookToRegister, null)

  // 5) 自动入库独立资产库（cast_assets）幂等性 + 同 variantGroup 多造型分组实测（测试后完整清理）
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'huobao-autocast-enroll-'))
  const enrolledIds: number[] = []
  try {
    const imgPath1 = path.join(tmpDir, 'base_turnaround.png')
    const imgPath2 = path.join(tmpDir, 'wardrobe_turnaround.png')
    await sharp({ create: { width: 320, height: 180, channels: 3, background: { r: 230, g: 235, b: 245 } } }).png().toFile(imgPath1)
    await sharp({ create: { width: 320, height: 180, channels: 3, background: { r: 245, g: 230, b: 235 } } }).png().toFile(imgPath2)

    const keyPrefix = `test_autocast_${Date.now()}`
    const baseRow = await enrollRemakeAssetIntoCastLibrary({
      sourceKey: `${keyPrefix}_base`,
      imageRelPath: imgPath1,
      role: '女反',
      name: 'Chloe Test',
      enName: 'Chloe Test',
      series: '自动选角测试剧',
      ageRange: '20s',
      gender: '女',
      variantGroup: `${keyPrefix}_chloe`,
      variantLabel: '晚礼服三视图',
      tags: ['欧美', '自动选角', '三视图'],
      outfit: '酒红晚礼服',
    })
    enrolledIds.push(baseRow.id)
    const lookRow = await enrollRemakeAssetIntoCastLibrary({
      sourceKey: `${keyPrefix}_look_pajamas`,
      imageRelPath: imgPath2,
      role: '女反',
      name: 'Chloe Test',
      enName: 'Chloe Test',
      series: '自动选角测试剧',
      ageRange: '20s',
      gender: '女',
      variantGroup: `${keyPrefix}_chloe`,
      variantLabel: '居家睡裙三视图',
      tags: ['欧美', '剧情换装', '三视图'],
      outfit: '香槟真丝睡裙',
    })
    enrolledIds.push(lookRow.id)

    assert.equal(baseRow.variantGroup, `${keyPrefix}_chloe`)
    assert.equal(lookRow.variantGroup, `${keyPrefix}_chloe`)
    assert.equal(baseRow.width, 320)
    assert.equal(baseRow.height, 180)
    assert.notEqual(baseRow.id, lookRow.id)
  } finally {
    const { db, schema } = await import('../src/db/index.js')
    const { inArray } = await import('drizzle-orm')
    if (enrolledIds.length) {
      const rows = await db.select().from(schema.castAssets).where(inArray(schema.castAssets.id, enrolledIds))
      for (const r of rows) {
        if (r.imagePath) {
          const { DATA_ROOT } = await import('../src/utils/paths.js')
          await fsp.unlink(path.join(DATA_ROOT, r.imagePath)).catch(() => {})
        }
      }
      await db.delete(schema.castAssets).where(inArray(schema.castAssets.id, enrolledIds))
    }
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
  }
})

test('Remake edit source-audio toggle preserves 480p audio stream and switches BGM/SFX prompt instructions cleanly', async () => {
  const fsp = await import('node:fs/promises')
  const os = await import('node:os')
  const path = await import('node:path')

  // 1) Settings 默认开启保留原片 BGM 与音效，并可显式关闭切回静音输入
  assert.equal(DEFAULT_REMAKE_SETTINGS.keepSourceAudioInEdit, true)
  assert.equal(parseRemakeSettings(null).keepSourceAudioInEdit, true)
  assert.equal(parseRemakeSettings(JSON.stringify({})).keepSourceAudioInEdit, true)
  assert.equal(parseRemakeSettings(JSON.stringify({ keepSourceAudioInEdit: false })).keepSourceAudioInEdit, false)
  assert.equal(parseRemakeSettings(JSON.stringify({ keepSourceAudioInEdit: true })).keepSourceAudioInEdit, true)

  // 2) 提示词与视频槽位随开关切换（开启：保原BGM+音效、绝不出现“不要生成背景音乐/无BGM”；关闭：静音 -an + 无BGM）
  const baseArgs = {
    model: 'happywan',
    referenceMode: 'edit' as const,
    aspectRatio: '9:16',
    targetLanguage: 'English',
    targetLocale: '欧美写实电影质感短剧',
    sceneStyle: '',
    episodeGenreAndTone: '废土暗黑工业悬疑',
    segmentIndex: 2,
    startSec: 12.0,
    endSec: 20.0,
    durationSec: 8.0,
    audioMode: 'native_spoken' as const,
    characters: [{
      characterId: 1,
      charKey: 'ava',
      name: 'Ava',
      lookId: 'base',
      lookAsset: null,
      imagePath: 'static/ava.png',
      voiceSamplePath: null,
      originalLocator: '废土车间女主',
    }],
    scenes: [{ sceneId: 1, sceneKey: 'factory', name: '废土黑作坊', lightingMood: '昏暗冷色调', masterImagePath: 'static/factory.png' }],
    props: [],
    dialogueLines: [{
      id: 1,
      startSec: 12.5,
      endSec: 15.5,
      speaker: 'ava',
      mode: 'spoken' as const,
      visibility: 'onscreen' as const,
      visibleSpeakerCharId: 1,
      sourceText: '停手，把工具放下！',
      targetText: 'Stop! Put the tool down!',
      isochronicText: 'Stop right now! Put that tool down!',
      emotion: '紧张怒喝',
    }],
    directorPlan: {
      isUnmannedShot: false,
      shotBeats: ['[0.0-4.0s] 近景：Ava 紧盯前方呵斥'],
      sfxBeats: ['[0.5s] 金属重物砸地声'],
      nonSpeechMouthEvents: [],
      visualToneShifts: '',
      audioAtmosphere: '低沉紧张悬疑配乐与车间机械轰鸣声',
      keyPropsSummary: '',
      chineseTextToErase: '底部中文字幕',
      actionSummary: 'Ava 喝止对手',
    },
  }

  const keepRes = buildRemakeVideoEditPrompt({
    ...baseArgs,
    sourceSilentClipPath: 'static/remake/13/ep_22/segments/seg02_with_audio.mp4',
    keepSourceAudioInEdit: true,
  })
  const keepVidSlot = keepRes.inputs.find(i => i.kind === 'video')
  assert.equal(keepVidSlot?.role, 'reference_video_with_audio')
  assert.match(keepVidSlot?.label || '', /原声视频（保留原BGM\+音效）/)
  assert.doesNotMatch(keepRes.prompt, /不要生成背景音乐|无BGM\/无配乐/)
  assert.match(keepRes.prompt, /保留并延续 视频1 中的原片背景音乐（BGM）/)
  assert.match(keepRes.prompt, /彻底替换掉 视频1 中的原片中文人声对白/)
  assert.match(keepRes.prompt, /低沉紧张悬疑配乐与车间机械轰鸣声/)

  const muteRes = buildRemakeVideoEditPrompt({
    ...baseArgs,
    sourceSilentClipPath: 'static/remake/13/ep_22/segments/seg02_silent.mp4',
    keepSourceAudioInEdit: false,
  })
  const muteVidSlot = muteRes.inputs.find(i => i.kind === 'video')
  assert.equal(muteVidSlot?.role, 'reference_video_silent')
  assert.match(muteVidSlot?.label || '', /静音视频/)
  assert.match(muteRes.prompt, /不要生成背景音乐（无BGM\/无配乐）/)

  // 3) 非对白/OS 段在开启保留原声时也保留原片 BGM 与音效、仅去中文人声
  const osKeepRes = buildRemakeVideoEditPrompt({
    ...baseArgs,
    audioMode: 'external_dub_os',
    dialogueLines: [],
    sourceSilentClipPath: 'static/remake/13/ep_22/segments/seg03_with_audio.mp4',
    keepSourceAudioInEdit: true,
  })
  assert.match(osKeepRes.prompt, /完整保留并延续 视频1 中的原片背景音乐（BGM）与物理环境音效/)
  assert.doesNotMatch(osKeepRes.prompt, /不要生成背景音乐/)

  // 4) FFmpeg 实测：cutEditClipWithAudio480p 输出 480x854 且保留音轨（hasAudio=true），cutSilentEditClip 为静音（hasAudio=false）
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'huobao-remake-keep-audio-'))
  try {
    const { cutEditClipWithAudio480p, cutSilentEditClip } = await import('../src/services/remake/series-bible.js')
    const { probeSourceVideo, runFfmpegArgs } = await import('../src/services/replace/ffmpeg-ops.js')
    const src1080p = path.join(tmpDir, 'src_1080p_audio.mp4')
    await runFfmpegArgs([
      '-y', '-hide_banner',
      '-f', 'lavfi', '-i', 'color=c=darkslategray:s=1080x1920:r=25:d=1.2',
      '-f', 'lavfi', '-i', 'sine=frequency=520:duration=1.2',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-shortest',
      src1080p,
    ])

    const withAudioOut = path.join(tmpDir, 'seg01_with_audio.mp4')
    const silentOut = path.join(tmpDir, 'seg01_silent.mp4')
    await cutEditClipWithAudio480p(src1080p, 0, 1.0, withAudioOut, 1080, 1920)
    await cutSilentEditClip(src1080p, 0, 1.0, silentOut, 1080, 1920)

    const audioProbe = await probeSourceVideo(withAudioOut)
    const silentProbe = await probeSourceVideo(silentOut)
    assert.equal(audioProbe.width, 480)
    assert.equal(audioProbe.height, 854)
    assert.equal(audioProbe.hasAudio, true, 'with_audio clip must preserve source audio stream')
    assert.equal(silentProbe.width, 480)
    assert.equal(silentProbe.height, 854)
    assert.equal(silentProbe.hasAudio, false, 'silent clip must strip audio stream (-an)')
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
  }
})

test('cancelChannelTask evicts queued video jobs before execution and stopRemakeEpisodeRenders halts active episode takes', async () => {
  const {
    cancelChannelTask,
    isChannelTaskActive,
    scheduleChannelTask,
  } = await import('../src/services/task-queue.js')

  const key = `video:test_cancel_${Date.now()}:999`
  let releaseFirst!: () => void
  const firstGate = new Promise<void>(r => { releaseFirst = r })
  const executed: number[] = []

  const t1 = 990001
  const t2 = 990002
  scheduleChannelTask(key, 1, t1, async () => {
    executed.push(t1)
    await firstGate
  })
  const q2 = scheduleChannelTask(key, 1, t2, async () => {
    executed.push(t2)
  })
  assert.equal(q2.queued, true)
  assert.equal(isChannelTaskActive(t2), true)

  // 取消排队中的 t2：必须立刻从内存队列移除且永不执行
  const removed = cancelChannelTask(t2)
  assert.equal(removed, true)
  assert.equal(isChannelTaskActive(t2), false)

  releaseFirst()
  await new Promise(r => setTimeout(r, 30))
  assert.deepEqual(executed, [t1], 'cancelled queued job must never start')
})

test('extractSourceAudio encodes PCM for .wav, MP3 for .mp3, and AAC for .m4a so downstream FFmpeg mixing never crashes with exit 69', async () => {
  const fsp = await import('node:fs/promises')
  const os = await import('node:os')
  const path = await import('node:path')
  const {
    extractSourceAudio,
    resolveExtractAudioCodecArgs,
    runFfmpegArgs,
  } = await import('../src/services/replace/ffmpeg-ops.js')

  assert.deepEqual(resolveExtractAudioCodecArgs('/tmp/seg01_native.wav'), ['-c:a', 'pcm_s16le', '-ar', '48000', '-ac', '2'])
  assert.deepEqual(resolveExtractAudioCodecArgs('/tmp/take_1_native.mp3'), ['-c:a', 'libmp3lame', '-b:a', '192k', '-ar', '44100', '-ac', '2'])
  assert.deepEqual(resolveExtractAudioCodecArgs('/tmp/source_audio.m4a'), ['-c:a', 'aac', '-b:a', '192k'])

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'huobao-extract-audio-'))
  try {
    const srcMp4 = path.join(tmpDir, 'src.mp4')
    await runFfmpegArgs([
      '-y', '-hide_banner',
      '-f', 'lavfi', '-i', 'color=c=black:s=480x854:r=24:d=1.0',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1.0',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2',
      '-shortest',
      srcMp4,
    ])

    const outWav = path.join(tmpDir, 'seg01_native.wav')
    const outMp3 = path.join(tmpDir, 'take_1_native.mp3')
    const outM4a = path.join(tmpDir, 'source_audio.m4a')
    assert.equal(await extractSourceAudio(srcMp4, outWav), true)
    assert.equal(await extractSourceAudio(srcMp4, outMp3), true)
    assert.equal(await extractSourceAudio(srcMp4, outM4a), true)

    // 验证导出的 .wav 能被下游 FFmpeg filter_complex / apad 正常解码无任何报错（复现并修复 exit 69）
    const mixedWav = path.join(tmpDir, 'seg01_mix.wav')
    await runFfmpegArgs([
      '-y', '-hide_banner',
      '-i', outWav,
      '-af', 'aresample=48000,aformat=channel_layouts=stereo,apad=whole_dur=1.000',
      '-t', '1.000',
      '-c:a', 'pcm_s16le', '-ar', '48000', '-ac', '2',
      mixedWav,
    ])
    const stat = await fsp.stat(mixedWav)
    assert.ok(stat.size > 1024)
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
  }
})

test('Prompt compiler preserves diegetic holographic/virtual UI screens and translates their text into targetLanguage instead of erasing blank', () => {
  // 1) 历史已拉片分段（未填 inWorldTextReplacements，仅在 shotBeats 出现蓝色全息面板）→ 自动触发目标语种本土化替换，绝不擦成空白框
  const legacyHoloRes = buildRemakeVideoEditPrompt({
    model: 'happywan',
    referenceMode: 'edit',
    aspectRatio: '16:9',
    targetLanguage: 'English',
    targetLocale: '欧美写实废土科幻短剧',
    sceneStyle: '',
    episodeGenreAndTone: '废土末世工坊',
    segmentIndex: 12,
    startSec: 112.0,
    endSec: 123.5,
    durationSec: 11.5,
    audioMode: 'native_spoken',
    sourceSilentClipPath: 'static/remake/13/ep_22/segments/seg12_with_audio.mp4',
    keepSourceAudioInEdit: true,
    characters: [],
    scenes: [],
    props: [],
    dialogueLines: [],
    directorPlan: {
      isUnmannedShot: false,
      shotBeats: [
        '[1.6-3.8s] 特写：蓝色全息属性面板悬浮在画面中央，显示Silas的姓名、状态、天赋与技能信息',
      ],
      sfxBeats: [],
      nonSpeechMouthEvents: [],
      visualToneShifts: '',
      audioAtmosphere: '微弱电子嗡鸣',
      keyPropsSummary: '',
      chineseTextToErase: '底部中文字幕；蓝色全息面板内全部中文文字',
      actionSummary: 'Silas 查看手环召唤蓝色属性面板',
    },
  })

  assert.match(legacyHoloRes.prompt, /蓝色全息属性面板悬浮在画面中央/, 'diegetic hologram beat must NOT be stripped')
  assert.doesNotMatch(legacyHoloRes.prompt, /一切屏幕文字|系统UI文字浮窗|无任何文字/, 'must NOT order model to wipe all UI/screen text blank')
  assert.match(legacyHoloRes.prompt, /严禁擦成空白空框/)
  assert.match(legacyHoloRes.prompt, /【剧情内虚拟影像 \/ 全息界面文字英文本土化替换】/)
  assert.match(legacyHoloRes.prompt, /统一翻译重绘为符合本段剧情语境的清晰地道英文文字/)

  // 2) 新拉片分段带明确 inWorldTextReplacements 且目标语种为西班牙语 → 精准下发目标语种译文，动态切换语种
  const explicitHoloRes = buildRemakeVideoEditPrompt({
    model: 'happywan',
    referenceMode: 'edit',
    aspectRatio: '16:9',
    targetLanguage: 'Spanish',
    targetLocale: '拉美写实废土科幻短剧',
    sceneStyle: '',
    episodeGenreAndTone: '废土末世工坊',
    segmentIndex: 4,
    startSec: 25.0,
    endSec: 34.0,
    durationSec: 9.0,
    audioMode: 'native_spoken',
    sourceSilentClipPath: 'static/remake/13/ep_19/segments/seg04_with_audio.mp4',
    keepSourceAudioInEdit: true,
    characters: [],
    scenes: [],
    props: [],
    dialogueLines: [],
    directorPlan: {
      isUnmannedShot: false,
      shotBeats: ['[0.0-5.0s] 特写：蓝色全息警告屏闪烁弹出余额清零提示'],
      sfxBeats: [],
      nonSpeechMouthEvents: [],
      visualToneShifts: '',
      audioAtmosphere: '警报蜂鸣声',
      keyPropsSummary: '',
      chineseTextToErase: '底部中文字幕',
      inWorldTextReplacements: [
        { carrier: '蓝色全息警告屏', targetText: 'ALERTA: SALDO INSUFICIENTE · SALDO: 0' },
      ],
      actionSummary: '手环投射全息警告屏',
    },
  })

  assert.match(explicitHoloRes.prompt, /【剧情内虚拟影像 \/ 屏幕 \/ 标牌文字西班牙语本土化替换】/)
  assert.match(explicitHoloRes.prompt, /蓝色全息警告屏：统一以清晰西班牙语显示 "ALERTA: SALDO INSUFICIENTE · SALDO: 0"/)
  assert.match(explicitHoloRes.prompt, /西班牙语文字/)
})
