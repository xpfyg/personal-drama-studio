import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { Hono } from 'hono'
import sharp from 'sharp'

const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'huobao-storyboard-v2-'))
process.env.SQLITE_PATH = path.join(root, 'huobao.sqlite3')
process.env.HUOBAO_DATA_DIR = root
process.env.STORAGE_PATH = path.join(root, 'static')
process.env.MYSQL_AUTO_IMPORT = 'false'

const { default: castAssetsRoutes } = await import('../src/routes/castAssets.ts')
const { default: replaceRoutes } = await import('../src/routes/replace.ts')
const { buildHappyWanStoryboardReferencePrompt } = await import('../src/services/replace/prompt-builder.ts')
const { snapCutsToBlackTransitions, planSegments } = await import('../src/services/replace/segment-planner.ts')
const {
  applyVisualSpeakerAndOffscreenGuard,
  assignEpisodeCuesToSegment,
  cleanPhysicalProps,
  sanitizeDirectorText,
} = await import('../src/services/replace/director-analysis.ts')
const { estimateReplaceSubmission } = await import('../src/services/replace/estimate.ts')
const { collectActiveMediaReferences } = await import('../src/services/storage-gc.ts')
const { db, schema } = await import('../src/db/index.ts')

test('Cast Asset Library CRUD, directory import, voice binding, lineups & Storage GC protection', async () => {
  const app = new Hono()
  app.route('/api/v1/cast-assets', castAssetsRoutes)
  app.route('/api/v1/replace', replaceRoutes)

  // 1. 构造临时本地演职员表目录并测试一键导入
  const fakeDir = path.join(root, 'mock_cast_dir')
  await fsp.mkdir(path.join(fakeDir, '女主'), { recursive: true })
  await fsp.mkdir(path.join(fakeDir, '男主'), { recursive: true })
  const imgBuf = await sharp({
    create: { width: 320, height: 180, channels: 3, background: { r: 210, g: 180, b: 170 } },
  }).png().toBuffer()
  await fsp.writeFile(path.join(fakeDir, '女主', '拳王 艾米丽.png'), imgBuf)
  await fsp.writeFile(path.join(fakeDir, '男主', '黑道 内森.png'), imgBuf)

  const importResp = await app.request('/api/v1/cast-assets/import-dir', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ source_dir: fakeDir }),
  })
  assert.equal(importResp.status, 200)
  const importJson: any = await importResp.json()
  assert.equal(importJson.data.imported, 2)
  assert.equal(importJson.data.characters.length, 2)

  const emily = importJson.data.characters.find((c: any) => c.name === '艾米丽')
  assert.ok(emily)
  assert.equal(emily.role, '女主')
  assert.equal(emily.gender, '女')

  // 2. 编辑元数据 + 创建选角阵容
  const patchResp = await app.request(`/api/v1/cast-assets/${emily.id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      en_name: 'Emily Harrington',
      tags: ['都市精英', '知性干练'],
      favorite: true,
    }),
  })
  assert.equal(patchResp.status, 200)
  const patched: any = (await patchResp.json()).data
  assert.equal(patched.en_name, 'Emily Harrington')
  assert.equal(patched.favorite, true)
  assert.deepEqual(patched.tags, ['都市精英', '知性干练'])

  const lineupResp = await app.request('/api/v1/cast-assets/lineups', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: '测试核心阵容',
      asset_ids: importJson.data.characters.map((c: any) => c.id),
    }),
  })
  assert.equal(lineupResp.status, 201)

  // 3. 在视觉替换项目中一键从独立资产库导入角色（mode: 'cast_asset'）
  const projId = ((await (await app.request('/api/v1/replace', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: '资产联动测试' }),
  })).json()) as any).data.id

  const chId = ((await (await app.request(`/api/v1/replace/${projId}/characters`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: '女主' }),
  })).json()) as any).data.id

  const bindResp = await app.request(`/api/v1/replace/${projId}/characters/${chId}/target`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mode: 'cast_asset', cast_asset_id: emily.id }),
  })
  assert.equal(bindResp.status, 200)
  const boundChar: any = (await bindResp.json()).data.character
  assert.equal(boundChar.target_origin, 'cast_asset')
  assert.equal(boundChar.cast_asset_id, emily.id)
  assert.equal(boundChar.gender, 'female')
  assert.ok(boundChar.target_image_path)

  // 4. 验证 Storage GC 保护新资产图
  const activeRefs = await collectActiveMediaReferences()
  assert.ok(activeRefs.has(emily.image_path), 'cast_assets image must be protected by Storage GC')
  assert.ok(activeRefs.has(boundChar.target_image_path), 'copied target image must be protected by Storage GC')
})

test('Black-frame snapping eliminates premature fade-out leaks and protects scene boundaries', () => {
  const res = snapCutsToBlackTransitions(
    [12.0, 26.0, 39.17, 48.0],
    [39.17],
    [{ startSec: 39.5, endSec: 40.73, durationSec: 1.23 }],
    98.33,
  )
  assert.ok(!res.cuts.includes(39.17), 'premature cut inside fade zone must be stripped')
  assert.ok(res.cuts.includes(40.77), 'clean cut must snap right after black fade end')
  assert.ok(res.hardBreaks.includes(40.77), 'black transition must inject hard scene break')

  const segs = planSegments([12.0, 26.0, 39.17, 48.0, 62.0], 75.0, 15, {
    mode: 'merged',
    hardBreakCutsSec: [39.17],
    blackTransitions: [{ startSec: 39.5, endSec: 40.73, durationSec: 1.23 }],
  })
  assert.ok(segs.some(s => Math.abs(s.startSec - 40.77) < 0.02), 'new scene segment must start cleanly at 40.77s')
})

test('Director guards clean 2D UI / old garments, enforce offscreen closed-mouth, and compile zero-edit-jargon HappyWan reference script', () => {
  // 1. 清洗 2D 中文 UI 与旧服装词
  const props = cleanPhysicalProps(['黑色双层雨伞', '半透明全息系统扫描浮窗', '白色堆堆袜', '香槟色化妆镜', '底部中文字幕'])
  assert.deepEqual(props, ['黑色双层雨伞', '香槟色化妆镜'])

  // 2. 全集台词唯一归属切分（无重复、丢弃 <0.25s 边界残片）
  const cues = [
    { index: 1, startSec: 39.0, endSec: 40.6, speaker: 'jon', targetText: 'Line before cut' },
    { index: 2, startSec: 40.65, endSec: 42.5, speaker: 'claire', targetText: 'Damn you, Jon.' },
  ]
  const seg2Cues = assignEpisodeCuesToSegment(cues, 40.77, 52.0)
  assert.equal(seg2Cues.length, 1)
  assert.equal(seg2Cues[0].targetText, 'Damn you, Jon.')

  // 3. 口型守卫：不在画面内的角色说话强制转为 offscreen，画面倾听者保持 closed
  const plan = applyVisualSpeakerAndOffscreenGuard({
    version: 2,
    episodeGenreAndTone: '热带荒岛求生系统流冒险剧，高饱和烈日自然光',
    sceneSummary: '烈日下的热带荒岛礁石滩，海浪拍岸',
    lightingAndPalette: '强顶光自然日光，清透蓝绿海水',
    blockingAndAxis: '男主伊森站在礁石左侧面向右侧海面',
    isEmptyShot: false,
    wardrobeNeeds: [],
    nonOnscreenSpeakers: ['system'],
    soundBedNote: '海浪拍岸与海风声',
    audioUsed: true,
    updatedAt: new Date().toISOString(),
    subShots: [
      {
        shotIndex: 1,
        startSec: 0,
        endSec: 5.0,
        shotSize: '中近景',
        cameraAngleAndMove: '平拍缓慢横移',
        subjectsInFrame: [
          { characterId: 1, name: 'Ethan', screenPosition: '画面左侧', poseAndFacing: '微低头看礁石', mouthState: 'speaking' },
        ],
        actionArc: '伊森拨开湿发，震惊地凝视前方礁石缝隙',
        expressionAndGaze: '眼神警惕而惊讶，眉头紧锁',
        propsAndPhysics: ['带壳椰子'],
        dialogueLines: [
          { startSec: 0.4, endSec: 2.8, speaker: 'system', speakerCharacterId: null, text: 'Red crab hidden. Danger: zero.', deliveryMode: 'onscreen' },
        ],
        mouthExemptions: [],
        sfxAndAmbience: '海浪冲刷礁石声',
      },
      {
        shotIndex: 2,
        startSec: 5.0,
        endSec: 10.0,
        shotSize: '特写',
        cameraAngleAndMove: '平拍轻微缓推',
        subjectsInFrame: [
          { characterId: 1, name: 'Ethan', screenPosition: '画面居中', poseAndFacing: '正脸抬眼', mouthState: 'closed' },
        ],
        actionArc: '伊森咽下口水，脱口而出低声确认',
        expressionAndGaze: '瞳孔微缩，难以置信',
        propsAndPhysics: [],
        dialogueLines: [
          { startSec: 5.5, endSec: 8.8, speaker: 'Ethan', speakerCharacterId: 1, text: 'This is not a hallucination!', deliveryMode: 'onscreen', emotionTone: '震惊压低声音' },
        ],
        mouthExemptions: [],
        sfxAndAmbience: '轻风与脚步踩砂声',
      },
    ],
  }, [{ id: 1, name: 'Ethan', speakerLabel: 'ethan' }])

  assert.equal(plan.subShots[0].dialogueLines[0].deliveryMode, 'offscreen')
  assert.equal(plan.subShots[0].subjectsInFrame[0].mouthState, 'closed')
  assert.equal(plan.subShots[1].subjectsInFrame[0].mouthState, 'speaking')

  // 4. 编译 HappyWan 全模态参考提示词：零 referenceVideoUrls、图1=开场锚点、音频1=角色音色、零编辑黑话
  const built = buildHappyWanStoryboardReferencePrompt({
    durationSec: 10,
    aspectRatio: '9:16',
    targetLocale: '欧美真人短剧（好莱坞电影质感）',
    targetLanguage: 'English',
    audioOutputMode: 'native_voice',
    openingAnchorPath: 'static/replace/1/ep_1/anchors/seg_001_anchor.png',
    directorPlan: plan,
    characters: [
      {
        characterId: 1,
        name: 'Ethan',
        replaceEnabled: true,
        targetImagePath: 'static/replace/1/targets/ethan_default.png',
        resolvedImagePath: 'static/replace/1/look_sheets/ethan_island.png',
        resolvedLookLabel: '荒岛求生装',
        resolvedOutfitOverride: '撕裂沾沙的灰白棉T恤与深灰工装短裤',
        voiceAudioPath: 'static/replace/1/ep_1/voices/char_1_voice.mp3',
      },
    ],
    scene: {
      id: 1,
      name: '荒岛海滩',
      replaceEnabled: true,
      targetImagePath: 'static/replace/1/scene_masters/scene_1.png',
    },
  })

  assert.deepEqual(built.referenceVideoUrls, [], 'MUST NEVER pass reference_video in storyboard reference mode')
  assert.deepEqual(built.referenceImageUrls, [
    'static/replace/1/ep_1/anchors/seg_001_anchor.png',
    'static/replace/1/look_sheets/ethan_island.png',
    'static/replace/1/scene_masters/scene_1.png',
  ])
  assert.deepEqual(built.referenceAudioUrls, ['static/replace/1/ep_1/voices/char_1_voice.mp3'])
  assert.match(built.prompt, /@图片1/)
  assert.match(built.prompt, /@图片2/)
  assert.match(built.prompt, /@图片3/)
  assert.match(built.prompt, /音色参考音频1/)
  assert.match(built.prompt, /This is not a hallucination!/)
  assert.doesNotMatch(built.prompt, /原片|@视频1|视频1|东亚|抹除字幕/, 'zero edit jargon allowed in reference script')
  assert.equal(sanitizeDirectorText('保留原片中的东亚男主和@视频1画面。。'), '呈现角色和画面。')
})

test('Single-direction output-only billing estimate reports zero inputVideoSec', async () => {
  const ts = new Date().toISOString()
  const proj = db.insert(schema.replaceProjects).values({
    title: '计费测试',
    projectType: 'visual_replace',
    createdAt: ts,
    updatedAt: ts,
  }).returning().get()
  const seg1 = db.insert(schema.replaceSegments).values({
    projectId: proj.id,
    idx: 1,
    startSec: 0,
    endSec: 12.2,
    openingAnchorPath: 'static/replace/x/a.png',
    createdAt: ts,
    updatedAt: ts,
  }).returning().get()
  const seg2 = db.insert(schema.replaceSegments).values({
    projectId: proj.id,
    idx: 2,
    startSec: 12.2,
    endSec: 25.0,
    createdAt: ts,
    updatedAt: ts,
  }).returning().get()

  const est = await estimateReplaceSubmission(proj.id, [seg1.id, seg2.id])
  assert.equal(est.billingMode, 'reference_output_only')
  assert.equal(est.inputVideoSec, 0)
  assert.equal(est.estimatedOutputVideoSec, 25)
  assert.equal(est.totalBilledSec, 25)
  assert.equal(est.openingAnchorReadyCount, 1)
  assert.equal(est.audioOutputMode, 'native_voice')
})
