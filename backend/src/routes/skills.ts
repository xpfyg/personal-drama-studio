/**
 * 技能管理路由 — 全部经 Mastra Workspace API 读写
 * 文件操作 jail 在 backend/workspace/ 目录内
 */
import { Hono } from 'hono'
import { success, badRequest } from '../utils/response.js'
import {
  isSkillEnabled,
  parseSkillRichMeta,
  readSkillReferenceFile,
  refreshSkillWorkspaces,
  setSkillEnabled,
  skillsManagerWorkspace,
} from '../agents/skills.js'
import { importSkillZipFromBuffer, importSkillZipFromFile } from '../services/skill-importer.js'
import {
  getExternalAgentSkillsStatus,
  installExternalAgentSkills,
} from '../services/external-agent-skills.js'

const app = new Hono()
const fsm = () => skillsManagerWorkspace.filesystem!
const LANGS = ['zh', 'en', 'ja', 'ko']
const normalizeLang = (v?: string) => (v && LANGS.includes(v) ? v : 'zh')
/** 技能文件路径；lang 非 zh 时为语言变体 SKILL.<lang>.md */
const skillFile = (id: string, lang?: string) => `skills/${id}/SKILL${lang && lang !== 'zh' ? `.${lang}` : ''}.md`
/** 对齐 Mastra Agent Skills 规范：仅小写字母/数字/连字符，1~64 字符，不能以连字符开头/结尾，不能含连续 -- */
const SKILL_ID_SEGMENT = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/

function isValidSkillSegment(seg: string): boolean {
  return SKILL_ID_SEGMENT.test(seg) && !seg.includes('--')
}

function normalizeMetaId(metaPath: string): string {
  return metaPath.replace(/\\/g, '/').replace(/^skills\//, '')
}

function parseSkillId(raw: string): string | null {
  let decoded = raw
  try { decoded = decodeURIComponent(raw) } catch { return null }
  const cleaned = decoded.trim().replace(/^\/+|\/+$/g, '')
  if (!cleaned) return null
  const segments = cleaned.split('/').filter(Boolean)
  if (!segments.length || !segments.every(isValidSkillSegment)) return null
  return segments.join('/')
}

function extractRouteSkillId(reqPath: string): string | null {
  const prefix = '/api/v1/skills/'
  if (!reqPath.startsWith(prefix)) return null
  return parseSkillId(reqPath.slice(prefix.length))
}

function yamlQuote(value: string): string {
  return JSON.stringify(value.replace(/\r?\n/g, ' ').trim())
}

function parseYamlScalar(raw: string): string {
  const s = raw.trim()
  if (!s) return ''
  if (s.startsWith('"') && s.endsWith('"')) {
    try {
      const parsed = JSON.parse(s)
      if (typeof parsed === 'string') return parsed
    } catch { /* fallback below */ }
  }
  return s.replace(/^["']|["']$/g, '')
}

// GET /skills?lang=&only_enabled=&scope= — List all skills (经 workspace.skills 原生发现 + 开关状态/触发词/参考子文档富元数据)
// lang 非 zh 且变体存在时，名称/描述取自语言变体 frontmatter（缺失则回退基础版）
app.get('/', async (c) => {
  const lang = normalizeLang(c.req.query('lang'))
  const onlyEnabled = c.req.query('only_enabled') === '1' || c.req.query('only_enabled') === 'true'
  const scopeFilter = c.req.query('scope')
  const metas = await skillsManagerWorkspace.skills?.list() || []
  const out = []
  for (const meta of metas) {
    const id = normalizeMetaId(meta.path)
    const metaTitle = typeof (meta as any)?.metadata?.title === 'string'
      ? String((meta as any).metadata.title).trim()
      : ''
    let name = metaTitle || meta.name
    let description = meta.description || ''
    if (lang !== 'zh' && await fsm().exists(skillFile(id, lang))) {
      const raw = String(await fsm().readFile(skillFile(id, lang), { encoding: 'utf-8' }))
      const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw)?.[1] || ''
      const title = /^\s+title:\s*(.+)$/m.exec(fm)?.[1]
      const n = /^name:\s*(.+)$/m.exec(fm)?.[1]
      const d = /^description:\s*(.+)$/m.exec(fm)?.[1]
      const parsedTitle = title ? parseYamlScalar(title) : ''
      const parsedName = n ? parseYamlScalar(n) : ''
      const parsedDesc = d ? parseYamlScalar(d) : ''
      if (parsedTitle) name = parsedTitle
      else if (parsedName && !metaTitle) name = parsedName
      if (parsedDesc) description = parsedDesc
    }
    const rich = parseSkillRichMeta(id, name, description, lang)
    if (onlyEnabled && !rich.enabled) continue
    if ((scopeFilter === 'library' || scopeFilter === 'agent') && rich.scope !== scopeFilter) continue
    out.push(rich)
  }
  return success(c, out)
})

// ===== 固定具名路由必须注册在 /* 通配路由之前 =====

// GET /skills/reference?id=<skillId>&path=<refRelPath> — 读取技能目录内参考文档（供设置页预览与 CLI 查阅）
app.get('/reference', async (c) => {
  const rawId = String(c.req.query('id') || '')
  const refPath = String(c.req.query('path') || '')
  const id = parseSkillId(rawId)
  if (!id) return badRequest(c, 'Skill ID 无效')
  if (!refPath.trim()) return badRequest(c, '缺少参考文档路径 path')
  try {
    const res = readSkillReferenceFile(id, refPath, { allowDisabled: true })
    return success(c, res)
  } catch (err: any) {
    return badRequest(c, err?.message || '读取参考文档失败')
  }
})

// POST / PATCH /skills/toggle — 切换任意技能的开启/关闭状态
async function handleToggleSkill(c: any) {
  const body = await c.req.json().catch(() => ({}))
  const id = parseSkillId(String(body?.id || ''))
  if (!id) return badRequest(c, 'Skill ID 无效')
  if (typeof body?.enabled !== 'boolean') return badRequest(c, 'enabled 必须为布尔值')
  if (!await fsm().exists(skillFile(id))) return badRequest(c, '技能不存在')

  const enabled = setSkillEnabled(id, body.enabled)
  await refreshSkillWorkspaces()
  return success(c, { id, enabled })
}
app.post('/toggle', handleToggleSkill)
app.patch('/toggle', handleToggleSkill)

// POST /skills/import-zip — 支持 multipart/form-data 上传 .zip 或 JSON 指定本地绝对路径导入到 skills/library/<slug>
app.post('/import-zip', async (c) => {
  const ct = String(c.req.header('content-type') || '').toLowerCase()
  try {
    if (ct.includes('multipart/form-data')) {
      const form = await c.req.parseBody()
      const file = form.file
      if (!file || typeof file === 'string' || typeof (file as any).arrayBuffer !== 'function') {
        return badRequest(c, '请上传有效的 .zip 技能包文件（字段名 file）')
      }
      const f = file as File
      if (f.name && !f.name.toLowerCase().endsWith('.zip')) {
        return badRequest(c, '仅支持导入 .zip 格式的技能压缩包')
      }
      const buf = Buffer.from(await f.arrayBuffer())
      if (!buf.length) return badRequest(c, '上传的 .zip 文件为空')
      const enabled = form.enabled === 'false' || form.enabled === '0' ? false : true
      const overwrite = form.overwrite === 'false' || form.overwrite === '0' ? false : true
      const result = await importSkillZipFromBuffer(buf, f.name || 'skill.zip', {
        enabled,
        overwrite,
      })
      return success(c, result)
    }

    const body = await c.req.json().catch(() => ({}))
    const filePath = String(body?.file_path || '').trim()
    if (!filePath) return badRequest(c, '请提供 file_path 或通过 multipart/form-data 上传 .zip 文件')
    const result = await importSkillZipFromFile(filePath, {
      enabled: body?.enabled !== false,
      overwrite: body?.overwrite !== false,
    })
    return success(c, result)
  } catch (err: any) {
    return badRequest(c, err?.message || '导入 Skill 压缩包失败')
  }
})

// GET /skills/external/status — 查询外部 Agent（.agents/skills）与全局 pds CLI 安装状态（可选 check_remote=1 对比远程仓库版本号）
app.get('/external/status', async (c) => {
  try {
    const checkRemote = c.req.query('check_remote') === '1' || c.req.query('check_remote') === 'true'
    const forceRefresh = c.req.query('refresh') === '1' || c.req.query('refresh') === 'true'
    const repo = c.req.query('repo') || undefined
    return success(c, await getExternalAgentSkillsStatus({ checkRemote, forceRefresh, repo }))
  } catch (err: any) {
    return badRequest(c, err?.message || '查询外部 Agent 技能状态失败')
  }
})

// POST /skills/external/install — 一键安装或更新工作台 .agents/skills 与全局 pds CLI 到外部 Agent（默认仅本地未安装或版本号低于目标源时才覆盖）
app.post('/external/install', async (c) => {
  const body = await c.req.json().catch(() => ({}))
  try {
    const source = body?.source === 'github' ? 'github' : 'bundled'
    const agents = Array.isArray(body?.agents) ? body.agents.map(String).filter(Boolean) : undefined
    const skills = Array.isArray(body?.skills) ? body.skills.map(String).filter(Boolean) : undefined
    const force = Boolean(body?.force)
    const repo = typeof body?.repo === 'string' && body.repo.trim() ? body.repo.trim() : undefined
    const result = await installExternalAgentSkills({ source, agents, skills, force, repo })
    return success(c, result)
  } catch (err: any) {
    return badRequest(c, err?.message || '安装外部 Agent 技能失败')
  }
})

// GET /skills/:id?lang= — Get skill content (raw, 含 frontmatter 供编辑)
// lang 非 zh 时读语言变体；变体缺失回退基础版内容并标记 is_default=true（前端提示「跟随中文」）
app.get('/*', async (c) => {
  const id = extractRouteSkillId(c.req.path)
  if (!id) return badRequest(c, 'Skill 路径无效')
  const lang = normalizeLang(c.req.query('lang'))
  if (!await fsm().exists(skillFile(id))) return badRequest(c, '技能不存在')
  const variantExists = lang !== 'zh' && await fsm().exists(skillFile(id, lang))
  const content = await fsm().readFile(skillFile(id, variantExists ? lang : undefined), { encoding: 'utf-8' })
  return success(c, { id, lang, content, enabled: isSkillEnabled(id), is_default: lang !== 'zh' && !variantExists })
})

// PUT /skills/:id?lang= — Update skill content（lang 非 zh 写语言变体；基础版变更需刷新并校验，防改坏 frontmatter 导致技能隐身）
app.put('/*', async (c) => {
  const id = extractRouteSkillId(c.req.path)
  if (!id) return badRequest(c, 'Skill 路径无效')
  const body = await c.req.json()
  if (typeof body?.content !== 'string') return badRequest(c, 'Skill 内容不能为空')
  const lang = normalizeLang(c.req.query('lang') ?? body.lang)
  if (!await fsm().exists(skillFile(id))) return badRequest(c, '技能不存在')

  const targetFile = skillFile(id, lang)
  const prevContent = lang === 'zh' ? String(await fsm().readFile(targetFile, { encoding: 'utf-8' })) : null

  await fsm().writeFile(targetFile, body.content, { recursive: true })
  // 目录 mtime 不会因文件内容编辑而更新（APFS），显式刷新技能缓存；语言变体直读无需刷新
  if (lang === 'zh') {
    await refreshSkillWorkspaces()
    const metas = await skillsManagerWorkspace.skills?.list() || []
    if (!metas.some(m => normalizeMetaId(m.path) === id)) {
      // 校验失败自动回滚，避免用户改坏 frontmatter 后技能直接从列表消失
      if (prevContent !== null) {
        await fsm().writeFile(targetFile, prevContent, { recursive: true })
        await refreshSkillWorkspaces()
      }
      return badRequest(c, '保存失败：请保留与目录名一致的 name 及非空 description')
    }
  }
  return success(c)
})

// POST /skills — Create new skill directory
app.post('/', async (c) => {
  const body = await c.req.json()
  const rawId = String(body?.id || '').trim().replace(/^\/+|\/+$/g, '')
  const rawDisplayName = String(body?.name || '').trim()
  const rawDescription = String(body?.description || '').trim()

  if (!rawId) return badRequest(c, 'Skill 目录名必填')
  // Mastra 技能规范：frontmatter name 必须与末级目录名一致，且每段只允许小写字母/数字/单连字符（1~64 字符）
  const id = parseSkillId(rawId)
  if (!id) {
    return badRequest(c, 'Skill 目录名仅支持小写字母、数字和连字符（不能以 - 开头/结尾或包含 --）')
  }
  const segments = id.split('/')

  // 若目标文件已存在：已正常加载则拒重；若为历史空 description 造成的失效残留，则允许覆盖自愈
  const targetFile = skillFile(id)
  let overwriteGhost = false
  if (await fsm().exists(targetFile)) {
    const existingMetas = await skillsManagerWorkspace.skills?.list() || []
    const isLoaded = existingMetas.some(m => normalizeMetaId(m.path) === id)
    if (isLoaded) return badRequest(c, '技能已存在')
    overwriteGhost = true
  }

  const slug = segments[segments.length - 1]
  // Mastra 强校验 description 必须为非空字符串（1~1024 字符），且 YAML 值需安全转义
  const safeDescription = (rawDescription || rawDisplayName || slug).replace(/\r?\n/g, ' ').slice(0, 1024)
  const heading = rawDisplayName || slug
  const titleMetaLine = rawDisplayName && rawDisplayName !== slug
    ? `\nmetadata:\n  title: ${yamlQuote(rawDisplayName)}`
    : ''
  const content = `---
name: ${yamlQuote(slug)}
description: ${yamlQuote(safeDescription)}${titleMetaLine}
---

# ${heading}

${rawDescription || '在这里编写 Skill 规范内容。'}
`
  await fsm().writeFile(targetFile, content, { recursive: true, overwrite: overwriteGhost })
  await refreshSkillWorkspaces()

  // 二次核验 Mastra 已成功发现并加载该技能，防止假成功后界面不可见
  const afterMetas = await skillsManagerWorkspace.skills?.list() || []
  if (!afterMetas.some(m => normalizeMetaId(m.path) === id)) {
    try {
      if (overwriteGhost) await fsm().deleteFile(targetFile, { force: true })
      else await fsm().rmdir(`skills/${id}`, { recursive: true })
    } catch { /* ignore */ }
    await refreshSkillWorkspaces()
    return badRequest(c, 'Skill 元数据校验未通过，请检查目录名与描述后重试')
  }

  return success(c, { id, name: heading, description: safeDescription })
})

// DELETE /skills/:id — Delete skill（若目录下含子技能，仅删当前技能的 SKILL*.md，防止误删子技能）
app.delete('/*', async (c) => {
  const id = extractRouteSkillId(c.req.path)
  if (!id) return badRequest(c, 'Skill 路径无效')
  if (!await fsm().exists(`skills/${id}`)) return badRequest(c, '技能不存在')

  const metas = await skillsManagerWorkspace.skills?.list() || []
  const hasChildSkills = metas.some(m => normalizeMetaId(m.path).startsWith(`${id}/`))
  if (hasChildSkills) {
    for (const lang of LANGS) {
      const f = skillFile(id, lang)
      if (await fsm().exists(f)) await fsm().deleteFile(f, { force: true })
    }
  } else {
    await fsm().rmdir(`skills/${id}`, { recursive: true })
  }
  setSkillEnabled(id, true)
  await refreshSkillWorkspaces()
  return success(c)
})

export default app
