import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import assert from 'node:assert/strict'

const read = (relPath) => readFileSync(new URL(relPath, import.meta.url), 'utf8')

test('useAgent streams SSE progress with cancellation support and chat fallback', () => {
  const useAgent = read('../app/composables/useAgent.ts')
  assert.match(useAgent, /\/api\/v1\/agent\/\$\{type\}\/stream/)
  assert.match(useAgent, /new AbortController\(\)/)
  assert.match(useAgent, /stepLabel/)
  assert.match(useAgent, /\/agent\/\$\{type\}\/chat/)
})

test('settings page uses redacted API key fields and mounts StorageGcCard & MediaRelayCard', () => {
  const settings = read('../app/pages/settings.vue')
  assert.match(settings, /c\.has_api_key/)
  assert.match(settings, /c\.api_key_masked/)
  assert.match(settings, /<StorageGcCard/)
  assert.match(settings, /<MediaRelayCard/)
})

test('episode studio decomposes into modular subcomponents and integrates snapshots & export tools', () => {
  const episode = read('../app/views/drama/episode.vue')
  const exportPanel = read('../app/components/episode/StageExportPanel.vue')
  const useApi = read('../app/composables/useApi.ts')

  assert.match(episode, /<StudioTopbar/)
  assert.match(episode, /<StudioSidebar/)
  assert.match(episode, /<StageScriptPanel/)
  assert.match(episode, /<StageExportPanel/)
  assert.match(episode, /<EpisodeTaskDrawer/)
  assert.match(episode, /<EpisodeAssetDetailModal/)
  assert.match(episode, /<EpisodeDialogs/)
  assert.match(episode, /<EpisodeSnapshotModal/)
  assert.match(exportPanel, /<EpisodeExportTools/)
  assert.match(useApi, /jianying-draft/)
  assert.match(useApi, /\/subtitles\?/)
  assert.match(useApi, /\/snapshots/)
  assert.match(useApi, /\/storage\/relay/)
})

test('app root mounts AuthLockOverlay for optional server access protection', () => {
  const appVue = read('../app/app.vue')
  assert.match(appVue, /<AuthLockOverlay/)
})

test('character styling cards integrate across asset modal, storyboard shot selector, API client, and all 4 locales', () => {
  const episode = read('../app/views/drama/episode.vue')
  const assetModal = read('../app/components/episode/EpisodeAssetDetailModal.vue')
  const useApi = read('../app/composables/useApi.ts')

  assert.match(assetModal, /char-styling-tabs/)
  assert.match(assetModal, /char-anchor-banner/)
  assert.match(episode, /storyboard-styling-select/)
  assert.match(episode, /changeShotCharacterStyling/)
  assert.match(episode, /resolveCharacterForStoryboard/)
  assert.match(useApi, /\/characters\/\$\{charId\}\/stylings/)

  for (const lang of ['zh', 'en', 'ja', 'ko']) {
    const parsed = JSON.parse(read(`../app/locales/${lang}.json`))
    assert.ok(parsed?.episode?.styling?.defaultTab, `${lang}.json should define episode.styling.defaultTab`)
    assert.ok(parsed?.episode?.styling?.anchorReady, `${lang}.json should define episode.styling.anchorReady`)
  }
})

test('Tuotu Office relay has a dedicated brand panel separated from custom AI configs and grouped in ModelSelect', () => {
  const settings = read('../app/pages/settings.vue')
  const modelSelect = read('../app/components/ModelSelect.vue')
  const episode = read('../app/views/drama/episode.vue')

  assert.match(settings, /tuotu-brand-panel/)
  assert.match(settings, /拓途办公/)
  assert.match(settings, /model:\s*\[\s*'happywan',\s*'happywan-prime'/)
  assert.match(settings, /customCfgs = computed\(\(\) => cfgs\.value\.filter\(c => !isTokensatuConfig\(c\)\)\)/)
  assert.match(settings, /customByType\(st\.type\)/)
  assert.match(modelSelect, /hasTuotuOptions/)
  assert.match(modelSelect, /拓途办公 · 企业首选/)
  assert.match(modelSelect, /自定义 \/ 第三方直连/)
  assert.match(episode, /isTuotu:\s*tuotu/)
})

test('Create Project modal links drama language to live-action style defaults while preserving manual override', () => {
  const indexVue = read('../app/pages/index.vue')
  assert.match(indexVue, /function preferredLiveStyleForLanguage\(lang, presets\)/)
  assert.match(indexVue, /live-western/)
  assert.match(indexVue, /live-urban/)
  assert.match(indexVue, /const styleManuallyTouched = ref\(false\)/)
  assert.match(indexVue, /@update:model-value="onManualStyleSelect"/)
  assert.match(indexVue, /function openCreateDialog\(\)/)
})

test('StoryboardBlueprintPanel supports sequence scene-state lock, character posture lock, and one-click sequence sync', () => {
  const panel = read('../app/components/episode/StoryboardBlueprintPanel.vue')
  const episode = read('../app/views/drama/episode.vue')
  const useApi = read('../app/composables/useApi.ts')

  assert.match(panel, /draftPlan\.sub_zone/)
  assert.match(panel, /draftPlan\.crowd_state/)
  assert.match(panel, /draftPlan\.camera_axis/)
  assert.match(panel, /draftPlan\.background_behind_subject/)
  assert.match(panel, /v-model="el\.posture"/)
  assert.match(panel, /syncSequenceCanvasPlan/)
  assert.match(episode, /syncShotSequenceStaging/)
  assert.match(useApi, /syncSequenceStaging/)
})

test('Episode Studio groups shots by sequence/sub-zone, enforces prev_tail_gate in UI, and exposes staging canvas quick trigger', () => {
  const episode = read('../app/views/drama/episode.vue')
  const panel = read('../app/components/episode/StoryboardBlueprintPanel.vue')

  assert.match(episode, /const shotGroupBySequence = ref\(true\)/)
  assert.match(episode, /const videoSequenceGroups = computed\(/)
  assert.match(episode, /const selectedShotSequenceInfo = computed\(/)
  assert.match(episode, /shot-seq-group/)
  assert.match(episode, /shot-seq-cut-divider/)
  assert.match(episode, /openSequenceStaging/)
  assert.match(episode, /prev_tail_gate\?\.allowed === false/)
  assert.match(panel, /defineExpose\(\{\s*openCanvasModal\s*\}\)/)
})

test('Video Translation Studio exposes multi-model line selector supporting both SeedAudio 1.5 and dramadub', () => {
  const workspace = read('../app/components/replace/ReplaceTranslateWorkspace.vue')
  const replaceApi = read('../app/composables/useReplaceApi.ts')
  const settings = read('../app/pages/settings.vue')

  assert.match(workspace, /模型线路选择/)
  assert.match(workspace, /v-model="selectedDubbingKey"/)
  assert.match(workspace, /audio_model:\s*selectedAudioModel\.value/)
  assert.match(replaceApi, /DRAMADUB_SUPPORTED_LANGS/)
  assert.match(replaceApi, /audio_model\?:\s*string\s*\|\s*null/)
  assert.match(settings, /model:\s*\[\s*'doubao-seed-audio-1-5-261128',\s*'dramadub'\s*\]/)
  assert.match(workspace, /is-portrait-layout/)
  assert.match(workspace, /new ResizeObserver/)
  assert.match(workspace, /expandedPreview/)
})
