import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { splitDialogueIntoShortClauses, formatAss } from '../src/services/subtitle.js'
import { recomputeTimelineMasterClock, DEFAULT_DUCKING_CONFIG } from '../src/services/timeline-types.js'
import { ensureBuiltinBgmLibrary, listBgmTracks, BUILTIN_BGM_SEEDS } from '../src/services/bgm-library.js'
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

test('ensureBuiltinBgmLibrary seeds all 6 mood tracks with valid MP3 files', async () => {
  await ensureBuiltinBgmLibrary()
  const tracks = await listBgmTracks()
  const builtin = tracks.filter(t => t.source === 'builtin')
  assert.ok(builtin.length >= BUILTIN_BGM_SEEDS.length)
  for (const seed of BUILTIN_BGM_SEEDS) {
    const row = builtin.find(b => b.mood === seed.mood)
    assert.ok(row, `missing builtin BGM for mood=${seed.mood}`)
    const abs = path.join(DATA_ROOT, row.audioUrl)
    assert.ok(fs.existsSync(abs) && fs.statSync(abs).size > 10_000, `missing/tiny BGM file: ${abs}`)
  }
})

test('end-to-end Episode 1 smart timeline probe + FFmpeg NLE render (if Episode 1 clips exist)', async () => {
  const [ep1] = await db.select().from(schema.episodes).where(eq(schema.episodes.id, 1))
  if (!ep1) return
  const { timeline, qaReport } = await buildSmartEpisodeTimeline(1, { enableCloudProbe: false })
  assert.ok(timeline.videoClips.length > 0)
  assert.ok(timeline.bgmClips.length > 0, 'expected multi-scene BGM clips')
  assert.ok(timeline.totalDurationSec < timeline.rawDurationSec, `expected smart cut (${timeline.totalDurationSec}s) < raw (${timeline.rawDurationSec}s)`)
  assert.equal(qaReport.length, timeline.videoClips.length)

  const mergeId = await renderEpisodeTimeline(1, ep1.dramaId, timeline)
  const done = await awaitRenderCompletion(mergeId, 180_000)
  assert.equal(done.status, 'completed')
  assert.ok(done.mergedUrl, 'mergedUrl missing')
  const absOut = path.join(DATA_ROOT, done.mergedUrl!)
  assert.ok(fs.existsSync(absOut) && fs.statSync(absOut).size > 100_000, 'rendered MP4 missing or too small')
})
