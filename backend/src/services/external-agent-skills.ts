/**
 * 外部 AI Agent 技能包（.agents/skills）一键安装、状态检测与在线更新服务
 *
 * 解决桌面安装包（.dmg/.exe）与非源码目录下，Claude Code / Codex / Cursor / Antigravity /
 * Gemini CLI / Windsurf / Trae 等外部 Agent 无法自动发现工作台 `.agents/skills`
 * 以及缺少全局 `pds` CLI 的问题。
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import zlib from 'node:zlib'
import { fetchWithDomesticFallback } from '../utils/domestic-mirror.js'
import { getRuntimeManifestPath, getTuotuHomeDir, readRuntimeManifest } from '../utils/runtime-manifest.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

export const DEFAULT_RELEASE_SKILLS_REPO = 'xpfyg/tuotu-drama-releases'

/** 已合并/下线的历史外部技能目录：一键安装/更新时自动清理本机遗留副本与软链 */
export const DEPRECATED_EXTERNAL_SKILL_SLUGS = [
  'happywan-clay-render',
  'blender-clay-render',
  'seed-audio-1-5-pe',
  'video-translate',
] as const

export interface ExternalAgentDef {
  id: string
  name: string
  isCanonical?: boolean
  resolveSkillsDir: (home: string) => string
  detect: (home: string) => boolean
}

export interface ExternalSkillItemStatus {
  slug: string
  name: string
  description: string
  file_count: number
  version: string | null
  bundled_version: string | null
  installed_version: string | null
  remote_version: string | null
  target_version: string | null
  bundled_hash: string | null
  installed_hash: string | null
  bundled_update_available: boolean
  remote_update_available: boolean
  status: 'not_installed' | 'up_to_date' | 'update_available'
}

export interface ExternalAgentTargetStatus {
  id: string
  name: string
  skills_dir: string
  is_canonical: boolean
  detected: boolean
  installed_count: number
  total_skills: number
  up_to_date: boolean
}

export interface ExternalSkillsRemoteStatus {
  checked: boolean
  reachable: boolean
  repo: string
  pack_version: string | null
  error?: string
}

export interface ExternalAgentSkillsStatus {
  bundled_dir: string | null
  canonical_dir: string
  release_repo: string
  npx_command: string
  pack_version: string | null
  remote: ExternalSkillsRemoteStatus
  skills: ExternalSkillItemStatus[]
  agents: ExternalAgentTargetStatus[]
  cli: {
    installed: boolean
    bin_dir: string
    pds_path: string
    pds_cmd_path: string
    local_bin_symlink: string | null
    bundle_available: boolean
    runtime_manifest_path: string
    runtime_url: string | null
  }
}

export interface GetExternalSkillsStatusOptions {
  checkRemote?: boolean
  forceRefresh?: boolean
  repo?: string
}

export interface InstallExternalSkillsOptions {
  source?: 'bundled' | 'github'
  agents?: string[]
  skills?: string[]
  repo?: string
  force?: boolean
}

export interface SkippedExternalSkillItem {
  slug: string
  installed_version: string | null
  source_version: string | null
  reason: 'up_to_date' | 'local_newer'
}

export interface InstallExternalSkillsResult {
  source_used: 'bundled' | 'github'
  installed_skills: string[]
  skipped_skills: SkippedExternalSkillItem[]
  synced_agents: Array<{ id: string; name: string; skills_dir: string; mode: 'canonical' | 'symlink' | 'copy' }>
  cli_path: string
  status: ExternalAgentSkillsStatus
}

function getProjectRoot(): string {
  const candidateTwoUp = path.resolve(__dirname, '../..')
  return path.basename(candidateTwoUp) === 'backend'
    ? path.resolve(__dirname, '../../..')
    : candidateTwoUp
}

export function getExternalSkillsHomeDir(): string {
  return process.env.EXTERNAL_SKILLS_HOME_DIR?.trim() || os.homedir()
}

export function getReleaseSkillsRepo(): string {
  return process.env.RELEASE_SKILLS_REPO?.trim() || DEFAULT_RELEASE_SKILLS_REPO
}

export function resolveBundledAgentSkillsDir(): string | null {
  const root = getProjectRoot()
  const candidates = [
    process.env.AGENT_SKILLS_DIR?.trim(),
    path.join(root, '.agents', 'skills'),
    path.join(root, 'agent-skills'),
  ].filter(Boolean) as string[]
  for (const dir of candidates) {
    if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) return dir
  }
  return null
}

function resolveBundledPdsCli(): { bundlePath: string | null; repoWrapperPath: string | null } {
  const explicit = process.env.PDS_CLI_BUNDLE?.trim()
  if (explicit && fs.existsSync(explicit) && fs.statSync(explicit).isFile()) {
    return { bundlePath: explicit, repoWrapperPath: null }
  }
  const root = getProjectRoot()
  const bundleCandidates = [
    path.join(root, 'pds-cli', 'pds.mjs'),
    path.join(root, 'desktop', 'build', 'pds.mjs'),
    path.join(root, 'backend', 'dist', 'entry', 'pds.mjs'),
  ]
  const existing = bundleCandidates
    .filter((p) => fs.existsSync(p) && fs.statSync(p).isFile())
    .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)
  if (existing.length > 0) {
    return { bundlePath: existing[0], repoWrapperPath: null }
  }
  const repoWrapper = path.join(root, 'pds')
  return {
    bundlePath: null,
    repoWrapperPath: fs.existsSync(repoWrapper) ? repoWrapper : null,
  }
}

function getConfigHome(home: string): string {
  return process.env.XDG_CONFIG_HOME?.trim() || path.join(home, '.config')
}

function getOpenClawDir(home: string): string {
  if (fs.existsSync(path.join(home, '.openclaw'))) return path.join(home, '.openclaw', 'skills')
  if (fs.existsSync(path.join(home, '.clawdbot'))) return path.join(home, '.clawdbot', 'skills')
  if (fs.existsSync(path.join(home, '.moltbot'))) return path.join(home, '.moltbot', 'skills')
  return path.join(home, '.openclaw', 'skills')
}

export const EXTERNAL_AGENT_TARGETS: ExternalAgentDef[] = [
  {
    id: 'universal',
    name: '通用规范 (.agents/skills · Codex / Cline / Warp / Zed)',
    isCanonical: true,
    resolveSkillsDir: (home) => path.join(home, '.agents', 'skills'),
    detect: () => true,
  },
  {
    id: 'claude-code',
    name: 'Claude Code',
    resolveSkillsDir: (home) => path.join(process.env.CLAUDE_CONFIG_DIR?.trim() || path.join(home, '.claude'), 'skills'),
    detect: (home) => fs.existsSync(process.env.CLAUDE_CONFIG_DIR?.trim() || path.join(home, '.claude')),
  },
  {
    id: 'codex',
    name: 'OpenAI Codex',
    resolveSkillsDir: (home) => path.join(process.env.CODEX_HOME?.trim() || path.join(home, '.codex'), 'skills'),
    detect: (home) => fs.existsSync(process.env.CODEX_HOME?.trim() || path.join(home, '.codex')),
  },
  {
    id: 'cursor',
    name: 'Cursor',
    resolveSkillsDir: (home) => path.join(home, '.cursor', 'skills'),
    detect: (home) => fs.existsSync(path.join(home, '.cursor')),
  },
  {
    id: 'antigravity',
    name: 'Antigravity',
    resolveSkillsDir: (home) => path.join(home, '.gemini', 'config', 'skills'),
    detect: (home) =>
      fs.existsSync(path.join(home, '.gemini', 'antigravity'))
      || fs.existsSync(path.join(home, '.gemini', 'antigravity-ide'))
      || fs.existsSync(path.join(home, '.gemini', 'config')),
  },
  {
    id: 'gemini-cli',
    name: 'Gemini CLI',
    resolveSkillsDir: (home) => path.join(home, '.gemini', 'skills'),
    detect: (home) => fs.existsSync(path.join(home, '.gemini')),
  },
  {
    id: 'windsurf',
    name: 'Windsurf',
    resolveSkillsDir: (home) => path.join(home, '.codeium', 'windsurf', 'skills'),
    detect: (home) => fs.existsSync(path.join(home, '.codeium', 'windsurf')),
  },
  {
    id: 'trae',
    name: 'Trae',
    resolveSkillsDir: (home) => path.join(home, '.trae', 'skills'),
    detect: (home) => fs.existsSync(path.join(home, '.trae')),
  },
  {
    id: 'trae-cn',
    name: 'Trae CN',
    resolveSkillsDir: (home) => path.join(home, '.trae-cn', 'skills'),
    detect: (home) => fs.existsSync(path.join(home, '.trae-cn')),
  },
  {
    id: 'github-copilot',
    name: 'GitHub Copilot',
    resolveSkillsDir: (home) => path.join(home, '.copilot', 'skills'),
    detect: (home) => fs.existsSync(path.join(home, '.copilot')),
  },
  {
    id: 'opencode',
    name: 'OpenCode',
    resolveSkillsDir: (home) => path.join(getConfigHome(home), 'opencode', 'skills'),
    detect: (home) => fs.existsSync(path.join(getConfigHome(home), 'opencode')),
  },
  {
    id: 'roo',
    name: 'Roo Code',
    resolveSkillsDir: (home) => path.join(home, '.roo', 'skills'),
    detect: (home) => fs.existsSync(path.join(home, '.roo')),
  },
  {
    id: 'openclaw',
    name: 'OpenClaw',
    resolveSkillsDir: (home) => getOpenClawDir(home),
    detect: (home) =>
      fs.existsSync(path.join(home, '.openclaw'))
      || fs.existsSync(path.join(home, '.clawdbot'))
      || fs.existsSync(path.join(home, '.moltbot')),
  },
  {
    id: 'deepseek-harness',
    name: 'DeepSeek Harness (DSH)',
    resolveSkillsDir: (home) => path.join(home, '.dsh', 'skills'),
    detect: (home) => fs.existsSync(path.join(home, '.dsh')),
  },
]

function isIgnoredEntry(name: string): boolean {
  return name === '.DS_Store' || name === '__pycache__' || name.endsWith('.pyc') || name === '.git'
}

export function computeSkillTreeHash(skillDir: string): { hash: string; fileCount: number } | null {
  try {
    if (!fs.existsSync(skillDir) || !fs.statSync(skillDir).isDirectory()) return null
    const relFiles: string[] = []
    const walk = (dir: string, prefix: string) => {
      const entries = fs.readdirSync(dir, { withFileTypes: true })
      for (const entry of entries) {
        if (isIgnoredEntry(entry.name)) continue
        const full = path.join(dir, entry.name)
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name
        const st = fs.statSync(full)
        if (st.isDirectory()) {
          walk(full, rel)
        } else if (st.isFile()) {
          relFiles.push(rel)
        }
      }
    }
    walk(skillDir, '')
    relFiles.sort()
    const outer = crypto.createHash('sha256')
    for (const rel of relFiles) {
      const fileHash = crypto.createHash('sha256').update(fs.readFileSync(path.join(skillDir, rel))).digest('hex')
      outer.update(`${rel}\0${fileHash}\n`)
    }
    return { hash: outer.digest('hex'), fileCount: relFiles.length }
  } catch {
    return null
  }
}

export function normalizeSkillVersion(raw?: string | null): string | null {
  const cleaned = String(raw ?? '')
    .trim()
    .replace(/^["']|["']$/g, '')
    .replace(/^[vV]/, '')
    .trim()
  if (!cleaned || !/^\d+(?:\.\d+)*(?:-[0-9A-Za-z.-]+)?$/.test(cleaned)) return null
  return cleaned
}

export function compareSkillVersions(a: string, b: string): number {
  const splitVer = (v: string) => {
    const norm = normalizeSkillVersion(v) || String(v).trim()
    const [core, pre = ''] = norm.split('-', 2)
    return {
      nums: core.split('.').map((n) => parseInt(n, 10) || 0),
      pre,
    }
  }
  const pa = splitVer(a)
  const pb = splitVer(b)
  const len = Math.max(pa.nums.length, pb.nums.length)
  for (let i = 0; i < len; i++) {
    const d = (pa.nums[i] ?? 0) - (pb.nums[i] ?? 0)
    if (d !== 0) return d
  }
  if (!pa.pre && pb.pre) return 1
  if (pa.pre && !pb.pre) return -1
  return pa.pre.localeCompare(pb.pre)
}

export function maxSkillVersion(...versions: Array<string | null | undefined>): string | null {
  let best: string | null = null
  for (const raw of versions) {
    const v = normalizeSkillVersion(raw)
    if (!v) continue
    if (!best || compareSkillVersions(v, best) > 0) best = v
  }
  return best
}

/**
 * 仅当本地版本号严格低于目标源版本号时返回 true（需要更新）：
 * - 双方都有版本号：仅 `installed < target` 返回 true（等于或高于均不更新）
 * - 本地无版本号旧版、目标已有版本号：返回 true（升级到有版本号版本）
 * - 本地已有版本号、目标仍是无版本号旧版：返回 false（绝不降级）
 * - 双方均无版本号：兜底比较内容 hash
 */
export function isTargetSkillNewer(
  installedVersion: string | null,
  targetVersion: string | null,
  installedHash?: string | null,
  targetHash?: string | null,
): boolean {
  const inst = normalizeSkillVersion(installedVersion)
  const target = normalizeSkillVersion(targetVersion)
  if (inst && target) {
    return compareSkillVersions(inst, target) < 0
  }
  if (!inst && target) return true
  if (inst && !target) return false
  if (installedHash && targetHash) return installedHash !== targetHash
  return false
}

function parseSkillFrontmatter(
  skillMdPath: string,
  fallbackSlug: string,
): { name: string; description: string; version: string | null } {
  try {
    const raw = fs.readFileSync(skillMdPath, 'utf8')
    const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw)?.[1] || ''
    const lines = fm.split(/\r?\n/)
    let name = fallbackSlug
    let description = ''
    let version: string | null = null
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
      const topVerMatch = /^(?:version|skill_version):\s*(.+)$/.exec(line)
      if (topVerMatch && !version) {
        version = normalizeSkillVersion(topVerMatch[1])
        continue
      }
      if (inMetadata) {
        const metaVerMatch = /^\s+(?:skill_version|version):\s*(.+)$/.exec(line)
        if (metaVerMatch) {
          version = normalizeSkillVersion(metaVerMatch[1]) || version
          continue
        }
      }
      const descMatch = /^description:\s*(.*)$/.exec(line)
      if (descMatch) {
        const val = descMatch[1].trim()
        if (val === '>' || val === '>-' || val === '|' || val === '|-') {
          const collected: string[] = []
          while (i + 1 < lines.length && /^[ \t]+/.test(lines[i + 1])) {
            i++
            collected.push(lines[i].trim())
          }
          description = collected.join(' ').trim()
        } else {
          description = val.replace(/^["']|["']$/g, '').trim()
        }
      }
    }
    return { name, description, version }
  } catch {
    return { name: fallbackSlug, description: '', version: null }
  }
}

interface ScannedSkillEntry {
  slug: string
  dir: string
  name: string
  description: string
  version: string | null
  hash: string
  fileCount: number
}

function readSkillMetaIfExists(skillDir: string, slug: string): { version: string | null; hash: string; fileCount: number } | null {
  const tree = computeSkillTreeHash(skillDir)
  if (!tree) return null
  const skillMd = path.join(skillDir, 'SKILL.md')
  const meta = fs.existsSync(skillMd)
    ? parseSkillFrontmatter(skillMd, slug)
    : { name: slug, description: '', version: null }
  return {
    version: meta.version,
    hash: tree.hash,
    fileCount: tree.fileCount,
  }
}

function listSkillsInDir(rootDir: string): ScannedSkillEntry[] {
  if (!fs.existsSync(rootDir) || !fs.statSync(rootDir).isDirectory()) return []
  const entries = fs.readdirSync(rootDir, { withFileTypes: true })
  const items: ScannedSkillEntry[] = []
  for (const entry of entries) {
    if (isIgnoredEntry(entry.name) || entry.name.startsWith('.')) continue
    const dir = path.join(rootDir, entry.name)
    try {
      if (!fs.statSync(dir).isDirectory()) continue
    } catch {
      continue
    }
    const skillMd = path.join(dir, 'SKILL.md')
    if (!fs.existsSync(skillMd)) continue
    const tree = computeSkillTreeHash(dir)
    if (!tree) continue
    const meta = parseSkillFrontmatter(skillMd, entry.name)
    items.push({
      slug: entry.name,
      dir,
      name: meta.name,
      description: meta.description,
      version: meta.version,
      hash: tree.hash,
      fileCount: tree.fileCount,
    })
  }
  items.sort((a, b) => a.slug.localeCompare(b.slug))
  return items
}

interface RemoteSkillCatalogEntry {
  slug: string
  name: string
  description: string
  version: string | null
  hash: string | null
  fileCount: number
}

interface RemoteSkillsCatalog {
  checked: boolean
  reachable: boolean
  repo: string
  pack_version: string | null
  error?: string
  skills: Record<string, RemoteSkillCatalogEntry>
  fetchedAt: number
}

const REMOTE_CATALOG_CACHE_TTL_MS = 60_000
const remoteCatalogCache = new Map<string, RemoteSkillsCatalog>()

export function clearRemoteSkillsCache(repo?: string): void {
  if (repo) remoteCatalogCache.delete(repo)
  else remoteCatalogCache.clear()
}

function parseManifestJsonObject(parsed: any): { pack_version: string | null; skills: Record<string, RemoteSkillCatalogEntry> } | null {
  if (!parsed || typeof parsed !== 'object' || !parsed.skills || typeof parsed.skills !== 'object') return null
  const skills: Record<string, RemoteSkillCatalogEntry> = {}
  for (const [slug, rawItem] of Object.entries(parsed.skills)) {
    if (!rawItem || typeof rawItem !== 'object') continue
    const item = rawItem as Record<string, any>
    skills[slug] = {
      slug,
      name: typeof item.name === 'string' && item.name.trim() ? item.name.trim() : slug,
      description: typeof item.description === 'string' ? item.description : '',
      version: normalizeSkillVersion(item.version ?? item.skill_version),
      hash: typeof item.hash === 'string' ? item.hash : null,
      fileCount: Number.isFinite(Number(item.file_count)) ? Number(item.file_count) : 0,
    }
  }
  const packVersion = normalizeSkillVersion(parsed.pack_version)
    || maxSkillVersion(...Object.values(skills).map((s) => s.version))
  return { pack_version: packVersion, skills }
}

function readLocalManifestVersion(skillsDir: string | null): string | null {
  if (!skillsDir) return null
  try {
    const mf = path.join(skillsDir, 'manifest.json')
    if (!fs.existsSync(mf)) return null
    const parsed = JSON.parse(fs.readFileSync(mf, 'utf8'))
    return normalizeSkillVersion(parsed?.pack_version)
  } catch {
    return null
  }
}

function writeCanonicalManifest(canonicalDir: string): void {
  try {
    const installed = listSkillsInDir(canonicalDir)
    const skills: Record<string, { name: string; version: string | null }> = {}
    for (const s of installed) {
      skills[s.slug] = { name: s.name, version: s.version }
    }
    const manifest = {
      schema_version: 1,
      pack_version: maxSkillVersion(...installed.map((s) => s.version)) || '1.0.0',
      skills,
    }
    fs.mkdirSync(canonicalDir, { recursive: true })
    fs.writeFileSync(path.join(canonicalDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8')
  } catch {
    // 忽略清单写入失败，不影响主安装流程
  }
}

async function fetchRemoteSkillsCatalog(
  repo: string,
  opts: { forceRefresh?: boolean } = {},
): Promise<RemoteSkillsCatalog> {
  const mockRemoteDir = process.env.EXTERNAL_SKILLS_REMOTE_DIR?.trim()
  if (mockRemoteDir && fs.existsSync(mockRemoteDir) && fs.statSync(mockRemoteDir).isDirectory()) {
    const scanned = listSkillsInDir(mockRemoteDir)
    const skills: Record<string, RemoteSkillCatalogEntry> = {}
    for (const s of scanned) {
      skills[s.slug] = {
        slug: s.slug,
        name: s.name,
        description: s.description,
        version: s.version,
        hash: s.hash,
        fileCount: s.fileCount,
      }
    }
    const mfPath = path.join(mockRemoteDir, 'manifest.json')
    if (fs.existsSync(mfPath)) {
      try {
        const mf = parseManifestJsonObject(JSON.parse(fs.readFileSync(mfPath, 'utf8')))
        if (mf) {
          for (const [slug, item] of Object.entries(mf.skills)) {
            if (!skills[slug]) skills[slug] = item
            else if (!skills[slug].version && item.version) skills[slug].version = item.version
          }
        }
      } catch { /* ignore */ }
    }
    return {
      checked: true,
      reachable: true,
      repo,
      pack_version: readLocalManifestVersion(mockRemoteDir) || maxSkillVersion(...Object.values(skills).map((s) => s.version)),
      skills,
      fetchedAt: Date.now(),
    }
  }

  const cached = remoteCatalogCache.get(repo)
  if (!opts.forceRefresh && cached && Date.now() - cached.fetchedAt < REMOTE_CATALOG_CACHE_TTL_MS) {
    return cached
  }

  // 1. 优先通过国内高速加速源轻量读取远程仓库 manifest.json（单次 JSON 请求）
  const manifestUrl = `https://raw.githubusercontent.com/${repo}/main/.agents/skills/manifest.json`
  try {
    const { response: resp } = await fetchWithDomesticFallback(manifestUrl, {
      connectTimeoutMs: 6_000,
      headers: { 'User-Agent': 'TuotuDramaStudio-SkillsUpdater/1.0' },
    })
    const parsed = parseManifestJsonObject(await resp.json())
    if (parsed && Object.keys(parsed.skills).length > 0) {
      const result: RemoteSkillsCatalog = {
        checked: true,
        reachable: true,
        repo,
        pack_version: parsed.pack_version,
        skills: parsed.skills,
        fetchedAt: Date.now(),
      }
      remoteCatalogCache.set(repo, result)
      return result
    }
  } catch (err: any) {
    // 若非全部 404（即网络不可达），直接返回不可达避免二次阻塞
    if (!err?.notFoundOnly) {
      const msg = err?.message || String(err)
      const fallback: RemoteSkillsCatalog = {
        checked: true,
        reachable: false,
        repo,
        pack_version: null,
        error: `检查远程仓库版本失败：${msg}`,
        skills: {},
        fetchedAt: Date.now(),
      }
      return fallback
    }
  }

  // 2. 若远程仓库尚未推送 manifest.json（HTTP 404），平滑回退拉取 main 分支 tarball 解析各 SKILL.md 版本
  let tmpDir: string | null = null
  try {
    tmpDir = await fetchRemoteAgentSkillsToTemp(repo)
    const scanned = listSkillsInDir(tmpDir)
    const skills: Record<string, RemoteSkillCatalogEntry> = {}
    for (const s of scanned) {
      skills[s.slug] = {
        slug: s.slug,
        name: s.name,
        description: s.description,
        version: s.version,
        hash: s.hash,
        fileCount: s.fileCount,
      }
    }
    const result: RemoteSkillsCatalog = {
      checked: true,
      reachable: true,
      repo,
      pack_version: maxSkillVersion(...scanned.map((s) => s.version)),
      skills,
      fetchedAt: Date.now(),
    }
    remoteCatalogCache.set(repo, result)
    return result
  } catch (err: any) {
    return {
      checked: true,
      reachable: false,
      repo,
      pack_version: null,
      error: err?.message || String(err),
      skills: {},
      fetchedAt: Date.now(),
    }
  } finally {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

function parseOctal(buf: Buffer, start: number, len: number): number {
  const raw = buf.subarray(start, start + len).toString('utf8').replace(/\0.*$/, '').trim()
  if (!raw) return 0
  return parseInt(raw, 8) || 0
}

function parsePaxRecords(data: Buffer): Record<string, string> {
  const out: Record<string, string> = {}
  let offset = 0
  while (offset < data.length) {
    const spaceIdx = data.indexOf(0x20, offset)
    if (spaceIdx === -1) break
    const recLen = parseInt(data.subarray(offset, spaceIdx).toString('utf8'), 10)
    if (!Number.isFinite(recLen) || recLen <= 0 || offset + recLen > data.length) break
    const record = data.subarray(spaceIdx + 1, offset + recLen).toString('utf8').replace(/\n$/, '')
    const eqIdx = record.indexOf('=')
    if (eqIdx > 0) {
      out[record.slice(0, eqIdx)] = record.slice(eqIdx + 1)
    }
    offset += recLen
  }
  return out
}

/**
 * 纯 Node 解析 GitHub .tar.gz，提取 `<topDir>/.agents/skills/**` 到目标目录。
 * 完整支持 PAX 扩展头（typeflag 'x'/'g'）与 GNU LongLink（'L'），避免 >100 字节路径被截断。
 */
export function extractAgentSkillsFromTarGzBuffer(gzBuf: Buffer, destSkillsDir: string): string[] {
  const tarBuf = zlib.gunzipSync(gzBuf)
  fs.mkdirSync(destSkillsDir, { recursive: true })
  const destReal = path.resolve(destSkillsDir)
  const extractedFiles: string[] = []

  let offset = 0
  let nextPaxPath: string | null = null
  let nextGnuLongPath: string | null = null

  while (offset + 512 <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + 512)
    if (header.every((b) => b === 0)) break
    offset += 512

    const nameField = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '')
    const mode = parseOctal(header, 100, 8)
    const size = parseOctal(header, 124, 12)
    const typeFlag = String.fromCharCode(header[156] || 0x30)
    const prefixField = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '')

    const dataStart = offset
    const dataEnd = Math.min(offset + size, tarBuf.length)
    const data = tarBuf.subarray(dataStart, dataEnd)
    const paddedSize = Math.ceil(size / 512) * 512
    offset += paddedSize

    if (typeFlag === 'x') {
      const pax = parsePaxRecords(data)
      if (pax.path) nextPaxPath = pax.path
      continue
    }
    if (typeFlag === 'g') {
      continue
    }
    if (typeFlag === 'L') {
      nextGnuLongPath = data.toString('utf8').replace(/\0.*$/, '')
      continue
    }

    const fullEntryPath = (nextPaxPath || nextGnuLongPath || (prefixField ? `${prefixField}/${nameField}` : nameField))
      .replace(/\\/g, '/')
      .replace(/^\/+/, '')
    nextPaxPath = null
    nextGnuLongPath = null

    if (typeFlag !== '0' && typeFlag !== '\0') continue

    // 匹配 `<repo-branch>/.agents/skills/<rel>` 或 `.agents/skills/<rel>`
    const marker = '.agents/skills/'
    const idx = fullEntryPath.indexOf(marker)
    if (idx === -1) continue
    if (idx > 0 && fullEntryPath[idx - 1] !== '/') continue
    const relPath = fullEntryPath.slice(idx + marker.length)
    if (!relPath || relPath.endsWith('/')) continue

    const segments = relPath.split('/').filter(Boolean)
    if (!segments.length || segments.some((s) => s === '..' || s === '.' || isIgnoredEntry(s))) continue

    const targetPath = path.resolve(destReal, ...segments)
    if (!targetPath.startsWith(destReal + path.sep)) continue

    fs.mkdirSync(path.dirname(targetPath), { recursive: true })
    fs.writeFileSync(targetPath, data)
    if (process.platform !== 'win32' && (mode & 0o111) !== 0) {
      try { fs.chmodSync(targetPath, 0o755) } catch { /* ignore */ }
    }
    extractedFiles.push(segments.join('/'))
  }

  return extractedFiles
}

async function fetchRemoteAgentSkillsToTemp(repo: string): Promise<string> {
  const url = `https://codeload.github.com/${repo}/tar.gz/refs/heads/main`
  let resp: Response
  try {
    const res = await fetchWithDomesticFallback(url, {
      connectTimeoutMs: 15_000,
      headers: { 'User-Agent': 'TuotuDramaStudio-SkillsUpdater/1.0' },
    })
    resp = res.response
  } catch (err: any) {
    throw new Error(`从官方仓库 ${repo} 拉取技能包失败（${err?.message || '网络不可达'}），可改用「内置版一键安装」`)
  }
  const gzBuf = Buffer.from(await resp.arrayBuffer())
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuotu-remote-skills-'))
  try {
    const extracted = extractAgentSkillsFromTarGzBuffer(gzBuf, tmpDir)
    if (!extracted.length || !listSkillsInDir(tmpDir).length) {
      throw new Error(`官方仓库 ${repo} 中未找到有效的 .agents/skills 技能文件`)
    }
    return tmpDir
  } catch (err) {
    fs.rmSync(tmpDir, { recursive: true, force: true })
    throw err
  }
}

function removePathOrSymlinkSync(targetPath: string): boolean {
  try {
    const st = fs.lstatSync(targetPath)
    if (st.isSymbolicLink() || st.isFile()) {
      fs.unlinkSync(targetPath)
    } else {
      fs.rmSync(targetPath, { recursive: true, force: true })
    }
    return true
  } catch {
    return false
  }
}

function copySkillDirClean(srcDir: string, destDir: string): void {
  fs.rmSync(destDir, { recursive: true, force: true })
  fs.mkdirSync(path.dirname(destDir), { recursive: true })
  fs.cpSync(srcDir, destDir, {
    recursive: true,
    force: true,
    filter: (p) => !isIgnoredEntry(path.basename(p)),
  })
}

function linkOrCopySkillToAgent(canonicalSkillDir: string, agentSkillDir: string): 'symlink' | 'copy' {
  fs.mkdirSync(path.dirname(agentSkillDir), { recursive: true })
  // 即使目标为悬空软链接，removePathOrSymlinkSync 也能通过 lstatSync + unlinkSync 彻底清理，防止 EEXIST
  removePathOrSymlinkSync(agentSkillDir)
  try {
    if (process.platform === 'win32') {
      fs.symlinkSync(canonicalSkillDir, agentSkillDir, 'junction')
    } else {
      const relTarget = path.relative(path.dirname(agentSkillDir), canonicalSkillDir)
      fs.symlinkSync(relTarget, agentSkillDir, 'dir')
    }
    return 'symlink'
  } catch {
    copySkillDirClean(canonicalSkillDir, agentSkillDir)
    return 'copy'
  }
}

export function installPdsCliWrapper(): { pdsPath: string; pdsCmdPath: string; binDir: string; localBinSymlink: string | null } {
  const tuotuHome = getTuotuHomeDir()
  const binDir = path.join(tuotuHome, 'bin')
  fs.mkdirSync(binDir, { recursive: true })

  const { bundlePath, repoWrapperPath } = resolveBundledPdsCli()
  const targetBundle = path.join(binDir, 'pds.mjs')
  const desktopExec = process.env.HUOBAO_DESKTOP_EXEC?.trim() || ''

  let hasBundle = false
  if (bundlePath && fs.existsSync(bundlePath)) {
    fs.copyFileSync(bundlePath, targetBundle)
    hasBundle = true
  } else if (fs.existsSync(targetBundle)) {
    hasBundle = true
  }

  const pdsPath = path.join(binDir, 'pds')
  const pdsCmdPath = path.join(binDir, 'pds.cmd')
  const pdsPs1Path = path.join(binDir, 'pds.ps1')

  if (hasBundle) {
    const escapedDesktop = desktopExec.replace(/(["\\$`])/g, '\\$1')
    const posixScript = [
      '#!/usr/bin/env sh',
      'set -eu',
      'SOURCE="$0"',
      'case "$SOURCE" in */*) ;; *) SOURCE="$(command -v -- "$SOURCE" 2>/dev/null || printf \'%s\' "$SOURCE")" ;; esac',
      'while [ -L "$SOURCE" ]; do',
      '  SCRIPT_DIR="$(CDPATH= cd -P -- "$(dirname -- "$SOURCE")" && pwd)"',
      '  SOURCE="$(readlink "$SOURCE")"',
      '  case "$SOURCE" in /*) ;; *) SOURCE="$SCRIPT_DIR/$SOURCE" ;; esac',
      'done',
      'SCRIPT_DIR="$(CDPATH= cd -P -- "$(dirname -- "$SOURCE")" && pwd)"',
      'PDS_BUNDLE="$SCRIPT_DIR/pds.mjs"',
      'if command -v node >/dev/null 2>&1; then',
      '  exec node "$PDS_BUNDLE" "$@"',
      'fi',
      ...(desktopExec
        ? [
          `if [ -x "${escapedDesktop}" ]; then`,
          `  exec env ELECTRON_RUN_AS_NODE=1 "${escapedDesktop}" "$PDS_BUNDLE" "$@"`,
          'fi',
        ]
        : []),
      'echo "Tuotu Drama CLI requires Node.js (>=20) or TuotuDrama desktop app." >&2',
      'exit 1',
      '',
    ].join('\n')
    fs.writeFileSync(pdsPath, posixScript, 'utf8')
    if (process.platform !== 'win32') fs.chmodSync(pdsPath, 0o755)

    const winDesktop = desktopExec.replace(/"/g, '""')
    const cmdScript = [
      '@echo off',
      'setlocal',
      'set "PDS_BUNDLE=%~dp0pds.mjs"',
      'where node >nul 2>nul',
      'if %ERRORLEVEL%==0 (',
      '  node "%PDS_BUNDLE%" %*',
      '  exit /b %ERRORLEVEL%',
      ')',
      ...(desktopExec
        ? [
          `if exist "${winDesktop}" (`,
          '  set "ELECTRON_RUN_AS_NODE=1"',
          `  "${winDesktop}" "%PDS_BUNDLE%" %*`,
          '  exit /b %ERRORLEVEL%',
          ')',
        ]
        : []),
      'echo Tuotu Drama CLI requires Node.js (^>=20^) or TuotuDrama desktop app. 1>&2',
      'exit /b 1',
      '',
    ].join('\r\n')
    fs.writeFileSync(pdsCmdPath, cmdScript, 'utf8')

    const psDesktop = desktopExec.replace(/"/g, '`"')
    const ps1Script = [
      '$ErrorActionPreference = "Stop"',
      '$bundle = Join-Path $PSScriptRoot "pds.mjs"',
      '$nodeCmd = Get-Command node -ErrorAction SilentlyContinue',
      'if ($nodeCmd) {',
      '  & $nodeCmd.Source $bundle @args',
      '  exit $LASTEXITCODE',
      '}',
      ...(desktopExec
        ? [
          `if (Test-Path "${psDesktop}") {`,
          '  $env:ELECTRON_RUN_AS_NODE = "1"',
          `  & "${psDesktop}" $bundle @args`,
          '  exit $LASTEXITCODE',
          '}',
        ]
        : []),
      '[Console]::Error.WriteLine("Tuotu Drama CLI requires Node.js (>=20) or TuotuDrama desktop app.")',
      'exit 1',
      '',
    ].join('\r\n')
    fs.writeFileSync(pdsPs1Path, ps1Script, 'utf8')
  } else if (repoWrapperPath) {
    const escapedRepo = repoWrapperPath.replace(/(["\\$`])/g, '\\$1')
    const posixScript = [
      '#!/usr/bin/env sh',
      `exec "${escapedRepo}" "$@"`,
      '',
    ].join('\n')
    fs.writeFileSync(pdsPath, posixScript, 'utf8')
    if (process.platform !== 'win32') fs.chmodSync(pdsPath, 0o755)

    const cmdScript = [
      '@echo off',
      `npx tsx "${path.join(getProjectRoot(), 'backend', 'src', 'cli', 'pds.ts')}" %*`,
      '',
    ].join('\r\n')
    fs.writeFileSync(pdsCmdPath, cmdScript, 'utf8')

    const repoTsPath = path.join(getProjectRoot(), 'backend', 'src', 'cli', 'pds.ts').replace(/"/g, '`"')
    const ps1Script = [
      '$ErrorActionPreference = "Stop"',
      `& npx tsx "${repoTsPath}" @args`,
      'exit $LASTEXITCODE',
      '',
    ].join('\r\n')
    fs.writeFileSync(pdsPs1Path, ps1Script, 'utf8')
  }

  let localBinSymlink: string | null = null
  if (process.platform !== 'win32' && fs.existsSync(pdsPath)) {
    try {
      const localBinDir = path.join(getExternalSkillsHomeDir(), '.local', 'bin')
      fs.mkdirSync(localBinDir, { recursive: true })
      const linkPath = path.join(localBinDir, 'pds')
      removePathOrSymlinkSync(linkPath)
      fs.symlinkSync(pdsPath, linkPath)
      localBinSymlink = linkPath
    } catch {
      // 无权限或只读时忽略，不影响主安装流程
    }
  }

  return { pdsPath, pdsCmdPath, binDir, localBinSymlink }
}

export async function getExternalAgentSkillsStatus(
  opts: GetExternalSkillsStatusOptions = {},
): Promise<ExternalAgentSkillsStatus> {
  const home = getExternalSkillsHomeDir()
  const bundledDir = resolveBundledAgentSkillsDir()
  const canonicalDir = path.join(home, '.agents', 'skills')
  const bundledSkills = bundledDir ? listSkillsInDir(bundledDir) : []
  const bundledMap = new Map(bundledSkills.map((s) => [s.slug, s]))
  const repo = opts.repo?.trim() || getReleaseSkillsRepo()

  const remoteCatalog: RemoteSkillsCatalog = opts.checkRemote
    ? await fetchRemoteSkillsCatalog(repo, { forceRefresh: opts.forceRefresh })
    : {
      checked: false,
      reachable: false,
      repo,
      pack_version: null,
      skills: {},
      fetchedAt: 0,
    }

  const allSlugs = Array.from(
    new Set([
      ...bundledSkills.map((s) => s.slug),
      ...(remoteCatalog.reachable ? Object.keys(remoteCatalog.skills) : []),
    ]),
  ).sort((a, b) => a.localeCompare(b))

  const skills: ExternalSkillItemStatus[] = allSlugs.map((slug) => {
    const bundled = bundledMap.get(slug) || null
    const remoteEntry = remoteCatalog.reachable ? (remoteCatalog.skills[slug] || null) : null
    const installedDir = path.join(canonicalDir, slug)
    const installedMeta = readSkillMetaIfExists(installedDir, slug)

    const bundledVersion = bundled?.version ?? null
    const remoteVersion = remoteEntry?.version ?? null
    const installedVersion = installedMeta?.version ?? null
    const targetVersion = maxSkillVersion(remoteVersion, bundledVersion)

    const bundledUpdateAvailable = Boolean(
      installedMeta
      && bundled
      && isTargetSkillNewer(installedVersion, bundledVersion, installedMeta.hash, bundled.hash),
    )
    const remoteUpdateAvailable = Boolean(
      installedMeta
      && remoteCatalog.reachable
      && remoteEntry
      && isTargetSkillNewer(installedVersion, remoteVersion, installedMeta.hash, remoteEntry.hash),
    )

    const status: ExternalSkillItemStatus['status'] = !installedMeta
      ? 'not_installed'
      : (remoteUpdateAvailable || bundledUpdateAvailable)
        ? 'update_available'
        : 'up_to_date'

    return {
      slug,
      name: bundled?.name || remoteEntry?.name || slug,
      description: bundled?.description || remoteEntry?.description || '',
      file_count: bundled?.fileCount ?? remoteEntry?.fileCount ?? installedMeta?.fileCount ?? 0,
      version: bundledVersion || remoteVersion,
      bundled_version: bundledVersion,
      installed_version: installedVersion,
      remote_version: remoteVersion,
      target_version: targetVersion,
      bundled_hash: bundled?.hash ?? null,
      installed_hash: installedMeta?.hash ?? null,
      bundled_update_available: bundledUpdateAvailable,
      remote_update_available: remoteUpdateAvailable,
      status,
    }
  })

  const agents: ExternalAgentTargetStatus[] = EXTERNAL_AGENT_TARGETS.map((def) => {
    const skillsDir = def.resolveSkillsDir(home)
    let installedCount = 0
    let upToDateCount = 0
    for (const sk of skills) {
      const targetMeta = readSkillMetaIfExists(path.join(skillsDir, sk.slug), sk.slug)
      if (targetMeta) {
        installedCount++
        const compareHash = sk.bundled_hash || remoteCatalog.skills[sk.slug]?.hash || null
        if (!isTargetSkillNewer(targetMeta.version, sk.target_version, targetMeta.hash, compareHash)) {
          upToDateCount++
        }
      }
    }
    return {
      id: def.id,
      name: def.name,
      skills_dir: skillsDir,
      is_canonical: Boolean(def.isCanonical),
      detected: def.detect(home),
      installed_count: installedCount,
      total_skills: skills.length,
      up_to_date: skills.length > 0 && upToDateCount === skills.length,
    }
  })

  const tuotuHome = getTuotuHomeDir()
  const binDir = path.join(tuotuHome, 'bin')
  const pdsPath = path.join(binDir, 'pds')
  const pdsCmdPath = path.join(binDir, 'pds.cmd')
  const localBinPath = process.platform !== 'win32' ? path.join(home, '.local', 'bin', 'pds') : null
  const manifest = readRuntimeManifest()
  const cliBundle = resolveBundledPdsCli()
  const packVersion = readLocalManifestVersion(bundledDir) || maxSkillVersion(...bundledSkills.map((s) => s.version))

  return {
    bundled_dir: bundledDir,
    canonical_dir: canonicalDir,
    release_repo: repo,
    npx_command: `npx skills add ${repo} -g -y`,
    pack_version: packVersion,
    remote: {
      checked: remoteCatalog.checked,
      reachable: remoteCatalog.reachable,
      repo: remoteCatalog.repo,
      pack_version: remoteCatalog.pack_version,
      ...(remoteCatalog.error ? { error: remoteCatalog.error } : {}),
    },
    skills,
    agents,
    cli: {
      installed: fs.existsSync(process.platform === 'win32' ? pdsCmdPath : pdsPath),
      bin_dir: binDir,
      pds_path: pdsPath,
      pds_cmd_path: pdsCmdPath,
      local_bin_symlink: localBinPath && fs.existsSync(localBinPath) ? localBinPath : null,
      bundle_available: Boolean(cliBundle.bundlePath || cliBundle.repoWrapperPath),
      runtime_manifest_path: getRuntimeManifestPath(),
      runtime_url: manifest?.baseUrl || null,
    },
  }
}

export async function installExternalAgentSkills(opts: InstallExternalSkillsOptions = {}): Promise<InstallExternalSkillsResult> {
  const sourceRequested: 'bundled' | 'github' = opts.source === 'github' ? 'github' : 'bundled'
  const repo = opts.repo?.trim() || getReleaseSkillsRepo()
  const force = Boolean(opts.force)
  const home = getExternalSkillsHomeDir()
  const canonicalDir = path.join(home, '.agents', 'skills')
  const filterSkillSet = opts.skills?.length ? new Set(opts.skills) : null

  let remoteTempDir: string | null = null
  let sourceDir: string | null = null

  try {
    let availableSkills: ScannedSkillEntry[] = []
    let skippedByManifestFastPath: SkippedExternalSkillItem[] | null = null

    if (sourceRequested === 'github') {
      const mockRemoteDir = process.env.EXTERNAL_SKILLS_REMOTE_DIR?.trim()
      if (mockRemoteDir && fs.existsSync(mockRemoteDir) && fs.statSync(mockRemoteDir).isDirectory()) {
        sourceDir = mockRemoteDir
        availableSkills = listSkillsInDir(sourceDir)
      } else {
        // 非强制更新时，先用远程 manifest.json 做轻量版本判断：若本地版本均不低于远程则直接跳过 tarball 下载
        if (!force) {
          const remoteCatalog = await fetchRemoteSkillsCatalog(repo, { forceRefresh: true })
          const remoteEntries = Object.values(remoteCatalog.skills)
            .filter((s) => !filterSkillSet || filterSkillSet.has(s.slug))
          if (remoteCatalog.reachable && remoteEntries.length > 0) {
            const needDownload = remoteEntries.some((entry) => {
              const localMeta = readSkillMetaIfExists(path.join(canonicalDir, entry.slug), entry.slug)
              if (!localMeta) return true
              return isTargetSkillNewer(localMeta.version, entry.version, localMeta.hash, entry.hash)
            })
            if (!needDownload) {
              skippedByManifestFastPath = remoteEntries.map((entry) => {
                const localMeta = readSkillMetaIfExists(path.join(canonicalDir, entry.slug), entry.slug)
                const isLocalNewer = Boolean(
                  localMeta?.version && entry.version && compareSkillVersions(localMeta.version, entry.version) > 0,
                ) || Boolean(localMeta?.version && !entry.version)
                return {
                  slug: entry.slug,
                  installed_version: localMeta?.version ?? null,
                  source_version: entry.version,
                  reason: isLocalNewer ? 'local_newer' : 'up_to_date',
                }
              })
            }
          }
        }
        if (!skippedByManifestFastPath) {
          remoteTempDir = await fetchRemoteAgentSkillsToTemp(repo)
          sourceDir = remoteTempDir
          availableSkills = listSkillsInDir(sourceDir)
        }
      }
    } else {
      sourceDir = resolveBundledAgentSkillsDir()
      if (!sourceDir) {
        throw new Error('未找到内置 .agents/skills 目录，请尝试「从官方仓库拉取最新更新」')
      }
      availableSkills = listSkillsInDir(sourceDir)
    }

    const installedSlugs: string[] = []
    const skippedSkills: SkippedExternalSkillItem[] = []
    let allRelevantSlugs: string[] = []

    let removedDeprecatedCanonical = false
    if (skippedByManifestFastPath) {
      skippedSkills.push(...skippedByManifestFastPath)
      allRelevantSlugs = skippedByManifestFastPath.map((s) => s.slug)
    } else {
      if (!availableSkills.length) {
        throw new Error('技能源目录中未发现任何包含 SKILL.md 的技能')
      }

      const selectedSkills = filterSkillSet
        ? availableSkills.filter((s) => filterSkillSet.has(s.slug))
        : availableSkills
      if (!selectedSkills.length) {
        throw new Error('未匹配到需要安装的技能')
      }
      allRelevantSlugs = selectedSkills.map((s) => s.slug)

      // 1. 仅对未安装、或本地版本号低于目标源版本号（或显式 force=true）的技能写入规范目录 ~/.agents/skills/<slug>
      for (const skill of selectedSkills) {
        const canonicalSkillDir = path.join(canonicalDir, skill.slug)
        const localMeta = readSkillMetaIfExists(canonicalSkillDir, skill.slug)
        const shouldInstall = force
          || !localMeta
          || isTargetSkillNewer(localMeta.version, skill.version, localMeta.hash, skill.hash)
        if (shouldInstall) {
          copySkillDirClean(skill.dir, canonicalSkillDir)
          installedSlugs.push(skill.slug)
        } else {
          const isLocalNewer = Boolean(
            localMeta.version && skill.version && compareSkillVersions(localMeta.version, skill.version) > 0,
          ) || Boolean(localMeta.version && !skill.version)
          skippedSkills.push({
            slug: skill.slug,
            installed_version: localMeta.version,
            source_version: skill.version,
            reason: isLocalNewer ? 'local_newer' : 'up_to_date',
          })
        }
      }
    }

    // 1b. 自动清理已合并/废弃的旧技能目录（无论是否命中 fast-path 均清理，避免历史平级目录残留）
    for (const deprecatedSlug of DEPRECATED_EXTERNAL_SKILL_SLUGS) {
      const staleCanonical = path.join(canonicalDir, deprecatedSlug)
      if (removePathOrSymlinkSync(staleCanonical)) {
        removedDeprecatedCanonical = true
      }
    }
    if (!skippedByManifestFastPath || removedDeprecatedCanonical) {
      writeCanonicalManifest(canonicalDir)
    }

    // 2. 确定需要同步的外部 Agent 目录（始终包含 canonical；即使技能版本已最新仍确保新增勾选的 Agent 软链就绪）
    const explicitAgents = opts.agents?.length ? new Set(opts.agents) : null
    const syncedAgents: InstallExternalSkillsResult['synced_agents'] = []

    for (const def of EXTERNAL_AGENT_TARGETS) {
      const skillsDir = def.resolveSkillsDir(home)
      if (def.isCanonical) {
        syncedAgents.push({ id: def.id, name: def.name, skills_dir: skillsDir, mode: 'canonical' })
        continue
      }
      for (const deprecatedSlug of DEPRECATED_EXTERNAL_SKILL_SLUGS) {
        const staleAgentSkill = path.join(skillsDir, deprecatedSlug)
        removePathOrSymlinkSync(staleAgentSkill)
      }
      const hasExisting = allRelevantSlugs.some((slug) => fs.existsSync(path.join(skillsDir, slug)))
      const shouldSync = explicitAgents
        ? explicitAgents.has(def.id)
        : (def.detect(home) || hasExisting)
      if (!shouldSync) continue

      let lastMode: 'symlink' | 'copy' = 'symlink'
      for (const slug of allRelevantSlugs) {
        const canonicalSkillDir = path.join(canonicalDir, slug)
        if (!fs.existsSync(canonicalSkillDir)) continue
        const targetSkillDir = path.join(skillsDir, slug)
        lastMode = linkOrCopySkillToAgent(canonicalSkillDir, targetSkillDir)
      }
      syncedAgents.push({ id: def.id, name: def.name, skills_dir: skillsDir, mode: lastMode })
    }

    // 3. 同步安装/更新全局 pds CLI 包装脚本
    const cli = installPdsCliWrapper()
    clearRemoteSkillsCache(repo)

    return {
      source_used: sourceRequested,
      installed_skills: installedSlugs,
      skipped_skills: skippedSkills,
      synced_agents: syncedAgents,
      cli_path: process.platform === 'win32' ? cli.pdsCmdPath : cli.pdsPath,
      status: await getExternalAgentSkillsStatus({ checkRemote: sourceRequested === 'github', repo }),
    }
  } finally {
    if (remoteTempDir) {
      fs.rmSync(remoteTempDir, { recursive: true, force: true })
    }
  }
}
