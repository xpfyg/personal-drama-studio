import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'huobao-ending-hook-'))
process.env.SQLITE_PATH = path.join(root, 'test.sqlite3')
process.env.HUOBAO_DATA_DIR = root
process.env.STORAGE_PATH = path.join(root, 'static')
process.env.WORKSPACE_PATH = path.join(root, 'workspace')
process.env.MYSQL_AUTO_IMPORT = 'false'
await fs.mkdir(path.join(root, 'static', 'videos'), { recursive: true })
await fs.cp(new URL('../workspace/', import.meta.url), process.env.WORKSPACE_PATH, { recursive: true })

const { db, schema } = await import('../src/db/index.ts')
const { ffmpeg } = await import('../src/utils/ffmpeg.ts')
const { buildSmartEpisodeTimeline } = await import('../src/services/clip-qa-probe.ts')

const ts = '2026-12-09T13:40:00.000Z'

// Create a 10s dynamic motion clip (changing hue so it is NOT a freeze frame)
// with a 1.5s tone burst at 0.5s-2.0s (simulating early dialogue followed by 8s visual reveal/hook)
async function makeTestClip(relPath: string, durationSec: number, withEarlyAudio: boolean) {
  const absPath = path.join(root, relPath)
  await new Promise<void>((resolve, reject) => {
    const cmd = ffmpeg()
      .input(`testsrc2=size=320x180:rate=15:duration=${durationSec}`)
      .inputFormat('lavfi')
    if (withEarlyAudio) {
      cmd
        .input(`sine=frequency=440:duration=1.5`)
        .inputFormat('lavfi')
        .complexFilter([`[1:a]adelay=500|500,apad=whole_dur=${durationSec}[aout]`])
        .outputOptions(['-map', '0:v', '-map', '[aout]', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest'])
    } else {
      cmd
        .input(`anullsrc=r=44100:cl=stereo`)
        .inputFormat('lavfi')
        .outputOptions(['-map', '0:v', '-map', '1:a', '-t', String(durationSec), '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac'])
    }
    cmd
      .on('end', () => resolve())
      .on('error', reject)
      .save(absPath)
  })
}

const middleRel = 'static/videos/middle_shot.mp4'
const hookDialogueRel = 'static/videos/ending_hook_dialogue.mp4'
const hookVisualRel = 'static/videos/ending_hook_visual.mp4'

await makeTestClip(middleRel, 10, true)
await makeTestClip(hookDialogueRel, 10, true)
await makeTestClip(hookVisualRel, 10, false)

const drama = db.insert(schema.dramas).values({
  title: '结尾钩子保护测试剧',
  style: 'realistic',
  aspectRatio: '9:16',
  language: 'zh',
  createdAt: ts,
  updatedAt: ts,
}).returning().get()

test('buildSmartEpisodeTimeline trims middle dialogue shot tail but preserves final dialogue hook shot tail', async () => {
  const ep = db.insert(schema.episodes).values({
    dramaId: drama.id,
    episodeNumber: 1,
    title: '第1集（对白钩子）',
    resolution: '720p',
    createdAt: ts,
    updatedAt: ts,
  }).returning().get()

  db.insert(schema.storyboards).values({
    episodeId: ep.id,
    storyboardNumber: 1,
    title: '中间过场对话',
    description: '沈渊冷声道：「你以为这就结束了吗？」',
    duration: 10,
    videoUrl: middleRel,
    createdAt: ts,
    updatedAt: ts,
  }).run()

  db.insert(schema.storyboards).values({
    episodeId: ep.id,
    storyboardNumber: 2,
    title: '压轴反转钩子',
    description: '林晚轻笑：「那枚戒指，其实一直在我手里。」随后镜头缓推至她摊开的掌心特写，暗红戒指在逆光中定格。',
    duration: 10,
    videoUrl: hookDialogueRel,
    createdAt: ts,
    updatedAt: ts,
  }).run()

  const { timeline } = await buildSmartEpisodeTimeline(ep.id, { enableCloudProbe: false })
  assert.equal(timeline.videoClips.length, 2)

  const [midClip, endClip] = timeline.videoClips
  assert.ok(midClip.outSec < midClip.sourceDurationSec - 2.0, `expected middle shot tail trimmed, got outSec=${midClip.outSec}/${midClip.sourceDurationSec}`)
  assert.equal(endClip.speed, 1.0)
  assert.equal(endClip.outSec, endClip.sourceDurationSec, `expected ending hook shot outSec preserved (${endClip.outSec} vs ${endClip.sourceDurationSec})`)
})

test('buildSmartEpisodeTimeline preserves final non-dialogue cliffhanger shot without compression or speedup', async () => {
  const ep = db.insert(schema.episodes).values({
    dramaId: drama.id,
    episodeNumber: 2,
    title: '第2集（无对白视觉钩子）',
    resolution: '720p',
    createdAt: ts,
    updatedAt: ts,
  }).returning().get()

  db.insert(schema.storyboards).values({
    episodeId: ep.id,
    storyboardNumber: 1,
    title: '空镜铺垫',
    description: '空镜：雨夜长廊缓缓前推。',
    duration: 10,
    videoUrl: hookVisualRel,
    createdAt: ts,
    updatedAt: ts,
  }).run()

  db.insert(schema.storyboards).values({
    episodeId: ep.id,
    storyboardNumber: 2,
    title: '压轴视觉钩子',
    description: '特写：黑影缓缓摘下面具，露出一张与主角一模一样的脸。',
    duration: 10,
    videoUrl: hookVisualRel,
    createdAt: ts,
    updatedAt: ts,
  }).run()

  const { timeline } = await buildSmartEpisodeTimeline(ep.id, { enableCloudProbe: false })
  assert.equal(timeline.videoClips.length, 2)

  const [midClip, endClip] = timeline.videoClips
  assert.ok(midClip.outSec < midClip.sourceDurationSec - 1.5, `expected middle non-dialogue shot compressed, got outSec=${midClip.outSec}`)
  assert.equal(endClip.speed, 1.0)
  assert.equal(endClip.outSec, endClip.sourceDurationSec, `expected ending visual hook shot outSec preserved (${endClip.outSec} vs ${endClip.sourceDurationSec})`)
})

test.after(async () => {
  db.$client.close()
  await fs.rm(root, { recursive: true, force: true })
})
