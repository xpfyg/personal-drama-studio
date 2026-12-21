/**
 * 桌面端窗口尺寸/坐标/最大化状态与初始主题持久化（userData/window-state.json）
 *
 * 设计约束：
 * 1. isMinimized() / isFullScreen() 期间绝不覆盖 normalBounds（防止写入 Windows -32000 最小化坐标或全屏尺寸）。
 * 2. 启动恢复时校验 48px 标题栏可拖拽区必须落在现有显示器 workArea 内，外接屏拔出时自动回正主屏居中。
 * 3. 最大化恢复采用「先以 normalBounds 创建 BrowserWindow，再调用 maximize()」，确保还原窗口时回到正常尺寸。
 * 4. 所有磁盘读写防抖并静默容错，坏文件或 IO 异常绝不阻断应用启动与退出。
 */
import * as fs from 'fs'
import * as path from 'path'

export const DEFAULT_WINDOW_WIDTH = 1440
export const DEFAULT_WINDOW_HEIGHT = 900
export const MIN_WINDOW_WIDTH = 1120
export const MIN_WINDOW_HEIGHT = 720
export const DESKTOP_TITLEBAR_HEIGHT = 48

export const LIGHT_BG_COLOR = '#f3f4f8'
export const DARK_BG_COLOR = '#0f1117'
export const LIGHT_CHROME_COLOR = '#f7f8fb'
export const DARK_CHROME_COLOR = '#12151d'
export const LIGHT_SYMBOL_COLOR = '#334155'
export const DARK_SYMBOL_COLOR = '#e5e7eb'

export type DesktopTheme = 'light' | 'dark'
export type DesktopThemeMode = 'light' | 'dark' | 'system'

export interface WorkAreaRect {
  x: number
  y: number
  width: number
  height: number
}

export interface DisplayLike {
  workArea: WorkAreaRect
}

export interface StoredWindowState {
  version: 1
  x?: number
  y?: number
  width: number
  height: number
  maximized?: boolean
  theme?: DesktopTheme
  themeMode?: DesktopThemeMode
}

export interface ResolvedWindowState {
  x?: number
  y?: number
  width: number
  height: number
  maximized: boolean
  theme?: DesktopTheme
  themeMode?: DesktopThemeMode
}

const MIN_SENTINEL_COORD = -16000
const MAX_REASONABLE_COORD = 100000
const MIN_TITLEBAR_OVERLAP_W = 120
const MIN_TITLEBAR_OVERLAP_H = 32

function isValidCoord(n: unknown): n is number {
  return typeof n === 'number' && Number.isFinite(n) && n > MIN_SENTINEL_COORD && Math.abs(n) < MAX_REASONABLE_COORD
}

function isValidSize(n: unknown): n is number {
  return typeof n === 'number' && Number.isFinite(n) && n >= 200 && n < MAX_REASONABLE_COORD
}

function clampDimension(value: number, min: number, maxAvailable?: number): number {
  const raised = Math.max(min, Math.round(value))
  if (typeof maxAvailable === 'number' && Number.isFinite(maxAvailable) && maxAvailable > 0) {
    return maxAvailable < min ? Math.round(maxAvailable) : Math.min(raised, Math.round(maxAvailable))
  }
  return raised
}

function overlapRect(a: WorkAreaRect, b: WorkAreaRect): { width: number, height: number, area: number } {
  const left = Math.max(a.x, b.x)
  const right = Math.min(a.x + a.width, b.x + b.width)
  const top = Math.max(a.y, b.y)
  const bottom = Math.min(a.y + a.height, b.y + b.height)
  const width = Math.max(0, right - left)
  const height = Math.max(0, bottom - top)
  return { width, height, area: width * height }
}

export function resolveInitialWindowState(
  raw: unknown,
  displays: DisplayLike[] = [],
  primaryWorkArea?: WorkAreaRect,
): ResolvedWindowState {
  const parsed = (raw && typeof raw === 'object') ? (raw as Record<string, unknown>) : {}
  const theme: DesktopTheme | undefined = parsed.theme === 'dark' || parsed.theme === 'light' ? parsed.theme : undefined
  const themeMode: DesktopThemeMode | undefined =
    parsed.themeMode === 'dark' || parsed.themeMode === 'light' || parsed.themeMode === 'system'
      ? parsed.themeMode
      : undefined
  const maximized = Boolean(parsed.maximized)

  const validDisplays = displays.filter(
    d => d?.workArea && Number.isFinite(d.workArea.x) && Number.isFinite(d.workArea.y) && d.workArea.width > 0 && d.workArea.height > 0,
  )
  const fallbackWorkArea = primaryWorkArea && primaryWorkArea.width > 0 && primaryWorkArea.height > 0
    ? primaryWorkArea
    : validDisplays[0]?.workArea

  const rawWidth = isValidSize(parsed.width) ? parsed.width : DEFAULT_WINDOW_WIDTH
  const rawHeight = isValidSize(parsed.height) ? parsed.height : DEFAULT_WINDOW_HEIGHT

  if (!isValidSize(parsed.width) || !isValidSize(parsed.height)) {
    return {
      width: clampDimension(DEFAULT_WINDOW_WIDTH, MIN_WINDOW_WIDTH, fallbackWorkArea?.width),
      height: clampDimension(DEFAULT_WINDOW_HEIGHT, MIN_WINDOW_HEIGHT, fallbackWorkArea?.height),
      maximized,
      theme,
      themeMode,
    }
  }

  const hasCoords = isValidCoord(parsed.x) && isValidCoord(parsed.y)

  if (validDisplays.length > 0) {
    if (hasCoords) {
      const rx = Math.round(parsed.x as number)
      const ry = Math.round(parsed.y as number)
      const rw = Math.max(MIN_WINDOW_WIDTH, Math.round(rawWidth))
      const rh = Math.max(MIN_WINDOW_HEIGHT, Math.round(rawHeight))
      const titlebarRect: WorkAreaRect = { x: rx, y: ry, width: rw, height: DESKTOP_TITLEBAR_HEIGHT }
      const windowRect: WorkAreaRect = { x: rx, y: ry, width: rw, height: rh }

      let bestDisplay: DisplayLike | null = null
      let bestArea = 0
      for (const d of validDisplays) {
        const tbOverlap = overlapRect(titlebarRect, d.workArea)
        if (tbOverlap.width >= MIN_TITLEBAR_OVERLAP_W && tbOverlap.height >= MIN_TITLEBAR_OVERLAP_H) {
          const winOverlap = overlapRect(windowRect, d.workArea)
          if (winOverlap.area > bestArea) {
            bestArea = winOverlap.area
            bestDisplay = d
          }
        }
      }

      if (bestDisplay) {
        const wa = bestDisplay.workArea
        const width = clampDimension(rw, MIN_WINDOW_WIDTH, wa.width)
        const height = clampDimension(rh, MIN_WINDOW_HEIGHT, wa.height)
        const maxX = wa.x + wa.width - MIN_TITLEBAR_OVERLAP_W
        const minX = wa.x - width + MIN_TITLEBAR_OVERLAP_W
        const safeX = Math.min(Math.max(rx, minX), maxX)
        const safeY = Math.min(Math.max(ry, wa.y), wa.y + wa.height - DESKTOP_TITLEBAR_HEIGHT)
        return {
          x: Math.round(safeX),
          y: Math.round(safeY),
          width,
          height,
          maximized,
          theme,
          themeMode,
        }
      }
    }

    // 坐标缺失或外接显示器已拔出：回正到主显示器居中
    if (fallbackWorkArea) {
      const width = clampDimension(rawWidth, MIN_WINDOW_WIDTH, fallbackWorkArea.width)
      const height = clampDimension(rawHeight, MIN_WINDOW_HEIGHT, fallbackWorkArea.height)
      const x = Math.round(fallbackWorkArea.x + (fallbackWorkArea.width - width) / 2)
      const y = Math.round(fallbackWorkArea.y + (fallbackWorkArea.height - height) / 2)
      return { x, y, width, height, maximized, theme, themeMode }
    }
  }

  // 无 screen 信息（例如测试沙箱）
  const width = clampDimension(rawWidth, MIN_WINDOW_WIDTH)
  const height = clampDimension(rawHeight, MIN_WINDOW_HEIGHT)
  if (hasCoords) {
    return {
      x: Math.round(parsed.x as number),
      y: Math.round(parsed.y as number),
      width,
      height,
      maximized,
      theme,
      themeMode,
    }
  }
  return { width, height, maximized, theme, themeMode }
}

export function loadWindowStateFile(filePath: string): unknown {
  try {
    if (!fs.existsSync(filePath)) return null
    const content = fs.readFileSync(filePath, 'utf8')
    if (!content.trim()) return null
    return JSON.parse(content)
  } catch {
    return null
  }
}

export function writeWindowStateFile(filePath: string, state: StoredWindowState): void {
  try {
    const tmp = `${filePath}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2))
    fs.renameSync(tmp, filePath)
  } catch {
    // 窗口状态持久化失败绝不影响主流程
  }
}

export interface TrackableWindowLike {
  on?: (event: string, listener: () => void) => unknown
  isDestroyed?: () => boolean
  isMinimized?: () => boolean
  isFullScreen?: () => boolean
  isMaximized?: () => boolean
  getBounds?: () => WorkAreaRect
}

export function createWindowStateController(filePath: string, initial: ResolvedWindowState) {
  let normalBounds: { x?: number, y?: number, width: number, height: number } = {
    x: initial.x,
    y: initial.y,
    width: initial.width,
    height: initial.height,
  }
  let maximized = initial.maximized
  let theme: DesktopTheme | undefined = initial.theme
  let themeMode: DesktopThemeMode | undefined = initial.themeMode
  let timer: ReturnType<typeof setTimeout> | null = null

  function flush() {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    writeWindowStateFile(filePath, {
      version: 1,
      ...(typeof normalBounds.x === 'number' && typeof normalBounds.y === 'number'
        ? { x: normalBounds.x, y: normalBounds.y }
        : {}),
      width: normalBounds.width,
      height: normalBounds.height,
      maximized,
      ...(theme ? { theme } : {}),
      ...(themeMode ? { themeMode } : {}),
    })
  }

  function scheduleFlush() {
    if (timer) clearTimeout(timer)
    timer = setTimeout(flush, 350)
    ;(timer as unknown as { unref?: () => void })?.unref?.()
  }

  function snapshotFromWindow(win: TrackableWindowLike | null) {
    if (!win || win.isDestroyed?.()) return false
    if (win.isMinimized?.() || win.isFullScreen?.()) return false
    const isMax = Boolean(win.isMaximized?.())
    maximized = isMax
    if (!isMax) {
      const b = win.getBounds?.()
      if (
        b
        && isValidCoord(b.x)
        && isValidCoord(b.y)
        && b.width >= MIN_WINDOW_WIDTH
        && b.height >= MIN_WINDOW_HEIGHT
      ) {
        normalBounds = {
          x: Math.round(b.x),
          y: Math.round(b.y),
          width: Math.round(b.width),
          height: Math.round(b.height),
        }
      }
    }
    return true
  }

  function attach(win: TrackableWindowLike) {
    const onBoundsChange = () => {
      if (snapshotFromWindow(win)) scheduleFlush()
    }
    win.on?.('resize', onBoundsChange)
    win.on?.('move', onBoundsChange)
    win.on?.('maximize', onBoundsChange)
    win.on?.('unmaximize', onBoundsChange)
    win.on?.('close', () => {
      snapshotFromWindow(win)
      flush()
    })
  }

  function setThemePreference(nextTheme: DesktopTheme, nextMode?: DesktopThemeMode) {
    const changed = theme !== nextTheme || (nextMode && themeMode !== nextMode)
    theme = nextTheme
    if (nextMode) themeMode = nextMode
    if (changed) scheduleFlush()
  }

  return {
    attach,
    setThemePreference,
    flush,
    getSnapshot: () => ({ ...normalBounds, maximized, theme, themeMode }),
  }
}
