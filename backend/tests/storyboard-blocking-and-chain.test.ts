import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'huobao-blocking-chain-'))
process.env.SQLITE_PATH = path.join(root, 'test.sqlite3')
process.env.HUOBAO_DATA_DIR = root
process.env.STORAGE_PATH = path.join(root, 'static')
process.env.WORKSPACE_PATH = path.join(root, 'workspace')
process.env.MYSQL_AUTO_IMPORT = 'false'
await fs.mkdir(path.join(root, 'static', 'images'), { recursive: true })
await fs.mkdir(path.join(root, 'static', 'videos'), { recursive: true })
await fs.cp(new URL('../workspace/', import.meta.url), process.env.WORKSPACE_PATH, { recursive: true })

const { eq } = await import('drizzle-orm')
const { db, schema } = await import('../src/db/index.ts')
const { ffmpeg } = await import('../src/utils/ffmpeg.ts')
const { extractVideoTailFrame } = await import('../src/utils/video-poster.ts')
const {
  buildAnchoredStoryboardSheetPrompt,
  buildBlockingStoryboardPrompt,
  collectStoryboardAssetContext,
  detectComplexBlockingShot,
  injectPrevTailContinuityLine,
  syncNextShotPromptWithPrevTail,
} = await import('../src/services/storyboard-pipeline.ts')
const { assembleStoryboardVideoPayload } = await import('../src/services/video-chain.ts')

const ts = '2026-12-09T12:00:00.000Z'

// Create 1x1 PNG dummy images for reference tests
const tinyPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)
await fs.writeFile(path.join(root, 'static', 'images', 'scene_hall.png'), tinyPng)
await fs.writeFile(path.join(root, 'static', 'images', 'char_shen.png'), tinyPng)
await fs.writeFile(path.join(root, 'static', 'images', 'char_lin.png'), tinyPng)
await fs.writeFile(path.join(root, 'static', 'images', 'char_song.png'), tinyPng)
await fs.writeFile(path.join(root, 'static', 'images', 'blocking_s2.png'), tinyPng)
await fs.writeFile(path.join(root, 'static', 'images', 'sheet_s2.png'), tinyPng)

// Generate a real 1.5s test MP4 via FFmpeg to verify tail-frame extraction
const testMp4Rel = 'static/videos/shot1_test.mp4'
const testMp4Abs = path.join(root, testMp4Rel)
await new Promise<void>((resolve, reject) => {
  ffmpeg()
    .input('color=c=0x1e3a5f:s=320x180:d=1.5')
    .inputFormat('lavfi')
    .outputOptions(['-c:v libx264', '-pix_fmt yuv420p', '-r 15'])
    .on('end', () => resolve())
    .on('error', reject)
    .save(testMp4Abs)
})

const drama = db.insert(schema.dramas).values({
  title: '礼堂对峙测试剧',
  style: '3d',
  aspectRatio: '16:9',
  language: 'zh',
  createdAt: ts,
  updatedAt: ts,
}).returning().get()

const episode = db.insert(schema.episodes).values({
  dramaId: drama.id,
  episodeNumber: 1,
  title: '第1集',
  resolution: '720p',
  createdAt: ts,
  updatedAt: ts,
}).returning().get()

const scene = db.insert(schema.scenes).values({
  dramaId: drama.id,
  episodeId: episode.id,
  location: '学校礼堂',
  time: '夜晚',
  prompt: '挑高礼堂，后景中央设高台双人沙发，中景左右对称圆桌宾客，前景宽阔中央通道',
  lighting: '冷蓝顶光高对比，暖金吊灯点缀',
  imageUrl: 'static/images/scene_hall.png',
  createdAt: ts,
  updatedAt: ts,
}).returning().get()

const c1 = db.insert(schema.characters).values({
  dramaId: drama.id,
  name: '沈渊',
  appearance: '黑短发，冷峻眼神，修身黑西装',
  imageUrl: 'static/images/char_shen.png',
  createdAt: ts,
  updatedAt: ts,
}).returning().get()

const c2 = db.insert(schema.characters).values({
  dramaId: drama.id,
  name: '林晚',
  appearance: '长黑发，深色礼服裙',
  imageUrl: 'static/images/char_lin.png',
  createdAt: ts,
  updatedAt: ts,
}).returning().get()

const c3 = db.insert(schema.characters).values({
  dramaId: drama.id,
  name: '宋凯',
  appearance: '背头西装男，傲慢神情',
  imageUrl: 'static/images/char_song.png',
  createdAt: ts,
  updatedAt: ts,
}).returning().get()

const sb1 = db.insert(schema.storyboards).values({
  episodeId: episode.id,
  sceneId: scene.id,
  storyboardNumber: 1,
  title: '礼堂入场',
  description: '【镜头1】特写沈渊低头手捧礼物盒。【镜头2】全景礼堂中央通道，沈渊迈步向前走去。',
  atmosphere: '冷调暗黑高对比光影',
  duration: 6,
  videoUrl: testMp4Rel,
  createdAt: ts,
  updatedAt: ts,
}).returning().get()

const sb2 = db.insert(schema.storyboards).values({
  episodeId: episode.id,
  sceneId: scene.id,
  storyboardNumber: 2,
  title: '礼堂对峙',
  description: '【镜头1】过肩镜头：前景沈渊持礼物盒站中央通道，后景高台宋凯与林晚落座对视。【镜头2】平视中近景反打沈渊冷漠抬眼。【镜头3】中景林晚起身伸手接过礼物盒。',
  atmosphere: '压迫感冷钢青主光配暖金吊灯',
  duration: 9,
  composedImage: 'static/images/sheet_s2.png',
  blockingImage: 'static/images/blocking_s2.png',
  videoPrompt: '参考 @故事板 与 @站位骨架，场景 @学校礼堂，人物 @沈渊、@林晚、@宋凯。\n[0s-3.5s] 过肩镜头缓推，@沈渊 居前景偏左走向高台。\n[3.5s-9s] 反打平视中近景，@林晚 眼神复杂。',
  createdAt: ts,
  updatedAt: ts,
}).returning().get()

for (const ch of [c1, c2, c3]) {
  db.insert(schema.storyboardCharacters).values({ storyboardId: sb2.id, characterId: ch.id }).run()
}
db.insert(schema.storyboardCharacters).values({ storyboardId: sb1.id, characterId: c1.id }).run()

test('detectComplexBlockingShot distinguishes complex multi-character staging from simple single-character shot', () => {
  assert.equal(detectComplexBlockingShot({ characterCount: 1, propCount: 0, panelCount: 2, description: '特写微笑' }), false)
  assert.equal(detectComplexBlockingShot({ characterCount: 3, propCount: 0, panelCount: 3, description: '礼堂对峙' }), true)
  assert.equal(detectComplexBlockingShot({ characterCount: 2, propCount: 1, panelCount: 2, description: '两人过肩对峙递给黑卡' }), true)
})

test('extractVideoTailFrame extracts a valid _tail.jpg frame from a real MP4 video', async () => {
  const tailRel = await extractVideoTailFrame(testMp4Rel)
  assert.ok(tailRel, 'expected tail frame path')
  assert.equal(tailRel, 'static/videos/shot1_test_tail.jpg')
  const tailAbs = path.join(root, tailRel!)
  assert.equal(fsSync.existsSync(tailAbs), true)
  assert.ok(fsSync.statSync(tailAbs).size >= 1024)
})

test('buildBlockingStoryboardPrompt produces Fig 2 architectural Scene & Blocking Design prompt', async () => {
  const ctx = await collectStoryboardAssetContext(sb2.id)
  assert.equal(ctx.isComplexBlocking, true)
  const built = buildBlockingStoryboardPrompt(ctx)
  assert.equal(built.size, '1920x1080')
  assert.match(built.prompt, /场景与走位设计/)
  assert.match(built.prompt, /俯视\s*45°/)
  assert.match(built.prompt, /虚线/)
  assert.match(built.prompt, /机位1/)
  assert.match(built.prompt, /机位2/)
  assert.match(built.prompt, /右侧图例栏/)
  assert.match(built.prompt, /沈渊/)
  assert.deepEqual(built.referenceImages, ['static/images/scene_hall.png', 'static/videos/shot1_test_tail.jpg'])
})

test('buildAnchoredStoryboardSheetPrompt produces Fig 1 editorial multi-panel director storyboard with prev-tail + multi-refs and does not write back image_prompt', async () => {
  // Persist extracted tail frame on sb1 to verify prev-tail + multi-ref injection
  db.update(schema.storyboards)
    .set({ lastFrameImage: 'static/videos/shot1_test_tail.jpg' })
    .where(eq(schema.storyboards.id, sb1.id))
    .run()

  const ctx = await collectStoryboardAssetContext(sb2.id)
  assert.equal(ctx.episodeStartSec, 6)
  assert.equal(ctx.prevTailFrameUrl, 'static/videos/shot1_test_tail.jpg')

  const built = await buildAnchoredStoryboardSheetPrompt(ctx)
  assert.equal(built.usedPrevTail, true)
  assert.equal(built.referenceImages[0], 'static/videos/shot1_test_tail.jpg')
  assert.ok(built.referenceImages.includes('static/images/scene_hall.png'))
  assert.ok(built.referenceImages.includes('static/images/char_shen.png'))
  assert.ok(built.referenceImages.includes('static/images/char_lin.png'))
  assert.ok(built.referenceImages.includes('static/images/char_song.png'))
  assert.ok(built.referenceImages.includes('static/images/blocking_s2.png'))
  assert.match(built.prompt, /上一镜头结尾帧/)
  assert.match(built.prompt, /镜号 01/)
  assert.match(built.prompt, /景别/)
  assert.match(built.prompt, /00:00:06/)
  assert.match(built.prompt, /场记/)
  assert.match(built.prompt, /场景与走位设计/)

  // Must NOT auto-write default template into storyboards.image_prompt
  const refreshedSb2 = db.select().from(schema.storyboards).where(eq(schema.storyboards.id, sb2.id)).get()
  assert.equal(refreshedSb2?.imagePrompt ?? null, null)

  // Opting out of prev-tail removes it from referenceImages
  const builtNoPrev = await buildAnchoredStoryboardSheetPrompt(ctx, { includePrevTail: false })
  assert.equal(builtNoPrev.usedPrevTail, false)
  assert.equal(builtNoPrev.referenceImages.includes('static/videos/shot1_test_tail.jpg'), false)

  // Blocking prompt also receives prev-tail on same-scene cut when enabled
  const blockingWithPrev = buildBlockingStoryboardPrompt(ctx, null, { includePrevTail: true })
  assert.deepEqual(blockingWithPrev.referenceImages, ['static/images/scene_hall.png', 'static/videos/shot1_test_tail.jpg'])
  const blockingNoPrev = buildBlockingStoryboardPrompt(ctx, null, { includePrevTail: false })
  assert.deepEqual(blockingNoPrev.referenceImages, ['static/images/scene_hall.png'])
})

test('syncNextShotPromptWithPrevTail idempotently injects @上一镜尾帧 continuity and assembleStoryboardVideoPayload resolves @图片N slots', async () => {
  const sync1 = await syncNextShotPromptWithPrevTail(sb2.id, { useVision: false })
  assert.equal(sync1.updated, true)
  assert.equal(sync1.prev_storyboard_id, sb1.id)
  assert.equal(sync1.prev_tail_frame_url, 'static/videos/shot1_test_tail.jpg')
  assert.match(sync1.video_prompt, /^【前镜衔接】.*@上一镜尾帧/)

  // Running twice must remain idempotent (only one 【前镜衔接】 header)
  const sync2 = await syncNextShotPromptWithPrevTail(sb2.id, { useVision: false })
  assert.equal((sync2.video_prompt.match(/【前镜衔接】/g) || []).length, 1)

  const injected = injectPrevTailContinuityLine('【前镜衔接】旧行\n正文内容', '【前镜衔接】新行')
  assert.equal(injected, '【前镜衔接】新行\n正文内容')

  const payload = await assembleStoryboardVideoPayload(sb2.id, { chainPrevTail: true, includeStylePrefix: false })
  assert.equal(payload.prevTailFrameUrl, 'static/videos/shot1_test_tail.jpg')
  assert.equal(payload.referenceImageUrls[0], 'static/images/sheet_s2.png')
  assert.equal(payload.referenceImageUrls[1], 'static/images/blocking_s2.png')
  assert.equal(payload.referenceImageUrls[2], 'static/videos/shot1_test_tail.jpg')
  assert.match(payload.prompt, /@图片1（故事板）/)
  assert.match(payload.prompt, /@图片2（站位骨架）/)
  assert.match(payload.prompt, /@图片3（上一镜尾帧）/)
})

test.after(async () => {
  db.$client.close()
  await fs.rm(root, { recursive: true, force: true })
})
