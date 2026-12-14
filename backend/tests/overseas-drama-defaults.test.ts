import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'huobao-overseas-'))
process.env.SQLITE_PATH = path.join(root, 'test.sqlite3')
process.env.HUOBAO_DATA_DIR = root
process.env.STORAGE_PATH = path.join(root, 'static')
process.env.WORKSPACE_PATH = path.join(root, 'workspace')
process.env.MYSQL_AUTO_IMPORT = 'false'
await fs.cp(new URL('../workspace/', import.meta.url), process.env.WORKSPACE_PATH, { recursive: true })

const { db, schema } = await import('../src/db/index.ts')
const { getContentLanguage, setContentLanguage } = await import('../src/services/app-settings.ts')
const { buildAgentRequestContext, getContentLanguageFromRC } = await import('../src/agents/context.ts')
const { agentRegistry } = await import('../src/agents/index.ts')
const {
  extractDialogueFromDescription,
  splitDialogueIntoShortClauses,
  formatAss,
} = await import('../src/services/subtitle.ts')

const ts = '2026-12-08T00:00:00.000Z'

test('fresh DB defaults AI content language to English (en) and drama.language overrides global default', () => {
  assert.equal(getContentLanguage(), 'en')

  const enDrama = db.insert(schema.dramas).values({
    title: 'Neon Grin',
    aspectRatio: '9:16',
    createdAt: ts,
    updatedAt: ts,
  }).returning().get()
  const rcDefault = buildAgentRequestContext({ dramaId: enDrama.id, episodeId: 1 })
  assert.equal(getContentLanguageFromRC(rcDefault), 'en')

  const esDrama = db.insert(schema.dramas).values({
    title: 'Sonrisa Neón',
    aspectRatio: '9:16',
    language: 'es',
    createdAt: ts,
    updatedAt: ts,
  }).returning().get()
  const rcPerDrama = buildAgentRequestContext({ dramaId: esDrama.id, episodeId: 2 })
  assert.equal(getContentLanguageFromRC(rcPerDrama), 'es')

  setContentLanguage('zh')
  assert.equal(getContentLanguage(), 'zh')
  // 剧目专属 language='es' 仍然优先于全局设置
  assert.equal(getContentLanguageFromRC(buildAgentRequestContext({ dramaId: esDrama.id, episodeId: 2 })), 'es')
  // 重置回默认 en
  setContentLanguage('en')
})

test('Overseas storyboard_breaker locks Chinese directorial prompts while injecting target-market word-rate & dialogue rules across en/es/ja/ko', async () => {
  for (const [lang, expectedNative, expectedRate] of [
    ['en', /English/, /2\.4 words\/second/],
    ['es', /Español/, /2\.4 words\/second/],
    ['ja', /日本語/, /4\.5 字符\/秒/],
    ['ko', /한국어/, /4\.5 字符\/秒/],
  ] as const) {
    const drama = db.insert(schema.dramas).values({
      title: `Overseas ${lang}`,
      aspectRatio: '9:16',
      language: lang,
      createdAt: ts,
      updatedAt: ts,
    }).returning().get()
    const rc = buildAgentRequestContext({ dramaId: drama.id, episodeId: 1 })
    const instructions = String(await agentRegistry.storyboard_breaker.getInstructions({ requestContext: rc }))
    assert.match(instructions, /目标市场本土化与双轨语言规范/, `missing dual-track directive for ${lang}`)
    assert.match(instructions, /简体中文/, `missing Chinese prompt lock for ${lang}`)
    assert.match(instructions, expectedNative, `missing native language for ${lang}`)
    assert.match(instructions, expectedRate, `missing speech-rate rule for ${lang}`)
  }
})

test('extractDialogueFromDescription supports multi-word English names and narration', () => {
  const desc = [
    '【镜头1】Close-up on Arthur Lynn crouching beside the bed. Arthur Lynn (softly) says: "Don\'t be afraid, Noah."',
    '【镜头2】Wide shot of the corridor. Victor Sterling coldly whispers: "Clowns belong in the gutter."',
    '【镜头3】Rain slams against the window. Narration: That night, the laughter died forever.',
  ].join('\n')

  const lines = extractDialogueFromDescription(desc)
  assert.equal(lines.length, 3)
  assert.equal(lines[0].speaker, 'Arthur Lynn')
  assert.equal(lines[0].text, "Don't be afraid, Noah.")
  assert.equal(lines[1].speaker, 'Victor Sterling')
  assert.equal(lines[1].text, 'Clowns belong in the gutter.')
  assert.equal(lines[2].speaker, undefined)
  assert.equal(lines[2].text, 'That night, the laughter died forever.')
})

test('English subtitle clause splitting preserves whole words and ASS uses Arial + word-level karaoke', () => {
  const clauses = splitDialogueIntoShortClauses(
    'You really thought you could freeze the children hospital fund and walk away without paying the price?',
  )
  assert.ok(clauses.length >= 2, `expected multiple clauses, got ${JSON.stringify(clauses)}`)
  for (const c of clauses) {
    assert.ok(c.length <= 44, `clause too long: ${c}`)
    assert.doesNotMatch(c, /\b[a-z]+-$/)
  }

  const ass = formatAss(
    [{ index: 1, startSec: 1.0, endSec: 4.0, speaker: 'Arthur Lynn', text: 'You cannot hide forever.' }],
    { width: 720, height: 1280, preset: 'drama_karaoke' },
  )
  assert.match(ass, /Style: Default,Arial,/)
  assert.match(ass, /\{\\kf\d+\}You \{\\kf\d+\}cannot \{\\kf\d+\}hide \{\\kf\d+\}forever\./)
})

test.after(async () => {
  db.$client.close()
  await fs.rm(root, { recursive: true, force: true })
})
