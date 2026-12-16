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

export function syncReleaseSkills(options = {}) {
  const repo = options.repo || process.env.RELEASE_REPO || process.env.GITHUB_REPO || 'xpfyg/tuotu-drama-releases'
  const tag = options.tag || ''
  const syncReadme = Boolean(options.syncReadme)
  const dryRun = Boolean(options.dryRun)
  const token = cleanToken(options.token || process.env.GH_TOKEN || process.env.RELEASE_REPO_TOKEN || process.env.GITHUB_TOKEN)

  if (!fs.existsSync(SKILLS_SRC)) {
    throw new Error(`未找到源技能目录: ${SKILLS_SRC}`)
  }

  refreshSkillsManifest(SKILLS_SRC)

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuotu-release-skills-'))
  try {
    console.log(`[skills-sync] 同步 .agents/skills → ${repo} (branch: main)${dryRun ? ' [dry-run]' : ''} …`)

    try {
      if (token) {
        const cloneUrl = `https://x-access-token:${token}@github.com/${repo}.git`
        execFileSync('git', ['clone', '--depth', '1', '--branch', 'main', cloneUrl, tmpDir], {
          stdio: ['ignore', 'pipe', 'pipe'],
        })
      } else {
        execFileSync('gh', ['repo', 'clone', repo, tmpDir, '--', '--depth=1', '--branch=main'], {
          stdio: ['ignore', 'pipe', 'pipe'],
        })
      }
    } catch (err) {
      const msg = redactToken(err?.stderr?.toString() || err?.message || err, token)
      throw new Error(`克隆目标仓库 ${repo} 失败: ${msg}`)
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
      execFileSync('git', ['push', 'origin', 'HEAD:main'], { cwd: tmpDir, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (err) {
      const msg = redactToken(err?.stderr?.toString() || err?.message || err, token)
      throw new Error(`推送 ${repo} main 分支失败: ${msg}`)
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
  })
}
