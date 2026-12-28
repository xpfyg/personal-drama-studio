import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { resolveShotPromptFromMap } from '../src/services/clay-audio.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '../..')

test('skill clay_kit.py and backend clay_kit.py stay identical and expose still mode + budget checker', () => {
  const skillKit = fs.readFileSync(
    path.join(REPO_ROOT, '.agents/skills/personal-drama-studio/scripts/clay_kit.py'),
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
    [path.join(REPO_ROOT, '.agents/skills/personal-drama-studio/scripts/render_blend_previs.py'), '--help'],
    { encoding: 'utf8' },
  )
  assert.match(renderHelp, /--still\b/)
  assert.match(renderHelp, /--still-frame\b/)
  assert.match(renderHelp, /--out-png\b/)

  const submitHelp = execFileSync(
    'python3',
    [path.join(REPO_ROOT, '.agents/skills/personal-drama-studio/scripts/submit_happywan.py'), '--help'],
    { encoding: 'utf8' },
  )
  assert.match(submitHelp, /--clay-blocking\b/)
  assert.match(submitHelp, /\[--clay-video CLAY_VIDEO\]/)
  assert.doesNotMatch(submitHelp, /--config-id[\s\S]*default[:\s=]*8\b/i)
  const submitSrc = fs.readFileSync(
    path.join(REPO_ROOT, '.agents/skills/personal-drama-studio/scripts/submit_happywan.py'),
    'utf8',
  )
  assert.doesNotMatch(submitSrc, /add_argument\("--config-id"[^\n]*default=8/)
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
  // 所有外部子技能均已收编进单一 personal-drama-studio 技能包，不再保留平级目录
  for (const deprecated of [
    'happywan-clay-render',
    'blender-clay-render',
    'seed-audio-1-5-pe',
    'video-translate',
  ]) {
    assert.equal(
      fs.existsSync(path.join(REPO_ROOT, '.agents/skills', deprecated)),
      false,
      `deprecated skill directory ${deprecated} should not exist`,
    )
  }
  const skillDirs = fs
    .readdirSync(path.join(REPO_ROOT, '.agents/skills'), { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort()
  assert.deepEqual(skillDirs, ['personal-drama-studio'])

  const clayDoc = fs.readFileSync(
    path.join(REPO_ROOT, '.agents/skills/personal-drama-studio/references/clay-3d-modeling.md'),
    'utf8',
  )
  assert.match(clayDoc, /≤ 25 个/)
  assert.match(clayDoc, /白模站位图/)
  assert.match(clayDoc, /--still/)
  assert.match(clayDoc, /upload-blocking/)
  assert.match(clayDoc, /episode_3d_plan\.md/)
  assert.match(clayDoc, /env_<sceneId>\.py/)
  assert.match(clayDoc, /dynamic_video/)
  assert.match(clayDoc, /still_blocking/)
  assert.match(clayDoc, /~\/\.agents\/skills\/personal-drama-studio\/scripts\/render_blend_previs\.py/)
  assert.doesNotMatch(clayDoc, /blender-clay-render\/scripts/)

  const happywanPromptSkill = fs.readFileSync(
    path.join(REPO_ROOT, 'backend/workspace/skills/library/happywan-video-prompt/SKILL.md'),
    'utf8',
  )
  assert.match(happywanPromptSkill, /@白模站位图/)
  assert.match(happywanPromptSkill, /排除白模的纯色几何外观与材质/)
})

test('personal-drama-studio enforces single-skill progressive routing, 2 core checkpoints, and migrated references', () => {
  const pdsSkill = fs.readFileSync(
    path.join(REPO_ROOT, '.agents/skills/personal-drama-studio/SKILL.md'),
    'utf8',
  )
  const manifest = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, '.agents/skills/manifest.json'), 'utf8'),
  )
  assert.match(pdsSkill, new RegExp(`skill_version:\\s*"${manifest.pack_version.replace(/\./g, '\\.')}"`))
  assert.match(pdsSkill, /核心审阅卡点 ①/)
  assert.match(pdsSkill, /核心审阅卡点 ②/)
  assert.match(pdsSkill, /--prompts-file/)
  assert.match(pdsSkill, /episode_3d_plan\.md/)
  assert.match(pdsSkill, /env_<sceneId>\.py/)
  assert.match(pdsSkill, /\.\/references\/video-translate\.md/)
  assert.match(pdsSkill, /\.\/references\/remake-studio\.md/)
  assert.match(pdsSkill, /\.\/references\/seed-audio-pe\.md/)
  assert.match(pdsSkill, /\.\/references\/clay-3d-modeling\.md/)
  assert.match(pdsSkill, /\.\/references\/short-drama-fast-edit\.md/)
  assert.doesNotMatch(pdsSkill, /\.\.\/(video-translate|seed-audio-1-5-pe|blender-clay-render|happywan-clay-render)/)
  assert.doesNotMatch(pdsSkill, /happywan-clay-render/)
  assert.match(pdsSkill, /library\/novel-to-drama-production/)
  assert.match(pdsSkill, /library\/film-reference-prompt-writer/)
  assert.match(pdsSkill, /library\/micro-expression-video-generator/)
  assert.match(pdsSkill, /library\/happywan-video-prompt/)
  assert.match(pdsSkill, /library\/seedance-2-5-video-prompt/)
  assert.doesNotMatch(pdsSkill, /以\*\*同轴跳切\*\*、\*\*重音急推 \+ 定格\*\*为主/)
  assert.doesNotMatch(pdsSkill, /\.\/pds translate dub/)

  const refsDir = path.join(REPO_ROOT, '.agents/skills/personal-drama-studio/references')
  for (const refFile of [
    'seed-audio-pe.md',
    'seed-audio-sound-writing-guide.md',
    'seed-audio-api-rules.md',
    'seed-audio-troubleshooting.md',
    'clay-3d-modeling.md',
    'blender5-happywan-reference.md',
    'short-drama-camera-choreography.md',
    'short-drama-fast-edit.md',
    'video-translate.md',
    'remake-studio.md',
  ]) {
    assert.equal(fs.existsSync(path.join(refsDir, refFile)), true, `missing reference ${refFile}`)
  }

  const seedAudioRef = fs.readFileSync(path.join(refsDir, 'seed-audio-pe.md'), 'utf8')
  assert.match(seedAudioRef, /\.\/seed-audio-sound-writing-guide\.md/)
  assert.match(seedAudioRef, /\.\/seed-audio-api-rules\.md/)
  assert.match(seedAudioRef, /\.\/seed-audio-troubleshooting\.md/)
  assert.doesNotMatch(seedAudioRef, /npx --yes skills@latest update/)
  assert.match(seedAudioRef, /ref_chars/)
  assert.match(seedAudioRef, /@音频1/)

  const seedAudioApiRules = fs.readFileSync(path.join(refsDir, 'seed-audio-api-rules.md'), 'utf8')
  assert.doesNotMatch(seedAudioApiRules, /larkoffice\.com/)

  const fastEditRef = fs.readFileSync(path.join(refsDir, 'short-drama-fast-edit.md'), 'utf8')
  const jsonMatch = fastEditRef.match(/```json\s*(\{[\s\S]*?"clip_sequence"[\s\S]*?\})\s*```/)
  assert.ok(jsonMatch, 'short-drama-fast-edit.md should contain a JSON EDL template')
  const edl = JSON.parse(jsonMatch[1])
  assert.ok(Array.isArray(edl.clip_sequence) && edl.clip_sequence.length > 0)
  for (const clip of edl.clip_sequence) {
    if (clip.video_effect === 'shake') {
      const dur = Number(clip.out_sec) - Number(clip.in_sec)
      assert.ok(dur <= 1.0, `EDL template shake clip duration ${dur}s must be <= 1.0s`)
    }
  }

  const videoTranslateRef = fs.readFileSync(path.join(refsDir, 'video-translate.md'), 'utf8')
  assert.match(videoTranslateRef, /\.\/pds translate glossary/)
  assert.match(videoTranslateRef, /preview-erase/)
  assert.match(videoTranslateRef, /comic_cinema/)
})

test('resolveShotPromptFromMap supports shot number, shot_XX, id:N, and string/object entries', () => {
  const map = {
    '1': '纯字符串提示词',
    shot_02: { prompt: '对象提示词', ref_chars: ['林夜', '沈清秋'], tail_pad_sec: 0.4 },
    'id:99': { prompt: '按主键覆盖', tail_pad_sec: 0.25 },
  }
  assert.deepEqual(resolveShotPromptFromMap(map, 1, 10), { customPrompt: '纯字符串提示词' })
  assert.deepEqual(resolveShotPromptFromMap(map, 2, 20), {
    customPrompt: '对象提示词',
    referenceCharacterNames: ['林夜', '沈清秋'],
    tailPadSec: 0.4,
  })
  assert.deepEqual(resolveShotPromptFromMap(map, 3, 99), {
    customPrompt: '按主键覆盖',
    tailPadSec: 0.25,
  })
  assert.deepEqual(resolveShotPromptFromMap(map, 5, 55), {})
})
