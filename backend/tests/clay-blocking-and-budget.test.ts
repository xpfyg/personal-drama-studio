import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '../..')

test('skill clay_kit.py and backend clay_kit.py stay identical and expose still mode + budget checker', () => {
  const skillKit = fs.readFileSync(
    path.join(REPO_ROOT, '.agents/skills/blender-clay-render/scripts/clay_kit.py'),
    'utf8',
  )
  const backendKit = fs.readFileSync(
    path.join(REPO_ROOT, 'backend/src/services/blender/clay_kit.py'),
    'utf8',
  )
  assert.equal(skillKit, backendKit)
  assert.match(skillKit, /still:\s*bool\s*=\s*False/)
  assert.match(skillKit, /def check_clay_budget\(/)
  assert.match(skillKit, /mesh_count_exceeded/)
  assert.match(skillKit, /forbidden_highpoly_modifier/)
})

test('render_blend_previs.py and submit_happywan.py expose still blocking image flags', () => {
  const renderHelp = execFileSync(
    'python3',
    [path.join(REPO_ROOT, '.agents/skills/blender-clay-render/scripts/render_blend_previs.py'), '--help'],
    { encoding: 'utf8' },
  )
  assert.match(renderHelp, /--still\b/)
  assert.match(renderHelp, /--still-frame\b/)
  assert.match(renderHelp, /--out-png\b/)

  const submitHelp = execFileSync(
    'python3',
    [path.join(REPO_ROOT, '.agents/skills/blender-clay-render/scripts/submit_happywan.py'), '--help'],
    { encoding: 'utf8' },
  )
  assert.match(submitHelp, /--clay-blocking\b/)
  assert.match(submitHelp, /\[--clay-video CLAY_VIDEO\]/)
})

test('video-chain.ts and pds.ts support @白模站位图 alias and storyboards upload-blocking command', () => {
  const videoChainSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'backend/src/services/video-chain.ts'),
    'utf8',
  )
  assert.match(videoChainSrc, /pushRef\(ctx\.storyboard\.blockingImage,\s*\[.*'白模站位图'.*'ClayBlocking'.*\]\)/)

  const pdsSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'backend/src/cli/pds.ts'),
    'utf8',
  )
  assert.match(pdsSrc, /sub === 'upload-blocking'/)
  assert.match(pdsSrc, /refIndexByName\['白模站位图'\]/)
})

test('clay & HappyWan skills define explicit low-poly budget and dual video/blocking-image modes', () => {
  const blenderSkill = fs.readFileSync(
    path.join(REPO_ROOT, '.agents/skills/blender-clay-render/SKILL.md'),
    'utf8',
  )
  assert.match(blenderSkill, /≤ 25 个/)
  assert.match(blenderSkill, /白模站位图/)
  assert.match(blenderSkill, /--still/)
  assert.match(blenderSkill, /upload-blocking/)

  const happywanClaySkill = fs.readFileSync(
    path.join(REPO_ROOT, '.agents/skills/happywan-clay-render/SKILL.md'),
    'utf8',
  )
  assert.match(happywanClaySkill, /白模站位图/)
  assert.match(happywanClaySkill, /≤ 25 个/)

  const happywanPromptSkill = fs.readFileSync(
    path.join(REPO_ROOT, 'backend/workspace/skills/library/happywan-video-prompt/SKILL.md'),
    'utf8',
  )
  assert.match(happywanPromptSkill, /@白模站位图/)
  assert.match(happywanPromptSkill, /排除白模的纯色几何外观与材质/)
})
