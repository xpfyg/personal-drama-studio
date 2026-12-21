/**
 * 桌面版桥（preload 注入的 window.huobaoDesktop）类型声明、安全取值与沉浸式窗口壳覆盖栈。
 * 非桌面环境（浏览器/服务器部署）返回 null，UI 据此隐藏桌面专属功能并保持零安全区偏移。
 */
import { computed, onBeforeUnmount, ref, watch, type ComputedRef, type Ref } from 'vue'

export interface UpdateState {
  status: 'idle' | 'checking' | 'up-to-date' | 'available' | 'downloading' | 'downloaded' | 'error'
  currentVersion: string
  latestVersion?: string
  notes?: string
  error?: string
  releaseUrl?: string
  downloadProgress?: number
  downloadedFile?: string
}

export interface DesktopWindowState {
  fullscreen: boolean
  maximized: boolean
  focused: boolean
  platform?: string
}

export interface DesktopChromeOptions {
  theme: 'light' | 'dark'
  mode?: 'light' | 'dark' | 'system'
  tone?: 'light' | 'dark'
  color?: string
}

export interface HuobaoDesktopBridge {
  platform?: 'darwin' | 'win32' | 'linux' | string
  pickDirectory: () => Promise<{ ok: boolean, path?: string, freeBytes?: number | null, error?: string, canceled?: boolean }>
  startMigration: (opts: { targetDir: string, migrateFiles: boolean }) => Promise<{ ok: boolean }>
  onMigrateProgress: (cb: (progress: { phase: string, message?: string, copiedBytes?: number, totalBytes?: number }) => void) => () => void
  getUpdateState: () => Promise<UpdateState>
  checkUpdate: () => Promise<UpdateState>
  downloadUpdate: () => Promise<UpdateState>
  applyUpdate: () => Promise<void>
  onUpdateProgress: (cb: (percent: number) => void) => () => void
  getWindowState?: () => Promise<DesktopWindowState>
  setChrome?: (opts: DesktopChromeOptions) => Promise<{ ok: boolean }>
  onWindowState?: (cb: (state: DesktopWindowState) => void) => () => void
  onMenuCommand?: (cb: (cmd: 'open-settings') => void) => () => void
}

export function useDesktopBridge(): HuobaoDesktopBridge | null {
  if (typeof window === 'undefined') return null
  return (window as unknown as { huobaoDesktop?: HuobaoDesktopBridge }).huobaoDesktop ?? null
}

export interface ChromeToneOverride {
  id: string
  tone: 'light' | 'dark'
  color?: string
}

const chromeOverrides = ref<ChromeToneOverride[]>([])

export const activeChromeOverride = computed<ChromeToneOverride | null>(() => {
  const list = chromeOverrides.value
  return list.length ? list[list.length - 1]! : null
})

export function pushChromeOverride(entry: ChromeToneOverride) {
  chromeOverrides.value = [...chromeOverrides.value.filter(x => x.id !== entry.id), entry]
}

export function popChromeOverride(id: string) {
  if (!chromeOverrides.value.some(x => x.id === id)) return
  chromeOverrides.value = chromeOverrides.value.filter(x => x.id !== id)
}

/**
 * 全屏深色工作区（如 NLE 剪辑台）打开时临时接管 Windows 标题栏控制按钮色调，关闭时自动恢复应用主题。
 */
export function useDesktopChromeTone(
  active: Ref<boolean> | ComputedRef<boolean>,
  override: { tone: 'light' | 'dark', color?: string },
) {
  const id = `chrome-${Math.random().toString(36).slice(2, 9)}`
  watch(
    active,
    (isOpen) => {
      if (isOpen) pushChromeOverride({ id, ...override })
      else popChromeOverride(id)
    },
    { immediate: true },
  )
  onBeforeUnmount(() => popChromeOverride(id))
}
