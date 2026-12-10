import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { splitDialogueIntoShortClauses, formatAss } from '../src/services/subtitle.js'
import { recomputeTimelineMasterClock, DEFAULT_DUCKING_CONFIG } from '../src/services/timeline-types.js'
import { inferMoodFromSceneText, listBgmTracks, selectBestBgmTrack } from '../src/services/bgm-library.js'
import { buildAutoSfxClipsForTimeline, inferSfxMetaFromText } from '../src/services/sfx-library.js'
import { inferVoiceMetaFromText } from '../src/services/voice-library.js'
import { buildSmartEpisodeTimeline } from '../src/services/clip-qa-probe.js'
import { awaitRenderCompletion, renderEpisodeTimeline } from '../src/services/timeline-renderer.js'
import { DATA_ROOT } from '../src/utils/paths.js'
import { db, schema } from '../src/db/index.js'
import { eq } from 'drizzle-orm'

test('splitDialogueIntoShortClauses splits long dialogue into short portrait-safe clauses', () => {
  const clauses = splitDialogueIntoShortClauses('小丑就该待在马戏团的垃圾桶里，别挡着新港市的未来！', 14)
  assert.ok(clauses.length >= 2, `expected >=2 clauses, got ${JSON.stringify(clauses)}`)
  for (const c of clauses) {
    assert.ok(c.length <= 15, `clause too long: ${c}`)
  }
})

test('formatAss supports comic_cinema and drama_karaoke presets with portrait safe zone', () => {
  const cues = [{ index: 1, startSec: 1.0, endSec: 3.5, speaker: '亚瑟·林恩', text: '别怕，小诺亚' }]
  const comicAss = formatAss(cues, { width: 720, height: 1280, preset: 'comic_cinema' })
  assert.match(comicAss, /PlayResX: 720/)
  assert.match(comicAss, /PlayResY: 1280/)
  assert.match(comicAss, /\{\\fad\(60,50\)\}别怕，小诺亚/)

  const karaokeAss = formatAss(cues, { width: 720, height: 1280, preset: 'drama_karaoke' })
  assert.match(karaokeAss, /&H0038D9FF/)
  assert.match(karaokeAss, /\{\\kf\d+\}别/)
})

test('recomputeTimelineMasterClock reflows shot-relative subtitles when clip is trimmed and sped up', () => {
  const spec = recomputeTimelineMasterClock({
    version: 1,
    episodeId: 1,
    fps: 30,
    burnSubtitles: true,
    subtitlePreset: 'comic_cinema',
    ducking: { ...DEFAULT_DUCKING_CONFIG },
    rawDurationSec: 0,
    totalDurationSec: 0,
    videoClips: [
      {
        id: 'c1',
        storyboardId: 101,
        storyboardNumber: 1,
        videoUrl: 'static/videos/a.mp4',
        sourceDurationSec: 12,
        inSec: 1,
        outSec: 9,
        speed: 1.0,
        volume: 1.0,
        transitionIn: 'cut',
        transitionSec: 0,
        timelineStartSec: 0,
        timelineEndSec: 0,
      },
      {
        id: 'c2',
        storyboardId: 102,
        storyboardNumber: 2,
        videoUrl: 'static/videos/b.mp4',
        sourceDurationSec: 10,
        inSec: 2,
        outSec: 10,
        speed: 2.0,
        volume: 1.0,
        transitionIn: 'fade_black',
        transitionSec: 0.25,
        timelineStartSec: 0,
        timelineEndSec: 0,
      },
    ],
    subtitles: [
      {
        id: 's1',
        storyboardId: 102,
        text: '测试台词',
        clipSourceStartSec: 4,
        clipSourceEndSec: 6,
        startSec: 0,
        endSec: 0,
      },
    ],
    bgmClips: [],
  })

  assert.equal(spec.rawDurationSec, 22)
  assert.equal(spec.totalDurationSec, 12) // 8s + (8s / 2.0) = 12s
  assert.equal(spec.subtitles.length, 1)
  // clip 2 starts at 8.0s; source 4s -> (4-2)/2 = +1s => 9.0s; source 6s -> +2s => 10.0s
  assert.equal(spec.subtitles[0].startSec, 9)
  assert.equal(spec.subtitles[0].endSec, 10)
})

test('recomputeTimelineMasterClock handles split sub-clips of the same storyboard without double-counting raw duration', () => {
  const spec = recomputeTimelineMasterClock({
    version: 1,
    episodeId: 1,
    fps: 30,
    burnSubtitles: true,
    subtitlePreset: 'comic_cinema',
    ducking: { ...DEFAULT_DUCKING_CONFIG },
    rawDurationSec: 0,
    totalDurationSec: 0,
    videoClips: [
      {
        id: 'c1-a',
        storyboardId: 201,
        storyboardNumber: 1,
        videoUrl: 'static/videos/split.mp4',
        sourceDurationSec: 10,
        inSec: 0,
        outSec: 4,
        speed: 1,
        volume: 1,
        transitionIn: 'cut',
        transitionSec: 0,
        timelineStartSec: 0,
        timelineEndSec: 0,
      },
      {
        id: 'c1-b',
        storyboardId: 201,
        storyboardNumber: 1,
        videoUrl: 'static/videos/split.mp4',
        sourceDurationSec: 10,
        inSec: 6,
        outSec: 10,
        speed: 1,
        volume: 1,
        transitionIn: 'cut',
        transitionSec: 0,
        timelineStartSec: 0,
        timelineEndSec: 0,
      },
    ],
    subtitles: [
      { id: 's-keep-1', storyboardId: 201, text: '前半句', clipSourceStartSec: 1, clipSourceEndSec: 3, startSec: 0, endSec: 0 },
      { id: 's-drop', storyboardId: 201, text: '废帧区', clipSourceStartSec: 4.5, clipSourceEndSec: 5.5, startSec: 0, endSec: 0 },
      { id: 's-keep-2', storyboardId: 201, text: '后半句', clipSourceStartSec: 7, clipSourceEndSec: 9, startSec: 0, endSec: 0 },
    ],
    bgmClips: [],
  })

  assert.equal(spec.rawDurationSec, 10)
  assert.equal(spec.totalDurationSec, 8)
  assert.equal(spec.subtitles.length, 2)
  assert.equal(spec.subtitles[0].text, '前半句')
  assert.equal(spec.subtitles[0].startSec, 1)
  assert.equal(spec.subtitles[1].text, '后半句')
  assert.equal(spec.subtitles[1].startSec, 5)
  assert.equal(spec.subtitles[1].endSec, 7)
})

test('listBgmTracks purges legacy synthetic builtin tracks cleanly', async () => {
  const tracks = await listBgmTracks()
  const builtin = tracks.filter(t => t.source === 'builtin')
  assert.equal(builtin.length, 0, 'legacy synthetic builtin BGM tracks should be purged')
})

test('inferMoodFromSceneText classifies Chinese and English short-drama tropes accurately', () => {
  assert.equal(inferMoodFromSceneText('轻柔温暖的钢琴单音，重症病房病床边男孩微笑'), 'warm_healing')
  assert.equal(inferMoodFromSceneText('低频鼓点与紧绷弦乐，保安强制清场冲突升级'), 'conflict_tension')
  assert.equal(inferMoodFromSceneText('暴雨夜走廊，压抑低沉弦乐，不祥阴谋氛围'), 'dark_suspense')
  assert.equal(inferMoodFromSceneText('单音钢琴缓慢落下，破产欠债睡桥洞，委屈与不甘'), 'sad_destiny')
  assert.equal(inferMoodFromSceneText('奇葩亲戚偷听八卦吃瓜，荒诞滑稽乌龙'), 'quirky_irony')
  assert.equal(inferMoodFromSceneText('战神亮明身份逆袭打脸，史诗交响高燃爆发'), 'climax_epic')
})

test('selectBestBgmTrack distinguishes tracks by bgmPrompt instruments, deduplicates across blocks, and prefers user uploads on tie', () => {
  const mockLibrary = [
    {
      id: 1,
      title: '暗夜迷雾 · 压抑弦乐',
      mood: 'dark_suspense',
      tags: '悬疑,压抑,弦乐,大提琴,暴雨,不祥',
      bpm: 76,
      durationSec: 120,
      audioUrl: 'static/bgm/curated/a.mp3',
      source: 'curated',
    },
    {
      id: 2,
      title: '致命悬念 · 诡谲八音盒',
      mood: 'dark_suspense',
      tags: '黑化,觉醒,面具,小丑,诡异,八音盒,反转',
      bpm: 84,
      durationSec: 120,
      audioUrl: 'static/bgm/curated/b.mp3',
      source: 'curated',
    },
    {
      id: 3,
      title: '暗夜迷雾 · 压抑弦乐',
      mood: 'dark_suspense',
      tags: '悬疑,压抑,弦乐,大提琴,暴雨,不祥',
      bpm: 76,
      durationSec: 120,
      audioUrl: 'static/bgm/uploads/c.mp3',
      source: 'upload',
    },
  ]

  // 1. bgmPrompt 命中八音盒/面具黑化 → 命中 #2
  const eeriePick = selectBestBgmTrack(mockLibrary, {
    mood: 'dark_suspense',
    bgmPrompt: '诡谲八音盒与心理反转，面具黑化觉醒',
    sceneText: '地下室深夜',
  })
  assert.equal(eeriePick?.id, 2)

  // 2. 同标签同情绪下优先用户本地上传（如汽水音乐导入曲目 #3 优先于 #1）
  const uploadPick = selectBestBgmTrack(mockLibrary, {
    mood: 'dark_suspense',
    bgmPrompt: '低沉压抑弦乐大提琴，暴雨不祥氛围',
    sceneText: '暴雨医院门前',
  })
  assert.equal(uploadPick?.id, 3)

  // 3. 同集已用过 #3 后，下一段同情绪自动去重改选 #1
  const dedupPick = selectBestBgmTrack(mockLibrary, {
    mood: 'dark_suspense',
    bgmPrompt: '低沉压抑弦乐大提琴，暴雨不祥氛围',
    sceneText: '暴雨医院门前',
    usedTrackIds: new Set([3]),
  })
  assert.equal(dedupPick?.id, 1)
})

test('inferSfxMetaFromText auto-tags uploaded SFX and buildAutoSfxClipsForTimeline matches storyboard sound_effect accurately', () => {
  const slap = inferSfxMetaFromText('清脆耳光声_01.wav')
  assert.equal(slap.category, 'action_impact')
  assert.match(slap.tags, /耳光/)

  const phone = inferSfxMetaFromText('微信消息提示音.mp3')
  assert.equal(phone.category, 'digital_office')
  assert.match(phone.tags, /消息提示/)

  const mockSfx = [
    { id: 101, title: '全场掌声', category: 'human_crowd', tags: '掌声,密集掌声,鼓掌,applause', durationSec: 5.0, audioUrl: 'static/sfx/curated/a.mp3', source: 'curated' },
    { id: 102, title: '短信弹窗', category: 'digital_office', tags: '短信提示音,手机震动,消息提示', durationSec: 1.2, audioUrl: 'static/sfx/curated/b.mp3', source: 'curated' },
  ]
  const mockClips = [
    { id: 'c1', storyboardId: 1, storyboardNumber: 1, videoUrl: 'v1.mp4', sourceDurationSec: 8, inSec: 0, outSec: 8, speed: 1, volume: 1, transitionIn: 'cut' as const, transitionSec: 0, timelineStartSec: 0, timelineEndSec: 8 },
    { id: 'c2', storyboardId: 2, storyboardNumber: 2, videoUrl: 'v2.mp4', sourceDurationSec: 8, inSec: 0, outSec: 8, speed: 1, volume: 1, transitionIn: 'cut' as const, transitionSec: 0, timelineStartSec: 8, timelineEndSec: 16 },
    { id: 'c3', storyboardId: 3, storyboardNumber: 3, videoUrl: 'v3.mp4', sourceDurationSec: 8, inSec: 0, outSec: 8, speed: 1, volume: 1, transitionIn: 'cut' as const, transitionSec: 0, timelineStartSec: 16, timelineEndSec: 24 },
  ]
  const mockSbs = [
    { id: 1, soundEffect: '密集掌声、座椅翻动声', description: '全场鼓掌' },
    { id: 2, soundEffect: '安静室内空气感', description: '两人静静看着彼此' },
    { id: 3, soundEffect: '手机震动、短信提示音', description: '手机弹出新消息' },
  ]

  const autoSfx = buildAutoSfxClipsForTimeline(mockSbs, mockClips, mockSfx)
  assert.equal(autoSfx.length, 2, 'only shots with concrete SFX matches should receive auto SFX clips')
  assert.equal(autoSfx[0].sfxId, 101)
  assert.equal(autoSfx[1].sfxId, 102)
  assert.ok(autoSfx[1].timelineStartSec >= 16 && autoSfx[1].timelineEndSec <= 24)
})

test('inferVoiceMetaFromText classifies gender, language, and persona tags accurately', () => {
  const ceo = inferVoiceMetaFromText('霸道总裁男主_沉稳低音.mp3')
  assert.equal(ceo.gender, 'male')
  assert.equal(ceo.language, 'zh')
  assert.match(ceo.tags, /霸总/)

  const enLead = inferVoiceMetaFromText('Victoria Sterling cold noble female lead')
  assert.equal(enLead.gender, 'female')
  assert.equal(enLead.language, 'en')
})

test('end-to-end Episode 1 smart timeline probe + FFmpeg NLE render (if Episode 1 clips exist)', async () => {
  const [ep1] = await db.select().from(schema.episodes).where(eq(schema.episodes.id, 1))
  if (!ep1) return
  const { timeline, qaReport } = await buildSmartEpisodeTimeline(1, { enableCloudProbe: false })
  assert.ok(timeline.videoClips.length > 0)
  assert.ok(Array.isArray(timeline.bgmClips), 'expected bgmClips array')
  assert.ok(timeline.totalDurationSec < timeline.rawDurationSec, `expected smart cut (${timeline.totalDurationSec}s) < raw (${timeline.rawDurationSec}s)`)
  assert.equal(qaReport.length, timeline.videoClips.length)

  const mergeId = await renderEpisodeTimeline(1, ep1.dramaId, timeline)
  const done = await awaitRenderCompletion(mergeId, 180_000)
  assert.equal(done.status, 'completed')
  assert.ok(done.mergedUrl, 'mergedUrl missing')
  const absOut = path.join(DATA_ROOT, done.mergedUrl!)
  assert.ok(fs.existsSync(absOut) && fs.statSync(absOut).size > 100_000, 'rendered MP4 missing or too small')
})
