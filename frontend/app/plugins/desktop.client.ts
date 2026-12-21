/**
 * 桌面端环境属性注入、主进程主题/窗口状态同步与全局双端快捷键（⌘, / Ctrl+,、⌘K / Ctrl+K、Esc 层级栈）。
 *
 * 严格作用域隔离：
 * - 纯 Web 访问（无 window.huobaoDesktop）不挂 data-desktop，所有安全区变量保持 0px，顶栏维持原始高度。
 * - Electron 桌面端挂载 html[data-desktop] + html[data-platform="mac|win|linux"] + data-fullscreen / data-focused。
 */
import { watch } from 'vue'
import { activeChromeOverride, useDesktopBridge } from '~/composables/useDesktopBridge'
import { getTopDismissibleLayer, handleGlobalEscapeKey } from '~/composables/useLayerStack'
import { useTheme } from '~/composables/useTheme'
import { detectPlatformKind, isEditableTarget, isImeComposing, matchShortcut, type PlatformKind } from '~/utils/shortcut'

export function processGlobalDesktopKeydown(
  ev: KeyboardEvent,
  opts: {
    platform: PlatformKind
    hasBlockingOverlay: () => boolean
    getSearchInput: () => HTMLInputElement | null
    onOpenSettings: () => void
  },
): 'ignored' | 'escape' | 'settings' | 'search' {
  if (isImeComposing(ev)) return 'ignored'
  // 不可中断锁屏/迁移遮罩激活期间，禁止任何 Esc 或全局快捷键穿透操作底层界面，并阻断同级 window 监听
  if (opts.hasBlockingOverlay()) {
    if (ev.key === 'Escape' || matchShortcut(ev, 'mod+,', opts.platform) || matchShortcut(ev, 'mod+k', opts.platform)) {
      ev.preventDefault()
      ev.stopPropagation()
      ;(ev as KeyboardEvent & { stopImmediatePropagation?: () => void }).stopImmediatePropagation?.()
    }
    return 'ignored'
  }

  if (ev.key === 'Escape') {
    return handleGlobalEscapeKey(ev) ? 'escape' : 'ignored'
  }

  // 存在任意已打开的模态框 / 下拉菜单 / 抽屉 / NLE 时，不触发全局跳设置或背景搜索抢焦
  if (getTopDismissibleLayer() !== null) return 'ignored'

  if (matchShortcut(ev, 'mod+,', opts.platform)) {
    ev.preventDefault()
    opts.onOpenSettings()
    return 'settings'
  }

  if (matchShortcut(ev, 'mod+k', opts.platform)) {
    const searchEl = opts.getSearchInput()
    if (!searchEl || searchEl.offsetParent === null) return 'ignored'
    if (isEditableTarget(ev.target) && ev.target !== searchEl) return 'ignored'
    ev.preventDefault()
    searchEl.focus()
    searchEl.select()
    return 'search'
  }

  return 'ignored'
}

export default defineNuxtPlugin(() => {
  if (typeof window === 'undefined' || typeof document === 'undefined') return

  const root = document.documentElement
  const bridge = useDesktopBridge()
  const platform = detectPlatformKind(bridge?.platform)
  const { resolvedTheme, themeMode } = useTheme()

  const hasBlockingOverlay = () => Boolean(document.querySelector('.auth-lock-overlay, .migrate-overlay'))

  if (bridge) {
    root.dataset.desktop = ''
    root.dataset.platform = platform
    root.dataset.fullscreen = 'false'
    root.dataset.maximized = 'false'
    root.dataset.focused = String(document.hasFocus())

    const applyWinState = (st?: { fullscreen?: boolean, maximized?: boolean, focused?: boolean }) => {
      if (!st) return
      root.dataset.fullscreen = String(Boolean(st.fullscreen))
      root.dataset.maximized = String(Boolean(st.maximized))
      if (typeof st.focused === 'boolean') {
        root.dataset.focused = String(st.focused)
      }
    }

    void bridge.getWindowState?.().then(applyWinState).catch(() => {})
    bridge.onWindowState?.(applyWinState)

    window.addEventListener('focus', () => { root.dataset.focused = 'true' })
    window.addEventListener('blur', () => { root.dataset.focused = 'false' })

    watch(
      [resolvedTheme, themeMode, activeChromeOverride],
      ([theme, mode, override]) => {
        const defaultChromeColor = theme === 'dark' ? '#12151d' : '#f7f8fb'
        void bridge.setChrome?.({
          theme,
          mode,
          tone: override?.tone ?? theme,
          color: override?.color ?? defaultChromeColor,
        })?.catch(() => {})
      },
      { immediate: true },
    )

    bridge.onMenuCommand?.((cmd) => {
      if (cmd === 'open-settings') {
        if (hasBlockingOverlay() || getTopDismissibleLayer() !== null) return
        void navigateTo('/settings')
      }
    })
  }

  // 全局键盘流（冒泡阶段注册：让输入框自有 @keydown.escape.prevent 优先执行；未处理的 Esc 再由栈顶弹层消费）
  window.addEventListener('keydown', (ev: KeyboardEvent) => {
    processGlobalDesktopKeydown(ev, {
      platform,
      hasBlockingOverlay,
      getSearchInput: () => document.querySelector<HTMLInputElement>('input[data-global-search]'),
      onOpenSettings: () => { void navigateTo('/settings') },
    })
  })
})
