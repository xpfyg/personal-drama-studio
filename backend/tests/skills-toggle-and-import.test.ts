import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { Hono } from 'hono'
import { RequestContext } from '@mastra/core/request-context'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const tmpWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'huobao-skills-toggle-'))
fs.cpSync(path.resolve(__dirname, '../workspace'), tmpWorkspace, { recursive: true })
process.env.WORKSPACE_PATH = tmpWorkspace
process.env.HUOBAO_DATA_DIR = tmpWorkspace
process.env.SQLITE_PATH = path.join(tmpWorkspace, 'test.sqlite3')

const { default: skillsRoute } = await import('../src/routes/skills.js')
const {
  buildEnabledLibraryCatalogPrompt,
  loadAgentSkills,
} = await import('../src/agents/skills.js')
const { skillTools } = await import('../src/agents/tools/skill-tools.js')
const { getInvokedSkillsFromRC } = await import('../src/agents/context.js')
const { sanitizeRewrittenVideoPrompt } = await import('../src/services/storyboard-pipeline.js')

const app = new Hono()
app.route('/api/v1/skills', skillsRoute)

const tmpZipDir = fs.mkdtempSync(path.join(os.tmpdir(), 'huobao-skill-zips-'))

function buildTestZip(zipName: string, files: Record<string, string>): string {
  const stage = fs.mkdtempSync(path.join(tmpZipDir, 'stage-'))
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(stage, rel)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, content, 'utf-8')
  }
  const zipPath = path.join(tmpZipDir, zipName)
  execFileSync('/usr/bin/zip', ['-rq', zipPath, '.'], { cwd: stage })
  fs.rmSync(stage, { recursive: true, force: true })
  return zipPath
}

test.after(() => {
  fs.rmSync(tmpWorkspace, { recursive: true, force: true })
  fs.rmSync(tmpZipDir, { recursive: true, force: true })
})

test('POST /skills/import-zip imports a skill with references and keeps 1 zip = 1 top-level library skill', async () => {
  const zipPath = buildTestZip('demo-cinematic-pack.zip', {
    'demo-cinematic-pack/SKILL.md': [
      '---',
      'name: demo-cinematic-pack',
      'description: "电影光影与微表情演示技能包"',
      'trigger-words: [电影质感, 微表情, 特写光影]',
      '---',
      '',
      '# 电影质感演示大师',
      '',
      '使用 35mm 变形宽银幕光影与四拍微表情节律。',
    ].join('\n'),
    'demo-cinematic-pack/references/guardrails.md': '# Guardrails\n严禁在悲伤情绪下出现嘴角上扬假笑。',
    'demo-cinematic-pack/references/nested/SKILL.md': '---\nname: nested-doc\ndescription: "should not appear top-level"\n---\n# Nested\n',
  })

  const res = await app.request('/api/v1/skills/import-zip', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ file_path: zipPath }),
  })
  assert.equal(res.status, 200)
  const imported = (await res.json() as any).data
  assert.equal(imported.id, 'library/demo-cinematic-pack')
  assert.equal(imported.name, '电影质感演示大师')
  assert.equal(imported.enabled, true)
  assert.deepEqual(imported.trigger_words, ['电影质感', '微表情', '特写光影'])
  assert.ok(imported.reference_files.includes('references/guardrails.md'))

  // 确认 nested/SKILL.md 不会被扫描为独立顶层技能
  const listRes = await app.request('/api/v1/skills?scope=library')
  const list = ((await listRes.json()) as any).data as any[]
  assert.equal(list.some(s => s.id === 'library/demo-cinematic-pack'), true)
  assert.equal(list.some(s => s.id.includes('nested-doc')), false)

  // GET /skills/reference 可正常读取参考子文档
  const refRes = await app.request('/api/v1/skills/reference?id=library%2Fdemo-cinematic-pack&path=references%2Fguardrails.md')
  assert.equal(refRes.status, 200)
  const refData = ((await refRes.json()) as any).data
  assert.match(refData.content, /严禁在悲伤情绪下出现嘴角上扬假笑/)
})

test('POST /skills/toggle ON/OFF controls catalog, loadAgentSkills, skill tools, and invokedSkills trace', async () => {
  const id = 'library/demo-cinematic-pack'

  // 1. 开启状态：出现在 catalog 中，且 Agent 工具可激活并记录 invokedSkills 轨迹
  const catalogOn = await buildEnabledLibraryCatalogPrompt('zh')
  assert.match(catalogOn, /library\/demo-cinematic-pack/)

  const rc = new RequestContext<any>()
  rc.set('language', 'zh')
  rc.set('invokedSkills', [])

  const actRes = await (skillTools.activate_enabled_skill as any).execute(
    { skill_id: id, reason: '需要特写光影指导' },
    { requestContext: rc },
  )
  assert.equal(actRes.skill_id, id)
  assert.match(actRes.instructions, /35mm/)

  const refRes = await (skillTools.read_skill_reference as any).execute(
    { skill_id: id, reference_path: 'references/guardrails.md' },
    { requestContext: rc },
  )
  assert.match(refRes.content, /嘴角上扬假笑/)

  const trace = getInvokedSkillsFromRC(rc)
  assert.equal(trace.length, 2)
  assert.equal(trace[0].id, id)
  assert.equal(trace[1].reference, 'references/guardrails.md')

  // 2. 关闭该技能：从 catalog、only_enabled 列表隐藏，且工具调用被拒绝
  const toggleOff = await app.request('/api/v1/skills/toggle', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id, enabled: false }),
  })
  assert.equal(toggleOff.status, 200)
  assert.equal(((await toggleOff.json()) as any).data.enabled, false)

  const enabledOnly = ((await (await app.request('/api/v1/skills?only_enabled=1&scope=library')).json()) as any).data as any[]
  assert.equal(enabledOnly.some(s => s.id === id), false)

  const catalogOff = await buildEnabledLibraryCatalogPrompt('zh')
  assert.equal(catalogOff.includes(id), false)

  const blockedAct = await (skillTools.activate_enabled_skill as any).execute(
    { skill_id: id },
    { requestContext: rc },
  )
  assert.match(String(blockedAct.error || ''), /关闭状态/)

  const blockedRef = await (skillTools.read_skill_reference as any).execute(
    { skill_id: id, reference_path: 'references/guardrails.md' },
    { requestContext: rc },
  )
  assert.match(String(blockedRef.error || ''), /关闭状态/)

  // 3. Agent 专属技能同样受开关控制
  const createAgentSkill = await app.request('/api/v1/skills', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'prompt-generator/toggle-check', name: '开关验证', description: '测试专属技能开关' }),
  })
  assert.equal(createAgentSkill.status, 200)
  assert.match(await loadAgentSkills('prompt_generator'), /prompt-generator\/toggle-check/)

  await app.request('/api/v1/skills/toggle', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'prompt-generator/toggle-check', enabled: false }),
  })
  assert.equal((await loadAgentSkills('prompt_generator')).includes('prompt-generator/toggle-check'), false)
})

test('POST /skills/import-zip rejects ZipSlip traversal entries', async () => {
  // 手工构造包含 ../escape.txt 条目的恶意 zip（用 python3 zipfile 精确写入路径遍历条目）
  const badZipPath = path.join(tmpZipDir, 'evil-zipslip.zip')
  execFileSync('python3', [
    '-c',
    `import zipfile, sys
with zipfile.ZipFile(sys.argv[1], 'w') as zf:
    zf.writestr('../escape.txt', 'pwned')
    zf.writestr('evil/SKILL.md', '---\\nname: evil\\ndescription: bad\\n---\\n# Evil\\n')`,
    badZipPath,
  ])

  const res = await app.request('/api/v1/skills/import-zip', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ file_path: badZipPath }),
  })
  assert.equal(res.status, 400)
  const body = (await res.json()) as any
  assert.match(String(body.message || ''), /非法越权路径/)
})

test('sanitizeRewrittenVideoPrompt auto-backfills #CharacterName for bound voice characters', () => {
  const raw = '[0s-3s] 近景，小舟（声音发颤）说：「他们把名单烧了。」\n[3s-6s] 反打，@许念低声道：「我还有备份。」\n[6s-8s] #路人甲说：「不可能！」'
  const cleaned = sanitizeRewrittenVideoPrompt(raw, {
    validVoiceNames: new Set(['小舟', '许念']),
    hasStoryboardImage: true,
    language: 'zh',
  })
  assert.match(cleaned, /#小舟（声音发颤）说：/)
  assert.match(cleaned, /#许念低声道：/)
  assert.equal(cleaned.includes('#路人甲'), false)
  assert.match(cleaned, /@故事板/)
})
