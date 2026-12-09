import { computed, ref } from 'vue'
import { toast } from 'vue-sonner'
import { serverUpdateAPI } from '~/composables/useApi'
import { useDesktopBridge, type UpdateState } from '~/composables/useDesktopBridge'
import { toastError } from '~/composables/useToast'

export const PUBLIC_RELEASE_PAGE = 'https://github.com/xpfyg/tuotu-drama-releases/releases/latest'

export interface UnifiedUpdateState extends UpdateState {
  updateMode?: 'watchtower' | 'manual'
}

const updateState = ref<UnifiedUpdateState | null>(null)
const updateChecking = ref(false)
const updateDownloading = ref(false)
const updateProgress = ref(0)
const updateApplying = ref(false)
const serverUpdateMode = ref<'watchtower' | 'manual'>('manual')

let initialized = false

export function useAppUpdater() {
  const desktopBridge = useDesktopBridge()
  const isDesktop = computed(() => Boolean(desktopBridge))
  const releaseUrl = computed(() => updateState.value?.releaseUrl || PUBLIC_RELEASE_PAGE)

  async function refreshUpdateState() {
    try {
      if (desktopBridge) {
        updateState.value = await desktopBridge.getUpdateState()
      } else {
        const s = await serverUpdateAPI.state()
        serverUpdateMode.value = s.updateMode || 'manual'
        updateState.value = s
      }
      if (typeof updateState.value?.downloadProgress === 'number') {
        updateProgress.value = updateState.value.downloadProgress
      }
    } catch {
      /* 静默 */
    }
  }

  function initUpdater() {
    if (initialized) return
    initialized = true
    void refreshUpdateState()
  }

  async function checkUpdate(opts?: { silent?: boolean, upToDateMessage?: string, failedFallback?: string }) {
    if (updateChecking.value) return updateState.value
    updateChecking.value = true
    try {
      if (desktopBridge) {
        updateState.value = await desktopBridge.checkUpdate()
      } else {
        const s = await serverUpdateAPI.check()
        serverUpdateMode.value = s.updateMode || 'manual'
        updateState.value = s
      }
      if (!opts?.silent && updateState.value?.status === 'up-to-date' && opts?.upToDateMessage) {
        toast.success(opts.upToDateMessage)
      }
      return updateState.value
    } catch (e) {
      if (!opts?.silent) {
        toastError(e, { fallback: opts?.failedFallback || 'settings.about.checkFailedToast' })
      }
      await refreshUpdateState()
      return updateState.value
    } finally {
      updateChecking.value = false
    }
  }

  async function downloadUpdate(opts?: { doneMessage?: string, failedFallback?: string }) {
    if (!desktopBridge || updateDownloading.value) return
    updateDownloading.value = true
    updateProgress.value = 0
    const unProgress = desktopBridge.onUpdateProgress((p) => {
      updateProgress.value = p
    })
    try {
      updateState.value = await desktopBridge.downloadUpdate()
      if (opts?.doneMessage) toast.success(opts.doneMessage)
    } catch (e) {
      toastError(e, { fallback: opts?.failedFallback || 'settings.about.downloadFailed' })
      await refreshUpdateState()
    } finally {
      unProgress()
      updateDownloading.value = false
    }
  }

  async function applyUpdate(opts?: { serverStartedMessage?: string, desktopFailedFallback?: string, serverFailedFallback?: string }) {
    if (updateApplying.value) return
    updateApplying.value = true
    try {
      if (desktopBridge) {
        await desktopBridge.applyUpdate()
      } else {
        await serverUpdateAPI.apply()
        if (opts?.serverStartedMessage) {
          toast.success(opts.serverStartedMessage, { duration: 8000 })
        }
        updateApplying.value = false
      }
    } catch (e) {
      updateApplying.value = false
      toastError(e, {
        fallback: desktopBridge
          ? (opts?.desktopFailedFallback || 'settings.about.installFailed')
          : (opts?.serverFailedFallback || 'settings.about.serverApplyFailed'),
      })
      await refreshUpdateState()
    }
  }

  return {
    desktopBridge,
    isDesktop,
    releaseUrl,
    updateState,
    updateChecking,
    updateDownloading,
    updateProgress,
    updateApplying,
    serverUpdateMode,
    initUpdater,
    refreshUpdateState,
    checkUpdate,
    downloadUpdate,
    applyUpdate,
  }
}
