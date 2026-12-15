import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Hono } from 'hono'
import { eq } from 'drizzle-orm'

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'huobao-scene-blocking-'))
process.env.SQLITE_PATH = path.join(root, 'blocking.sqlite3')
process.env.HUOBAO_DATA_DIR = root
process.env.STORAGE_PATH = path.join(root, 'static')
process.env.MYSQL_AUTO_IMPORT = 'false'
process.env.FFMPEG_BIN = '/usr/bin/false'
process.env.FFPROBE_BIN = '/usr/bin/false'

const { db, schema } = await import('../src/db/index.ts')
const {
  compileStagingLockDirective,
  injectStagingLockDirective,
  evaluatePrevTailContinuityGate,
  ensureSequenceConsistentStagingPlans,
  computeStoryboardSequenceMetadata,
  parseStagingJson,
} = await import('../src/services/storyboard-pipeline.ts')
const { assembleStoryboardVideoPayload } = await import('../src/services/video-chain.ts')
const storyboardsRoutes = (await import('../src/routes/storyboards.ts')).default

const app = new Hono()
app.route('/storyboards', storyboardsRoutes)

test('compileStagingLockDirective decouples empty scene ref from live crowd state and locks posture & behind-subject background idempotently', () => {
  const plan = parseStagingJson(JSON.stringify({
    is_complex: true,
    sequence_id: 'seq_1_auditorium_seats',
    sub_zone: '礼堂倒数第三排座位区',
    crowd_state: '全场坐满约500名身穿黑色学士袍的毕业生',
    camera_axis: 'forward',
    background_behind_subject: '主体背后为后排黑袍学生席与后墙，严禁出现前方舞台巨幕',
    scene_layout: '大学礼堂',
    elements: [
      { id: 'char_1', kind: 'character', ref_id: 1, name: '林小舟', x: 35, y: 55, posture: 'seated', position_lock: true, facing: '面朝右偏前' },
      { id: 'char_2', kind: 'character', ref_id: 2, name: '许念', x: 65, y: 55, posture: 'seated', position_lock: true, facing: '面朝左偏前' },
    ],
    cameras: [],
  }))

  const directive = compileStagingLockDirective(plan, { sceneName: '大学礼堂', isZh: true })
  assert.match(directive, /^【场次环境与站位硬锁】/)
  assert.match(directive, /@大学礼堂 参考图仅继承建筑材质与主光结构/)
  assert.match(directive, /全场坐满约500名身穿黑色学士袍的毕业生/)
  assert.match(directive, /礼堂倒数第三排座位区/)
  assert.match(directive, /林小舟（.*坐姿锁定未起身.*严禁擅自起身走动或左右换位）/)
  assert.match(directive, /主体背后为后排黑袍学生席与后墙，严禁出现前方舞台巨幕/)

  // Idempotent replacement when injected twice
  const once = injectStagingLockDirective('【前镜衔接】承接 @上一镜尾帧\n[0s-5s] @大学礼堂 咬耳朵', directive)
  const twice = injectStagingLockDirective(once, directive)
  assert.equal(twice, once)
  assert.equal((twice.match(/【场次环境与站位硬锁】/g) || []).length, 1)
})

test('evaluatePrevTailContinuityGate blocks cross-sub-zone, disjoint-character, and 180-degree axis flips while allowing continuous same-zone shots', () => {
  // 1. Podium (Principal) -> Back-row seats (Xiaozhou + Xunian): BLOCKED
  const podiumToSeats = evaluatePrevTailContinuityGate({
    prevStoryboard: { sceneId: 19, location: '大学礼堂', title: '校长主席台演讲', description: '校长站在透明玻璃演讲台后' },
    currStoryboard: { sceneId: 19, location: '大学礼堂 倒数第三排', title: '小舟许念咬耳朵', description: '台下倒数第三排座位' },
    prevPlan: parseStagingJson(JSON.stringify({ sub_zone: '礼堂主席台讲台区', camera_axis: 'forward', scene_layout: '', elements: [], cameras: [] })),
    currPlan: parseStagingJson(JSON.stringify({ sub_zone: '礼堂倒数第三排座位区', camera_axis: 'forward', scene_layout: '', elements: [], cameras: [] })),
    prevCharacterIds: [28],
    currCharacterIds: [26, 27],
  })
  assert.equal(podiumToSeats.allowed, false)

  // 2. Same sub-zone & same characters, but 180° reverse camera flip: BLOCKED
  const axisFlip = evaluatePrevTailContinuityGate({
    prevStoryboard: { sceneId: 19, location: '大学礼堂 倒数第三排' },
    currStoryboard: { sceneId: 19, location: '大学礼堂 倒数第三排' },
    prevPlan: parseStagingJson(JSON.stringify({ sub_zone: '礼堂倒数第三排座位区', camera_axis: 'forward', scene_layout: '', elements: [], cameras: [] })),
    currPlan: parseStagingJson(JSON.stringify({ sub_zone: '礼堂倒数第三排座位区', camera_axis: 'reverse', scene_layout: '', elements: [], cameras: [] })),
    prevCharacterIds: [26, 27],
    currCharacterIds: [26, 27],
  })
  assert.equal(axisFlip.allowed, false)
  assert.match(axisFlip.reason, /reverse_camera_axis_flip/)

  // 3. Same sub-zone, overlapping characters, same axis: ALLOWED
  const continuous = evaluatePrevTailContinuityGate({
    prevStoryboard: { sceneId: 19, location: '大学礼堂 倒数第三排' },
    currStoryboard: { sceneId: 19, location: '大学礼堂 倒数第三排' },
    prevPlan: parseStagingJson(JSON.stringify({ sub_zone: '礼堂倒数第三排座位区', camera_axis: 'forward', scene_layout: '', elements: [], cameras: [] })),
    currPlan: parseStagingJson(JSON.stringify({ sub_zone: '礼堂倒数第三排座位区', camera_axis: 'forward', scene_layout: '', elements: [], cameras: [] })),
    prevCharacterIds: [26, 27],
    currCharacterIds: [26, 27],
  })
  assert.equal(continuous.allowed, true)
})

test('ensureSequenceConsistentStagingPlans, assembleStoryboardVideoPayload, and POST /storyboards/:id/sync-sequence-staging work end-to-end', async () => {
  const ts = new Date().toISOString()
  await fs.mkdir(path.join(root, 'static', 'images'), { recursive: true })
  await fs.mkdir(path.join(root, 'static', 'videos'), { recursive: true })
  const dummyPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
  await fs.writeFile(path.join(root, 'static/images/hall.png'), dummyPng)
  await fs.writeFile(path.join(root, 'static/images/principal.png'), dummyPng)
  await fs.writeFile(path.join(root, 'static/images/xiaozhou.png'), dummyPng)
  await fs.writeFile(path.join(root, 'static/videos/shot1_tail.jpg'), dummyPng)

  const drama = db.insert(schema.dramas).values({ title: '站位锁测试剧', style: 'live-urban', language: 'zh', createdAt: ts, updatedAt: ts }).returning().get()
  const ep = db.insert(schema.episodes).values({ dramaId: drama.id, episodeNumber: 1, title: '第1集', createdAt: ts, updatedAt: ts }).returning().get()
  const scene = db.insert(schema.scenes).values({ dramaId: drama.id, location: '大学礼堂', time: '日/内', prompt: '大学礼堂空镜', imageUrl: 'static/images/hall.png', createdAt: ts, updatedAt: ts }).returning().get()
  const principal = db.insert(schema.characters).values({ dramaId: drama.id, name: '校长', imageUrl: 'static/images/principal.png', createdAt: ts, updatedAt: ts }).returning().get()
  const xiaozhou = db.insert(schema.characters).values({ dramaId: drama.id, name: '林小舟', imageUrl: 'static/images/xiaozhou.png', createdAt: ts, updatedAt: ts }).returning().get()

  // Verify sequence inheritance helper
  const normalizedJsons = ensureSequenceConsistentStagingPlans([
    {
      shot_number: 1,
      scene_id: scene.id,
      location: '大学礼堂 主席台',
      character_ids: [principal.id],
      staging: { sequence_id: 'seq_stage', sub_zone: '礼堂主席台讲台区', crowd_state: '台下满座学生', camera_axis: 'forward', elements: [{ ref_id: principal.id, name: '校长', kind: 'character', x: 50, y: 25, posture: 'standing' }] },
    },
    {
      shot_number: 2,
      scene_id: scene.id,
      location: '大学礼堂 倒数第三排',
      character_ids: [xiaozhou.id],
      staging: { sequence_id: 'seq_seats', sub_zone: '礼堂倒数第三排座位区', crowd_state: '全场坐满黑袍毕业生', camera_axis: 'forward', background_behind_subject: '后排学生席与后墙，严禁出现舞台大屏', elements: [{ ref_id: xiaozhou.id, name: '林小舟', kind: 'character', x: 32, y: 58, posture: 'seated' }] },
    },
    {
      shot_number: 3,
      scene_id: scene.id,
      location: '大学礼堂 倒数第三排',
      character_ids: [xiaozhou.id],
      // Shot 3 omits crowd_state & elements — should inherit from seq_seats!
      staging: { sequence_id: 'seq_seats', sub_zone: '礼堂倒数第三排座位区', camera_axis: 'forward' },
    },
  ], {
    scenesById: new Map([[scene.id, scene]]),
    charsById: new Map([[principal.id, principal], [xiaozhou.id, xiaozhou]]),
    isZh: true,
  })

  const s3Plan = parseStagingJson(normalizedJsons[2])!
  assert.equal(s3Plan.crowd_state, '全场坐满黑袍毕业生')
  assert.equal(s3Plan.elements[0]?.x, 32)
  assert.equal(s3Plan.elements[0]?.posture, 'seated')

  const sb1 = db.insert(schema.storyboards).values({
    episodeId: ep.id, storyboardNumber: 1, sceneId: scene.id, location: '大学礼堂 主席台',
    stagingJson: normalizedJsons[0], lastFrameImage: 'static/videos/shot1_tail.jpg',
    videoPrompt: '[0s-5s] @大学礼堂 @校长 讲话', duration: 5, createdAt: ts, updatedAt: ts,
  }).returning().get()
  const sb2 = db.insert(schema.storyboards).values({
    episodeId: ep.id, storyboardNumber: 2, sceneId: scene.id, location: '大学礼堂 倒数第三排',
    stagingJson: normalizedJsons[1],
    videoPrompt: '【前镜衔接】承接 @上一镜尾帧\n[0s-5s] @大学礼堂 @林小舟 咬耳朵', duration: 5, createdAt: ts, updatedAt: ts,
  }).returning().get()
  const sb3 = db.insert(schema.storyboards).values({
    episodeId: ep.id, storyboardNumber: 3, sceneId: scene.id, location: '大学礼堂 倒数第三排',
    stagingJson: normalizedJsons[2],
    videoPrompt: '[0s-5s] @大学礼堂 @林小舟 继续笑', duration: 5, createdAt: ts, updatedAt: ts,
  }).returning().get()

  db.insert(schema.storyboardCharacters).values({ storyboardId: sb1.id, characterId: principal.id }).run()
  db.insert(schema.storyboardCharacters).values({ storyboardId: sb2.id, characterId: xiaozhou.id }).run()
  db.insert(schema.storyboardCharacters).values({ storyboardId: sb3.id, characterId: xiaozhou.id }).run()

  // Assemble Shot 2 payload: Shot 1 tail MUST be blocked (podium -> seats + disjoint chars), and staging lock MUST be injected!
  const payload2 = await assembleStoryboardVideoPayload(sb2.id, { chainPrevTail: true, includeStylePrefix: false })
  assert.equal(payload2.prevTailFrameUrl, null, '跨子区域(主席台->座位区)必须阻断上一镜尾帧')
  assert.ok(!payload2.referenceImageUrls.includes('static/videos/shot1_tail.jpg'))
  assert.ok(!payload2.prompt.includes('【前镜衔接】'), '被门控阻断时应剥离残留【前镜衔接】')
  assert.match(payload2.prompt, /【场次环境与站位硬锁】/)
  assert.match(payload2.prompt, /@图片1（大学礼堂） 参考图仅继承建筑材质与主光结构/)
  assert.match(payload2.prompt, /全场坐满黑袍毕业生/)

  // Test POST /storyboards/:id/sync-sequence-staging propagates edits from Shot 2 -> Shot 3 without touching Shot 1
  const syncResp = await app.request(`/storyboards/${sb2.id}/sync-sequence-staging`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      staging_plan: {
        is_complex: true,
        sequence_id: 'seq_seats',
        sub_zone: '礼堂倒数第三排座位区',
        crowd_state: '全场坐满600名挥帽欢呼的毕业生',
        camera_axis: 'forward',
        scene_layout: '大学礼堂',
        elements: [{ id: `char_${xiaozhou.id}`, kind: 'character', ref_id: xiaozhou.id, name: '林小舟', x: 28, y: 60, posture: 'seated', position_lock: true }],
        cameras: [],
      },
    }),
  })
  assert.equal(syncResp.status, 200)
  const syncData = (await syncResp.json()).data
  assert.equal(syncData.synced_count, 2)
  assert.deepEqual(syncData.synced_storyboard_ids, [sb2.id, sb3.id])

  const freshSb1 = db.select().from(schema.storyboards).where(eq(schema.storyboards.id, sb1.id)).get()!
  const freshSb3 = db.select().from(schema.storyboards).where(eq(schema.storyboards.id, sb3.id)).get()!
  assert.equal(parseStagingJson(freshSb1.stagingJson)!.crowd_state, '台下满座学生', '不同 sequence_id 的第1镜不应被误覆盖')
  assert.equal(parseStagingJson(freshSb3.stagingJson)!.crowd_state, '全场坐满600名挥帽欢呼的毕业生')
  assert.equal(parseStagingJson(freshSb3.stagingJson)!.elements[0]?.x, 28)
})

test('computeStoryboardSequenceMetadata groups contiguous sequences across sub-zones and flags prev_tail_gate breaks even on legacy shots without staging_json', () => {
  const scenesById = new Map([
    [19, { id: 19, location: '大学礼堂' }],
    [20, { id: 20, location: '大学礼堂大门外台阶' }],
  ])
  const charIdsByStoryboard = new Map<number, number[]>([
    [101, [28]],
    [102, [26, 27]],
    [103, [26, 27]],
    [104, [26, 27]],
    [105, [26, 27]],
  ])
  const rows = [
    { id: 101, storyboardNumber: 1, sceneId: 19, location: '大学礼堂', title: '校长主席台开场', description: '校长站在透明玻璃演讲台后讲话', stagingJson: null },
    { id: 102, storyboardNumber: 2, sceneId: 19, location: '大学礼堂 倒数第三排', title: '小舟许念咬耳朵', description: '台下倒数第三排座位区', stagingJson: null },
    { id: 103, storyboardNumber: 3, sceneId: 19, location: '大学礼堂 倒数第三排', title: '许念窃笑', description: '两人继续在倒数第三排小声交谈', stagingJson: null },
    { id: 104, storyboardNumber: 4, sceneId: 19, location: '大学礼堂 座位区过道', title: '起身走向过道', description: '小舟和许念沿礼堂过道离开', stagingJson: null },
    { id: 105, storyboardNumber: 5, sceneId: 20, location: '大学礼堂大门外台阶', title: '踏出礼堂台阶', description: '阳光洒在礼堂外石阶上', stagingJson: null },
  ]

  const meta = computeStoryboardSequenceMetadata(rows, { scenesById, charIdsByStoryboard })
  assert.equal(meta.get(101)!.sequence_info.sequence_index, 1)
  assert.equal(meta.get(101)!.prev_tail_gate.allowed, false)
  assert.equal(meta.get(101)!.prev_tail_gate.reason, 'first_shot')

  // Shot 2 crosses stage_podium -> audience_seats and disjoint characters
  assert.equal(meta.get(102)!.sequence_info.sequence_index, 2)
  assert.equal(meta.get(102)!.prev_tail_gate.allowed, false)

  // Shot 3 stays in audience_seats with same characters
  assert.equal(meta.get(103)!.sequence_info.sequence_index, 2)
  assert.equal(meta.get(103)!.prev_tail_gate.allowed, true)

  // Shot 4 moves to aisle_corridor -> new sequence & gate blocked
  assert.equal(meta.get(104)!.sequence_info.sequence_index, 3)
  assert.equal(meta.get(104)!.prev_tail_gate.allowed, false)

  // Shot 5 moves to scene 20 outer_steps -> new sequence & cross_scene
  assert.equal(meta.get(105)!.sequence_info.sequence_index, 4)
  assert.equal(meta.get(105)!.prev_tail_gate.allowed, false)
  assert.equal(meta.get(105)!.prev_tail_gate.reason, 'cross_scene')
})

test.after(async () => {
  await fs.rm(root, { recursive: true, force: true })
})
