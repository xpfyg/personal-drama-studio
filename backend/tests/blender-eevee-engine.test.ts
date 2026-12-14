import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { eq } from 'drizzle-orm'
import type { ClayScene } from '../src/services/clay-render.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'huobao-blender-eevee-'))
const tmpWorkspace = path.join(tmpRoot, 'workspace')
fs.cpSync(path.resolve(__dirname, '../workspace'), tmpWorkspace, { recursive: true })
process.env.SQLITE_PATH = path.join(tmpRoot, 'test.sqlite3')
process.env.WORKSPACE_PATH = tmpWorkspace
process.env.HUOBAO_DATA_DIR = tmpRoot
delete process.env.CLAY_RENDER_TIER

const { db, getInsertId, schema } = await import('../src/db/index.js')
const { STORAGE_ROOT } = await import('../src/utils/paths.js')
const {
  getBlenderEngineStatus,
  getEpisodeClayBatchStatus,
  importStoryboardClayRender,
  isPureTitleCardStoryboard,
  launchStoryboardClayRender,
  sanitizeAndSolveClayScene,
  renderClaySceneToMp4,
  generateStoryboardClayRender,
} = await import('../src/services/clay-render.js')

const INDOOR_OCCLUSION_SCENE: ClayScene = {
  version: 1,
  title: '室内双人正反打 · 穿墙剔除与接地验证',
  summary: '红蓝双人在带墙会议室对峙，验证悬空墙接地、近景防拉远与自动穿墙隐藏',
  durationSec: 4,
  aspectRatio: '9:16',
  skyColor: '#8CA0B5',
  groundColor: '#7A8594',
  beats: [
    { startSec: 0, endSec: 2, action: '全景建立：红衣与蓝衣在会议桌两侧对视', camera: '全景建立' },
    { startSec: 2, endSec: 4, action: '过肩近景：切到蓝衣近景反打红衣', camera: '过肩近景' },
  ],
  characters: [
    {
      id: 'red_boss',
      name: '沈董事长',
      color: '#E05252',
      archetype: 'human',
      height: 1.78,
      keyframes: [
        { t: 0, x: 0.0, y: 0.0, z: -0.95, yaw: 0.0 },
        { t: 4, x: 0.0, y: 0.0, z: -0.95, yaw: 0.35 },
      ],
    },
    {
      id: 'blue_vp',
      name: '陆副总',
      color: '#2F74E0',
      archetype: 'human',
      height: 1.80,
      keyframes: [
        { t: 0, x: 1.25, y: 0.0, z: 0.15, yaw: -1.1 },
        { t: 4, x: 1.25, y: 0.0, z: 0.15, yaw: -1.35 },
      ],
    },
  ],
  objects: [
    // Deliberately authored with floating center-Y = 1.6 (must snap to y = 0!)
    { id: 'wall_north', name: '北墙', shape: 'box', color: '#8C96A4', size: [6.4, 3.2, 0.24], keyframes: [{ t: 0, x: 0.0, y: 1.6, z: -2.4 }] },
    { id: 'window_glow', name: '北墙格栅窗', shape: 'box', color: '#C7DBF0', size: [2.8, 1.8, 0.08], keyframes: [{ t: 0, x: 0.0, y: 0.85, z: -2.24 }] },
    // Deliberately placed directly between Cut 2's OTS camera (x=2.6, z=1.4) and actors (x=0..1.25, z=-0.95..0.15) -> MUST auto-cull on Cut 2!
    { id: 'wall_east_blocker', name: '东侧隔断墙', shape: 'box', color: '#6E7886', size: [0.24, 3.2, 4.8], keyframes: [{ t: 0, x: 2.0, y: 1.6, z: 0.0 }] },
    { id: 'conf_table', name: '会议长桌', shape: 'box', color: '#64707E', size: [1.8, 0.75, 0.95], keyframes: [{ t: 0, x: 0.25, y: 0.0, z: -0.1 }] },
    { id: 'dossier', name: '紫色卷宗盒', shape: 'box', color: '#A855F7', size: [0.34, 0.08, 0.24], keyframes: [{ t: 0, x: 0.15, y: 0.76, z: -0.25 }, { t: 4, x: 0.75, y: 0.76, z: 0.05 }] },
  ],
  cameras: [
    {
      id: 'Shot_01',
      label: '全景建立',
      startSec: 0,
      endSec: 2,
      fromPos: [0.2, 1.85, 3.8],
      toPos: [0.1, 1.8, 3.4],
      fromLookAt: [0.45, 1.15, -0.4],
      toLookAt: [0.45, 1.15, -0.4],
      fov: 56,
    },
    {
      id: 'Shot_02',
      label: '过肩近景',
      startSec: 2,
      endSec: 4,
      fromPos: [2.65, 1.55, 1.25],
      toPos: [2.55, 1.55, 1.15],
      fromLookAt: [0.25, 1.32, -0.65],
      toLookAt: [0.25, 1.32, -0.65],
      fov: 48,
    },
  ],
}

test('mandatory Blender gate refuses rendering with clear installation error when Blender is absent', async () => {
  process.env.HUOBAO_SIMULATE_NO_BLENDER = '1'
  try {
    const st = getBlenderEngineStatus()
    assert.equal(st.available, false)
    assert.equal(st.required, true)
    await assert.rejects(
      () => renderClaySceneToMp4(INDOOR_OCCLUSION_SCENE, { fps: 12, eeveeSamples: 4 }),
      /必须安装 Blender/,
    )
  } finally {
    delete process.env.HUOBAO_SIMULATE_NO_BLENDER
  }
})

test('Blender 5.x EEVEE renders indoor multi-cut scene with grounded walls, preserved close-up framing, auto wild-wall culling, and .blend output', async () => {
  const st = getBlenderEngineStatus()
  assert.equal(st.available, true, 'local Blender 5.x must be detected on host')
  assert.match(st.version || '', /Blender/i)

  const solved = sanitizeAndSolveClayScene(INDOOR_OCCLUSION_SCENE)
  // Floating walls at y=1.6 must snap to floor y=0
  const northWall = solved.objects.find(o => o.id === 'wall_north')!
  const eastWall = solved.objects.find(o => o.id === 'wall_east_blocker')!
  assert.equal(northWall.keyframes[0].y, 0, 'floating north wall should snap to y=0')
  assert.equal(eastWall.keyframes[0].y, 0, 'floating east wall should snap to y=0')

  // Cut 2 (过肩近景) must NOT be pulled back out of the room!
  const cut2 = solved.cameras[1]
  const cut2Dist = Math.hypot(cut2.fromPos[0] - cut2.fromLookAt[0], cut2.fromPos[1] - cut2.fromLookAt[1], cut2.fromPos[2] - cut2.fromLookAt[2])
  assert.ok(cut2Dist < 4.0, `expected close/medium OTS distance < 4.0m, got ${cut2Dist.toFixed(2)}m`)

  const res = await renderClaySceneToMp4(INDOOR_OCCLUSION_SCENE, { fps: 12, eeveeSamples: 4 })
  assert.equal(res.rendererTier, 'blender_eevee')
  assert.ok(res.blendUrl?.endsWith('.blend'))
  assert.ok(res.contactSheetUrl)

  const blendAbs = path.join(STORAGE_ROOT, res.blendUrl!.replace(/^static\//, ''))
  const sheetAbs = path.join(STORAGE_ROOT, res.contactSheetUrl!.replace(/^static\//, ''))
  assert.ok(fs.existsSync(blendAbs) && fs.statSync(blendAbs).size > 20_000)
  assert.ok(fs.existsSync(sheetAbs) && fs.statSync(sheetAbs).size > 10_000)

  const probeOut = execFileSync('ffprobe', [
    '-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height,codec_name',
    '-of', 'default=noprint_wrappers=1',
    res.absPath,
  ], { encoding: 'utf8' })
  assert.match(probeOut, /width=720/)
  assert.match(probeOut, /height=1280/)
  assert.match(probeOut, /codec_name=h264/)

  if (process.env.SAVE_BLENDER_INDOOR_SHEET) {
    fs.mkdirSync(path.dirname(process.env.SAVE_BLENDER_INDOOR_SHEET), { recursive: true })
    fs.copyFileSync(sheetAbs, process.env.SAVE_BLENDER_INDOOR_SHEET)
  }
})

test('title-card guard skips black-screen text inserts and cockpit cross-scale guard excludes 36m exterior mech from indoor rooms', async () => {
  assert.equal(
    isPureTitleCardStoryboard({
      title: '字卡 · 36 HOURS LATER',
      description: '纯黑场固定机位，画面正中偏上压出一行 English 字卡：36 HOURS LATER。无人物、无台词。',
    }, 0),
    true,
  )
  assert.equal(
    isPureTitleCardStoryboard({
      title: 'MEDICAL BAY · 除役令',
      description: 'RHEA 趴在医疗床上，ELLIS 站在床尾。',
    }, 2),
    false,
  )

  const ts = new Date().toISOString()
  const dramaId = getInsertId(await db.insert(schema.dramas).values({
    title: '深裂跨尺度测试',
    style: 'live-western',
    aspectRatio: '9:16',
    language: 'zh',
    createdAt: ts,
    updatedAt: ts,
  }))
  const episodeId = getInsertId(await db.insert(schema.episodes).values({
    dramaId,
    episodeNumber: 1,
    title: 'EP1',
    createdAt: ts,
    updatedAt: ts,
  }))
  const sceneId = getInsertId(await db.insert(schema.scenes).values({
    dramaId,
    episodeId,
    location: 'AEGIS-07 半淹驾驶舱（COCKPIT）',
    time: '夜',
    prompt: '机甲内部驾驶舱',
    createdAt: ts,
    updatedAt: ts,
  }))
  const rheaId = getInsertId(await db.insert(schema.characters).values({ dramaId, name: 'RHEA', sortOrder: 1, createdAt: ts, updatedAt: ts }))
  const dexId = getInsertId(await db.insert(schema.characters).values({ dramaId, name: 'DEX', sortOrder: 2, createdAt: ts, updatedAt: ts }))
  const mechPropId = getInsertId(await db.insert(schema.props).values({ dramaId, name: 'AEGIS-07', type: 'mech', description: '40米双足战械机甲', createdAt: ts, updatedAt: ts }))

  const cockpitSbId = getInsertId(await db.insert(schema.storyboards).values({
    episodeId,
    sceneId,
    storyboardNumber: 1,
    title: 'COLD OPEN · 驾驶舱内扣手腕',
    location: 'AEGIS-07 半淹驾驶舱',
    description: '驾驶舱内 RHEA 被压在左侧座椅，DEX 在右侧扣住她手腕。',
    duration: 3,
    createdAt: ts,
    updatedAt: ts,
  }))
  await db.insert(schema.storyboardCharacters).values({ storyboardId: cockpitSbId, characterId: rheaId })
  await db.insert(schema.storyboardCharacters).values({ storyboardId: cockpitSbId, characterId: dexId })
  await db.insert(schema.storyboardProps).values({ storyboardId: cockpitSbId, propId: mechPropId })

  // Use software tier only for this guard test to keep CI fast while asserting actorHints filtering
  process.env.CLAY_RENDER_TIER = 'software'
  try {
    const res = await generateStoryboardClayRender(cockpitSbId, { autoQa: false })
    assert.equal(res.clay_scene.characters.length, 2, 'cockpit interior must only contain the 2 human pilots, NOT 36m exterior mech')
    assert.ok(res.clay_scene.characters.every(c => c.archetype === 'human'))
  } finally {
    delete process.env.CLAY_RENDER_TIER
  }
})

test('launchStoryboardClayRender persists sys_task lifecycle, deduplicates concurrent runs, and surfaces failures in clay-batch-status', async () => {
  const ts = new Date().toISOString()
  const dramaId = getInsertId(await db.insert(schema.dramas).values({
    title: '白模任务持久化测试',
    style: 'live-western',
    aspectRatio: '9:16',
    language: 'zh',
    createdAt: ts,
    updatedAt: ts,
  }))
  const episodeId = getInsertId(await db.insert(schema.episodes).values({
    dramaId,
    episodeNumber: 1,
    title: 'EP1',
    createdAt: ts,
    updatedAt: ts,
  }))
  const sbOkId = getInsertId(await db.insert(schema.storyboards).values({
    episodeId,
    storyboardNumber: 1,
    title: '室内双人对话',
    location: '会议室',
    description: '两人面对面在会议桌旁交谈。',
    duration: 3,
    createdAt: ts,
    updatedAt: ts,
  }))
  const sbFailId = getInsertId(await db.insert(schema.storyboards).values({
    episodeId,
    storyboardNumber: 2,
    title: '故意失败测试镜',
    location: '走廊',
    description: '角色走过走廊。',
    duration: 3,
    createdAt: ts,
    updatedAt: ts,
  }))

  process.env.CLAY_RENDER_TIER = 'software'
  try {
    const first = await launchStoryboardClayRender(sbOkId, { autoQa: false })
    assert.equal(first.alreadyRunning, false)
    assert.ok(first.taskId > 0)

    // Concurrent second launch on same storyboard must deduplicate and attach to existing task
    const second = await launchStoryboardClayRender(sbOkId, { autoQa: false })
    assert.equal(second.alreadyRunning, true)
    assert.equal(second.taskId, first.taskId)

    // While running, clay-batch-status exposes active_storyboard_ids and storyboard_stages
    const midStatus = await getEpisodeClayBatchStatus(episodeId)
    assert.ok(midStatus.active_storyboard_ids.includes(sbOkId))
    assert.ok(Boolean(midStatus.storyboard_stages[sbOkId]))

    const res = await first.promise
    assert.ok(res.clay_video_url)

    // Completed sys_task row persisted with type='clay' and localPath
    const [okTask] = await db.select().from(schema.sysTask).where(eq(schema.sysTask.id, first.taskId))
    assert.equal(okTask?.type, 'clay')
    assert.equal(okTask?.status, 'completed')
    assert.equal(okTask?.localPath, res.clay_video_url)

    // Simulate a failed clay render (invalid JSON string passed as sceneJson) and verify failed_storyboards recovery
    const failedLaunch = await launchStoryboardClayRender(sbFailId, { sceneJson: '{broken_json', autoQa: false })
    await assert.rejects(() => failedLaunch.promise)

    const [failTask] = await db.select().from(schema.sysTask).where(eq(schema.sysTask.id, failedLaunch.taskId))
    assert.equal(failTask?.type, 'clay')
    assert.equal(failTask?.status, 'failed')
    assert.ok(String(failTask?.errorMsg || '').length > 0)

    const afterFailStatus = await getEpisodeClayBatchStatus(episodeId)
    assert.equal(afterFailStatus.active_storyboard_ids.includes(sbFailId), false)
    assert.ok(Boolean(afterFailStatus.failed_storyboards[sbFailId]), 'failed_storyboards must expose failure message across refresh')
    assert.equal(afterFailStatus.failed_storyboards[sbOkId], undefined)

    // Verify importStoryboardClayRender uploads external MP4 + .blend and clears failure state
    const srcMp4Abs = path.join(STORAGE_ROOT, res.clay_video_url.replace(/^static\//, ''))
    const fakeBlend = path.join(tmpRoot, 'handcrafted.blend')
    fs.writeFileSync(fakeBlend, Buffer.from('BLENDER-v503-test-payload'))
    const imported = await importStoryboardClayRender(sbFailId, {
      videoFilePath: srcMp4Abs,
      blendFilePath: fakeBlend,
      summary: '手工制作白模上传测试',
      colorLegend: [
        { name: '林小舟', color: '#E05252', archetype: 'human' },
        { name: '林建国', color: '#2F74E0', archetype: 'human' },
      ],
    })
    assert.ok(imported.clay_video_url.startsWith('static/videos/clay-'))
    assert.ok(imported.blend_url?.endsWith('.blend'))
    const afterUploadStatus = await getEpisodeClayBatchStatus(episodeId)
    assert.equal(afterUploadStatus.failed_storyboards[sbFailId], undefined, 'uploading a valid clay video clears previous failed status')
  } finally {
    delete process.env.CLAY_RENDER_TIER
  }
})
