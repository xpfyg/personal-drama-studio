import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isAsciiPath, resolveRuntimeResources, stageRuntimeResources } from '../src/runtime-resources.js'

function makeResources(root: string): string {
  const resources = path.join(root, '中文安装目录', 'resources')
  fs.mkdirSync(path.join(resources, 'app.asar.unpacked', 'node_modules', 'native'), { recursive: true })
  fs.mkdirSync(path.join(resources, 'frontend'), { recursive: true })
  fs.mkdirSync(path.join(resources, 'workspace-template', 'prompts'), { recursive: true })
  fs.mkdirSync(path.join(resources, 'bin'), { recursive: true })
  fs.writeFileSync(path.join(resources, 'app.asar'), 'asar-v1')
  fs.writeFileSync(path.join(resources, 'app.asar.unpacked', 'node_modules', 'native', 'module.node'), 'native')
  fs.writeFileSync(path.join(resources, 'frontend', 'index.html'), 'frontend-v1')
  fs.writeFileSync(path.join(resources, 'workspace-template', 'prompts', 'agent.md'), 'prompt')
  fs.writeFileSync(path.join(resources, 'bin', 'ffmpeg.exe'), 'ffmpeg')
  fs.writeFileSync(path.join(resources, 'bin', 'ffprobe.exe'), 'ffprobe')
  return resources
}

test('ASCII detection only accepts paths safe for native runtime loading', () => {
  assert.equal(isAsciiPath('C:\\Program Files\\TuotuDrama'), true)
  assert.equal(isAsciiPath('C:\\用户\\TuotuDrama'), false)
  assert.equal(isAsciiPath('D:\\应用\\TuotuDrama'), false)
  assert.equal(isAsciiPath(''), false)
})

test('runtime staging copies every backend dependency, reuses cache and refreshes on package change', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'huobao-runtime-'))
  try {
    const resources = makeResources(root)
    const options = { version: '1.0.0', userDataDir: path.join(root, 'userData') }
    const staged = stageRuntimeResources(resources, options)
    assert.equal(isAsciiPath(staged), true)
    assert.equal(fs.statSync(path.join(staged, 'app.asar')).isFile(), true)
    for (const file of [
      'app.asar',
      'app.asar.unpacked/node_modules/native/module.node',
      'frontend/index.html',
      'workspace-template/prompts/agent.md',
      'bin/ffmpeg.exe',
      'bin/ffprobe.exe',
    ]) assert.equal(fs.existsSync(path.join(staged, file)), true, file)

    fs.writeFileSync(path.join(resources, 'frontend', 'index.html'), 'frontend-v2')
    assert.equal(stageRuntimeResources(resources, options), staged)
    assert.equal(fs.readFileSync(path.join(staged, 'frontend', 'index.html'), 'utf8'), 'frontend-v1')

    fs.appendFileSync(path.join(resources, 'app.asar'), '-updated')
    assert.equal(stageRuntimeResources(resources, options), staged)
    assert.equal(fs.readFileSync(path.join(staged, 'frontend', 'index.html'), 'utf8'), 'frontend-v2')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('a Chinese user profile falls back to PUBLIC or per-identity ProgramData ASCII runtime cache', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'huobao-runtime-fallback-'))
  try {
    const resources = makeResources(root)
    const publicDir = path.join(root, 'Public')
    const programData = path.join(root, 'ProgramData')
    const staged = await resolveRuntimeResources(resources, {
      platform: 'win32',
      version: '1.0.0',
      userDataDir: path.join(root, '中文用户', 'TuotuDrama'),
      publicDir,
      programDataDir: programData,
    })
    assert.equal(isAsciiPath(staged), true)
    assert.ok(staged.startsWith(path.join(publicDir, 'TuotuDrama-runtime-')))

    const stagedProgramData = await resolveRuntimeResources(resources, {
      platform: 'win32',
      version: '1.0.0',
      userDataDir: path.join(root, '中文用户', 'TuotuDrama'),
      programDataDir: programData,
    })
    assert.equal(isAsciiPath(stagedProgramData), true)
    assert.ok(stagedProgramData.startsWith(path.join(programData, 'TuotuDrama-runtime-')))
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('same-volume runtime staging hardlinks large binaries (>= 1MB) while copying small files independently', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'huobao-runtime-hardlink-'))
  try {
    const resources = makeResources(root)
    const largeBin = path.join(resources, 'bin', 'ffmpeg.exe')
    fs.writeFileSync(largeBin, Buffer.alloc(1024 * 1024 + 16, 0x41))
    const staged = stageRuntimeResources(resources, { version: '1.0.0', userDataDir: path.join(root, 'userData') })
    const stagedBin = path.join(staged, 'bin', 'ffmpeg.exe')
    assert.equal(fs.statSync(largeBin).ino, fs.statSync(stagedBin).ino, 'large binary should be zero-copy hardlinked')
    const smallSrc = path.join(resources, 'frontend', 'index.html')
    const smallDst = path.join(staged, 'frontend', 'index.html')
    assert.notEqual(fs.statSync(smallSrc).ino, fs.statSync(smallDst).ino, 'small file should remain an independent copy')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
