<template>
  <div ref="rootEl" class="update-wrap">
    <button
      type="button"
      class="update-trigger"
      :class="triggerTone"
      :title="triggerTitle"
      :aria-expanded="open"
      aria-haspopup="dialog"
      @click="togglePopover"
    >
      <Loader2 v-if="updateChecking || updateApplying" :size="13" class="animate-spin" />
      <Download v-else-if="status === 'downloading' || status === 'downloaded'" :size="13" :stroke-width="2" />
      <Sparkles v-else-if="status === 'available'" :size="13" :stroke-width="2" />
      <ArrowUpCircle v-else :size="14" :stroke-width="1.9" />
      <span class="update-trigger-label">{{ triggerLabel }}</span>
      <span v-if="status === 'available' || status === 'downloaded'" class="update-badge-dot" aria-hidden="true" />
    </button>

    <div v-if="open" class="update-popover" role="dialog" :aria-label="t('updater.panelTitle')">
      <div class="update-pop-head">
        <div class="update-pop-title-group">
          <span class="update-pop-brand">{{ t('app.title') }}</span>
          <span class="update-pop-ver mono">{{ currentVersionLabel }}</span>
        </div>
        <button type="button" class="update-pop-close" :aria-label="t('common.close')" @click="open = false">
          <X :size="14" />
        </button>
      </div>

      <div class="update-pop-body">
        <div v-if="status === 'available' || status === 'downloading'" class="update-state-card is-accent">
          <div class="update-state-row">
            <Sparkles :size="14" />
            <strong>{{ t('updater.statusAvailable', { v: updateState?.latestVersion }) }}</strong>
          </div>
          <p v-if="updateState?.notes" class="update-state-sub">{{ updateState.notes }}</p>
          <div v-if="status === 'downloading' || updateDownloading" class="update-progress-wrap">
            <div class="update-progress-track">
              <div class="update-progress-fill" :style="{ width: `${updateProgress}%` }" />
            </div>
            <span class="update-progress-text mono">{{ t('updater.statusDownloading', { p: updateProgress }) }}</span>
          </div>
        </div>

        <div v-else-if="status === 'downloaded'" class="update-state-card is-ready">
          <div class="update-state-row">
            <Check :size="14" />
            <strong>{{ t('settings.about.ready') }}</strong>
          </div>
          <p class="update-state-sub">{{ t('updater.statusDownloaded') }}</p>
        </div>

        <div v-else-if="status === 'up-to-date'" class="update-state-card is-ok">
          <div class="update-state-row">
            <Check :size="14" />
            <strong>{{ t('updater.statusUpToDate') }}</strong>
          </div>
          <p v-if="updateState?.latestVersion" class="update-state-sub">
            {{ t('updater.latestVersion', { v: updateState.latestVersion }) }}
          </p>
        </div>

        <div v-else-if="status === 'error'" class="update-state-card is-error">
          <div class="update-state-row">
            <RefreshCw :size="14" />
            <strong>{{ t('updater.statusError') }}</strong>
          </div>
          <p class="update-state-sub">{{ updateState?.error }}</p>
        </div>

        <p v-else class="update-idle-copy">{{ t('updater.statusIdle') }}</p>
      </div>

      <div class="update-pop-actions">
        <button
          v-if="status === 'downloaded' && isDesktop"
          type="button"
          class="btn btn-primary btn-sm update-main-btn"
          :disabled="updateApplying"
          @click="handleApply"
        >
          <Loader2 v-if="updateApplying" :size="13" class="animate-spin" />
          <Download v-else :size="13" />
          <span>{{ t('updater.restartNow') }}</span>
        </button>

        <button
          v-else-if="(status === 'available' || status === 'downloading') && isDesktop"
          type="button"
          class="btn btn-primary btn-sm update-main-btn"
          :disabled="updateDownloading"
          @click="handleDownload"
        >
          <Loader2 v-if="updateDownloading" :size="13" class="animate-spin" />
          <Download v-else :size="13" />
          <span>{{ updateDownloading ? t('settings.about.downloading', { p: updateProgress }) : t('updater.downloadNow') }}</span>
        </button>

        <button
          v-else-if="status === 'available' && !isDesktop && serverUpdateMode === 'watchtower'"
          type="button"
          class="btn btn-primary btn-sm update-main-btn"
          :disabled="updateApplying"
          @click="handleApply"
        >
          <Loader2 v-if="updateApplying" :size="13" class="animate-spin" />
          <Download v-else :size="13" />
          <span>{{ t('updater.serverApplyNow') }}</span>
        </button>

        <button
          v-else
          type="button"
          class="btn btn-primary btn-sm update-main-btn"
          :disabled="updateChecking"
          @click="handleCheck"
        >
          <Loader2 v-if="updateChecking" :size="13" class="animate-spin" />
          <RefreshCw v-else :size="13" />
          <span>{{ updateChecking ? t('updater.checking') : t('updater.checkNow') }}</span>
        </button>

        <a
          class="btn btn-ghost btn-sm update-link-btn"
          :href="releaseUrl"
          target="_blank"
          rel="noopener"
        >
          <span>{{ t('updater.openReleasePage') }}</span>
          <ExternalLink :size="12" />
        </a>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { ArrowUpCircle, Check, Download, ExternalLink, Loader2, RefreshCw, Sparkles, X } from 'lucide-vue-next'
import { useI18n } from 'vue-i18n'
import { useAppUpdater } from '~/composables/useAppUpdater'

const { t } = useI18n()
const {
  isDesktop,
  releaseUrl,
  updateState,
  updateChecking,
  updateDownloading,
  updateProgress,
  updateApplying,
  serverUpdateMode,
  initUpdater,
  checkUpdate,
  downloadUpdate,
  applyUpdate,
} = useAppUpdater()

const open = ref(false)
const rootEl = ref<HTMLElement | null>(null)

const status = computed(() => updateState.value?.status || 'idle')
const currentVersionLabel = computed(() =>
  updateState.value?.currentVersion
    ? t('updater.currentVersion', { v: updateState.value.currentVersion })
    : t('updater.panelTitle'),
)

const triggerTone = computed(() => {
  if (status.value === 'downloaded') return 'is-ready'
  if (status.value === 'available' || status.value === 'downloading') return 'is-available'
  return ''
})

const triggerLabel = computed(() => {
  if (updateChecking.value) return t('updater.checking')
  if (status.value === 'downloading' || updateDownloading.value) {
    return t('updater.downloadingShort', { p: updateProgress.value })
  }
  if (status.value === 'downloaded') return t('updater.restartShort')
  if (status.value === 'available' && updateState.value?.latestVersion) {
    return t('updater.availableShort', { v: updateState.value.latestVersion })
  }
  return t('updater.button')
})

const triggerTitle = computed(() =>
  updateState.value?.currentVersion
    ? `${t('updater.panelTitle')} (v${updateState.value.currentVersion})`
    : t('updater.panelTitle'),
)

function togglePopover() {
  open.value = !open.value
  if (open.value && status.value === 'idle' && !updateChecking.value) {
    void handleCheck()
  }
}

async function handleCheck() {
  await checkUpdate({
    upToDateMessage: t('settings.about.upToDate'),
    failedFallback: 'settings.about.checkFailedToast',
  })
}

async function handleDownload() {
  await downloadUpdate({
    doneMessage: t('settings.about.downloadDone'),
    failedFallback: 'settings.about.downloadFailed',
  })
}

async function handleApply() {
  await applyUpdate({
    serverStartedMessage: t('settings.about.serverApplyStarted'),
    desktopFailedFallback: 'settings.about.installFailed',
    serverFailedFallback: 'settings.about.serverApplyFailed',
  })
}

function onDocClick(event: MouseEvent) {
  if (!open.value || !rootEl.value) return
  if (!rootEl.value.contains(event.target as Node)) {
    open.value = false
  }
}

function onKeyDown(event: KeyboardEvent) {
  if (event.key === 'Escape' && open.value) {
    open.value = false
  }
}

onMounted(() => {
  initUpdater()
  document.addEventListener('click', onDocClick)
  document.addEventListener('keydown', onKeyDown)
})

onBeforeUnmount(() => {
  document.removeEventListener('click', onDocClick)
  document.removeEventListener('keydown', onKeyDown)
})
</script>

<style scoped>
.update-wrap {
  position: relative;
  display: inline-flex;
  align-items: center;
}

.update-trigger {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 30px;
  padding: 0 10px;
  border-radius: var(--button-radius);
  border: 1px solid var(--border);
  background: var(--bg-1, var(--surface-raised));
  color: var(--text-1);
  font-size: 12px;
  font-weight: 550;
  cursor: pointer;
  white-space: nowrap;
  transition: all 0.16s var(--ease-out);
}

.update-trigger:hover {
  color: var(--text-0);
  background: var(--bg-hover);
  border-color: var(--border-strong, var(--border));
}

.update-trigger.is-available {
  color: var(--accent);
  border-color: rgba(79, 70, 229, 0.35);
  background: rgba(79, 70, 229, 0.08);
}

.update-trigger.is-ready {
  color: #10b981;
  border-color: rgba(16, 185, 129, 0.4);
  background: rgba(16, 185, 129, 0.1);
}

.update-badge-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
  flex-shrink: 0;
}

.update-popover {
  position: absolute;
  top: calc(100% + 8px);
  right: 0;
  width: 320px;
  padding: 14px;
  border-radius: var(--radius-lg, 12px);
  border: 1px solid var(--border);
  background: var(--surface-raised, var(--bg-0));
  box-shadow: var(--shadow-elevated, 0 12px 32px rgba(0, 0, 0, 0.18));
  z-index: 60;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.update-pop-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.update-pop-title-group {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.update-pop-brand {
  font-size: 13.5px;
  font-weight: 650;
  color: var(--text-0);
}

.update-pop-ver {
  font-size: 11.5px;
  color: var(--text-2);
}

.update-pop-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--text-2);
  cursor: pointer;
}
.update-pop-close:hover {
  color: var(--text-0);
  background: var(--bg-hover);
}

.update-pop-body {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.update-idle-copy {
  margin: 0;
  font-size: 12px;
  line-height: 1.55;
  color: var(--text-2);
}

.update-state-card {
  padding: 10px 12px;
  border-radius: var(--radius, 8px);
  border: 1px solid var(--border);
  background: var(--bg-base, var(--bg-1));
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.update-state-card.is-accent {
  border-color: rgba(79, 70, 229, 0.3);
}

.update-state-card.is-ready,
.update-state-card.is-ok {
  border-color: rgba(16, 185, 129, 0.35);
}

.update-state-card.is-error {
  border-color: rgba(239, 68, 68, 0.35);
}

.update-state-row {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12.5px;
  color: var(--text-0);
}

.update-state-sub {
  margin: 0;
  font-size: 11.5px;
  line-height: 1.5;
  color: var(--text-2);
  word-break: break-word;
}

.update-progress-wrap {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.update-progress-track {
  height: 5px;
  border-radius: 999px;
  background: var(--overlay-track, rgba(148, 163, 184, 0.25));
  overflow: hidden;
}

.update-progress-fill {
  height: 100%;
  border-radius: 999px;
  background: var(--accent, #4f46e5);
  transition: width 0.2s ease;
}

.update-progress-text {
  font-size: 11px;
  color: var(--text-2);
}

.update-pop-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.update-main-btn {
  flex: 1;
  justify-content: center;
}

.update-link-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  text-decoration: none;
  white-space: nowrap;
}

@media (max-width: 680px) {
  .update-trigger-label {
    display: none;
  }
  .update-popover {
    width: 280px;
  }
}
</style>
