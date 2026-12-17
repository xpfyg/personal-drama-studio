/**
 * 将项目根目录 .agents/skills（及可选 README.md）同步推送到公开分发仓库（默认 xpfyg/tuotu-drama-releases）。
 *
 * 用法：
 *   node desktop/scripts/sync-release-skills.mjs [--repo xpfyg/tuotu-drama-releases] [--tag v1.1.0] [--sync-readme] [--dry-run]
 *
 * 鉴权：
 *   - CI / 跨仓库发布：读取环境变量 GH_TOKEN / RELEASE_REPO_TOKEN / GITHUB_TOKEN，走 HTTPS x-access-token 克隆推送（绝不打印 token）。
 *   - 本地开发发布：未设置 token 时自动调用已登录的 `gh repo clone` 克隆并推送。
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DESKTOP = path.resolve(__dirname, '..')
const REPO_ROOT = path.resolve(DESKTOP, '..')
const SKILLS_SRC = path.join(REPO_ROOT, '.agents', 'skills')
const README_TEMPLATE = path.join(DESKTOP, 'assets', 'release-repo-README.md')
const README_MEDIA_SRC = path.join(DESKTOP, 'assets', 'release-media')

function cleanToken(raw) {
  return String(raw || '')
    .replace(/[\r\n]/g, '')
    .trim()
    .replace(/^["']|["']$/g, '')
    .replace(/^(?:Bearer|Token)\s+/i, '')
}

function redactToken(text, token) {
  if (!token) return String(text || '')
  return String(text || '').split(token).join('***')
}

function isIgnoredEntry(name) {
  return name === '.DS_Store' || name === '__pycache__' || name.endsWith('.pyc') || name.endsWith('.log')
}

function normalizeSkillVersion(raw) {
  const cleaned = String(raw || '').trim().replace(/^["']|["']$/g, '').replace(/^[vV]/, '').trim()
  if (!cleaned || !/^\d+(?:\.\d+)*(?:-[0-9A-Za-z.-]+)?$/.test(cleaned)) return null
  return cleaned
}

function compareSkillVersions(a, b) {
  const splitVer = (v) => {
    const [core, pre = ''] = String(v).split('-', 2)
    return { nums: core.split('.').map((n) => parseInt(n, 10) || 0), pre }
  }
  const pa = splitVer(a)
  const pb = splitVer(b)
  const len = Math.max(pa.nums.length, pb.nums.length)
  for (let i = 0; i < len; i++) {
    const d = (pa.nums[i] || 0) - (pb.nums[i] || 0)
    if (d !== 0) return d
  }
  if (!pa.pre && pb.pre) return 1
  if (pa.pre && !pb.pre) return -1
  return pa.pre.localeCompare(pb.pre)
}

function parseSkillMetaFromMd(skillMdPath, fallbackSlug) {
  const raw = fs.readFileSync(skillMdPath, 'utf8')
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw)?.[1] || ''
  const lines = fm.split(/\r?\n/)
  let name = fallbackSlug
  let version = null
  let inMetadata = false
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (/^[A-Za-z0-9_-]+:/.test(line)) {
      inMetadata = /^metadata:\s*$/.test(line.trim())
    }
    const nameMatch = /^name:\s*(.+)$/.exec(line)
    if (nameMatch) {
      name = nameMatch[1].trim().replace(/^["']|["']$/g, '') || fallbackSlug
      continue
    }
    const topVer = /^(?:version|skill_version):\s*(.+)$/.exec(line)
    if (topVer && !version) {
      version = normalizeSkillVersion(topVer[1])
      continue
    }
    if (inMetadata) {
      const metaVer = /^\s+(?:skill_version|version):\s*(.+)$/.exec(line)
      if (metaVer) {
        version = normalizeSkillVersion(metaVer[1]) || version
      }
    }
  }
  return { name, version }
}

export function refreshSkillsManifest(skillsDir = SKILLS_SRC) {
  const entries = fs.readdirSync(skillsDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith('.') && !isIgnoredEntry(e.name))
    .sort((a, b) => a.name.localeCompare(b.name))
  const skills = {}
  let packVersion = null
  for (const entry of entries) {
    const skillMd = path.join(skillsDir, entry.name, 'SKILL.md')
    if (!fs.existsSync(skillMd)) continue
    const meta = parseSkillMetaFromMd(skillMd, entry.name)
    if (!meta.version) {
      throw new Error(`技能 ${entry.name} 缺少有效版本号（请在 SKILL.md frontmatter 中配置 metadata.skill_version）`)
    }
    skills[entry.name] = { name: meta.name, version: meta.version }
    if (!packVersion || compareSkillVersions(meta.version, packVersion) > 0) {
      packVersion = meta.version
    }
  }
  const manifest = {
    schema_version: 1,
    pack_version: packVersion || '1.0.0',
    skills,
  }
  fs.writeFileSync(path.join(skillsDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8')
  return manifest
}

function gitBlobSha(buf) {
  return crypto.createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex')
}

function collectLocalFiles(rootDir, repoPrefix) {
  const results = []
  const walk = (absDir, relPrefix) => {
    const entries = fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (isIgnoredEntry(entry.name)) continue
      const absPath = path.join(absDir, entry.name)
      const relPosix = relPrefix ? `${relPrefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        walk(absPath, relPosix)
      } else if (entry.isFile()) {
        const stat = fs.statSync(absPath)
        const mode = (stat.mode & 0o111) ? '100755' : '100644'
        results.push({
          path: `${repoPrefix}/${relPosix}`,
          buf: fs.readFileSync(absPath),
          mode,
        })
      }
    }
  }
  walk(rootDir, '')
  return results
}

function ghApiJson(endpoint, { method = 'GET', body, token } = {}) {
  const args = ['api', '--method', method, endpoint]
  if (body !== undefined) {
    args.push('--input', '-')
  }
  const env = token ? { ...process.env, GH_TOKEN: token } : process.env
  const out = execFileSync('gh', args, {
    input: body !== undefined ? JSON.stringify(body) : undefined,
    encoding: 'utf8',
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  return JSON.parse(out)
}

export function syncReleaseSkillsViaGhApi(options = {}) {
  const repo = options.repo || process.env.RELEASE_REPO || process.env.GITHUB_REPO || 'xpfyg/tuotu-drama-releases'
  const tag = options.tag || ''
  const syncReadme = Boolean(options.syncReadme)
  const dryRun = Boolean(options.dryRun)
  const token = cleanToken(options.token || process.env.GH_TOKEN || process.env.RELEASE_REPO_TOKEN || process.env.GITHUB_TOKEN)

  const ref = ghApiJson(`repos/${repo}/git/ref/heads/main`, { token })
  const parentSha = ref?.object?.sha
  if (!parentSha) {
    throw new Error(`无法获取 ${repo} main 分支最新提交 SHA`)
  }
  const parentCommit = ghApiJson(`repos/${repo}/git/commits/${parentSha}`, { token })
  const baseTreeSha = parentCommit?.tree?.sha
  if (!baseTreeSha) {
    throw new Error(`无法获取 ${repo} 提交 ${parentSha} 的 tree SHA`)
  }
  const remoteTree = ghApiJson(`repos/${repo}/git/trees/${baseTreeSha}?recursive=1`, { token })
  if (remoteTree?.truncated) {
    throw new Error('远程 Git Tree 过大 (truncated=true)，无法使用 API 模式同步')
  }

  const remoteEntries = new Map()
  for (const entry of remoteTree?.tree || []) {
    if (entry.type === 'tree') continue
    remoteEntries.set(entry.path, { mode: entry.mode, type: entry.type, sha: entry.sha })
  }

  const desiredFiles = new Map()
  for (const file of collectLocalFiles(SKILLS_SRC, '.agents/skills')) {
    desiredFiles.set(file.path, { ...file, localSha: gitBlobSha(file.buf) })
  }

  const shouldSyncReadme = syncReadme || !remoteEntries.has('README.md')
  if (shouldSyncReadme && fs.existsSync(README_TEMPLATE)) {
    const buf = fs.readFileSync(README_TEMPLATE)
    desiredFiles.set('README.md', { path: 'README.md', buf, mode: '100644', localSha: gitBlobSha(buf) })
  }

  const shouldSyncMedia = shouldSyncReadme && fs.existsSync(README_MEDIA_SRC)
  if (shouldSyncMedia) {
    for (const file of collectLocalFiles(README_MEDIA_SRC, 'assets')) {
      desiredFiles.set(file.path, { ...file, localSha: gitBlobSha(file.buf) })
    }
  }

  const isManagedPath = (p) =>
    p.startsWith('.agents/skills/') ||
    (shouldSyncReadme && p === 'README.md') ||
    (shouldSyncMedia && p.startsWith('assets/'))

  const changes = []
  for (const p of Array.from(remoteEntries.keys()).sort()) {
    if (isManagedPath(p) && !desiredFiles.has(p)) {
      changes.push(`D  ${p}`)
    }
  }
  for (const [p, file] of Array.from(desiredFiles.entries()).sort((a, b) => a[0].localeCompare(b[0]))) {
    const prev = remoteEntries.get(p)
    if (!prev) {
      changes.push(`A  ${p}`)
    } else if (prev.sha !== file.localSha || prev.mode !== file.mode) {
      changes.push(`M  ${p}`)
    }
  }

  if (changes.length === 0) {
    console.log(`  ✓ ${repo} 的 .agents/skills${syncReadme ? ' 与 README.md' : ''} 已是最新，无需提交`)
    return { changed: false, repo, via: 'gh-api' }
  }

  console.log('  变更文件:')
  for (const line of changes) {
    console.log(`    ${line}`)
  }

  if (dryRun) {
    console.log('  [dry-run] 跳过 commit 与 push')
    return { changed: true, dryRun: true, repo, via: 'gh-api' }
  }

  const newTree = []
  for (const [p, entry] of remoteEntries.entries()) {
    if (!isManagedPath(p)) {
      newTree.push({ path: p, mode: entry.mode, type: entry.type, sha: entry.sha })
    }
  }
  for (const [p, file] of desiredFiles.entries()) {
    const prev = remoteEntries.get(p)
    let sha = file.localSha
    if (!prev || prev.sha !== file.localSha || prev.mode !== file.mode) {
      const createdBlob = ghApiJson(`repos/${repo}/git/blobs`, {
        method: 'POST',
        body: { content: file.buf.toString('base64'), encoding: 'base64' },
        token,
      })
      sha = createdBlob.sha
    }
    newTree.push({ path: p, mode: file.mode, type: 'blob', sha })
  }

  const createdTree = ghApiJson(`repos/${repo}/git/trees`, {
    method: 'POST',
    body: { tree: newTree },
    token,
  })
  const commitMsg = syncReadme
    ? `docs(skills): update README and sync .agents/skills${tag ? ` for ${tag}` : ''}`
    : `chore(skills): sync .agents/skills${tag ? ` for ${tag}` : ''}`
  const createdCommit = ghApiJson(`repos/${repo}/git/commits`, {
    method: 'POST',
    body: { message: commitMsg, tree: createdTree.sha, parents: [parentSha] },
    token,
  })
  ghApiJson(`repos/${repo}/git/refs/heads/main`, {
    method: 'PATCH',
    body: { sha: createdCommit.sha, force: false },
    token,
  })

  console.log(`  ✓ 已通过 GitHub API 同步推送到 https://github.com/${repo}/tree/main/.agents/skills`)
  return { changed: true, repo, via: 'gh-api' }
}

export function syncReleaseSkills(options = {}) {
  const repo = options.repo || process.env.RELEASE_REPO || process.env.GITHUB_REPO || 'xpfyg/tuotu-drama-releases'
  const tag = options.tag || ''
  const syncReadme = Boolean(options.syncReadme)
  const dryRun = Boolean(options.dryRun)
  const viaApi = Boolean(options.viaApi)
  const token = cleanToken(options.token || process.env.GH_TOKEN || process.env.RELEASE_REPO_TOKEN || process.env.GITHUB_TOKEN)

  if (!fs.existsSync(SKILLS_SRC)) {
    throw new Error(`未找到源技能目录: ${SKILLS_SRC}`)
  }

  refreshSkillsManifest(SKILLS_SRC)

  if (viaApi) {
    console.log(`[skills-sync] 通过 GitHub API 同步 .agents/skills → ${repo} (branch: main)${dryRun ? ' [dry-run]' : ''} …`)
    return syncReleaseSkillsViaGhApi({ repo, tag, syncReadme, dryRun, token })
  }

  const gitEnv = {
    ...process.env,
    GIT_HTTP_LOW_SPEED_LIMIT: '1000',
    GIT_HTTP_LOW_SPEED_TIME: '15',
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuotu-release-skills-'))
  try {
    console.log(`[skills-sync] 同步 .agents/skills → ${repo} (branch: main)${dryRun ? ' [dry-run]' : ''} …`)

    try {
      if (token) {
        const cloneUrl = `https://x-access-token:${token}@github.com/${repo}.git`
        execFileSync('git', ['clone', '--depth', '1', '--branch', 'main', cloneUrl, tmpDir], {
          stdio: ['ignore', 'pipe', 'pipe'],
          env: gitEnv,
        })
      } else {
        execFileSync('gh', ['repo', 'clone', repo, tmpDir, '--', '--depth=1', '--branch=main'], {
          stdio: ['ignore', 'pipe', 'pipe'],
          env: gitEnv,
        })
      }
    } catch (err) {
      const msg = redactToken(err?.stderr?.toString() || err?.message || err, token)
      console.warn(`[skills-sync] git 直连失败，自动回退至 gh api (Git Data API) 同步… (${msg.split('\n')[0]})`)
      try {
        return syncReleaseSkillsViaGhApi({ repo, tag, syncReadme, dryRun, token })
      } catch (apiErr) {
        const apiMsg = redactToken(apiErr?.stderr?.toString() || apiErr?.message || apiErr, token)
        throw new Error(`克隆目标仓库 ${repo} 失败: ${msg}\n且 gh api 回退失败: ${apiMsg}`)
      }
    }

    // 1. 全量同步 .agents/skills（先清空旧目录避免残留废弃文件；绝不写入 skills-lock.json）
    const destSkills = path.join(tmpDir, '.agents', 'skills')
    fs.rmSync(destSkills, { recursive: true, force: true })
    fs.mkdirSync(path.dirname(destSkills), { recursive: true })
    fs.cpSync(SKILLS_SRC, destSkills, {
      recursive: true,
      force: true,
      filter: (src) => !isIgnoredEntry(path.basename(src)),
    })

    // 2. 按需同步 README.md 及其配图资源（assets/）
    const destReadme = path.join(tmpDir, 'README.md')
    const shouldSyncReadme = syncReadme || !fs.existsSync(destReadme)
    if (shouldSyncReadme && fs.existsSync(README_TEMPLATE)) {
      fs.copyFileSync(README_TEMPLATE, destReadme)
    }
    const destMedia = path.join(tmpDir, 'assets')
    const shouldSyncMedia = shouldSyncReadme && fs.existsSync(README_MEDIA_SRC)
    if (shouldSyncMedia) {
      fs.rmSync(destMedia, { recursive: true, force: true })
      fs.cpSync(README_MEDIA_SRC, destMedia, {
        recursive: true,
        force: true,
        filter: (src) => !isIgnoredEntry(path.basename(src)),
      })
    }

    const addPaths = ['.agents/skills']
    if (shouldSyncReadme) addPaths.push('README.md')
    if (shouldSyncMedia) addPaths.push('assets')
    execFileSync('git', ['add', '-A', ...addPaths], { cwd: tmpDir, stdio: 'pipe' })

    const status = execFileSync('git', ['status', '--porcelain'], { cwd: tmpDir, encoding: 'utf8' }).trim()
    if (!status) {
      console.log(`  ✓ ${repo} 的 .agents/skills${syncReadme ? ' 与 README.md' : ''} 已是最新，无需提交`)
      return { changed: false, repo }
    }

    console.log('  变更文件:')
    for (const line of status.split('\n')) {
      console.log(`    ${line}`)
    }

    if (dryRun) {
      console.log('  [dry-run] 跳过 commit 与 push')
      return { changed: true, dryRun: true, repo }
    }

    // 确保 CI 环境下有 git 提交者信息
    const hasName = (() => {
      try { return Boolean(execFileSync('git', ['config', 'user.name'], { cwd: tmpDir, encoding: 'utf8' }).trim()) } catch { return false }
    })()
    const hasEmail = (() => {
      try { return Boolean(execFileSync('git', ['config', 'user.email'], { cwd: tmpDir, encoding: 'utf8' }).trim()) } catch { return false }
    })()
    if (!hasName) {
      execFileSync('git', ['config', 'user.name', 'github-actions[bot]'], { cwd: tmpDir, stdio: 'pipe' })
    }
    if (!hasEmail) {
      execFileSync('git', ['config', 'user.email', '41898282+github-actions[bot]@users.noreply.github.com'], { cwd: tmpDir, stdio: 'pipe' })
    }

    const commitMsg = syncReadme
      ? `docs(skills): update README and sync .agents/skills${tag ? ` for ${tag}` : ''}`
      : `chore(skills): sync .agents/skills${tag ? ` for ${tag}` : ''}`
    execFileSync('git', ['commit', '-m', commitMsg], { cwd: tmpDir, stdio: 'pipe' })

    try {
      execFileSync('git', ['push', 'origin', 'HEAD:main'], { cwd: tmpDir, stdio: ['ignore', 'pipe', 'pipe'], env: gitEnv })
    } catch (err) {
      const msg = redactToken(err?.stderr?.toString() || err?.message || err, token)
      console.warn(`[skills-sync] git push 失败，自动回退至 gh api (Git Data API) 同步… (${msg.split('\n')[0]})`)
      try {
        return syncReleaseSkillsViaGhApi({ repo, tag, syncReadme, dryRun, token })
      } catch (apiErr) {
        const apiMsg = redactToken(apiErr?.stderr?.toString() || apiErr?.message || apiErr, token)
        throw new Error(`推送 ${repo} main 分支失败: ${msg}\n且 gh api 回退失败: ${apiMsg}`)
      }
    }

    console.log(`  ✓ 已同步推送到 https://github.com/${repo}/tree/main/.agents/skills`)
    return { changed: true, repo }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

// 作为 CLI 直接运行时解析参数执行
const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isDirectRun) {
  const argv = process.argv.slice(2)
  const argOf = (flag) => {
    const i = argv.indexOf(flag)
    return i >= 0 ? argv[i + 1] : undefined
  }
  syncReleaseSkills({
    repo: argOf('--repo'),
    tag: argOf('--tag'),
    syncReadme: argv.includes('--sync-readme'),
    dryRun: argv.includes('--dry-run'),
    viaApi: argv.includes('--via-api'),
  })
}
