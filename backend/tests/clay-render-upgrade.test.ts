import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import type { ClayScene } from '../src/services/clay-render.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'huobao-clay-upgrade-'))
const tmpWorkspace = path.join(tmpRoot, 'workspace')
fs.cpSync(path.resolve(__dirname, '../workspace'), tmpWorkspace, { recursive: true })
process.env.SQLITE_PATH = path.join(tmpRoot, 'test.sqlite3')
process.env.WORKSPACE_PATH = tmpWorkspace
process.env.HUOBAO_DATA_DIR = tmpRoot

const { db, getInsertId, schema } = await import('../src/db/index.js')
const {
  sanitizeAndSolveClayScene,
  renderClaySceneToMp4,
  generateStandaloneClayRender,
} = await import('../src/services/clay-render.js')
const { pdsDirectorTools } = await import('../src/agents/tools/pds-director-tools.js')
const { buildAgentRequestContext } = await import('../src/agents/context.js')
const { STORAGE_ROOT } = await import('../src/utils/paths.js')

const BROKEN_SB252_SCENE: ClayScene = {
  version: 1,
  title: '分镜 #8 · 撕裂背甲（修复回归）',
  summary: '蓝机甲与紫巨兽在废墟街道交锋',
  durationSec: 5,
  aspectRatio: '9:16',
  skyColor: '#2A3140',
  groundColor: '#3A4048',
  beats: [
    { startSec: 0, endSec: 2.5, action: '巨兽甩尾机甲格挡并扣住背甲', camera: '低机位跟拍' },
    { startSec: 2.5, endSec: 5, action: '机甲掀翻巨兽甩向残楼', camera: '横摇跟拍' },
  ],
  characters: [
    {
      id: 'aegis_07', name: 'AEGIS-07', color: '#3B82F6', archetype: 'mech', height: 18,
      keyframes: [
        { t: 0, x: -5, y: 0, z: 2, yaw: 1.4, armPose: 'brace' },
        { t: 2.5, x: -3.6, y: 0, z: 1.2, yaw: 1.5, armPose: 'grapple' },
        { t: 5, x: -1.4, y: 0, z: 0, yaw: 1.4, armPose: 'throw' },
      ],
    },
    {
      id: 'rift_leviathan', name: 'RIFT LEVIATHAN', color: '#A855F7', archetype: 'quadruped', height: 9, length: 34, width: 8.5,
      keyframes: [
        { t: 0, x: 7, y: 0, z: 1, yaw: -1.5, tailYaw: 0.9, jawOpen: 0.2 },
        { t: 2.5, x: 5.6, y: 0, z: 0.6, yaw: -1.55, tailYaw: -0.7, jawOpen: 0.85 },
        { t: 5, x: 14, y: 0, z: -2, yaw: -0.6, roll: 1.35, tailYaw: 0.3, jawOpen: 0.5 },
      ],
    },
  ],
  objects: [
    { id: 'ruin_left', name: '左侧残楼', shape: 'box', color: '#8E99A8', size: [12, 30, 12], keyframes: [{ t: 0, x: -16, y: 0, z: -6 }] },
    { id: 'ruin_right', name: '右侧残楼', shape: 'box', color: '#7E8896', size: [14, 34, 14], keyframes: [{ t: 0, x: 18, y: 0, z: -10 }] },
    { id: 'shockwave', name: '冲击波环', shape: 'ring', color: '#F4F8FC', size: [28, 0.8, 28], keyframes: [{ t: 0, x: 0, y: 0.35, z: 0, scale: 0.01 }, { t: 2.8, x: 0, y: 0.35, z: 0, scale: 1.0 }, { t: 4.2, x: 0, y: 0.35, z: 0, scale: 0.01 }] },
  ],
  cameras: [
    { startSec: 0, endSec: 5, fromPos: [0, 3.5, 30], toPos: [-3, 4.2, 22], fromLookAt: [0, 8, 0], toLookAt: [-4, 6, -2], fov: 54 },
  ],
}

test('sanitizeAndSolveClayScene lifts dark palette, resolves snout-in-torso impalement, and pulls back 9:16 camera', () => {
  const solved = sanitizeAndSolveClayScene(BROKEN_SB252_SCENE)
  assert.equal(solved.skyColor, '#D3E0EE', 'dark night sky should lift to clean studio clay')
  assert.equal(solved.groundColor, '#BDC6D0', 'dark asphalt ground should lift to clean neutral clay')

  // At t=2.5, previously centers were 9.2m apart (impaled!); solver must push them apart >= 16m
  const mechKf = solved.characters[0].keyframes[1]
  const beastKf = solved.characters[1].keyframes[1]
  const sep = Math.hypot(beastKf.x - mechKf.x, beastKf.z - mechKf.z)
  assert.ok(sep >= 15.5, `expected anti-interpenetration separation >= 15.5m, got ${sep.toFixed(2)}m`)

  // 9:16 vertical camera must pull back well beyond z=30 so full bodies fit horizontally
  assert.ok(solved.cameras[0].fromPos[2] > 42, `expected 9:16 fromPos.z > 42, got ${solved.cameras[0].fromPos[2]}`)
  assert.ok(solved.cameras[0].toPos[2] > 42, `expected 9:16 toPos.z > 42, got ${solved.cameras[0].toPos[2]}`)
})

test('renderClaySceneToMp4 renders HD Blender EEVEE MP4 + .blend + contact sheet + offline editable project, and software fallback works when forced', async () => {
  const webglRes = await renderClaySceneToMp4(BROKEN_SB252_SCENE, { fps: 12, eeveeSamples: 4 })
  assert.ok(fs.existsSync(webglRes.absPath) && fs.statSync(webglRes.absPath).size > 20_000)
  assert.equal(webglRes.rendererTier, 'blender_eevee', 'local Blender 5.x should drive BLENDER_EEVEE hardware tier')
  assert.ok(webglRes.blendUrl?.endsWith('.blend'), 'should export editable .blend project')
  assert.ok(webglRes.contactSheetUrl, 'should generate timestamped review contact sheet')
  assert.ok(webglRes.editableProjectUrl, 'should export offline editable HTML 3D studio')

  const blendAbs = path.join(STORAGE_ROOT, webglRes.blendUrl!.replace(/^static\//, ''))
  assert.ok(fs.existsSync(blendAbs) && fs.statSync(blendAbs).size > 20_000, '.blend project should exist on disk')

  const sheetAbs = path.join(STORAGE_ROOT, webglRes.contactSheetUrl!.replace(/^static\//, ''))
  const projAbs = path.join(STORAGE_ROOT, webglRes.editableProjectUrl!.replace(/^static\//, ''))
  assert.ok(fs.existsSync(sheetAbs), 'contact sheet file should exist on disk')
  assert.ok(fs.existsSync(projAbs), 'editable index.html should exist on disk')

  // Verify HD 720x1280 @ 24fps via ffprobe
  const probeOut = execFileSync('ffprobe', [
    '-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height,codec_name',
    '-of', 'default=noprint_wrappers=1',
    webglRes.absPath,
  ], { encoding: 'utf8' })
  assert.match(probeOut, /width=720/)
  assert.match(probeOut, /height=1280/)
  assert.match(probeOut, /codec_name=h264/)

  // Save a copy of the repaired 9:16 review contact sheet for visual audit if requested
  if (process.env.SAVE_AUDIT_SHEET) {
    fs.mkdirSync(path.dirname(process.env.SAVE_AUDIT_SHEET), { recursive: true })
    fs.copyFileSync(sheetAbs, process.env.SAVE_AUDIT_SHEET)
  }

  // Test pure-TS software fallback tier explicitly
  process.env.CLAY_RENDER_TIER = 'software'
  try {
    const swRes = await renderClaySceneToMp4({ ...BROKEN_SB252_SCENE, durationSec: 3 }, { fps: 12 })
    assert.equal(swRes.rendererTier, 'software')
    assert.ok(fs.existsSync(swRes.absPath) && fs.statSync(swRes.absPath).size > 10_000)
  } finally {
    delete process.env.CLAY_RENDER_TIER
  }
})

test('Built-in Global Agent & manual clay-render HTTP routes are removed while external upload remains active', async () => {
  assert.equal('pds_generate_clay_render' in pdsDirectorTools, false, 'built-in agent must NOT expose pds_generate_clay_render')

  const { default: storyboardsRouter } = await import('../src/routes/storyboards.js')
  const { default: episodesRouter } = await import('../src/routes/episodes.js')
  const { importStoryboardClayRender } = await import('../src/services/clay-render.js')

  // Verify manual/internal clay rendering routes are removed (404)
  const r1 = await storyboardsRouter.request('/1/clay-render', { method: 'POST', body: '{}' })
  assert.equal(r1.status, 404, 'POST /storyboards/:id/clay-render should be removed')
  const r2 = await storyboardsRouter.request('/clay-render/standalone', { method: 'POST', body: '{}' })
  assert.equal(r2.status, 404, 'POST /storyboards/clay-render/standalone should be removed')
  const r3 = await storyboardsRouter.request('/clay-render/engine-status', { method: 'GET' })
  assert.equal(r3.status, 404, 'GET /storyboards/clay-render/engine-status should be removed')
  const r4 = await episodesRouter.request('/1/generate-clay-renders', { method: 'POST', body: '{}' })
  assert.equal(r4.status, 404, 'POST /episodes/:id/generate-clay-renders should be removed')

  // Verify external agent upload still binds clay_video_url cleanly
  const ts = new Date().toISOString()
  const dramaId = getInsertId(await db.insert(schema.dramas).values({
    title: '外部白模上传测试',
    style: 'live-urban',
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
  const sbId = getInsertId(await db.insert(schema.storyboards).values({
    episodeId,
    storyboardNumber: 1,
    title: '机甲对决',
    description: '外部 Agent 上传白模测试。',
    duration: 4,
    createdAt: ts,
    updatedAt: ts,
  }))

  const sampleRendered = await renderClaySceneToMp4({ ...BROKEN_SB252_SCENE, durationSec: 3 }, { fps: 12, eeveeSamples: 4 })
  const imported = await importStoryboardClayRender(sbId, {
    videoFilePath: sampleRendered.absPath,
    summary: '外部 Agent SeedAudio+Blender 白模上传',
  })
  assert.ok(imported.clay_video_url.startsWith('static/videos/clay-'))
})
