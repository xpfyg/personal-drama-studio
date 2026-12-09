import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import assert from 'node:assert/strict'

const zhLocale = JSON.parse(readFileSync(new URL('../app/locales/zh.json', import.meta.url), 'utf8'))
const enLocale = JSON.parse(readFileSync(new URL('../app/locales/en.json', import.meta.url), 'utf8'))
const nuxtConfig = readFileSync(new URL('../nuxt.config.ts', import.meta.url), 'utf8')
const defaultLayout = readFileSync(new URL('../app/layouts/default.vue', import.meta.url), 'utf8')
const studioTopbar = readFileSync(new URL('../app/components/episode/StudioTopbar.vue', import.meta.url), 'utf8')
const updaterComposable = readFileSync(new URL('../app/composables/useAppUpdater.ts', import.meta.url), 'utf8')
const updateButton = readFileSync(new URL('../app/components/AppUpdateButton.vue', import.meta.url), 'utf8')

test('Rebrands UI titles and welcome copy to 拓途短剧工作台 / Tuotu Drama Studio', () => {
  assert.equal(zhLocale.app.title, '拓途短剧工作台')
  assert.equal(enLocale.app.title, 'Tuotu Drama Studio')
  assert.match(zhLocale.tour.index.welcome.title, /拓途短剧工作台/)
  assert.match(enLocale.tour.index.welcome.title, /Tuotu Drama Studio/)
  assert.match(nuxtConfig, /title:\s*'拓途短剧工作台'/)
})

test('Global AppUpdateButton is mounted in both main layout and episode studio topbar', () => {
  assert.match(defaultLayout, /<AppUpdateButton\s*\/>/)
  assert.match(studioTopbar, /<AppUpdateButton\s*\/>/)
  assert.match(updaterComposable, /https:\/\/github\.com\/xpfyg\/tuotu-drama-releases\/releases\/latest/)
  assert.match(updateButton, /useAppUpdater/)
  assert.match(updateButton, /releaseUrl/)
})
