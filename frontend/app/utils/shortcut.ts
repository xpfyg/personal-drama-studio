/**
 * 跨平台（macOS / Windows / Linux）快捷键格式化、平台检测与键盘事件匹配工具（纯函数）。
 *
 * 规范：
 * - macOS 显示紧凑符号（⌘Z、⌘⇧Z、⌘K、⌘,），匹配 metaKey（拒绝 ctrlKey 混触）。
 * - Windows / Linux 显示标准键名（Ctrl+Z、Ctrl+Shift+Z、Ctrl+K、Ctrl+,），匹配 ctrlKey。
 * - 中文输入法 IME 合成期（isComposing / keyCode === 229）一律放行，绝不抢占按键。
 */

export type PlatformKind = 'mac' | 'win' | 'linux'

export function detectPlatformKind(
  desktopPlatform?: string | null,
  navPlatform?: string | null,
): PlatformKind {
  const dp = desktopPlatform ?? (
    typeof window !== 'undefined'
      ? (window as unknown as { huobaoDesktop?: { platform?: string } }).huobaoDesktop?.platform
      : undefined
  )
  if (dp === 'darwin') return 'mac'
  if (dp === 'win32') return 'win'
  if (dp === 'linux') return 'linux'

  const raw = String(
    navPlatform
    ?? (typeof navigator !== 'undefined'
      ? ((navigator as unknown as { userAgentData?: { platform?: string } }).userAgentData?.platform
        || navigator.platform
        || navigator.userAgent)
      : ''),
  ).toLowerCase()

  if (raw.includes('mac') || raw.includes('darwin')) return 'mac'
  if (raw.includes('win')) return 'win'
  return 'linux'
}

export function isMacPlatform(platform?: PlatformKind): boolean {
  return (platform ?? detectPlatformKind()) === 'mac'
}

const MAC_TOKEN_MAP: Record<string, string> = {
  mod: '⌘',
  cmd: '⌘',
  meta: '⌘',
  ctrl: '⌃',
  control: '⌃',
  shift: '⇧',
  alt: '⌥',
  option: '⌥',
  enter: '↩',
  return: '↩',
  backspace: '⌫',
  delete: '⌦',
  esc: 'Esc',
  escape: 'Esc',
  space: 'Space',
}

const WIN_TOKEN_MAP: Record<string, string> = {
  mod: 'Ctrl',
  cmd: 'Ctrl',
  meta: 'Win',
  ctrl: 'Ctrl',
  control: 'Ctrl',
  shift: 'Shift',
  alt: 'Alt',
  option: 'Alt',
  enter: 'Enter',
  return: 'Enter',
  backspace: 'Backspace',
  delete: 'Del',
  esc: 'Esc',
  escape: 'Esc',
  space: 'Space',
}

export function formatShortcut(combo: string, platform?: PlatformKind): string {
  const p = platform ?? detectPlatformKind()
  const parts = combo
    .trim()
    .split('+')
    .map(s => s.trim())
    .filter(Boolean)

  if (p === 'mac') {
    return parts
      .map((part) => {
        const lower = part.toLowerCase()
        if (MAC_TOKEN_MAP[lower]) return MAC_TOKEN_MAP[lower]!
        return part.length === 1 ? part.toUpperCase() : part
      })
      .join('')
  }

  return parts
    .map((part) => {
      const lower = part.toLowerCase()
      if (WIN_TOKEN_MAP[lower]) return WIN_TOKEN_MAP[lower]!
      return part.length === 1 ? part.toUpperCase() : part
    })
    .join('+')
}

export function isImeComposing(ev: Pick<KeyboardEvent, 'isComposing'> & { keyCode?: number }): boolean {
  return Boolean(ev.isComposing || ev.keyCode === 229)
}

export function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false
  const el = target as HTMLElement
  const tag = String(el.tagName || '').toUpperCase()
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  if (el.isContentEditable) return true
  const ce = el.getAttribute?.('contenteditable')
  return ce === '' || ce === 'true'
}

export function matchShortcut(
  ev: Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey' | 'isComposing'> & { keyCode?: number },
  combo: string,
  platform?: PlatformKind,
): boolean {
  if (isImeComposing(ev)) return false
  const p = platform ?? detectPlatformKind()
  const parts = combo
    .trim()
    .toLowerCase()
    .split('+')
    .map(s => s.trim())
    .filter(Boolean)
  if (!parts.length) return false

  let wantMod = false
  let wantCtrl = false
  let wantMeta = false
  let wantShift = false
  let wantAlt = false
  let mainKey = ''

  for (const token of parts) {
    if (token === 'mod') wantMod = true
    else if (token === 'ctrl' || token === 'control') wantCtrl = true
    else if (token === 'cmd' || token === 'meta') wantMeta = true
    else if (token === 'shift') wantShift = true
    else if (token === 'alt' || token === 'option') wantAlt = true
    else mainKey = token === 'esc' ? 'escape' : token
  }

  const expectMeta = wantMeta || (wantMod && p === 'mac')
  const expectCtrl = wantCtrl || (wantMod && p !== 'mac')

  if (Boolean(ev.metaKey) !== expectMeta) return false
  if (Boolean(ev.ctrlKey) !== expectCtrl) return false
  if (Boolean(ev.shiftKey) !== wantShift) return false
  if (Boolean(ev.altKey) !== wantAlt) return false

  const actualKey = String(ev.key || '').toLowerCase()
  return actualKey === mainKey
}
