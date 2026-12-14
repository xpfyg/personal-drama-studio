import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'huobao-floating-assistant-'))
process.env.DATA_ROOT = tmpRoot

const { default: settingsRouter } = await import('../src/routes/settings.js')

test('GET/PUT /settings/floating-assistant defaults to false, persists toggles, and rejects non-boolean values', async () => {
  const initialRes = await settingsRouter.request('/floating-assistant')
  assert.equal(initialRes.status, 200)
  const initialJson = await initialRes.json() as any
  assert.equal(initialJson.data.enabled, false)

  const badRes = await settingsRouter.request('/floating-assistant', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: 'yes' }),
  })
  assert.equal(badRes.status, 400)

  const enableRes = await settingsRouter.request('/floating-assistant', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: true }),
  })
  assert.equal(enableRes.status, 200)
  assert.equal(((await enableRes.json()) as any).data.enabled, true)

  const afterEnableRes = await settingsRouter.request('/floating-assistant')
  assert.equal(((await afterEnableRes.json()) as any).data.enabled, true)

  const disableRes = await settingsRouter.request('/floating-assistant', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: false }),
  })
  assert.equal(disableRes.status, 200)
  assert.equal(((await disableRes.json()) as any).data.enabled, false)
})
