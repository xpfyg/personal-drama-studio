import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'huobao-adv-edit-'))
process.env.HUOBAO_DATA_DIR = tmpRoot
process.env.SQLITE_PATH = path.join(tmpRoot, 'test.sqlite3')

const { db, getInsertId, schema } = await import('../src/db/index.js')
const { recomputeTimelineMasterClock } = await import('../src/services/timeline-types.js')
const { formatAss } = await import('../src/services/subtitle.js')
const { awaitRenderCompletion, renderEpisodeTimeline } = await import('../src/services/timeline-renderer.js')
const { editorTools } = await import('../src/agents/tools/editor-tools.js')
const { buildAgentRequestContext } = await import('../src/agents/context.js')
const { now } = await import('../src/utils/response.js')

function makeTestVideo(absPath: string, color: string, freqHz: number, durSec = 4): void {
  fs.mkdirSync(path.dirname(absPath), { recursive: true })
  execFileSync('ffmpeg', [
    '-y',
    '-f', 'lavfi', '-i', `color=c=${color}:s=360x640:d=${durSec}:r=30`,
    '-f', 'lavfi', '-i', `sine=frequency=${freqHz}:duration=${durSec}:sample_rate=48000`,
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-ar', '48000', '-ac', '2',
    absPath,
  ], { stdio: 'ignore' })
}

test('formatAss lifts overlapping cues and narration tracks onto Narration style to prevent collisions', () => {
  const ass = formatAss([
    { index: 1, startSec: 0.2, endSec: 2.0, speaker: '林小舟', text: '我知道你是为我好' },
    { index: 2, startSec: 1.0, endSec: 2.6, speaker: '旁白', track: 'narration', text: '可命运早已改写' },
    { index: 3, startSec: 2.2, endSec: 3.5, speaker: '赵铭', text: '签完这份合同再说' },
    { index: 4, startSec: 2.5, endSec: 3.6, speaker: '许念', text: '别签！这是陷阱！' },
  ], { width: 720, height: 1280, preset: 'drama_karaoke' })

  assert.match(ass, /^Style: Default,/m)
  assert.match(ass, /^Style: Narration,/m)
  assert.match(ass, /Dialogue: 0,0:00:00\.20,0:00:02\.00,Default,林小舟,/)
  assert.match(ass, /Dialogue: 1,0:00:01\.00,0:00:02\.60,Narration,旁白,/)
  assert.match(ass, /Dialogue: 0,0:00:02\.20,0:00:03\.50,Default,赵铭,/)
  // Cue 4 overlaps Cue 3 -> automatically lifted to Layer 1 Narration style
  assert.match(ass, /Dialogue: 1,0:00:02\.50,0:00:03\.60,Narration,许念,/)
})

test('recomputeTimelineMasterClock preserves L-Cut/J-Cut subtitles and normalizes transitions & VFX', () => {
  const spec = recomputeTimelineMasterClock({
    version: 1,
    episodeId: 1,
    fps: 30,
    burnSubtitles: true,
    subtitlePreset: 'drama_karaoke',
    ducking: { enabled: true, threshold: 0.035, ratio: 6, attackMs: 60, releaseMs: 500 },
    rawDurationSec: 8,
    totalDurationSec: 8,
    videoClips: [
      {
        id: 'c1',
        storyboardId: 101,
        storyboardNumber: 1,
        videoUrl: 'static/videos/s1.mp4',
        sourceDurationSec: 4,
        inSec: 0,
        outSec: 2.2,
        speed: 1,
        volume: 1,
        audioTailOutSec: 1.2, // L-Cut keeps audio from 2.2..3.4 over Shot 2
        transitionIn: 'flash_white',
        transitionSec: 0.3,
        videoEffect: 'shake',
        effectIntensity: 0.8,
        timelineStartSec: 0,
        timelineEndSec: 2.2,
      },
      {
        id: 'c2',
        storyboardId: 102,
        storyboardNumber: 2,
        videoUrl: 'static/videos/s2.mp4',
        sourceDurationSec: 4,
        inSec: 0.8,
        outSec: 3.0,
        speed: 1,
        volume: 1,
        audioLeadInSec: 0.35, // J-Cut brings audio 0.35s early
        transitionIn: 'blur_in',
        transitionSec: 0.35,
        videoEffect: 'slow_push',
        effectIntensity: 1.0,
        timelineStartSec: 2.2,
        timelineEndSec: 4.4,
      },
    ],
    subtitles: [
      {
        id: 'sub-lcut',
        storyboardId: 101,
        speaker: '林小舟',
        text: '我话还没说完',
        clipSourceStartSec: 2.3,
        clipSourceEndSec: 3.3,
        startSec: 2.3,
        endSec: 3.3,
      },
    ],
    bgmClips: [],
    sfxClips: [],
  })

  assert.equal(spec.videoClips[0].transitionIn, 'flash_white')
  assert.equal(spec.videoClips[0].videoEffect, 'shake')
  assert.equal(spec.videoClips[0].audioTailOutSec, 1.2)
  assert.equal(spec.videoClips[1].audioLeadInSec, 0.35)
  assert.equal(spec.videoClips[1].transitionIn, 'blur_in')
  // L-Cut subtitle at 2.3..3.3 is preserved instead of dropped when video outSec=2.2!
  assert.equal(spec.subtitles.length, 1)
  assert.ok(spec.subtitles[0].startSec >= 2.2 && spec.subtitles[0].endSec <= 3.4)
})

test('editorTools exposes full probe signals, supports clip_sequence reorder/split, and renders J/L-Cut + VFX + transitions via FFmpeg', async () => {
  const ts = now()
  const dramaRes = await db.insert(schema.dramas).values({
    title: '剪辑增强验证剧',
    aspectRatio: '9:16',
    createdAt: ts,
    updatedAt: ts,
  })
  const dramaId = getInsertId(dramaRes)

  const epRes = await db.insert(schema.episodes).values({
    dramaId,
    episodeNumber: 1,
    title: '第1集',
    resolution: '720p',
    createdAt: ts,
    updatedAt: ts,
  })
  const episodeId = getInsertId(epRes)

  const v1Rel = 'static/videos/adv-s1.mp4'
  const v2Rel = 'static/videos/adv-s2.mp4'
  makeTestVideo(path.join(tmpRoot, v1Rel), 'navy', 440, 4)
  makeTestVideo(path.join(tmpRoot, v2Rel), 'darkred', 660, 4)

  const sb1Id = getInsertId(await db.insert(schema.storyboards).values({
    episodeId,
    storyboardNumber: 1,
    title: '对峙起手',
    location: '会议室',
    description: '林小舟冷声说：「你以为这就结束了？」',
    duration: 4,
    videoUrl: v1Rel,
    createdAt: ts,
    updatedAt: ts,
  }))
  const sb2Id = getInsertId(await db.insert(schema.storyboards).values({
    episodeId,
    storyboardNumber: 2,
    title: '反转反打',
    location: '会议室',
    description: '赵铭拍桌怒吼：「不可能！」',
    duration: 4,
    videoUrl: v2Rel,
    createdAt: ts,
    updatedAt: ts,
  }))

  const requestContext = buildAgentRequestContext({ dramaId, episodeId })

  // 1. analyze_episode_clips exposes granular probe signals
  const analyzed: any = await editorTools.analyzeEpisodeClips.execute({}, { requestContext } as any)
  assert.equal(analyzed.clips.length, 2)
  assert.ok(Array.isArray(analyzed.clips[0].vocal_bursts))
  assert.ok(Array.isArray(analyzed.clips[0].freeze_windows))
  assert.ok(Array.isArray(analyzed.clips[0].internal_scene_cuts))
  assert.ok('orphan_tail_cut_sec' in analyzed.clips[0])
  assert.ok(Array.isArray(analyzed.clips[0].available_takes))

  // 2. save_episode_timeline with clip_sequence (Cold Open from sb2 + sb1 with L-Cut + sb2 with J-Cut, transitions & VFX)
  const saved: any = await editorTools.saveEpisodeTimeline.execute({
    subtitle_preset: 'drama_karaoke',
    burn_subtitles: true,
    enable_ducking: true,
    clip_sequence: [
      {
        storyboard_id: sb2Id,
        in_sec: 0.5,
        out_sec: 1.6,
        speed: 1.0,
        transition_in: 'flash_white',
        transition_sec: 0.25,
        video_effect: 'shake',
        effect_intensity: 0.7,
        qa_note: 'Cold Open 高能前置',
      },
      {
        storyboard_id: sb1Id,
        in_sec: 0.2,
        out_sec: 2.2,
        speed: 1.0,
        audio_tail_out_sec: 0.8,
        transition_in: 'blur_in',
        transition_sec: 0.3,
        video_effect: 'vignette_dark',
      },
      {
        storyboard_id: sb2Id,
        in_sec: 1.6,
        out_sec: 3.4,
        speed: 1.0,
        audio_lead_in_sec: 0.3,
        transition_in: 'zoom_in',
        transition_sec: 0.25,
        video_effect: 'slow_push',
      },
    ],
  }, { requestContext } as any)
  assert.equal(saved.ok, true)
  assert.ok(saved.total_duration_sec > 4.5 && saved.total_duration_sec < 5.2)

  // 3. Real FFmpeg render succeeds and produces valid MP4
  const mergeId = await renderEpisodeTimeline(episodeId, dramaId)
  const done = await awaitRenderCompletion(mergeId, 60_000)
  assert.equal(done.status, 'completed')
  assert.ok(done.mergedUrl)
  const outAbs = path.join(tmpRoot, done.mergedUrl!)
  assert.ok(fs.existsSync(outAbs))
  assert.ok(fs.statSync(outAbs).size > 20_000)

  // 4. studio_director has full Studio parity tools aligned with ./pds CLI
  const { pdsDirectorTools } = await import('../src/agents/tools/pds-director-tools.js')
  for (const key of [
    'pds_get_timeline',
    'pds_edit_timeline',
    'pds_switch_take',
    'pds_manage_voices',
    'pds_manage_sfx',
    'pds_manage_bgm',
    'pds_manage_storyboard',
    'pds_qa_storyboards',
    'pds_manage_asset',
    'pds_manage_project',
    'pds_manage_studio',
  ] as const) {
    assert.ok((pdsDirectorTools as any)[key], `missing tool ${key}`)
  }

  // Seed 2 BGM tracks in temp DB and verify pds_edit_timeline can directly replace BGM with 2 segments + silence gap
  const bgm1Path = path.join(tmpRoot, 'static/bgm/curated/t1.mp3')
  const bgm2Path = path.join(tmpRoot, 'static/bgm/curated/t2.mp3')
  fs.mkdirSync(path.dirname(bgm1Path), { recursive: true })
  execFileSync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'sine=frequency=220:duration=10', '-b:a', '64k', bgm1Path], { stdio: 'ignore' })
  execFileSync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'sine=frequency=330:duration=10', '-b:a', '64k', bgm2Path], { stdio: 'ignore' })
  const bgm1Id = getInsertId(await db.insert(schema.bgmTracks).values({
    title: '铺垫低沉', mood: 'dark_suspense', tags: '悬疑', bpm: 80, durationSec: 10,
    audioUrl: 'static/bgm/curated/t1.mp3', source: 'curated', createdAt: ts, updatedAt: ts,
  }))
  const bgm2Id = getInsertId(await db.insert(schema.bgmTracks).values({
    title: '反转高燃', mood: 'climax_epic', tags: '高燃', bpm: 120, durationSec: 10,
    audioUrl: 'static/bgm/curated/t2.mp3', source: 'curated', createdAt: ts, updatedAt: ts,
  }))

  // Register minimal internal Hono timeline routes so pds_get_timeline / pds_edit_timeline / pds_render_final_cut run end-to-end
  const { Hono } = await import('hono')
  const timelineRoutes = (await import('../src/routes/timeline.js')).default
  const episodesRoutes = (await import('../src/routes/episodes.js')).default
  const { registerInternalAppFetch } = await import('../src/services/pds-client.js')
  const miniApp = new Hono()
  miniApp.route('/api/v1/timeline', timelineRoutes)
  miniApp.route('/api/v1/episodes', episodesRoutes)
  registerInternalAppFetch(miniApp.fetch)

  const edited: any = await pdsDirectorTools.pds_edit_timeline.execute({
    episode_id: episodeId,
    bgm_segments: [
      { bgm_id: bgm1Id, start_sec: 0, end_sec: 2.0, volume: 0.25, fade_in_sec: 0.4, fade_out_sec: 0.25 },
      // 0.6s silence drop gap before reveal!
      { bgm_id: bgm2Id, start_sec: 2.6, end_sec: 4.6, volume: 0.32, fade_in_sec: 0.15, fade_out_sec: 0.5 },
    ],
  }, { requestContext } as any)
  assert.equal(edited.ok, true)
  assert.equal(edited.bgm_clips.length, 2)
  assert.equal(edited.bgm_clips[0].end_sec, 2)
  assert.equal(edited.bgm_clips[1].start_sec, 2.6)

  // Verify pds_get_timeline reads back the exact 2 BGM clips from DB
  const fetched: any = await pdsDirectorTools.pds_get_timeline.execute({ episode_id: episodeId }, { requestContext } as any)
  assert.equal(fetched.bgm_clips.length, 2)
  assert.equal(fetched.video_clips.length, 3)

  // Verify pds_render_final_cut(rebuild_timeline=false) preserves the 2 edited BGM clips and 3 split video clips
  const rendered: any = await pdsDirectorTools.pds_render_final_cut.execute({
    episode_id: episodeId,
    rebuild_timeline: false,
  }, { requestContext } as any)
  assert.equal(rendered.status, 'completed')
  const afterRender: any = await pdsDirectorTools.pds_get_timeline.execute({ episode_id: episodeId }, { requestContext } as any)
  assert.equal(afterRender.bgm_clips.length, 2)
  assert.equal(afterRender.video_clips.length, 3)
})

test.after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true })
})
