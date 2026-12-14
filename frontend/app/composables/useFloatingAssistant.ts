import { readonly, ref } from 'vue'
import { settingsAPI } from '~/composables/useApi'

export const FLOATING_ASSISTANT_STORAGE_KEY = 'huobao:floating-assistant'

function readStoredFloatingAssistant(): boolean {
  try {
    return localStorage.getItem(FLOATING_ASSISTANT_STORAGE_KEY) === 'true'
  } catch {
    return false
  }
}

function persistFloatingAssistant(enabled: boolean) {
  try {
    localStorage.setItem(FLOATING_ASSISTANT_STORAGE_KEY, enabled ? 'true' : 'false')
  } catch { /* ignore */ }
}

function applyAssistantCleanups(enabled: boolean) {
  if (!enabled && typeof document !== 'undefined') {
    document.documentElement.classList.remove('assistant-docked')
  }
}

const floatingAssistantEnabled = ref<boolean>(readStoredFloatingAssistant())
let loadPromise: Promise<boolean> | null = null

export async function loadFloatingAssistantSetting(force = false): Promise<boolean> {
  if (loadPromise && !force) return loadPromise
  loadPromise = (async () => {
    try {
      const res = await settingsAPI.floatingAssistant()
      const enabled = Boolean(res?.enabled)
      floatingAssistantEnabled.value = enabled
      persistFloatingAssistant(enabled)
      applyAssistantCleanups(enabled)
      return enabled
    } catch {
      return floatingAssistantEnabled.value
    } finally {
      loadPromise = null
    }
  })()
  return loadPromise
}

export async function setFloatingAssistant(enabled: boolean): Promise<boolean> {
  const prev = floatingAssistantEnabled.value
  const next = Boolean(enabled)
  floatingAssistantEnabled.value = next
  persistFloatingAssistant(next)
  applyAssistantCleanups(next)
  try {
    const saved = await settingsAPI.setFloatingAssistant(next)
    const finalVal = Boolean(saved?.enabled ?? next)
    floatingAssistantEnabled.value = finalVal
    persistFloatingAssistant(finalVal)
    applyAssistantCleanups(finalVal)
    return finalVal
  } catch (err) {
    floatingAssistantEnabled.value = prev
    persistFloatingAssistant(prev)
    applyAssistantCleanups(prev)
    throw err
  }
}

export function useFloatingAssistant() {
  return {
    floatingAssistantEnabled: readonly(floatingAssistantEnabled),
    loadFloatingAssistantSetting,
    setFloatingAssistant,
  }
}
