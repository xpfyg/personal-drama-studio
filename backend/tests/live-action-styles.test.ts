import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'huobao-live-styles-'))
process.env.SQLITE_PATH = path.join(root, 'live-styles.sqlite3')
process.env.HUOBAO_DATA_DIR = root
process.env.STORAGE_PATH = path.join(root, 'static')
process.env.MYSQL_AUTO_IMPORT = 'false'
process.env.FFMPEG_BIN = '/usr/bin/false'
process.env.FFPROBE_BIN = '/usr/bin/false'

const { stylePresetSeeds } = await import('../src/db/sqlite-schema.ts')
const { db, schema } = await import('../src/db/index.ts')
const { isLiveActionStyle, getLiveActionVariant, getDramaStyleInfo, getDramaStylePrompt } = await import('../src/services/style-preset.ts')

test('stylePresetSeeds places live-urban and live-western at top with cinema & safety guardrails', () => {
  assert.equal(stylePresetSeeds[0]?.value, 'live-urban')
  assert.equal(stylePresetSeeds[0]?.name, '现代都市真人剧')
  assert.equal(stylePresetSeeds[0]?.sortOrder, 1)

  assert.equal(stylePresetSeeds[1]?.value, 'live-western')
  assert.equal(stylePresetSeeds[1]?.name, '海外欧美真人短剧')
  assert.equal(stylePresetSeeds[1]?.sortOrder, 2)

  for (const seed of [stylePresetSeeds[0], stylePresetSeeds[1]]) {
    assert.match(seed.prompt, /ARRI Alexa/i)
    assert.match(seed.prompt, /original non-celebrity/i)
    assert.match(seed.prompt, /avoid 3D CGI render/i)
    assert.match(seed.prompt, /avoid real celebrity lookalike/i)
  }

  // Remaining 8 presets shifted to sortOrder 3..10
  const remaining = stylePresetSeeds.slice(2)
  assert.equal(remaining.length, 8)
  assert.deepEqual(remaining.map(s => s.sortOrder), [3, 4, 5, 6, 7, 8, 9, 10])
})

test('isLiveActionStyle and getLiveActionVariant classify live-action and stylized values accurately', () => {
  assert.equal(isLiveActionStyle('live-urban'), true)
  assert.equal(isLiveActionStyle('live-western'), true)
  assert.equal(isLiveActionStyle('live'), true)
  assert.equal(isLiveActionStyle('3d'), false)
  assert.equal(isLiveActionStyle('anime'), false)
  assert.equal(isLiveActionStyle(''), false)

  assert.equal(getLiveActionVariant('live-urban'), 'urban')
  assert.equal(getLiveActionVariant('live-western'), 'western')
  assert.equal(getLiveActionVariant('live'), 'generic')
  assert.equal(getLiveActionVariant('3d'), null)
})

test('getDramaStyleInfo resolves seeded live-action presets from SQLite', async () => {
  const ts = new Date().toISOString()
  const urbanDrama = db.insert(schema.dramas).values({
    title: '都市测试剧',
    style: 'live-urban',
    language: 'zh',
    createdAt: ts,
    updatedAt: ts,
  }).returning().get()

  const westernDrama = db.insert(schema.dramas).values({
    title: 'Overseas Test Drama',
    style: 'live-western',
    language: 'en',
    createdAt: ts,
    updatedAt: ts,
  }).returning().get()

  const animeDrama = db.insert(schema.dramas).values({
    title: '日漫测试剧',
    style: 'anime',
    language: 'ja',
    createdAt: ts,
    updatedAt: ts,
  }).returning().get()

  const urbanInfo = await getDramaStyleInfo(urbanDrama.id)
  assert.equal(urbanInfo.style, 'live-urban')
  assert.equal(urbanInfo.isLiveAction, true)
  assert.equal(urbanInfo.liveVariant, 'urban')
  assert.match(urbanInfo.prompt, /East Asian television drama actor casting/i)
  assert.equal(await getDramaStylePrompt(urbanDrama.id), urbanInfo.prompt)

  const westernInfo = await getDramaStyleInfo(westernDrama.id)
  assert.equal(westernInfo.style, 'live-western')
  assert.equal(westernInfo.isLiveAction, true)
  assert.equal(westernInfo.liveVariant, 'western')
  assert.match(westernInfo.prompt, /ReelShort and DramaBox/i)

  const animeInfo = await getDramaStyleInfo(animeDrama.id)
  assert.equal(animeInfo.style, 'anime')
  assert.equal(animeInfo.isLiveAction, false)
  assert.equal(animeInfo.liveVariant, null)
})

test.after(async () => {
  await fs.rm(root, { recursive: true, force: true })
})
