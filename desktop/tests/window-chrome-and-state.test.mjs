import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const mainCode = fs.readFileSync(new URL('../dist/main.js', import.meta.url), 'utf8')
const startingHtml = fs.readFileSync(new URL('../dist/starting.html', import.meta.url), 'utf8')
const preloadSrc = fs.readFileSync(new URL('../src/preload.ts', import.meta.url), 'utf8')

async function bootDesktop(opts = {}) {
  const {
    platform = 'darwin',
    isPackaged = true,
    darkSystem = false,
    windowStateJson = null,
    displays = [{ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }],
    rejectTransparentOverlay = false,
  } = opts

  const windows = []
  const ipcHandlers = new Map()
  const sentMessages = []
  const writtenFiles = new Map()
  let applicationMenu = undefined
  let builtMenuTemplate = null
  let now = 0
  let timerId = 0
  const timers = new Map()

  const app = new EventEmitter()
  Object.assign(app, {
    isPackaged,
    getPath: () => '/mock/user',
    setPath() {},
    getVersion: () => '1.4.4',
    requestSingleInstanceLock: () => true,
    whenReady: () => Promise.resolve(),
    quit() { app.emit('before-quit') },
  })

  class MockWindow extends EventEmitter {
    constructor(options) {
      super()
      this.options = options
      this.visible = options.show !== false
      this.destroyed = false
      this.minimized = false
      this.fullscreen = false
      this.maximized = false
      this.focused = true
      this.backgroundColor = options.backgroundColor
      this.menuBarVisible = true
      this.overlays = []
      this.bounds = {
        x: options.x ?? 100,
        y: options.y ?? 80,
        width: options.width,
        height: options.height,
      }
      this.zoomLevel = 0
      this.devToolsToggled = 0
      this.webContents = new EventEmitter()
      this.webContents.setWindowOpenHandler = () => {}
      this.webContents.send = (channel, payload) => sentMessages.push({ channel, payload })
      this.webContents.getZoomLevel = () => this.zoomLevel
      this.webContents.setZoomLevel = (z) => { this.zoomLevel = z }
      this.webContents.toggleDevTools = () => { this.devToolsToggled += 1 }
      windows.push(this)
    }
    show() { this.visible = true }
    focus() { this.focused = true }
    isMinimized() { return this.minimized }
    isFullScreen() { return this.fullscreen }
    setFullScreen(v) {
      this.fullscreen = v
      this.emit(v ? 'enter-full-screen' : 'leave-full-screen')
    }
    isMaximized() { return this.maximized }
    maximize() {
      this.maximized = true
      this.emit('maximize')
    }
    unmaximize() {
      this.maximized = false
      this.emit('unmaximize')
    }
    isFocused() { return this.focused }
    isDestroyed() { return this.destroyed }
    getBounds() { return { ...this.bounds } }
    setBackgroundColor(c) { this.backgroundColor = c }
    setMenuBarVisibility(v) { this.menuBarVisible = v }
    setTitleBarOverlay(o) {
      if (rejectTransparentOverlay && o.color === '#00000000') {
        throw new Error('transparent overlay unsupported')
      }
      this.overlays.push(o)
    }
    loadFile(file) { this.loadedFile = file; return Promise.resolve() }
    loadURL(url) { this.loadedURL = url; return Promise.resolve() }
  }

  const nativeTheme = {
    shouldUseDarkColors: darkSystem,
    themeSource: 'system',
  }
  const Menu = {
    buildFromTemplate(tpl) {
      builtMenuTemplate = tpl
      return { template: tpl }
    },
    setApplicationMenu(m) {
      applicationMenu = m
    },
  }
  const screen = {
    getAllDisplays: () => displays,
    getPrimaryDisplay: () => displays[0],
  }

  const child = new EventEmitter()
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.kill = () => {}

  const electron = {
    app,
    BrowserWindow: MockWindow,
    Menu,
    nativeTheme,
    screen,
    dialog: { showErrorBox() {} },
    ipcMain: {
      handle(channel, fn) { ipcHandlers.set(channel, fn) },
    },
    shell: {},
    utilityProcess: { fork: () => child },
  }

  const filesystem = {
    existsSync: (p) => {
      if (/window-state\.json$/.test(p)) return windowStateJson !== null
      return !/storage-config|template-version|startup\.log|runtime-ready\.json/.test(p)
    },
    statSync: (p) => ({
      size: 1024,
      mtimeMs: 1700000000000,
      isDirectory: () => /(?:app\.asar\.unpacked|frontend|workspace-template|bin)$/.test(p),
      isFile: () => !/(?:app\.asar\.unpacked|frontend|workspace-template|bin)$/.test(p),
    }),
    readdirSync: () => [],
    mkdirSync() {},
    cpSync() {},
    copyFileSync() {},
    rmSync() {},
    renameSync(from, to) {
      if (writtenFiles.has(from)) {
        writtenFiles.set(to, writtenFiles.get(from))
        writtenFiles.delete(from)
      }
    },
    readFileSync: (p) => {
      if (/window-state\.json$/.test(p)) return windowStateJson ?? ''
      return '{}'
    },
    writeFileSync(p, data) { writtenFiles.set(p, String(data)) },
    appendFileSync() {},
  }

  const fakeProcess = new EventEmitter()
  Object.assign(fakeProcess, {
    platform,
    arch: 'arm64',
    env: {},
    versions: { electron: '37.10.3' },
    pid: 123,
    resourcesPath: '/mock/resources',
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
  })
  fakeProcess.stdout.write = fakeProcess.stderr.write = () => true

  const net = {
    createServer() {
      const s = new EventEmitter()
      s.listen = (_p, _h, fn) => fn()
      s.address = () => ({ port: 43210 })
      s.close = fn => fn()
      return s
    },
  }
  const http = {
    get(_opts, callback) {
      const req = new EventEmitter()
      req.destroy = err => req.emit('error', err)
      queueMicrotask(() => callback({ statusCode: 200, resume() {} }))
      return req
    },
  }

  const context = vm.createContext({
    require: name => name === 'electron' ? electron : name === 'original-fs' ? filesystem : /^(node:)?fs$/.test(name) ? filesystem : /^(node:)?net$/.test(name) ? net : name === 'node:http' ? http : require(name),
    process: fakeProcess,
    __dirname: '/mock/resources/app.asar/dist',
    module: { exports: {} },
    exports: {},
    console: { log() {}, warn() {}, error() {} },
    Buffer,
    URL,
    Date: class extends Date { static now() { return now } },
    setTimeout: (fn, ms) => { const t = { id: ++timerId, at: now + ms, fn, unref() {} }; timers.set(t.id, t); return t },
    clearTimeout: t => timers.delete(t?.id),
  })

  vm.runInContext(mainCode, context)
  for (let i = 0; i < 40; i++) await Promise.resolve()

  function flushTimers() {
    now += 1000
    for (const [id, t] of [...timers.entries()]) {
      if (t.at <= now) {
        timers.delete(id)
        t.fn()
      }
    }
  }

  return {
    win: windows[0],
    ipcHandlers,
    sentMessages,
    writtenFiles,
    nativeTheme,
    getApplicationMenu: () => applicationMenu,
    getMenuTemplate: () => builtMenuTemplate,
    flushTimers,
  }
}

test('macOS window uses hiddenInset, trafficLightPosition (18,17), Chinese role menu, Cmd+, settings command, and fullscreen IPC', async () => {
  const ctx = await bootDesktop({ platform: 'darwin', isPackaged: true, darkSystem: false })
  assert.equal(ctx.win.options.titleBarStyle, 'hiddenInset')
  assert.deepEqual({ ...ctx.win.options.trafficLightPosition }, { x: 18, y: 17 })
  assert.equal(ctx.win.options.minWidth, 1120)
  assert.equal(ctx.win.options.minHeight, 720)
  assert.equal(ctx.win.options.backgroundColor, '#f3f4f8')

  const tpl = ctx.getMenuTemplate()
  assert.ok(Array.isArray(tpl), 'macOS must build native menu template')
  const editMenu = tpl.find(m => m.label === '编辑')
  assert.ok(editMenu, 'edit menu must exist for Cmd+C/V/X/A/Z')
  const editRoles = editMenu.submenu.filter(i => i.role).map(i => i.role)
  for (const r of ['undo', 'redo', 'cut', 'copy', 'paste', 'selectAll']) {
    assert.ok(editRoles.includes(r), `edit menu must keep role=${r}`)
  }

  const viewMenu = tpl.find(m => m.label === '显示')
  const viewRoles = viewMenu.submenu.filter(i => i.role).map(i => i.role)
  assert.ok(!viewRoles.includes('reload'), 'packaged mac menu must omit reload')
  assert.ok(!viewRoles.includes('toggleDevTools'), 'packaged mac menu must omit toggleDevTools')

  const appMenu = tpl[0]
  const settingsItem = appMenu.submenu.find(i => i.accelerator === 'CommandOrControl+,')
  assert.ok(settingsItem, 'macOS app menu must expose Cmd+, settings item')
  settingsItem.click()
  assert.deepEqual(ctx.sentMessages.at(-1), { channel: 'huobao:menu-command', payload: 'open-settings' })

  ctx.win.setFullScreen(true)
  assert.equal(ctx.sentMessages.at(-1).channel, 'huobao:window-state')
  assert.equal(ctx.sentMessages.at(-1).payload.fullscreen, true)
})

test('Windows window uses hidden titlebar + 48px solid overlay, removes English menu bar, and handles accelerators & setChrome', async () => {
  const ctx = await bootDesktop({ platform: 'win32', darkSystem: true })
  assert.equal(ctx.win.options.titleBarStyle, 'hidden')
  assert.equal(ctx.win.options.autoHideMenuBar, false)
  assert.equal(ctx.win.menuBarVisible, false)
  assert.equal(ctx.getApplicationMenu(), null, 'Windows must set applicationMenu to null so Alt never opens English menu')
  assert.equal(ctx.win.options.backgroundColor, '#0f1117')
  assert.deepEqual({ ...ctx.win.options.titleBarOverlay }, {
    color: '#12151d',
    symbolColor: '#e5e7eb',
    height: 48,
  })

  // setChrome dynamic NLE dark tone & solid light topbar color
  await ctx.ipcHandlers.get('huobao:set-chrome')(null, { theme: 'light', mode: 'light', tone: 'dark', color: '#141720' })
  assert.equal(ctx.win.backgroundColor, '#f3f4f8')
  assert.deepEqual({ ...ctx.win.overlays.at(-1) }, { color: '#141720', symbolColor: '#e5e7eb', height: 48 })

  await ctx.ipcHandlers.get('huobao:set-chrome')(null, { theme: 'light', mode: 'light' })
  assert.deepEqual({ ...ctx.win.overlays.at(-1) }, { color: '#f7f8fb', symbolColor: '#334155', height: 48 })

  // Windows before-input-event accelerators: Ctrl+, / F11 / Ctrl+= (and auto-repeat ignored)
  let prevented = 0
  const evt = { preventDefault() { prevented++ } }
  const sentBefore = ctx.sentMessages.length
  ctx.win.webContents.emit('before-input-event', evt, { type: 'keyDown', isAutoRepeat: true, control: true, alt: false, meta: false, shift: false, key: ',' })
  assert.equal(ctx.sentMessages.length, sentBefore, 'auto-repeat Ctrl+, must not spam menu command')
  ctx.win.webContents.emit('before-input-event', evt, { type: 'keyDown', control: true, alt: false, meta: false, shift: false, key: ',' })
  assert.equal(ctx.sentMessages.at(-1).payload, 'open-settings')

  ctx.win.webContents.emit('before-input-event', evt, { type: 'keyDown', isAutoRepeat: true, control: false, alt: false, meta: false, shift: false, key: 'F11' })
  assert.equal(ctx.win.fullscreen, false, 'auto-repeat F11 must not toggle fullscreen repeatedly')
  ctx.win.webContents.emit('before-input-event', evt, { type: 'keyDown', control: false, alt: false, meta: false, shift: false, key: 'F11' })
  assert.equal(ctx.win.fullscreen, true)
  ctx.win.webContents.emit('before-input-event', evt, { type: 'keyDown', control: true, alt: false, meta: false, shift: false, key: '=' })
  assert.equal(ctx.win.zoomLevel, 0.5)
  assert.equal(prevented, 3)
})

test('cold start with themeMode=system follows current OS dark/light state instead of stale cached theme', async () => {
  const savedSystemMode = JSON.stringify({
    version: 1,
    x: 120,
    y: 90,
    width: 1400,
    height: 860,
    maximized: false,
    theme: 'light',
    themeMode: 'system',
  })
  const ctx = await bootDesktop({
    platform: 'win32',
    darkSystem: true,
    windowStateJson: savedSystemMode,
  })
  assert.equal(ctx.win.options.backgroundColor, '#0f1117')
  assert.deepEqual({ ...ctx.win.options.titleBarOverlay }, {
    color: '#12151d',
    symbolColor: '#e5e7eb',
    height: 48,
  })
})

test('window state recovery recenters unplugged external monitor bounds, restores maximized state, and ignores minimized -32000 coordinates', async () => {
  const savedOffscreen = JSON.stringify({
    version: 1,
    x: 3200,
    y: 120,
    width: 1500,
    height: 920,
    maximized: true,
    theme: 'dark',
    themeMode: 'dark',
  })
  const ctx = await bootDesktop({
    platform: 'win32',
    windowStateJson: savedOffscreen,
    displays: [{ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }],
  })

  // Offscreen x=3200 must recenter onto primary 1920x1040 workArea, and then maximize()
  assert.equal(ctx.win.options.x, 210)
  assert.equal(ctx.win.options.y, 60)
  assert.equal(ctx.win.options.width, 1500)
  assert.equal(ctx.win.options.height, 920)
  assert.equal(ctx.win.maximized, true)
  assert.equal(ctx.win.options.backgroundColor, '#0f1117')

  // Unmaximize, move to normal valid bounds, then simulate Windows minimize (-32000) and fullscreen
  ctx.win.unmaximize()
  ctx.win.bounds = { x: 160, y: 90, width: 1360, height: 840 }
  ctx.win.emit('move')
  ctx.flushTimers()

  ctx.win.minimized = true
  ctx.win.bounds = { x: -32000, y: -32000, width: 160, height: 28 }
  ctx.win.emit('move')
  ctx.win.emit('resize')
  ctx.flushTimers()

  ctx.win.minimized = false
  ctx.win.fullscreen = true
  ctx.win.bounds = { x: 0, y: 0, width: 1920, height: 1080 }
  ctx.win.emit('resize')
  ctx.flushTimers()

  const persisted = JSON.parse(ctx.writtenFiles.get('/mock/user/window-state.json'))
  assert.equal(persisted.x, 160)
  assert.equal(persisted.y, 90)
  assert.equal(persisted.width, 1360)
  assert.equal(persisted.height, 840)
  assert.equal(persisted.maximized, false)
})

test('preload exposes additive chrome/window/menu APIs and starting.html supports dark theme, drag region, and reduced motion', () => {
  for (const key of ['platform:', 'getWindowState:', 'setChrome:', 'onWindowState:', 'onMenuCommand:', 'pickDirectory:', 'checkUpdate:']) {
    assert.ok(preloadSrc.includes(key), `preload must expose ${key}`)
  }
  assert.match(startingHtml, /-webkit-app-region:\s*drag/)
  assert.match(startingHtml, /prefers-color-scheme:\s*dark/)
  assert.match(startingHtml, /prefers-reduced-motion:\s*reduce/)
  assert.match(startingHtml, /#0f1117/)
  assert.match(startingHtml, /#f3f4f8/)
  assert.doesNotMatch(startingHtml, /#e88329/)
})
