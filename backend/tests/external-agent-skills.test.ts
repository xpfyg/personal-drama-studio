import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { Hono } from 'hono'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'huobao-ext-skills-'))
const fakeHome = path.join(tmpRoot, 'home')
const fakeTuotuHome = path.join(tmpRoot, 'tuotu-home')
const fakeWorkspace = path.join(tmpRoot, 'workspace')
fs.mkdirSync(path.join(fakeHome, '.claude'), { recursive: true })
fs.mkdirSync(path.join(fakeHome, '.codex'), { recursive: true })
fs.mkdirSync(path.join(fakeHome, '.cursor'), { recursive: true })
fs.mkdirSync(path.join(fakeHome, '.gemini', 'antigravity'), { recursive: true })
fs.mkdirSync(path.join(fakeWorkspace, 'skills'), { recursive: true })

process.env.EXTERNAL_SKILLS_HOME_DIR = fakeHome
process.env.TUOTU_HOME_DIR = fakeTuotuHome
process.env.WORKSPACE_PATH = fakeWorkspace
process.env.CLAUDE_CONFIG_DIR = path.join(fakeHome, '.claude')
process.env.CODEX_HOME = path.join(fakeHome, '.codex')

const { default: skillsRoute } = await import('../src/routes/skills.js')
const {
  compareSkillVersions,
  extractAgentSkillsFromTarGzBuffer,
  isTargetSkillNewer,
} = await import('../src/services/external-agent-skills.js')
const { readRuntimeManifest, writeRuntimeManifest } = await import('../src/utils/runtime-manifest.js')

const app = new Hono()
app.route('/api/v1/skills', skillsRoute)

test.after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true })
})

function buildTarHeader(name: string, size: number, typeFlag = '0', mode = 0o644): Buffer {
  const header = Buffer.alloc(512, 0)
  header.write(name.slice(0, 100), 0, 100, 'utf8')
  header.write(mode.toString(8).padStart(7, '0') + '\0', 100, 8, 'ascii')
  header.write('0000000\0', 108, 8, 'ascii')
  header.write('0000000\0', 116, 8, 'ascii')
  header.write(size.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii')
  header.write(Math.floor(Date.now() / 1000).toString(8).padStart(11, '0') + '\0', 136, 12, 'ascii')
  header.fill(0x20, 148, 156)
  header.write(typeFlag, 156, 1, 'ascii')
  header.write('ustar\0', 257, 6, 'ascii')
  header.write('00', 263, 2, 'ascii')
  let checksum = 0
  for (let i = 0; i < 512; i++) checksum += header[i]
  header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii')
  return header
}

function padTarBlock(buf: Buffer): Buffer {
  const rem = buf.length % 512
  if (rem === 0) return buf
  return Buffer.concat([buf, Buffer.alloc(512 - rem, 0)])
}

function makePaxTarGz(entries: Array<{ path: string; content: string; usePax?: boolean }>): Buffer {
  const chunks: Buffer[] = []
  for (const entry of entries) {
    const body = Buffer.from(entry.content, 'utf8')
    if (entry.usePax) {
      const payload = `path=${entry.path}\n`
      // 计算 PAX 记录长度 "<len> path=...\n"
      let len = Buffer.byteLength(payload) + 3
      while (Buffer.byteLength(`${len} ${payload}`) !== len) {
        len = Buffer.byteLength(`${len} ${payload}`)
      }
      const paxBuf = Buffer.from(`${len} ${payload}`, 'utf8')
      chunks.push(buildTarHeader('PaxHeader/entry', paxBuf.length, 'x'))
      chunks.push(padTarBlock(paxBuf))
      chunks.push(buildTarHeader('truncated-name', body.length, '0'))
    } else {
      chunks.push(buildTarHeader(entry.path, body.length, '0'))
    }
    chunks.push(padTarBlock(body))
  }
  chunks.push(Buffer.alloc(1024, 0))
  return zlib.gzipSync(Buffer.concat(chunks))
}

test('runtime manifest writes and reads atomically under TUOTU_HOME_DIR', () => {
  const written = writeRuntimeManifest({
    port: 45678,
    dataDir: path.join(tmpRoot, 'user-data'),
    version: '1.1.0',
    mode: 'desktop',
  })
  assert.ok(written)
  assert.equal(written.baseUrl, 'http://127.0.0.1:45678')
  assert.equal(written.apiUrl, 'http://127.0.0.1:45678/api/v1')

  const loaded = readRuntimeManifest()
  assert.ok(loaded)
  assert.equal(loaded.port, 45678)
  assert.equal(loaded.mode, 'desktop')
  assert.equal(loaded.version, '1.1.0')
  assert.equal(loaded.dataDir, path.resolve(tmpRoot, 'user-data'))
})

test('GET/POST /skills/external detects agents, installs skills + pds CLI, and detects drift updates', async () => {
  // 1. 初始状态：检测出 4 个外部 Agent，技能均未安装
  const statusRes1 = await app.request('/api/v1/skills/external/status')
  assert.equal(statusRes1.status, 200)
  const st1 = (await statusRes1.json() as any).data
  assert.equal(st1.skills.length >= 4, true)
  assert.equal(st1.skills.every((s: any) => s.status === 'not_installed'), true)

  const byId = (arr: any[]) => Object.fromEntries(arr.map((a) => [a.id, a]))
  const agents1 = byId(st1.agents)
  assert.equal(agents1['claude-code'].detected, true)
  assert.equal(agents1['codex'].detected, true)
  assert.equal(agents1['cursor'].detected, true)
  assert.equal(agents1['antigravity'].detected, true)
  assert.equal(agents1['windsurf'].detected, false)

  // 2. 一键安装（内置版）
  const installRes = await app.request('/api/v1/skills/external/install', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ source: 'bundled' }),
  })
  assert.equal(installRes.status, 200)
  const installed = (await installRes.json() as any).data
  assert.equal(installed.source_used, 'bundled')
  assert.ok(installed.installed_skills.includes('personal-drama-studio'))
  assert.ok(installed.installed_skills.includes('blender-clay-render'))
  assert.ok(installed.installed_skills.includes('video-translate'))

  // 校验规范目录、各检测到的 Agent 目录及全局 pds CLI
  assert.equal(fs.existsSync(path.join(fakeHome, '.agents', 'skills', 'personal-drama-studio', 'SKILL.md')), true)
  assert.equal(fs.existsSync(path.join(fakeHome, '.agents', 'skills', 'video-translate', 'SKILL.md')), true)
  assert.equal(fs.existsSync(path.join(fakeHome, '.claude', 'skills', 'personal-drama-studio', 'SKILL.md')), true)
  assert.equal(fs.existsSync(path.join(fakeHome, '.claude', 'skills', 'video-translate', 'SKILL.md')), true)
  assert.equal(fs.existsSync(path.join(fakeHome, '.codex', 'skills', 'personal-drama-studio', 'SKILL.md')), true)
  assert.equal(fs.existsSync(path.join(fakeHome, '.cursor', 'skills', 'personal-drama-studio', 'SKILL.md')), true)
  assert.equal(fs.existsSync(path.join(fakeHome, '.gemini', 'config', 'skills', 'personal-drama-studio', 'SKILL.md')), true)
  assert.equal(fs.existsSync(path.join(fakeHome, '.gemini', 'config', 'skills', 'video-translate', 'SKILL.md')), true)
  assert.equal(fs.existsSync(path.join(fakeTuotuHome, 'bin', 'pds')), true)
  assert.equal(fs.existsSync(path.join(fakeTuotuHome, 'bin', 'pds.cmd')), true)

  const vtSkill = installed.status.skills.find((s: any) => s.slug === 'video-translate')
  assert.equal(vtSkill?.bundled_version, '1.4.0')
  assert.equal(vtSkill?.installed_version, '1.4.0')
  assert.equal(installed.status.skills.every((s: any) => s.status === 'up_to_date'), true)
  assert.equal(installed.status.cli.installed, true)

  // 3. 本地同版本号仅改内容注释 → 不应误报 update_available，再次安装默认跳过
  const installedSkillMd = path.join(fakeHome, '.agents', 'skills', 'personal-drama-studio', 'SKILL.md')
  const originalSkillMd = fs.readFileSync(installedSkillMd, 'utf8')
  fs.writeFileSync(installedSkillMd, `${originalSkillMd}\n<!-- same-version-local-note -->\n`, 'utf8')

  const statusSameVerRes = await app.request('/api/v1/skills/external/status')
  const stSameVer = (await statusSameVerRes.json() as any).data
  const pdsSameVer = stSameVer.skills.find((s: any) => s.slug === 'personal-drama-studio')
  assert.equal(pdsSameVer.status, 'up_to_date')
  assert.equal(pdsSameVer.installed_version, pdsSameVer.bundled_version)

  const skipInstallRes = await app.request('/api/v1/skills/external/install', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ source: 'bundled' }),
  })
  const skipInstalled = (await skipInstallRes.json() as any).data
  assert.equal(skipInstalled.installed_skills.length, 0)
  assert.ok(skipInstalled.skipped_skills.some((s: any) => s.slug === 'personal-drama-studio' && s.reason === 'up_to_date'))
  assert.ok(fs.readFileSync(installedSkillMd, 'utf8').includes('<!-- same-version-local-note -->'))

  // 4. 本地版本号低于目标版本（1.0.0 < 1.2.0）→ 识别为 update_available → 安装后升级回最新版本
  fs.writeFileSync(
    installedSkillMd,
    originalSkillMd.replace(/skill_version:\s*["']?[\d.]+["']?/, 'skill_version: "1.0.0"'),
    'utf8',
  )

  const statusRes2 = await app.request('/api/v1/skills/external/status')
  const st2 = (await statusRes2.json() as any).data
  const pdsSkill = st2.skills.find((s: any) => s.slug === 'personal-drama-studio')
  assert.equal(pdsSkill.installed_version, '1.0.0')
  assert.equal(pdsSkill.status, 'update_available')

  const updateRes = await app.request('/api/v1/skills/external/install', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ source: 'bundled' }),
  })
  assert.equal(updateRes.status, 200)
  const updated = (await updateRes.json() as any).data
  assert.deepEqual(updated.installed_skills, ['personal-drama-studio'])
  assert.equal(updated.status.skills.every((s: any) => s.status === 'up_to_date'), true)

  // 5. 本地版本号高于目标版本（2.0.0 > 1.2.0）→ 保持 up_to_date 且默认绝不降级；仅 force=true 时强制覆盖
  fs.writeFileSync(
    installedSkillMd,
    originalSkillMd.replace(/skill_version:\s*["']?[\d.]+["']?/, 'skill_version: "2.0.0"'),
    'utf8',
  )

  const statusHigherRes = await app.request('/api/v1/skills/external/status')
  const stHigher = (await statusHigherRes.json() as any).data
  const pdsHigher = stHigher.skills.find((s: any) => s.slug === 'personal-drama-studio')
  assert.equal(pdsHigher.installed_version, '2.0.0')
  assert.equal(pdsHigher.status, 'up_to_date')

  const noDowngradeRes = await app.request('/api/v1/skills/external/install', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ source: 'bundled' }),
  })
  const noDowngrade = (await noDowngradeRes.json() as any).data
  assert.equal(noDowngrade.installed_skills.length, 0)
  assert.ok(noDowngrade.skipped_skills.some((s: any) => s.slug === 'personal-drama-studio' && s.reason === 'local_newer'))
  assert.ok(fs.readFileSync(installedSkillMd, 'utf8').includes('skill_version: "2.0.0"'))

  // force=true 可显式强制重装回内置版本
  const forceRes = await app.request('/api/v1/skills/external/install', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ source: 'bundled', skills: ['personal-drama-studio'], force: true }),
  })
  const forced = (await forceRes.json() as any).data
  assert.deepEqual(forced.installed_skills, ['personal-drama-studio'])
  assert.equal(
    forced.status.skills.find((s: any) => s.slug === 'personal-drama-studio')?.installed_version,
    pdsSameVer.bundled_version,
  )

  // 6. 模拟远程仓库：仅当本地版本低于远程仓库版本（1.4.0 < 1.5.0）时才标为需要更新并更新该技能
  const fakeRemoteDir = path.join(tmpRoot, 'remote-skills')
  fs.cpSync(path.join(fakeHome, '.agents', 'skills'), fakeRemoteDir, { recursive: true })
  const remotePdsMd = path.join(fakeRemoteDir, 'personal-drama-studio', 'SKILL.md')
  fs.writeFileSync(
    remotePdsMd,
    originalSkillMd.replace(/skill_version:\s*["']?[\d.]+["']?/, 'skill_version: "1.5.0"'),
    'utf8',
  )
  fs.writeFileSync(
    path.join(fakeRemoteDir, 'manifest.json'),
    JSON.stringify({
      schema_version: 1,
      pack_version: '1.5.0',
      skills: {
        'blender-clay-render': { name: 'blender-clay-render', version: '1.3.0' },
        'happywan-clay-render': { name: 'happywan-clay-render', version: '0.7.1' },
        'personal-drama-studio': { name: 'personal-drama-studio', version: '1.5.0' },
        'seed-audio-1-5-pe': { name: 'seed-audio-1-5-pe', version: '0.0.1' },
        'video-translate': { name: 'video-translate', version: '1.4.0' },
      },
    }, null, 2),
    'utf8',
  )
  process.env.EXTERNAL_SKILLS_REMOTE_DIR = fakeRemoteDir
  try {
    const remoteStatusRes = await app.request('/api/v1/skills/external/status?check_remote=1&refresh=1')
    const remoteSt = (await remoteStatusRes.json() as any).data
    assert.equal(remoteSt.remote.checked, true)
    assert.equal(remoteSt.remote.reachable, true)
    assert.equal(remoteSt.remote.pack_version, '1.5.0')

    const remotePds = remoteSt.skills.find((s: any) => s.slug === 'personal-drama-studio')
    const remoteBlender = remoteSt.skills.find((s: any) => s.slug === 'blender-clay-render')
    assert.equal(remotePds.remote_version, '1.5.0')
    assert.equal(remotePds.remote_update_available, true)
    assert.equal(remotePds.status, 'update_available')
    assert.equal(remoteBlender.remote_version, '1.3.0')
    assert.equal(remoteBlender.remote_update_available, false)
    assert.equal(remoteBlender.status, 'up_to_date')

    const ghInstallRes = await app.request('/api/v1/skills/external/install', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ source: 'github' }),
    })
    const ghInstalled = (await ghInstallRes.json() as any).data
    assert.deepEqual(ghInstalled.installed_skills, ['personal-drama-studio'])
    assert.ok(ghInstalled.skipped_skills.some((s: any) => s.slug === 'blender-clay-render' && s.reason === 'up_to_date'))
    assert.equal(
      ghInstalled.status.skills.find((s: any) => s.slug === 'personal-drama-studio')?.installed_version,
      '1.5.0',
    )
    assert.equal(ghInstalled.status.skills.every((s: any) => s.status === 'up_to_date'), true)
  } finally {
    delete process.env.EXTERNAL_SKILLS_REMOTE_DIR
  }
})

test('compareSkillVersions and isTargetSkillNewer enforce strict local < target update rule', () => {
  assert.ok(compareSkillVersions('1.0.0', '1.2.0') < 0)
  assert.ok(compareSkillVersions('1.10.0', '1.2.0') > 0)
  assert.equal(compareSkillVersions('v1.2.0', '1.2.0'), 0)
  assert.ok(compareSkillVersions('1.2.0-beta.1', '1.2.0') < 0)

  assert.equal(isTargetSkillNewer('1.1.0', '1.2.0'), true)
  assert.equal(isTargetSkillNewer('1.2.0', '1.2.0'), false)
  assert.equal(isTargetSkillNewer('1.3.0', '1.2.0'), false)
  assert.equal(isTargetSkillNewer(null, '1.2.0'), true)
  assert.equal(isTargetSkillNewer('1.2.0', null), false)
})

test('extractAgentSkillsFromTarGzBuffer handles >100 byte PAX paths and blocks path traversal', () => {
  const longPath =
    'tuotu-drama-releases-main/.agents/skills/blender-clay-render/references/very-long-nested-directory-for-pax-header-testing/blender5-happywan-reference-extended.md'
  assert.ok(longPath.length > 100)

  const gz = makePaxTarGz([
    { path: longPath, content: '# PAX Long Path OK\n', usePax: true },
    { path: 'tuotu-drama-releases-main/.agents/skills/../../evil.txt', content: 'blocked', usePax: true },
    { path: 'tuotu-drama-releases-main/README.md', content: 'ignored' },
  ])

  const outDir = path.join(tmpRoot, 'tar-extract')
  const files = extractAgentSkillsFromTarGzBuffer(gz, outDir)
  assert.equal(files.length, 1)
  assert.equal(
    fs.readFileSync(
      path.join(outDir, 'blender-clay-render/references/very-long-nested-directory-for-pax-header-testing/blender5-happywan-reference-extended.md'),
      'utf8',
    ),
    '# PAX Long Path OK\n',
  )
  assert.equal(fs.existsSync(path.join(tmpRoot, 'evil.txt')), false)
})
