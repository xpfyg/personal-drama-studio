/**
 * preload — 渲染进程安全桥
 * 暴露 window.huobaoDesktop：目录选择、迁移触发、迁移进度订阅、应用更新，以及双端窗口/主题/菜单桥接。
 * contextIsolation 默认开启，仅经 contextBridge 暴露白名单方法。
 */
import { contextBridge, ipcRenderer } from 'electron'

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

contextBridge.exposeInMainWorld('huobaoDesktop', {
  /** 运行平台标识（'darwin' | 'win32' | 'linux'） */
  platform: process.platform,
  /** 弹原生目录选择框；返回 { ok, path?, freeBytes?, error?, canceled? } */
  pickDirectory: () => ipcRenderer.invoke('huobao:pick-directory'),
  /** 触发存储迁移；返回 { ok } 或 reject（错误信息见进度事件/异常） */
  startMigration: (opts: { targetDir: string, migrateFiles: boolean }) =>
    ipcRenderer.invoke('huobao:start-migration', opts),
  /** 订阅迁移进度；返回取消订阅函数 */
  onMigrateProgress: (cb: (progress: { phase: string, copiedBytes?: number, totalBytes?: number, message?: string }) => void) => {
    const listener = (_event: unknown, progress: Parameters<typeof cb>[0]) => cb(progress)
    ipcRenderer.on('huobao:migrate-progress', listener)
    return () => ipcRenderer.removeListener('huobao:migrate-progress', listener)
  },
  // ---- 应用内更新 ----
  getUpdateState: () => ipcRenderer.invoke('huobao:update-state'),
  checkUpdate: () => ipcRenderer.invoke('huobao:update-check'),
  downloadUpdate: () => ipcRenderer.invoke('huobao:update-download'),
  applyUpdate: () => ipcRenderer.invoke('huobao:update-apply'),
  /** 订阅更新下载进度（0-100）；返回取消订阅函数 */
  onUpdateProgress: (cb: (percent: number) => void) => {
    const listener = (_event: unknown, percent: number) => cb(percent)
    ipcRenderer.on('huobao:update-progress', listener)
    return () => ipcRenderer.removeListener('huobao:update-progress', listener)
  },
  // ---- 双端窗口壳与外观同步（只增不破） ----
  getWindowState: (): Promise<DesktopWindowState> => ipcRenderer.invoke('huobao:window-state'),
  setChrome: (opts: DesktopChromeOptions): Promise<{ ok: boolean }> => ipcRenderer.invoke('huobao:set-chrome', opts),
  onWindowState: (cb: (state: DesktopWindowState) => void) => {
    const listener = (_event: unknown, state: DesktopWindowState) => cb(state)
    ipcRenderer.on('huobao:window-state', listener)
    return () => ipcRenderer.removeListener('huobao:window-state', listener)
  },
  onMenuCommand: (cb: (cmd: 'open-settings') => void) => {
    const listener = (_event: unknown, cmd: 'open-settings') => cb(cmd)
    ipcRenderer.on('huobao:menu-command', listener)
    return () => ipcRenderer.removeListener('huobao:menu-command', listener)
  },
})
