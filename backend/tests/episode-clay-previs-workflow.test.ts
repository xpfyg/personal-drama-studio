import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { eq } from 'drizzle-orm'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'huobao-ep-clay-previs-'))
const tmpWorkspace = path.join(tmpRoot, 'workspace')
fs.cpSync(path.resolve(__dirname, '../workspace'), tmpWorkspace, { recursive: true })
process.env.SQLITE_PATH = path.join(tmpRoot, 'test.sqlite3')
process.env.WORKSPACE_PATH = tmpWorkspace
process.env.HUOBAO_DATA_DIR = tmpRoot
process.env.CLAY_RENDER_TIER = 'software'

const { db, getInsertId, schema } = await import('../src/db/index.js')
const { STORAGE_ROOT } = await import('../src/utils/paths.js')
const {
  calibrateStoryboardDuration,
  diversifyUniformDurations,
  resolveVideoModelCapabilityBySpec,
} = await import('../src/services/video-model-capabilities.js')
const {
  buildConciseClayVideoPrompt,
  buildDramaClayColorRegistry,
  getEpisodeClayBatchStatus,
  mergeEpisodeClayAnimatic,
  startEpisodeClayBatch,
} = await import('../src/services/clay-render.js')
const { assembleStoryboardVideoPayload } = await import('../src/services/video-chain.js')
const { OpenAIVideoAdapter } = await import('../src/services/adapters/openai-video.js')

test('HappyWan capability exposes 15-45s clay previs sweet spot and calibrates multi-cut long takes up to 45s', () => {
  const hw = resolveVideoModelCapabilityBySpec('openai', 'happywan-prime')
  assert.equal(hw.maxDurationSec, 45)
  assert.equal(hw.recommendedMaxSec, 35)
  assert.deepEqual(hw.clayPrevisSweetSpotSec, [15, 45])
  assert.equal(hw.clayPrevisMaxSec, 45)

  const multiCutDesc = [
    '[0s-4.2s] 【子镜1·全景】林秘书推门递上卷宗：“董事长，海外底账查清了。”',
    '[4.2s-8.0s] 【子镜2·越肩】苏理事低语：“连瑞士那笔也追回来了？”',
    '[8.0s-11.8s] 【子镜3·正打】沈董事长起身推卷宗：“陆承泽，三亿亏空，你亲自给我解释！”',
    '[11.8s-15.2s] 【子镜4·反打】陆副总起身反击：“每一笔，都有您当年的亲笔授权。”',
    '[15.2s-19.6s] 【子镜5·横摇】沈董事长踱步施压：“那是为了保住集团！天亮前，交出全部股权。”',
    '[19.6s-23.2s] 【子镜6·对峙】苏理事起身劝阻：“董事长，别伤了和气——”陆副总截断：“这局，我奉陪到底。”',
    '[23.2s-26.8s] 【子镜7·离场】林秘书请示：“董事长，董事会那边……”',
    '[26.8s-30.0s] 【子镜8·回眸】沈董事长门框回眸：“九点钟，看谁先出局。”',
  ].join('\n')

  const dur = calibrateStoryboardDuration({
    requestedDuration: null,
    description: multiCutDesc,
    capability: hw,
    clayPrevisMode: true,
  })
  assert.ok(dur >= 24 && dur <= 45, `expected 24..45s for 8-cut HappyWan clay segment, got ${dur}`)

  const uniformLong = [
    { duration: 28, description: multiCutDesc },
    { duration: 28, description: multiCutDesc },
    { duration: 28, description: multiCutDesc },
    { duration: 28, description: multiCutDesc },
  ]
  const diversified = diversifyUniformDurations(uniformLong, hw, { clayPrevisMode: true })
  assert.ok(diversified.every(s => s.duration >= 22 && s.duration <= 45))
})

test('buildDramaClayColorRegistry locks deterministic colors and buildConciseClayVideoPrompt preserves multi-cut timecoded dialogue', () => {
  const { charColorById, propColorById } = buildDramaClayColorRegistry(
    [
      { id: 20, name: '陆副总', sortOrder: 2 },
      { id: 10, name: '沈董事长', sortOrder: 1 },
      { id: 30, name: '苏理事', sortOrder: 3 },
      { id: 40, name: '林秘书', sortOrder: 4 },
    ],
    [{ id: 99, name: '机密卷宗盒' }],
  )
  assert.equal(charColorById.get(10), '#E05252')
  assert.equal(charColorById.get(20), '#3B82F6')
  assert.equal(charColorById.get(30), '#EAB308')
  assert.equal(charColorById.get(40), '#22C55E')
  assert.equal(propColorById.get(99), '#A855F7')

  const prompt = buildConciseClayVideoPrompt({
    scene: {
      version: 1,
      title: '30s 四人文戏',
      summary: '会谈室四人对峙',
      durationSec: 30,
      aspectRatio: '9:16',
      skyColor: '#D3E0EE',
      groundColor: '#BDC6D0',
      beats: [],
      characters: [
        { id: 'c1', name: '沈董事长', color: '#E05252', archetype: 'human', keyframes: [{ t: 0, x: 0, z: 0 }] },
        { id: 'c2', name: '陆副总', color: '#3B82F6', archetype: 'human', keyframes: [{ t: 0, x: 1, z: 0 }] },
      ],
      objects: [],
      cameras: [
        { startSec: 0, endSec: 10, fromPos: [0, 2, 6], toPos: [0, 2, 5], fromLookAt: [0, 1, 0], toLookAt: [0, 1, 0], fov: 50 },
        { startSec: 10, endSec: 20, fromPos: [2, 2, 4], toPos: [2, 2, 3], fromLookAt: [0, 1, 0], toLookAt: [0, 1, 0], fov: 50 },
        { startSec: 20, endSec: 30, fromPos: [-2, 2, 4], toPos: [-2, 2, 3], fromLookAt: [0, 1, 0], toLookAt: [0, 1, 0], fov: 50 },
      ],
    },
    sceneLocation: '顶层会谈室',
    boundChars: [
      { name: '沈董事长', voiceAudioUrl: 'static/voices/shen.wav' },
      { name: '陆副总', voiceAudioUrl: null },
    ],
    boundProps: [{ name: '机密卷宗盒' }],
    beforePrompt: [
      '[0s-4.2s] 林秘书开口：“董事长，海外底账查清了。”',
      '[8.0s-11.8s] #沈董事长 怒问：“陆承泽，三亿亏空，你亲自给我解释！”',
      '[11.8s-15.2s] #陆副总 冷回：“每一笔，都有您当年的亲笔授权。”',
      '[26.8s-30.0s] #沈董事长 回眸：“九点钟，看谁先出局。”',
    ].join('\n'),
  })

  assert.match(prompt, /^参考 @白模预演 这个白模视频的人物动作/)
  assert.match(prompt, /【分镜切点与同步台词】/)
  assert.match(prompt, /\[0s-4\.2s\].*海外底账查清了/)
  assert.match(prompt, /#沈董事长/)
  assert.doesNotMatch(prompt, /#陆副总/)
  assert.match(prompt, /\[26\.8s-30\.0s\].*九点钟，看谁先出局/)
})

test('startEpisodeClayBatch shares room objects across same-scene segments, syncs prompts, merges animatic, and skips static 2D staging lock on video assembly', async () => {
  const ts = new Date().toISOString()
  const dramaId = getInsertId(await db.insert(schema.dramas).values({
    title: '白模先行工作流测试',
    style: 'live-urban',
    aspectRatio: '9:16',
    language: 'zh',
    createdAt: ts,
    updatedAt: ts,
  }))
  const episodeId = getInsertId(await db.insert(schema.episodes).values({
    dramaId,
    episodeNumber: 1,
    title: '第1集',
    createdAt: ts,
    updatedAt: ts,
  }))
  const sceneId = getInsertId(await db.insert(schema.scenes).values({
    dramaId,
    episodeId,
    location: '顶层会谈室',
    time: '日',
    prompt: '现代新中式会谈室空镜',
    imageUrl: 'https://example.com/room.jpg',
    createdAt: ts,
    updatedAt: ts,
  }))
  await db.insert(schema.episodeScenes).values({ episodeId, sceneId, createdAt: ts })

  const char1Id = getInsertId(await db.insert(schema.characters).values({
    dramaId,
    name: '沈董事长',
    sortOrder: 1,
    imageUrl: 'https://example.com/shen.jpg',
    createdAt: ts,
    updatedAt: ts,
  }))
  const char2Id = getInsertId(await db.insert(schema.characters).values({
    dramaId,
    name: '陆副总',
    sortOrder: 2,
    imageUrl: 'https://example.com/lu.jpg',
    createdAt: ts,
    updatedAt: ts,
  }))
  await db.insert(schema.episodeCharacters).values({ episodeId, characterId: char1Id, createdAt: ts })
  await db.insert(schema.episodeCharacters).values({ episodeId, characterId: char2Id, createdAt: ts })

  const stagingLock = JSON.stringify({
    sequence_id: 'seq_1_boardroom',
    sub_zone: '顶层会谈室长桌区',
    elements: [
      { name: '沈董事长', kind: 'character', posture: 'seated', position_lock: true, x: 50, y: 30 },
      { name: '陆副总', kind: 'character', posture: 'seated', position_lock: true, x: 75, y: 55 },
    ],
  })

  const sb1Id = getInsertId(await db.insert(schema.storyboards).values({
    episodeId,
    sceneId,
    storyboardNumber: 1,
    title: '段落1·摊牌开场',
    location: '顶层会谈室',
    description: '沈董事长与陆副总在顶层会谈室展开第一轮交锋。',
    stagingJson: stagingLock,
    duration: 3,
    createdAt: ts,
    updatedAt: ts,
  }))
  const sb2Id = getInsertId(await db.insert(schema.storyboards).values({
    episodeId,
    sceneId,
    storyboardNumber: 2,
    title: '段落2·决断离场',
    location: '顶层会谈室',
    description: '沈董事长起身踱步走向门口并回眸警告陆副总。',
    stagingJson: stagingLock,
    duration: 3,
    createdAt: ts,
    updatedAt: ts,
  }))
  for (const sbId of [sb1Id, sb2Id]) {
    await db.insert(schema.storyboardCharacters).values({ storyboardId: sbId, characterId: char1Id })
    await db.insert(schema.storyboardCharacters).values({ storyboardId: sbId, characterId: char2Id })
  }

  const started = await startEpisodeClayBatch(episodeId, { autoSyncPrompt: true, autoQa: false })
  assert.equal(started.started, true)
  assert.equal(started.status.total, 2)

  let st = await getEpisodeClayBatchStatus(episodeId)
  const deadline = Date.now() + 60_000
  while (st.status === 'running' && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 250))
    st = await getEpisodeClayBatchStatus(episodeId)
  }

  assert.equal(st.status, 'done')
  assert.equal(st.completed, 2)
  assert.equal(st.all_clay_ready, true)

  const [sb1Fresh] = await db.select().from(schema.storyboards).where(eq(schema.storyboards.id, sb1Id))
  const [sb2Fresh] = await db.select().from(schema.storyboards).where(eq(schema.storyboards.id, sb2Id))
  assert.ok(sb1Fresh.clayVideoUrl?.startsWith('static/videos/clay-'))
  assert.ok(sb2Fresh.clayVideoUrl?.startsWith('static/videos/clay-'))
  assert.match(sb1Fresh.videoPrompt || '', /@白模预演/)
  assert.match(sb2Fresh.videoPrompt || '', /@白模预演/)

  // Verify animatic merge produces a valid concatenated MP4
  const animatic = await mergeEpisodeClayAnimatic(episodeId)
  assert.equal(animatic.shot_count, 2)
  assert.equal(animatic.total_duration_sec, 6)
  const animaticAbs = path.join(STORAGE_ROOT, animatic.animatic_video_url.replace(/^static\//, ''))
  assert.ok(fs.existsSync(animaticAbs) && fs.statSync(animaticAbs).size > 10_000)
  const probe = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name', '-of', 'default=noprint_wrappers=1', animaticAbs], { encoding: 'utf8' })
  assert.match(probe, /codec_name=h264/)

  // Verify video assembly with clayVideoUrl skips static 2D staging lock & preserves HappyWan 28s duration
  await db.update(schema.storyboards).set({ duration: 28 }).where(eq(schema.storyboards.id, sb1Id))
  const assembled = await assembleStoryboardVideoPayload(sb1Id, {
    model: 'happywan-prime',
    includeStylePrefix: false,
  })
  assert.equal(assembled.referenceVideoUrls.length, 1)
  assert.equal(assembled.duration, 28)
  assert.doesNotMatch(assembled.prompt, /【场次环境与站位硬锁】/)

  const adapter = new OpenAIVideoAdapter()
  const req = adapter.buildGenerateRequest(
    { provider: 'openai', baseUrl: 'https://example.com', apiKey: 'k', model: 'happywan-prime' } as any,
    {
      model: 'happywan-prime',
      prompt: assembled.prompt,
      referenceImageUrls: JSON.stringify(assembled.referenceImageUrls),
      referenceVideoUrls: JSON.stringify(['https://example.com/clay.mp4']),
      duration: assembled.duration,
      aspectRatio: '9:16',
      resolution: '720P',
      generateAudio: 1,
    } as any,
  )
  assert.equal((req.body as any).duration, 28)
  assert.equal((req.body as any).metadata.parameters.duration, 28)
})
