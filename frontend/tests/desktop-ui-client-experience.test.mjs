import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { detectPlatformKind, formatShortcut, isEditableTarget, isImeComposing, matchShortcut } from '../app/utils/shortcut.ts'
import {
  clearDismissibleLayersForTest,
  getTopDismissibleLayer,
  handleGlobalEscapeKey,
  LAYER_PRIORITY,
  pushDismissibleLayer,
  removeDismissibleLayer,
} from '../app/composables/useLayerStack.ts'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8')

const studioCss = read('../app/assets/studio.css')
const episodeStudioCss = read('../app/assets/episode-studio.css')
const defaultLayout = read('../app/layouts/default.vue')
const studioTopbar = read('../app/components/episode/StudioTopbar.vue')
const nleModal = read('../app/components/episode/EpisodeNleModal.vue')
const taskDrawer = read('../app/components/episode/EpisodeTaskDrawer.vue')
const assistant = read('../app/components/GlobalAgentAssistant.vue')
const desktopPlugin = read('../app/plugins/desktop.client.ts')
const indexPage = read('../app/pages/index.vue')
const settingsPage = read('../app/pages/settings.vue')

test('studio.css scopes all desktop safe-area & Windows ClearType rules under html[data-desktop] with 0px Web fallback', () => {
  assert.match(studioCss, /--titlebar-h:\s*0px;/)
  assert.match(studioCss, /--safe-left:\s*0px;/)
  assert.match(studioCss, /--safe-right:\s*0px;/)
  assert.match(studioCss, /html\[data-desktop\]\s*\{[\s\S]*?--titlebar-h:\s*48px;/)
  assert.match(studioCss, /html\[data-desktop\]\[data-platform="mac"\]\s*\{\s*--safe-left:\s*84px;\s*\}/)
  assert.match(studioCss, /html\[data-desktop\]\[data-platform="mac"\]\[data-fullscreen="true"\]\s*\{\s*--safe-left:\s*0px;\s*\}/)
  assert.match(studioCss, /html\[data-desktop\]\[data-platform="win"\]\s*\{[\s\S]*?max\(0px,\s*calc\(100vw - env\(titlebar-area-x,\s*0px\) - env\(titlebar-area-width,\s*calc\(100vw - 138px\)\)\)\)/)
  assert.match(studioCss, /html\[data-desktop\]\[data-platform="win"\]\[data-fullscreen="true"\]\s*\{\s*--safe-right:\s*0px;\s*\}/)

  // Ensure zero unscoped html[data-platform="win"] leaks into pure Web browsers
  assert.doesNotMatch(studioCss, /(^|\n)html\[data-platform="win"\]/, 'Windows CSS rules must be scoped under html[data-desktop][data-platform="win"]')

  for (const token of ['--elev-1:', '--elev-2:', '--elev-3:', '--elev-4:', '--focus-ring:', '--chrome-blur:', '--dur-1:', '--dur-3:', '--ease-standard:']) {
    assert.ok(studioCss.includes(token), `studio.css should define ${token}`)
  }
  assert.match(studioCss, /Segoe UI Variable Text/)
  assert.match(studioCss, /Microsoft YaHei UI/)
  assert.match(studioCss, /background-clip:\s*content-box/)
  assert.match(studioCss, /prefers-reduced-motion:\s*reduce/)
  assert.match(studioCss, /user-select:\s*text/)
  assert.match(studioCss, /\.ga-lightbox/)
  assert.match(studioCss, /\.update-popover/)
})

test('all 5 top-edge chrome surfaces + assistant lightbox integrate app-drag and Mac/Windows safe areas', () => {
  assert.match(defaultLayout, /class="topbar app-drag"/)
  assert.match(defaultLayout, /backdrop-filter:\s*var\(--chrome-blur\)/)
  assert.match(defaultLayout, /:root\[data-desktop\]\s*\.topbar/)
  assert.match(defaultLayout, /assistant-docked\s*\.topbar/)
  assert.match(defaultLayout, /isPrimaryScroller/, 'default.vue scroll shadow must ignore inner textarea/list scrollbars')

  assert.match(studioTopbar, /class="studio-topbar app-drag"/)
  assert.match(episodeStudioCss, /html\[data-desktop\]\s+\.studio-fullscreen\s+\.studio-topbar/)
  assert.match(episodeStudioCss, /html\[data-desktop\]\s+\.studio-fullscreen\s+\.task-drawer-head/)
  assert.match(taskDrawer, /class="task-drawer-head app-drag"/)

  assert.match(nleModal, /class="jy-header app-drag"/)
  assert.match(nleModal, /:root\[data-desktop\]\s*\.jy-header/)
  assert.match(nleModal, /useDesktopChromeTone/)
  assert.match(nleModal, /formatShortcut\('mod\+z'\)/)
  assert.match(nleModal, /formatShortcut\('mod\+shift\+z'\)/)

  assert.match(assistant, /'app-drag':\s*isDocked/)
  assert.match(assistant, /:root\[data-desktop\]\s*\.ga-panel\.is-docked\s+\.ga-header/)
  assert.match(assistant, /:root\[data-desktop\]\s*\.ga-lightbox-close/)
  assert.match(assistant, /dataset\.gaDocked/)
})

test('exhaustive repo scan confirms every dismissible overlay/modal/popover .vue file registers useDismissibleLayer', () => {
  const appDir = path.resolve(__dirname, '../app')
  const NON_DISMISSIBLE_BLOCKING_FILES = new Set([
    'components/AuthLockOverlay.vue',
    'components/MigrateOverlay.vue',
  ])
  // Classes representing full-screen/floating dismissible modals, lightboxes, drawers, or popovers
  const DISMISSIBLE_CLASS_RE = /class="[^"]*\b(overlay|modal-mask|lb-mask|voice-picker-mask|update-popover|task-drawer-overlay|ga-lightbox|jy-studio)\b/

  function walk(dir) {
    const out = []
    for (const entry of readdirSync(dir)) {
      const full = path.join(dir, entry)
      if (statSync(full).isDirectory()) out.push(...walk(full))
      else if (entry.endsWith('.vue')) out.push(full)
    }
    return out
  }

  const vueFiles = walk(appDir)
  let checkedCount = 0
  for (const file of vueFiles) {
    const rel = path.relative(appDir, file).replace(/\\/g, '/')
    if (NON_DISMISSIBLE_BLOCKING_FILES.has(rel)) continue
    const content = readFileSync(file, 'utf8')
    if (DISMISSIBLE_CLASS_RE.test(content)) {
      checkedCount += 1
      assert.match(
        content,
        /useDismissibleLayer\s*\(/,
        `${rel} defines a dismissible overlay/popover and MUST register useDismissibleLayer`,
      )
    }
  }
  assert.ok(checkedCount >= 16, `expected at least 16 overlay/popover .vue files to be verified, got ${checkedCount}`)

  // Also ensure usePopover.ts and AppUpdateButton.vue do NOT keep duplicate document-level Escape listeners
  const usePopoverSrc = read('../app/composables/usePopover.ts')
  const updateBtnSrc = read('../app/components/AppUpdateButton.vue')
  assert.doesNotMatch(usePopoverSrc, /addEventListener\(\s*'keydown'/)
  assert.doesNotMatch(updateBtnSrc, /addEventListener\(\s*'keydown'/)
})

test('desktop client plugin guards blocking overlays before Escape and prevents mod+k / mod+, focus theft when layers are open', () => {
  assert.doesNotMatch(desktopPlugin, /addEventListener\(\s*'keydown'[\s\S]*?,\s*true\s*\)/, 'global keydown must use bubble phase')
  assert.match(
    desktopPlugin,
    /if\s*\(opts\.hasBlockingOverlay\(\)\)\s*\{[\s\S]*?stopImmediatePropagation[\s\S]*?\}[\s\S]*?if\s*\(ev\.key\s*===\s*'Escape'\)/,
    'blocking overlay check must run BEFORE Escape handling and stop immediate propagation',
  )
  assert.match(desktopPlugin, /if\s*\(getTopDismissibleLayer\(\)\s*!==\s*null\)\s*return\s*'ignored'[\s\S]*?matchShortcut\(ev,\s*'mod\+k'/, 'mod+k must not fire while a modal/layer is open')
  assert.match(desktopPlugin, /isEditableTarget\(ev\.target\)\s*&&\s*ev\.target\s*!==\s*searchEl/, 'mod+k must not steal focus from other editable inputs')
  assert.match(desktopPlugin, /if\s*\(bridge\)\s*\{[\s\S]*?root\.dataset\.platform\s*=\s*platform/, 'data-platform on <html> must only be set in desktop bridge mode')

  assert.match(indexPage, /data-global-search/)
  assert.match(indexPage, /formatShortcut\('mod\+k'\)/)
  assert.match(settingsPage, /focusActiveSettingsHeading/)
})

test('shortcut utility formats Mac vs Windows accelerators accurately and respects strict platform modifier & IME guards', () => {
  assert.equal(detectPlatformKind('darwin'), 'mac')
  assert.equal(detectPlatformKind('win32'), 'win')
  assert.equal(detectPlatformKind('linux'), 'linux')
  assert.equal(detectPlatformKind(undefined, 'MacIntel'), 'mac')
  assert.equal(detectPlatformKind(undefined, 'Win32'), 'win')

  assert.equal(formatShortcut('mod+z', 'mac'), '⌘Z')
  assert.equal(formatShortcut('mod+shift+z', 'mac'), '⌘⇧Z')
  assert.equal(formatShortcut('mod+k', 'mac'), '⌘K')
  assert.equal(formatShortcut('mod+,', 'mac'), '⌘,')

  assert.equal(formatShortcut('mod+z', 'win'), 'Ctrl+Z')
  assert.equal(formatShortcut('mod+shift+z', 'win'), 'Ctrl+Shift+Z')
  assert.equal(formatShortcut('mod+k', 'win'), 'Ctrl+K')
  assert.equal(formatShortcut('mod+,', 'win'), 'Ctrl+,')

  assert.equal(matchShortcut({ key: 'k', metaKey: true, ctrlKey: false, shiftKey: false, altKey: false, isComposing: false }, 'mod+k', 'mac'), true)
  assert.equal(matchShortcut({ key: 'k', metaKey: false, ctrlKey: true, shiftKey: false, altKey: false, isComposing: false }, 'mod+k', 'mac'), false)
  assert.equal(matchShortcut({ key: ',', metaKey: false, ctrlKey: true, shiftKey: false, altKey: false, isComposing: false }, 'mod+,', 'win'), true)
  assert.equal(matchShortcut({ key: ',', metaKey: true, ctrlKey: false, shiftKey: false, altKey: false, isComposing: false }, 'mod+,', 'win'), false)

  assert.equal(isImeComposing({ isComposing: true }), true)
  assert.equal(isImeComposing({ isComposing: false, keyCode: 229 }), true)
  assert.equal(isEditableTarget({ tagName: 'INPUT' }), true)
  assert.equal(isEditableTarget({ tagName: 'TEXTAREA' }), true)
  assert.equal(isEditableTarget({ tagName: 'DIV', isContentEditable: false }), false)
})

test('simulated DOM bubble tree verifies LIFO Escape, NLE inline edit priority, CharacterVoice trigger Escape, blocking overlay guard, and mod+k focus protection', () => {
  clearDismissibleLayersForTest()

  // Minimal DOM bubble simulation matching browser target -> parent -> window propagation
  function createNode(tagName, parent = null) {
    const listeners = []
    return {
      tagName,
      parent,
      isContentEditable: false,
      offsetParent: {},
      focused: false,
      selected: false,
      focus() { this.focused = true },
      select() { this.selected = true },
      addEventListener(type, fn) { if (type === 'keydown') listeners.push(fn) },
      dispatchKeydown(init) {
        let stopped = false
        let immediateStopped = false
        const ev = {
          key: init.key,
          metaKey: Boolean(init.metaKey),
          ctrlKey: Boolean(init.ctrlKey),
          shiftKey: Boolean(init.shiftKey),
          altKey: Boolean(init.altKey),
          isComposing: Boolean(init.isComposing),
          keyCode: init.keyCode ?? 0,
          defaultPrevented: false,
          target: this,
          preventDefault() { this.defaultPrevented = true },
          stopPropagation() { stopped = true },
          stopImmediatePropagation() { stopped = true; immediateStopped = true },
        }
        let cur = this
        while (cur) {
          for (const fn of [...cur._listeners]) {
            fn(ev)
            if (immediateStopped) break
          }
          if (stopped) break
          cur = cur.parent
        }
        return ev
      },
      _listeners: listeners,
    }
  }

  let blockingActive = false
  let settingsOpened = 0
  const winNode = createNode('WINDOW')
  const bodyNode = createNode('BODY', winNode)
  const searchInput = createNode('INPUT', bodyNode)
  const otherInput = createNode('INPUT', bodyNode)

  // Mirror desktop.client.ts window bubble listener (blocking overlay stops immediate propagation too)
  winNode.addEventListener('keydown', (ev) => {
    if (isImeComposing(ev)) return
    if (blockingActive) {
      if (ev.key === 'Escape') {
        ev.preventDefault()
        ev.stopPropagation()
        ev.stopImmediatePropagation()
      }
      return
    }
    if (ev.key === 'Escape') {
      handleGlobalEscapeKey(ev)
      return
    }
    if (getTopDismissibleLayer() !== null) return
    if (matchShortcut(ev, 'mod+,', 'mac')) {
      ev.preventDefault()
      settingsOpened += 1
      return
    }
    if (matchShortcut(ev, 'mod+k', 'mac')) {
      if (isEditableTarget(ev.target) && ev.target !== searchInput) return
      ev.preventDefault()
      searchInput.focus()
      searchInput.select()
    }
  })

  // 1) mod+k focuses search when stack is empty and focus is on body, but NOT when typing in otherInput
  otherInput.dispatchKeydown({ key: 'k', metaKey: true })
  assert.equal(searchInput.focused, false, 'mod+k must not hijack focus while typing in another input')
  bodyNode.dispatchKeydown({ key: 'k', metaKey: true })
  assert.equal(searchInput.focused, true)
  assert.equal(searchInput.selected, true)
  searchInput.focused = false

  // 2) NLE open + inline subtitle editing input with @keydown.escape.prevent
  const closed = []
  pushDismissibleLayer('nle', LAYER_PRIORITY.NLE, () => { closed.push('nle'); removeDismissibleLayer('nle') })
  const nleInlineInput = createNode('INPUT', bodyNode)
  let inlineEditing = true
  nleInlineInput.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && inlineEditing) {
      e.preventDefault()
      inlineEditing = false
    }
  })
  // Also attach NLE's own window listener registered after desktop.client.ts
  winNode.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !e.defaultPrevented) closed.push('nle-direct-leak')
  })

  nleInlineInput.dispatchKeydown({ key: 'Escape' })
  assert.equal(inlineEditing, false, 'inline subtitle edit should cancel on first Esc')
  assert.deepEqual(closed, [], 'NLE must stay open when inline input consumed Escape')

  // 3) Modal opens over NLE, then BaseSelect/AppMenu popover opens inside Modal -> LIFO Esc order + mod+k blocked!
  pushDismissibleLayer('modal', LAYER_PRIORITY.MODAL, () => { closed.push('modal'); removeDismissibleLayer('modal') })
  const modalTitleInput = createNode('INPUT', bodyNode)
  modalTitleInput.dispatchKeydown({ key: 'k', metaKey: true })
  assert.equal(searchInput.focused, false, 'mod+k must not steal focus when modal is open')
  bodyNode.dispatchKeydown({ key: ',', metaKey: true })
  assert.equal(settingsOpened, 0, 'mod+, must not navigate while modal is open')

  pushDismissibleLayer('popover', LAYER_PRIORITY.POPOVER, () => { closed.push('popover'); removeDismissibleLayer('popover') })

  // Blocking migrate/auth-lock overlay prevents Escape from closing underlying layers
  blockingActive = true
  bodyNode.dispatchKeydown({ key: 'Escape' })
  assert.deepEqual(closed, [], 'Escape must not pierce through active MigrateOverlay / AuthLockOverlay')
  blockingActive = false

  // First Esc closes popover ONLY; second Esc closes modal ONLY
  bodyNode.dispatchKeydown({ key: 'Escape' })
  assert.deepEqual(closed, ['popover'])
  bodyNode.dispatchKeydown({ key: 'Escape' })
  assert.deepEqual(closed, ['popover', 'modal'])

  // 4) CharacterVoice section (@keydown lets Escape bubble when focus remains on trigger button, stops Space)
  const voiceSection = createNode('SECTION', bodyNode)
  let cardClickedBySpace = false
  bodyNode.addEventListener('keydown', (e) => { if (e.key === ' ') cardClickedBySpace = true })
  voiceSection.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') return
    e.stopPropagation()
  })
  const voiceTriggerBtn = createNode('BUTTON', voiceSection)
  pushDismissibleLayer('voice-picker', LAYER_PRIORITY.LIGHTBOX, () => { closed.push('voice-picker'); removeDismissibleLayer('voice-picker') })

  voiceTriggerBtn.dispatchKeydown({ key: ' ' })
  assert.equal(cardClickedBySpace, false, 'Space inside CharacterVoice section still stops propagation')
  voiceTriggerBtn.dispatchKeydown({ key: 'Escape' })
  assert.deepEqual(closed, ['popover', 'modal', 'voice-picker'], 'Escape on focused trigger button bubbles past CharacterVoice section to close picker')

  // Final Esc closes NLE cleanly without triggering nle-direct-leak
  bodyNode.dispatchKeydown({ key: 'Escape' })
  assert.deepEqual(closed, ['popover', 'modal', 'voice-picker', 'nle'])
})
