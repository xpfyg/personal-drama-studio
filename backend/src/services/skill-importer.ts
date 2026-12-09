/**
 * Skill .zip 一键安全导入服务
 *
 * 将标准 Agent Skill 压缩包（含 SKILL.md 与可选 references/、scripts/）解压校验后，
 * 安装到 backend/workspace/skills/library/<slug>/，默认设为开启状态并刷新 Mastra 技能缓存。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import {
  SKILLS_DIR,
  parseSkillRichMeta,
  refreshSkillWorkspaces,
  setSkillEnabled,
  skillsManagerWorkspace,
  type SkillRichMeta,
} from '../agents/skills.js'

const SKILL_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/

function sanitizeSlug(raw: string): string {
  return String(raw || '')
    .replace(/\.zip$/i, '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
}

function assertSafeTree(rootDir: string): void {
  const resolvedRoot = path.resolve(rootDir)
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '__MACOSX' || entry.name === '.DS_Store') continue
      const full = path.join(dir, entry.name)
      const stat = fs.lstatSync(full)
      if (stat.isSymbolicLink()) {
        throw new Error(`压缩包包含不安全的符号链接：${entry.name}`)
      }
      const resolved = path.resolve(full)
      if (!resolved.startsWith(resolvedRoot + path.sep) && resolved !== resolvedRoot) {
        throw new Error(`压缩包包含越权路径：${entry.name}`)
      }
      if (stat.isDirectory()) walk(full)
    }
  }
  walk(resolvedRoot)
}

function listZipEntries(zipPath: string): string[] {
  const out = execFileSync('/usr/bin/unzip', ['-Z1', zipPath], { encoding: 'utf-8', maxBuffer: 10 * 1024 * 1024 })
  return out.split(/\r?\n/).map(s => s.trim()).filter(Boolean)
}

function validateZipEntriesBeforeExtract(zipPath: string): void {
  const entries = listZipEntries(zipPath)
  if (!entries.length) throw new Error('压缩包为空')
  for (const entry of entries) {
    const normalized = entry.replace(/\\/g, '/')
    if (normalized.startsWith('/') || normalized.includes('../') || normalized === '..') {
      throw new Error(`压缩包包含非法越权路径：${entry}`)
    }
  }
}

function locateSkillRoot(extractDir: string): { skillRoot: string; folderName: string | null } {
  if (fs.existsSync(path.join(extractDir, 'SKILL.md'))) {
    return { skillRoot: extractDir, folderName: null }
  }
  const topDirs = fs.readdirSync(extractDir, { withFileTypes: true })
    .filter(e => e.isDirectory() && e.name !== '__MACOSX' && !e.name.startsWith('.'))
  for (const dir of topDirs) {
    const candidate = path.join(extractDir, dir.name)
    if (fs.existsSync(path.join(candidate, 'SKILL.md'))) {
      return { skillRoot: candidate, folderName: dir.name }
    }
  }
  throw new Error('压缩包中未找到 SKILL.md（请确认是标准 Skill 压缩包）')
}

function normalizeSkillFrontmatter(skillMdPath: string, slug: string): void {
  const raw = fs.readFileSync(skillMdPath, 'utf-8')
  const fmMatch = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/)
  if (!fmMatch) {
    const headingMatch = /^#\s+(.+)$/m.exec(raw)
    const desc = headingMatch ? headingMatch[1].trim() : slug
    const wrapped = `---\nname: ${slug}\ndescription: ${JSON.stringify(desc)}\n---\n\n${raw}`
    fs.writeFileSync(skillMdPath, wrapped, 'utf-8')
    return
  }
  let fm = fmMatch[1]
  const body = raw.slice(fmMatch[0].length)
  if (/^name:\s*.+$/m.test(fm)) {
    fm = fm.replace(/^name:\s*.+$/m, `name: ${slug}`)
  } else {
    fm = `name: ${slug}\n${fm}`
  }
  if (!/^description:\s*\S+/m.test(fm) && !/^description:\s*[|>]/m.test(fm)) {
    fm = `${fm}\ndescription: ${JSON.stringify(slug)}`
  }
  fs.writeFileSync(skillMdPath, `---\n${fm}\n---\n${body}`, 'utf-8')
}

function copySkillTreeClean(srcDir: string, destDir: string): void {
  fs.mkdirSync(destDir, { recursive: true })
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name === '__MACOSX' || entry.name === '.DS_Store') continue
    const src = path.join(srcDir, entry.name)
    const dst = path.join(destDir, entry.name)
    if (entry.isDirectory()) {
      copySkillTreeClean(src, dst)
    } else if (entry.isFile()) {
      fs.copyFileSync(src, dst)
    }
  }
}

export async function importSkillZipFromFile(
  zipPath: string,
  opts: { slugOverride?: string; enabled?: boolean; overwrite?: boolean } = {},
): Promise<SkillRichMeta> {
  const absZip = path.resolve(zipPath)
  if (!fs.existsSync(absZip) || !fs.statSync(absZip).isFile()) {
    throw new Error(`压缩包不存在：${zipPath}`)
  }
  validateZipEntriesBeforeExtract(absZip)

  const tmpExtract = fs.mkdtempSync(path.join(os.tmpdir(), 'pds-skill-import-'))
  try {
    execFileSync('/usr/bin/unzip', ['-oq', absZip, '-d', tmpExtract], { maxBuffer: 20 * 1024 * 1024 })
    assertSafeTree(tmpExtract)

    const { skillRoot, folderName } = locateSkillRoot(tmpExtract)
    const rawSkillMd = fs.readFileSync(path.join(skillRoot, 'SKILL.md'), 'utf-8')
    const fmNameMatch = /^---\r?\n[\s\S]*?^name:\s*["']?([^"'\n]+)["']?/m.exec(rawSkillMd)

    const slug = sanitizeSlug(opts.slugOverride || fmNameMatch?.[1] || folderName || path.basename(absZip))
    if (!slug || !SKILL_SLUG_RE.test(slug) || slug.includes('--')) {
      throw new Error(`无法推导合法的 Skill 目录名（仅允许小写字母/数字/单连字符）：${slug}`)
    }

    const libraryRoot = path.join(SKILLS_DIR, 'library')
    const targetDir = path.join(libraryRoot, slug)
    if (fs.existsSync(targetDir)) {
      if (opts.overwrite === false) {
        throw new Error(`扩展技能 library/${slug} 已存在`)
      }
      fs.rmSync(targetDir, { recursive: true, force: true })
    }

    copySkillTreeClean(skillRoot, targetDir)
    normalizeSkillFrontmatter(path.join(targetDir, 'SKILL.md'), slug)

    const skillId = `library/${slug}`
    setSkillEnabled(skillId, opts.enabled !== false)
    await refreshSkillWorkspaces()

    const metas = await skillsManagerWorkspace.skills?.list() || []
    const loaded = metas.find(m => m.path.replace(/\\/g, '/').replace(/^skills\//, '') === skillId)
    if (!loaded) {
      fs.rmSync(targetDir, { recursive: true, force: true })
      await refreshSkillWorkspaces()
      throw new Error(`导入的技能 ${skillId} 未通过 Mastra 元数据校验（请检查 SKILL.md frontmatter）`)
    }

    const metaTitle = typeof (loaded as any)?.metadata?.title === 'string'
      ? String((loaded as any).metadata.title).trim()
      : ''
    return parseSkillRichMeta(skillId, metaTitle || loaded.name, loaded.description || '', 'zh')
  } finally {
    fs.rmSync(tmpExtract, { recursive: true, force: true })
  }
}

export async function importSkillZipFromBuffer(
  buffer: Buffer,
  originalName = 'skill.zip',
  opts: { slugOverride?: string; enabled?: boolean; overwrite?: boolean } = {},
): Promise<SkillRichMeta> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pds-skill-upload-'))
  const safeName = path.basename(originalName || 'skill.zip').replace(/[^a-zA-Z0-9._-]/g, '_')
  const tmpZip = path.join(tmpDir, safeName.endsWith('.zip') ? safeName : `${safeName}.zip`)
  try {
    fs.writeFileSync(tmpZip, buffer)
    return await importSkillZipFromFile(tmpZip, opts)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}
