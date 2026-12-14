/**
 * Agent 工作区（Workspace）— Mastra 原生能力 + 可开关全局扩展技能库（library/*）
 *
 * 两类技能均支持开启/关闭状态（持久化于 workspace/skills/.skills-state.json，默认开启）：
 * 1. Agent 专属技能（skills/<agent-dir>/**）：开启时直接注入对应 Agent 的基础规范；关闭时跳过
 * 2. 全局扩展技能库（skills/library/<slug>）：跨 Agent / VLM / CLI 共享；
 *    仅把「已开启」技能的目录摘要（名称、场景描述、触发词、参考文档数）注入 Agent，
 *    由 Agent 在命中场景时主动调用 activate_enabled_skill / read_skill_reference 按需深读
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Workspace, LocalFilesystem } from '@mastra/core/workspace'
import { VIDEO_MODEL_PROMPT_SKILL_MAP, type VideoModelCapability } from '../services/video-model-capabilities.js'

export const VIDEO_MODEL_SKILL_ID_SET = new Set<string>(Object.values(VIDEO_MODEL_PROMPT_SKILL_MAP))

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
// 桌面版由 Electron 主进程注入 WORKSPACE_PATH（userData 下的可写副本）；dev 锚定 backend/workspace
export const WORKSPACE_DIR = process.env.WORKSPACE_PATH
  ? path.resolve(process.env.WORKSPACE_PATH)
  : path.resolve(__dirname, '../../workspace')
export const SKILLS_DIR = path.join(WORKSPACE_DIR, 'skills')
const STATE_FILE = path.join(SKILLS_DIR, '.skills-state.json')

// 覆写默认 filesystem instructions（默认文案带绝对路径，暴露 workspace 字样）
const FILESYSTEM_INSTRUCTIONS =
  '本地文件目录：用于读写技能定义、提示词等项目文件。相对路径均以此目录为根解析；文件访问仅限此目录之内。'
const localFilesystem = () => new LocalFilesystem({ basePath: WORKSPACE_DIR, instructions: FILESYSTEM_INSTRUCTIONS })

try {
  fs.mkdirSync(SKILLS_DIR, { recursive: true })
} catch (err) {
  console.warn(`[skills] 工作目录创建失败（只读环境？）: ${(err as Error).message}`)
}

/** 每个 Agent 注册的 skill 目录（相对 workspace/skills/，含子规范目录；目录名需符合 Agent Skills 规范：小写+连字符） */
export const AGENT_SKILL_MAP: Record<string, string[]> = {
  script_rewriter: ['script-rewriter'],
  extractor: ['extractor'],
  storyboard_breaker: ['storyboard-breaker'],
  prompt_generator: ['prompt-generator'],
  video_editor: ['video-editor'],
  studio_director: ['studio-director', 'video-editor'],
}

export function normalizeSkillId(raw: string): string {
  return String(raw || '').replace(/\\/g, '/').replace(/^skills\//, '').replace(/^\/+|\/+$/g, '')
}

// ===== 开关状态持久化（workspace/skills/.skills-state.json）=====
interface SkillStateFile {
  disabled: string[]
}

export function readDisabledSkillSet(): Set<string> {
  try {
    if (!fs.existsSync(STATE_FILE)) return new Set<string>()
    const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf-8')) as Partial<SkillStateFile>
    const list = Array.isArray(parsed?.disabled) ? parsed.disabled.map(normalizeSkillId).filter(Boolean) : []
    return new Set(list)
  } catch {
    return new Set<string>()
  }
}

function writeDisabledSkillSet(set: Set<string>): void {
  fs.mkdirSync(SKILLS_DIR, { recursive: true })
  const payload: SkillStateFile = { disabled: [...set].sort() }
  fs.writeFileSync(STATE_FILE, JSON.stringify(payload, null, 2) + '\n', 'utf-8')
}

export function isSkillEnabled(skillId: string): boolean {
  const id = normalizeSkillId(skillId)
  if (!id) return false
  return !readDisabledSkillSet().has(id)
}

export function setSkillEnabled(skillId: string, enabled: boolean): boolean {
  const id = normalizeSkillId(skillId)
  if (!id) throw new Error('Skill ID 不能为空')
  const disabled = readDisabledSkillSet()
  if (enabled) disabled.delete(id)
  else disabled.add(id)
  writeDisabledSkillSet(disabled)
  return enabled
}

/** 递归扫描 workspace/skills/ 下所有含 SKILL.md 的目录（相对 workspace 根的路径）。
 *  对于全局扩展库 skills/library/<slug>，仅扫描一层目录（1 个导入包 = 1 个独立开关），
 *  不把 references/ 内部子文档误识别为顶层 Skill。 */
export function scanSkillPaths(): string[] {
  const found: string[] = []
  const walk = (dir: string, prefix: string) => {
    if (!fs.existsSync(dir)) return
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      const full = path.join(dir, entry.name)
      if (rel === 'library') {
        for (const libEntry of fs.readdirSync(full, { withFileTypes: true })) {
          if (!libEntry.isDirectory() || libEntry.name.startsWith('.')) continue
          const libDir = path.join(full, libEntry.name)
          if (fs.existsSync(path.join(libDir, 'SKILL.md'))) {
            found.push(`skills/library/${libEntry.name}`)
          }
        }
        continue
      }
      if (fs.existsSync(path.join(full, 'SKILL.md'))) found.push(`skills/${rel}`)
      walk(full, rel)
    }
  }
  walk(SKILLS_DIR, '')
  return found
}

/** 每个 Agent 的 Workspace（filesystem 工作目录 + 原生技能注册：仅暴露已开启的本 Agent 技能与全局扩展技能） */
export const skillWorkspaces: Record<string, Workspace> = Object.fromEntries(
  Object.entries(AGENT_SKILL_MAP).map(([agentType, prefixes]) => [
    agentType,
    new Workspace({
      id: `workspace-${agentType}`,
      name: `${agentType} workspace`,
      filesystem: localFilesystem(),
      skills: () => scanSkillPaths().filter(p => {
        const id = normalizeSkillId(p)
        if (!isSkillEnabled(id)) return false
        if (id.startsWith('library/')) return true
        return prefixes.some(prefix => id === prefix || id.startsWith(`${prefix}/`))
      }),
    }),
  ]),
)

/**
 * 技能管理 Workspace（设置页 CRUD 与开关管理用，包含已关闭技能以便用户重新开启）
 */
export const skillsManagerWorkspace = new Workspace({
  id: 'workspace-skills-manager',
  name: 'skills manager',
  filesystem: localFilesystem(),
  skills: () => scanSkillPaths(),
})

function formatSkillSection(skillId: string, content: string): string {
  return [`## Skill: ${skillId}`, content].join('\n')
}

/** 剥离 SKILL.md 风格文件的 frontmatter，返回正文 */
export function stripFrontmatter(raw: string): string {
  const m = raw.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/)
  return (m ? raw.slice(m[0].length) : raw).trim()
}

function parseFrontmatterBlock(raw: string): string {
  return /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw)?.[1] || ''
}

function parseTriggerWords(frontmatter: string): string[] {
  const inlineMatch = /^trigger-words:\s*\[([^\]]*)\]/m.exec(frontmatter)
  if (inlineMatch) {
    return inlineMatch[1]
      .split(',')
      .map(s => s.trim().replace(/^["']|["']$/g, ''))
      .filter(Boolean)
  }
  const blockMatch = /^trigger-words:\s*\n((?:[ \t]+-[ \t]+.+\n?)+)/m.exec(frontmatter)
  if (blockMatch) {
    return blockMatch[1]
      .split('\n')
      .map(line => line.replace(/^[ \t]*-[ \t]*/, '').trim().replace(/^["']|["']$/g, ''))
      .filter(Boolean)
  }
  return []
}

function extractFirstHeading(body: string): string {
  const m = /^#\s+(.+)$/m.exec(body)
  return m ? m[1].trim() : ''
}

/** 列出某 Skill 目录下可读的参考文档（references/ 下的 .md/.txt/.json，最多 80 个） */
export function listSkillReferenceFiles(skillId: string): string[] {
  const id = normalizeSkillId(skillId)
  const root = path.join(SKILLS_DIR, id)
  const refRoot = path.join(root, 'references')
  if (!fs.existsSync(refRoot)) return []

  const results: string[] = []
  const walk = (dir: string, relBase: string) => {
    if (results.length >= 80) return
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue
      const full = path.join(dir, entry.name)
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        if (entry.name === 'assets' || entry.name === 'test-fixtures' || entry.name === 'node_modules') continue
        walk(full, rel)
      } else if (/\.(?:md|txt|json|yaml|yml)$/i.test(entry.name)) {
        results.push(`references/${rel}`)
        if (results.length >= 80) return
      }
    }
  }
  walk(refRoot, '')
  return results.sort()
}

export interface SkillRichMeta {
  id: string
  slug: string
  scope: 'library' | 'agent'
  agent_type: string | null
  name: string
  description: string
  enabled: boolean
  trigger_words: string[]
  reference_files: string[]
  reference_count: number
}

function inferAgentTypeForSkill(id: string): string | null {
  for (const [agentType, prefixes] of Object.entries(AGENT_SKILL_MAP)) {
    if (prefixes.some(prefix => id === prefix || id.startsWith(`${prefix}/`))) return agentType
  }
  return null
}

/** 解析单个 Skill 的富元数据（开关状态、触发词、参考子文档、展示标题） */
export function parseSkillRichMeta(skillId: string, fallbackName: string, fallbackDescription: string, lang?: string): SkillRichMeta {
  const id = normalizeSkillId(skillId)
  const slug = id.split('/').pop() || id
  const scope: 'library' | 'agent' = id.startsWith('library/') ? 'library' : 'agent'
  const agentType = scope === 'library' ? null : inferAgentTypeForSkill(id)

  const localizedPath = lang && lang !== 'zh' ? path.join(SKILLS_DIR, id, `SKILL.${lang}.md`) : null
  const basePath = path.join(SKILLS_DIR, id, 'SKILL.md')
  const filePath = localizedPath && fs.existsSync(localizedPath) ? localizedPath : basePath

  let triggerWords: string[] = []
  let heading = ''
  if (fs.existsSync(filePath)) {
    try {
      const raw = fs.readFileSync(filePath, 'utf-8')
      const fm = parseFrontmatterBlock(raw)
      triggerWords = parseTriggerWords(fm)
      heading = extractFirstHeading(stripFrontmatter(raw))
    } catch { /* ignore */ }
  }

  const refFiles = listSkillReferenceFiles(id)
  // 对于 library/* 扩展技能，优先展示 SKILL.md 的中文/可读一级标题（如「人物微表情表演」），
  // 对于 agent 专属技能保持既有 metadata.title / meta.name 行为以兼容全部既有测试
  const displayName = scope === 'library' && (!fallbackName || fallbackName === slug) && heading
    ? heading
    : (fallbackName || heading || slug)

  return {
    id,
    slug,
    scope,
    agent_type: agentType,
    name: displayName,
    description: fallbackDescription.trim(),
    enabled: isSkillEnabled(id),
    trigger_words: triggerWords,
    reference_files: refFiles,
    reference_count: refFiles.length,
  }
}

/** 列出当前所有已开启的全局扩展技能（skills/library/*） */
export async function listEnabledLibrarySkills(lang?: string | null): Promise<SkillRichMeta[]> {
  const metas = await skillsManagerWorkspace.skills?.list() || []
  const out: SkillRichMeta[] = []
  for (const meta of metas) {
    const id = normalizeSkillId(meta.path)
    if (!id.startsWith('library/') || !isSkillEnabled(id)) continue
    const metaTitle = typeof (meta as any)?.metadata?.title === 'string'
      ? String((meta as any).metadata.title).trim()
      : ''
    out.push(parseSkillRichMeta(id, metaTitle || meta.name, meta.description || '', lang || 'zh'))
  }
  return out.sort((a, b) => a.id.localeCompare(b.id))
}

/** 读取已开启技能的 SKILL.md 正文（强制校验 enabled，防越权或调用已关闭技能） */
export function readSkillBody(skillId: string, opts: { lang?: string | null; allowDisabled?: boolean } = {}): {
  meta: SkillRichMeta
  instructions: string
} {
  const id = normalizeSkillId(skillId)
  if (!id || id.includes('..')) throw new Error('Skill ID 无效')
  if (!opts.allowDisabled && !isSkillEnabled(id)) {
    throw new Error(`技能「${id}」当前处于关闭状态，无法调用`)
  }
  const baseFile = path.join(SKILLS_DIR, id, 'SKILL.md')
  if (!fs.existsSync(baseFile)) throw new Error(`技能「${id}」不存在`)

  const lang = opts.lang || 'zh'
  const langFile = lang !== 'zh' ? path.join(SKILLS_DIR, id, `SKILL.${lang}.md`) : null
  const targetFile = langFile && fs.existsSync(langFile) ? langFile : baseFile
  const raw = fs.readFileSync(targetFile, 'utf-8')
  const fm = parseFrontmatterBlock(raw)
  const descMatch = /^description:\s*(.+)$/m.exec(fm)
  const meta = parseSkillRichMeta(id, '', descMatch ? descMatch[1].replace(/^["']|["']$/g, '') : '', lang)
  return {
    meta,
    instructions: stripFrontmatter(raw),
  }
}

/** 安全读取技能目录内的参考子文档（如 references/video-prompt-guardrails.md） */
export function readSkillReferenceFile(
  skillId: string,
  refRelPath: string,
  opts: { allowDisabled?: boolean; maxChars?: number } = {},
): { skill_id: string; reference_path: string; content: string; truncated: boolean } {
  const id = normalizeSkillId(skillId)
  if (!id || id.includes('..')) throw new Error('Skill ID 无效')
  if (!opts.allowDisabled && !isSkillEnabled(id)) {
    throw new Error(`技能「${id}」当前处于关闭状态，无法读取其参考文档`)
  }
  const skillRoot = path.resolve(SKILLS_DIR, id)
  const cleanRel = String(refRelPath || '').replace(/\\/g, '/').replace(/^\/+/, '')
  if (!cleanRel || cleanRel.includes('..')) throw new Error('参考文档路径非法')
  const resolved = path.resolve(skillRoot, cleanRel)
  if (!resolved.startsWith(skillRoot + path.sep)) {
    throw new Error('越权路径：禁止访问技能目录以外的文件')
  }
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    throw new Error(`参考文档不存在：${cleanRel}`)
  }
  const raw = fs.readFileSync(resolved, 'utf-8')
  const maxChars = opts.maxChars ?? 24_000
  const truncated = raw.length > maxChars
  return {
    skill_id: id,
    reference_path: cleanRel,
    content: truncated ? `${raw.slice(0, maxChars)}\n\n...(已按长度上限截断)` : raw,
    truncated,
  }
}

/** 构建「已开启全局扩展技能目录」轻量提示词（仅列出名称/描述/触发词/参考文件摘要，供 Agent 按场景自主挑选调用） */
export async function buildEnabledLibraryCatalogPrompt(
  lang?: string | null,
  opts?: { excludeIds?: Set<string> },
): Promise<string> {
  const allEnabled = await listEnabledLibrarySkills(lang)
  const enabledSkills = opts?.excludeIds?.size
    ? allEnabled.filter(s => !opts.excludeIds!.has(s.id))
    : allEnabled
  if (!enabledSkills.length) return ''

  const isEn = Boolean(lang && lang !== 'zh')
  const lines = enabledSkills.map(s => {
    const triggers = s.trigger_words.length ? ` | 触发词: ${s.trigger_words.slice(0, 8).join(', ')}` : ''
    const refs = s.reference_files.length
      ? ` | 参考库(${s.reference_files.length}): ${s.reference_files.slice(0, 4).join(', ')}`
      : ''
    return `- \`${s.id}\` (**${s.name}**): ${s.description.slice(0, 220)}${triggers}${refs}`
  })

  if (isEn) {
    return [
      '## Enabled Pluggable Skills Catalog (On-Demand Activation)',
      'The following optional skills are currently ENABLED by the user. Before producing your final output, check whether the current task or shot matches one or more of these enabled skills:',
      '- When a skill clearly fits the current scenario (e.g. subtle close-up acting/micro-expression, film look/lens DNA translation, novel-to-drama staging/Seedance/H3/post-production rules), call `activate_enabled_skill({ skill_id })` first, and call `read_skill_reference({ skill_id, reference_path })` if you need specific reference guidelines.',
      '- Do NOT force-activate unrelated skills, and NEVER try to use any skill not listed below (disabled skills are intentionally turned off).',
      '',
      ...lines,
    ].join('\n')
  }

  return [
    '## 已开启的全局可扩展技能目录（按场景自主选用）',
    '以下扩展技能当前由用户设为【开启】状态。请在生成最终产出前，判断当前任务或镜头是否命中其中最适合的技能场景：',
    '- 若命中场景（例如：需要细腻微表情/防假笑表演指导、需要电影片名/剧照视觉 DNA 与运镜转译、需要长篇小说改编/开场站位/Seedance或H3官方投产协议/后期花字面板规范），请先调用 `activate_enabled_skill({ skill_id })` 加载该技能正文，需要细则时再调用 `read_skill_reference({ skill_id, reference_path })` 按需查阅对应参考文档；',
    '- 若当前任务与所有已开启技能均无关，无需强行调用；未出现在下方列表中的技能已被用户关闭，严禁调用。',
    '',
    ...lines,
  ].join('\n')
}

/** 读取技能的语言变体正文（SKILL.<lang>.md，直读绕缓存永远最新）；不存在返回 null */
async function readLocalizedSkill(relPath: string, lang: string): Promise<string | null> {
  const fsm = skillsManagerWorkspace.filesystem!
  const p = `skills/${relPath}/SKILL.${lang}.md`
  try {
    if (!await fsm.exists(p)) return null
    const body = stripFrontmatter(String(await fsm.readFile(p, { encoding: 'utf-8' })))
    return body || null
  } catch {
    return null
  }
}

/** 读取 Agent 专属技能全文（仅注入当前处于【开启】状态的专属技能） */
export async function loadAgentSkills(agentType: string, lang?: string | null): Promise<string> {
  const workspace = skillWorkspaces[agentType]
  const prefixes = AGENT_SKILL_MAP[agentType] || []
  if (!workspace || !prefixes.length) return ''

  const allPaths = scanSkillPaths().map(normalizeSkillId)
  const relPaths = allPaths.filter(p =>
    isSkillEnabled(p) && prefixes.some(prefix => p === prefix || p.startsWith(`${prefix}/`)))

  const useLocalized = Boolean(lang && lang !== 'zh')
  const contents: string[] = []
  for (const relPath of relPaths) {
    let body: string | null | undefined
    if (useLocalized) body = await readLocalizedSkill(relPath, lang!)
    if (!body) {
      const skill = await workspace.skills?.get(`skills/${relPath}`)
      body = skill?.instructions?.trim()
    }
    if (body) contents.push(formatSkillSection(relPath, body))
  }

  if (!contents.length) return ''

  return [
    '以下是该 Agent 专属的项目技能规范（SKILL.md）。',
    '不同 Agent 会加载不同 skill；你只需要遵守当前注入的这些技能。',
    '你必须在不违背当前工具边界的前提下优先遵守这些规范；若与用户明确要求冲突，以用户要求为准。',
    '',
    contents.join('\n\n'),
  ].join('\n')
}

export interface LoadedVideoModelPromptSkill {
  skillId: string
  name: string
  family: VideoModelCapability['family']
  instructions: string
  formattedPrompt: string
}

/**
 * 按当前选定的视频模型能力（HappyWan / Wan3 / MiniMax H3 / Seedance 2.0 / Seedance 2.5）
 * 自动加载对应且处于【开启】状态的专属视频提示词指南 Skill。
 */
export function loadVideoModelPromptSkill(
  videoCap: VideoModelCapability | null | undefined,
  lang?: string | null,
): LoadedVideoModelPromptSkill | null {
  if (!videoCap?.promptSkillId) return null
  const skillId = normalizeSkillId(videoCap.promptSkillId)
  if (!isSkillEnabled(skillId)) return null
  try {
    const { meta, instructions } = readSkillBody(skillId, { lang })
    if (!instructions.trim()) return null
    const isEn = Boolean(lang && lang !== 'zh')
    const header = isEn
      ? `## Active Video Model Prompt Guide Skill (Auto-Routed: ${videoCap.label} → ${meta.name})\nThe active video model is **${videoCap.model}** (family: \`${videoCap.family}\`, duration: ${videoCap.minDurationSec}-${videoCap.maxDurationSec}s, recommended max: ${videoCap.recommendedMaxSec}s, max reference images: ${videoCap.maxReferenceImages}). Follow this official model guide when authoring, rewriting, or reviewing \`video_prompt\` while preserving studio \`@Asset\` and \`#Character\` voice tags:`
      : `## 当前视频模型专属提示词指南 Skill（已自动匹配：${videoCap.label} → ${meta.name}）\n当前选定的视频模型为 **${videoCap.model}**（模型族：\`${videoCap.family}\`，支持时长 ${videoCap.minDurationSec}–${videoCap.maxDurationSec}s，推荐上限 ${videoCap.recommendedMaxSec}s，最大参考图 ${videoCap.maxReferenceImages} 张）。\n编写、重写或审查分镜 \`video_prompt\` 时，必须优先遵循以下该模型的专属提示词规范（同时保持本工作台 \`@场景名/@角色名/@道具名/@故事板/@上一镜尾帧\` 与 \`#角色名\` 音色标签语法）：`
    return {
      skillId,
      name: meta.name,
      family: videoCap.family,
      instructions,
      formattedPrompt: `${header}\n\n${instructions}`,
    }
  } catch {
    return null
  }
}

/**
 * 强制重新扫描全部 Agent 的技能（SKILL.md 编辑、导入或开关变更后调用）
 */
export async function refreshSkillWorkspaces(): Promise<void> {
  await Promise.all(
    [...Object.values(skillWorkspaces), skillsManagerWorkspace]
      .map(async workspace => {
        await workspace.skills?.maybeRefresh()
        await workspace.skills?.refresh()
      }),
  )
}
