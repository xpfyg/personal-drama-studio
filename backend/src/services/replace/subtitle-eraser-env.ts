/**
 * 路线 B（PP-OCRv4_det 4.5MB + STTN 静态 ONNX 时空 Transformer）独立绿色引擎包与国内高速下载管理
 *
 * 方案 1（零 Python / 零 PyTorch 依赖）：
 * - 用户端直接从国内高速 CDN 加速源下载预编译跨平台独立绿色包（ONNXRuntime + OpenCV + 双 ONNX 权重）
 * - 默认隔离保存在 ~/.tuotu-drama/subtitle-eraser（可通过 TUOTU_SUBTITLE_ERASER_DIR 覆盖用于测试）
 * - 自动启用 macOS Apple Silicon CoreML / Windows DirectML GPU / NVIDIA CUDA / CPU
 * - 优先使用独立绿色二进制；兼容本机已安装的历史 venv 环境，远端首包尚未上传时在有 Python 环境下平滑回退
 */
import { execFile, execFileSync, spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import {
  DOMESTIC_DOWNLOAD_SOURCE_LABEL,
  fetchWithDomesticFallback,
} from '../../utils/domestic-mirror.js'
import { ffmpegPath } from '../../utils/ffmpeg.js'
import { STTN_ERASER_PY_SOURCE, STTN_ERASER_SCRIPT_VERSION } from './sttn-eraser-script.js'

const execFileAsync = promisify(execFile)

export const DEFAULT_PLUGIN_RELEASE_REPO = 'xpfyg/tuotu-drama-releases'
export const DEFAULT_PLUGIN_RELEASE_TAG = 'plugin-subtitle-eraser-v1'
export const STANDALONE_PLUGIN_APPROX_MB = 95

export interface SubtitleEraserModelSpec {
  key: 'ppocr_det' | 'sttn'
  filename: string
  label: string
  approxSizeMb: number
  minBytes: number
  urls: string[]
}

export const SUBTITLE_ERASER_MODELS: readonly SubtitleEraserModelSpec[] = [
  {
    key: 'ppocr_det',
    filename: 'ch_PP-OCRv4_det_infer.onnx',
    label: 'PP-OCRv4_det 文字检测小模型',
    approxSizeMb: 4.5,
    minBytes: 4_000_000,
    urls: [
      'https://hf-mirror.com/SWHL/RapidOCR/resolve/main/PP-OCRv4/ch_PP-OCRv4_det_infer.onnx',
      'https://huggingface.co/SWHL/RapidOCR/resolve/main/PP-OCRv4/ch_PP-OCRv4_det_infer.onnx',
    ],
  },
  {
    key: 'sttn',
    filename: 'sttn.pth',
    label: 'STTN 时空 Transformer 视频修复模型',
    approxSizeMb: 63.2,
    minBytes: 60_000_000,
    urls: [
      'https://hf-mirror.com/joesun16/subtitle-eraser-models/resolve/main/sttn.pth',
      'https://huggingface.co/joesun16/subtitle-eraser-models/resolve/main/sttn.pth',
    ],
  },
] as const

export interface CompatiblePythonInfo {
  found: boolean
  bin: string | null
  argsPrefix: string[]
  version: string | null
  viaUv: boolean
  uvBin: string | null
  installHint: string | null
}

export interface SubtitleEraserManifestPlatformEntry {
  filename: string
  url: string
  size?: number
  sha256?: string
  device_tested?: string
}

export interface SubtitleEraserPluginManifest {
  schema_version?: number
  plugin?: string
  engine?: string
  version: string
  tag?: string
  platforms: Record<string, SubtitleEraserManifestPlatformEntry>
}

export interface SubtitleEraserStatusPayload {
  route_a: {
    available: boolean
    mode: 'smart_stroke'
    label: string
  }
  route_b: {
    installed: boolean
    engine_type: 'standalone_onnx' | 'python_venv' | 'none'
    python_required: boolean
    can_install: boolean
    download_source_label: string
    install_status: 'idle' | 'installing' | 'completed' | 'failed'
    progress: number
    stage: string
    logs: string[]
    error: string | null
    device: string
    device_label: string
    python_found: boolean
    python_bin: string | null
    python_version: string | null
    via_uv: boolean
    python_install_hint: string | null
    install_dir: string
    download_size_mb: number
    models: {
      ppocr_det: { present: boolean; size_mb: number; filename: string }
      sttn: { present: boolean; size_mb: number; filename: string }
    }
    cli_install_cmd: string
  }
}

interface InstallJobState {
  status: 'idle' | 'installing' | 'completed' | 'failed'
  progress: number
  stage: string
  logs: string[]
  error: string | null
  promise: Promise<SubtitleEraserStatusPayload> | null
}

interface InstallMetaFile {
  engine?: 'standalone_onnx' | 'python_venv'
  pluginVersion?: string
  scriptVersion?: string
  device?: string
  providers?: string[]
  downloadSource?: string
  torchVersion?: string
  onnxruntimeVersion?: string
  installedAt?: string
}

const installState: InstallJobState = {
  status: 'idle',
  progress: 0,
  stage: '',
  logs: [],
  error: null,
  promise: null,
}

function appendInstallLog(line: string) {
  const clean = line.trim()
  if (!clean) return
  installState.logs.push(clean)
  if (installState.logs.length > 60) {
    installState.logs = installState.logs.slice(-60)
  }
}

export function resolveSubtitleEraserHome(): string {
  const explicit = process.env.TUOTU_SUBTITLE_ERASER_DIR?.trim()
  if (explicit) return path.resolve(explicit)
  const tuotuHome = process.env.TUOTU_HOME_DIR?.trim() || path.join(os.homedir(), '.tuotu-drama')
  return path.join(tuotuHome, 'subtitle-eraser')
}

export function getStandaloneDirPath(baseDir = resolveSubtitleEraserHome()): string {
  return path.join(baseDir, 'standalone')
}

export function getStandaloneEraserBinPath(baseDir = resolveSubtitleEraserHome()): string {
  const exeName = process.platform === 'win32' ? 'subtitle-eraser.exe' : 'subtitle-eraser'
  const primary = path.join(baseDir, 'standalone', 'subtitle-eraser', exeName)
  if (fs.existsSync(primary)) return primary
  const direct = path.join(baseDir, 'subtitle-eraser', exeName)
  if (fs.existsSync(direct)) return direct
  return primary
}

export function findStandaloneModelsDir(binPath: string): string | null {
  const exeDir = path.dirname(binPath)
  const candidates = [
    path.join(exeDir, 'models'),
    path.join(exeDir, '_internal', 'models'),
  ]
  for (const dir of candidates) {
    if (
      fs.existsSync(path.join(dir, 'ch_PP-OCRv4_det_infer.onnx'))
      && fs.existsSync(path.join(dir, 'sttn_win12.onnx'))
    ) {
      return dir
    }
  }
  return null
}

export function getVenvPythonPath(baseDir = resolveSubtitleEraserHome()): string {
  return process.platform === 'win32'
    ? path.join(baseDir, 'venv', 'Scripts', 'python.exe')
    : path.join(baseDir, 'venv', 'bin', 'python')
}

export function getModelsDirPath(baseDir = resolveSubtitleEraserHome()): string {
  return path.join(baseDir, 'models')
}

export function getEraserScriptPath(baseDir = resolveSubtitleEraserHome()): string {
  return path.join(baseDir, 'sttn_eraser.py')
}

export function getInstallMetaPath(baseDir = resolveSubtitleEraserHome()): string {
  return path.join(baseDir, 'install-meta.json')
}

export function getCurrentPluginPlatformKey(): string {
  return `${process.platform}-${process.arch}`
}

export function getPluginManifestUrl(): string {
  const explicit = process.env.TUOTU_SUBTITLE_ERASER_MANIFEST_URL?.trim()
  if (explicit) return explicit
  const repo = process.env.TUOTU_RELEASE_REPO?.trim() || DEFAULT_PLUGIN_RELEASE_REPO
  const tag = process.env.TUOTU_PLUGIN_RELEASE_TAG?.trim() || DEFAULT_PLUGIN_RELEASE_TAG
  return `https://github.com/${repo}/releases/download/${tag}/subtitle-eraser-manifest.json`
}

export async function ensureSttnEraserScript(baseDir = resolveSubtitleEraserHome()): Promise<string> {
  await fsp.mkdir(baseDir, { recursive: true })
  const scriptPath = getEraserScriptPath(baseDir)
  const existing = fs.existsSync(scriptPath) ? await fsp.readFile(scriptPath, 'utf8').catch(() => '') : ''
  if (existing !== STTN_ERASER_PY_SOURCE) {
    await fsp.writeFile(scriptPath, STTN_ERASER_PY_SOURCE, 'utf8')
  }
  return scriptPath
}

function findUvBinary(): string | null {
  const home = os.homedir()
  const candidates = process.platform === 'win32'
    ? [
        path.join(home, '.local', 'bin', 'uv.exe'),
        path.join(home, '.cargo', 'bin', 'uv.exe'),
        'uv',
      ]
    : [
        path.join(home, '.local', 'bin', 'uv'),
        '/opt/homebrew/bin/uv',
        '/usr/local/bin/uv',
        path.join(home, 'miniconda3', 'bin', 'uv'),
        'uv',
      ]
  for (const c of candidates) {
    try {
      if (path.isAbsolute(c) && !fs.existsSync(c)) continue
      execFileSync(c, ['--version'], { stdio: 'pipe', timeout: 3000 })
      return c
    } catch {
      // try next
    }
  }
  return null
}

function probePythonCandidate(bin: string, argsPrefix: string[] = []): { ok: boolean; version: string | null } {
  try {
    if (path.isAbsolute(bin) && !fs.existsSync(bin)) return { ok: false, version: null }
    const out = execFileSync(
      bin,
      [...argsPrefix, '-c', 'import sys; print(f"{sys.version_info[0]}.{sys.version_info[1]}.{sys.version_info[2]}")'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3500 },
    ).trim()
    const m = /^(\d+)\.(\d+)\.(\d+)/.exec(out)
    if (!m) return { ok: false, version: null }
    const major = Number(m[1])
    const minor = Number(m[2])
    if (major === 3 && minor >= 10 && minor <= 13) {
      return { ok: true, version: out }
    }
    return { ok: false, version: out }
  } catch {
    return { ok: false, version: null }
  }
}

export function findCompatiblePython(): CompatiblePythonInfo {
  const uvBin = findUvBinary()
  const home = os.homedir()
  const candidates: Array<{ bin: string; argsPrefix?: string[] }> = []

  if (process.env.TUOTU_PYTHON_BIN?.trim()) {
    candidates.push({ bin: process.env.TUOTU_PYTHON_BIN.trim() })
  }

  if (process.platform === 'win32') {
    const localApp = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local')
    candidates.push(
      { bin: 'py', argsPrefix: ['-3.12'] },
      { bin: 'py', argsPrefix: ['-3.11'] },
      { bin: 'py', argsPrefix: ['-3.13'] },
      { bin: 'py', argsPrefix: ['-3.10'] },
      { bin: path.join(localApp, 'Programs', 'Python', 'Python312', 'python.exe') },
      { bin: path.join(localApp, 'Programs', 'Python', 'Python311', 'python.exe') },
      { bin: path.join(localApp, 'Programs', 'Python', 'Python313', 'python.exe') },
      { bin: 'python' },
      { bin: 'python3' },
    )
  } else {
    candidates.push(
      { bin: '/opt/homebrew/bin/python3.12' },
      { bin: '/opt/homebrew/bin/python3.11' },
      { bin: '/opt/homebrew/bin/python3.13' },
      { bin: '/usr/local/bin/python3.12' },
      { bin: '/usr/local/bin/python3.11' },
      { bin: path.join(home, '.local', 'bin', 'python3.12') },
      { bin: path.join(home, '.local', 'bin', 'python3.11') },
      { bin: path.join(home, 'miniconda3', 'bin', 'python3.12') },
      { bin: path.join(home, 'miniconda3', 'bin', 'python3.13') },
      { bin: path.join(home, 'miniconda3', 'bin', 'python3') },
      { bin: 'python3.12' },
      { bin: 'python3.11' },
      { bin: 'python3.13' },
      { bin: 'python3.10' },
      { bin: 'python3' },
    )
  }

  for (const item of candidates) {
    const res = probePythonCandidate(item.bin, item.argsPrefix || [])
    if (res.ok) {
      return {
        found: true,
        bin: item.bin,
        argsPrefix: item.argsPrefix || [],
        version: res.version,
        viaUv: false,
        uvBin,
        installHint: null,
      }
    }
  }

  if (uvBin) {
    return {
      found: true,
      bin: uvBin,
      argsPrefix: [],
      version: '3.12 (uv 自动托管)',
      viaUv: true,
      uvBin,
      installHint: null,
    }
  }

  const installHint = process.platform === 'darwin'
    ? 'brew install python@3.12'
    : process.platform === 'win32'
      ? 'winget install -e --id Python.Python.3.12'
      : 'sudo apt-get install -y python3.12 python3.12-venv'

  return {
    found: false,
    bin: null,
    argsPrefix: [],
    version: null,
    viaUv: false,
    uvBin: null,
    installHint,
  }
}

function predictDeviceInfo(savedDevice?: string | null): { device: string; label: string } {
  if (savedDevice === 'coreml') return { device: 'coreml', label: 'Apple Silicon CoreML 硬件加速' }
  if (savedDevice === 'dml') return { device: 'dml', label: 'Windows DirectML GPU 显卡加速' }
  if (savedDevice === 'mps') return { device: 'mps', label: 'Apple Silicon MPS 硬件加速' }
  if (savedDevice === 'cuda') return { device: 'cuda', label: 'NVIDIA CUDA GPU 加速' }
  if (savedDevice === 'cpu') return { device: 'cpu', label: 'CPU 多核推理' }

  if (process.platform === 'darwin' && process.arch === 'arm64') {
    return { device: 'coreml', label: 'Apple Silicon CoreML 硬件加速（免装 Python）' }
  }
  if (process.platform === 'win32') {
    return { device: 'dml', label: 'Windows DirectML 全显卡 GPU 加速（免装 CUDA/Python）' }
  }
  return { device: 'cpu', label: 'CPU 多核推理（免装 Python）' }
}

function readInstallMeta(baseDir: string): InstallMetaFile | null {
  const metaPath = getInstallMetaPath(baseDir)
  if (!fs.existsSync(metaPath)) return null
  try {
    return JSON.parse(fs.readFileSync(metaPath, 'utf8'))
  } catch {
    return null
  }
}

export type ActiveEraserRuntime =
  | { mode: 'standalone_onnx'; bin: string; modelsDir: string | null }
  | { mode: 'python_venv'; pythonBin: string; modelsDir: string }
  | null

export function resolveActiveEraserRuntime(baseDir = resolveSubtitleEraserHome()): ActiveEraserRuntime {
  const meta = readInstallMeta(baseDir)

  // 1. 优先独立绿色 ONNX 二进制（免 Python / 免 PyTorch）
  const standaloneBin = getStandaloneEraserBinPath(baseDir)
  if (fs.existsSync(standaloneBin)) {
    const modelsDir = findStandaloneModelsDir(standaloneBin)
    if (modelsDir || (meta?.engine === 'standalone_onnx' && Boolean(meta?.installedAt))) {
      return { mode: 'standalone_onnx', bin: standaloneBin, modelsDir }
    }
  }

  // 2. 平滑兼容已有开发态 Python venv
  const venvPy = getVenvPythonPath(baseDir)
  if (fs.existsSync(venvPy)) {
    const modelsDir = getModelsDirPath(baseDir)
    let allPresent = true
    for (const m of SUBTITLE_ERASER_MODELS) {
      const p = path.join(modelsDir, m.filename)
      try {
        if (fs.statSync(p).size < m.minBytes) {
          allPresent = false
          break
        }
      } catch {
        allPresent = false
        break
      }
    }
    if (allPresent && Boolean(meta?.installedAt)) {
      return { mode: 'python_venv', pythonBin: venvPy, modelsDir }
    }
  }

  return null
}

export function isSubtitleEraserRouteBInstalled(baseDir = resolveSubtitleEraserHome()): boolean {
  return resolveActiveEraserRuntime(baseDir) !== null
}

export async function getSubtitleEraserStatus(): Promise<SubtitleEraserStatusPayload> {
  const baseDir = resolveSubtitleEraserHome()
  const meta = readInstallMeta(baseDir)
  const runtime = resolveActiveEraserRuntime(baseDir)
  const installed = runtime !== null
  const engineType: 'standalone_onnx' | 'python_venv' | 'none' = runtime ? runtime.mode : 'none'
  const py = findCompatiblePython()
  const dev = predictDeviceInfo(meta?.device)

  let ppocrPresent = false
  let sttnPresent = false
  let sttnFilename = 'sttn_win12.onnx'

  if (runtime?.mode === 'standalone_onnx') {
    const mDir = runtime.modelsDir
    ppocrPresent = mDir ? fs.existsSync(path.join(mDir, 'ch_PP-OCRv4_det_infer.onnx')) : true
    sttnPresent = mDir ? fs.existsSync(path.join(mDir, 'sttn_win12.onnx')) : true
    sttnFilename = 'sttn_win12.onnx'
  } else {
    const modelsDir = getModelsDirPath(baseDir)
    try {
      ppocrPresent = fs.statSync(path.join(modelsDir, SUBTITLE_ERASER_MODELS[0].filename)).size >= SUBTITLE_ERASER_MODELS[0].minBytes
    } catch {
      ppocrPresent = false
    }
    try {
      sttnPresent = fs.statSync(path.join(modelsDir, SUBTITLE_ERASER_MODELS[1].filename)).size >= SUBTITLE_ERASER_MODELS[1].minBytes
      if (sttnPresent) sttnFilename = 'sttn.pth'
    } catch {
      sttnPresent = false
    }
  }

  return {
    route_a: {
      available: true,
      mode: 'smart_stroke',
      label: '路线 A · 笔画级时空无痕擦除（默认，免安装）',
    },
    route_b: {
      installed,
      engine_type: engineType,
      python_required: false,
      can_install: true,
      download_source_label: meta?.downloadSource
        ? `${DOMESTIC_DOWNLOAD_SOURCE_LABEL}（上次命中: ${meta.downloadSource}）`
        : DOMESTIC_DOWNLOAD_SOURCE_LABEL,
      install_status: installState.status === 'idle' && installed ? 'completed' : installState.status,
      progress: installed && installState.status === 'idle' ? 100 : installState.progress,
      stage: installed && installState.status === 'idle'
        ? (engineType === 'standalone_onnx' ? '独立绿色引擎已就绪（免 Python）' : '已就绪')
        : installState.stage,
      logs: [...installState.logs],
      error: installState.error,
      device: dev.device,
      device_label: dev.label,
      python_found: py.found,
      python_bin: py.bin,
      python_version: py.version,
      via_uv: py.viaUv,
      python_install_hint: py.installHint,
      install_dir: baseDir,
      download_size_mb: STANDALONE_PLUGIN_APPROX_MB,
      models: {
        ppocr_det: { present: ppocrPresent, size_mb: 4.5, filename: 'ch_PP-OCRv4_det_infer.onnx' },
        sttn: { present: sttnPresent, size_mb: 63.2, filename: sttnFilename },
      },
      cli_install_cmd: './pds translate install-eraser --wait --json',
    },
  }
}

function runCommandStreaming(
  bin: string,
  args: string[],
  opts: { cwd?: string; timeoutMs?: number; onLine?: (line: string) => void } = {},
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      cwd: opts.cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let stdout = ''
    let stderr = ''
    let timer: NodeJS.Timeout | null = null
    if (opts.timeoutMs && opts.timeoutMs > 0) {
      timer = setTimeout(() => {
        try { child.kill('SIGKILL') } catch {}
        reject(new Error(`命令执行超时 (${Math.round(opts.timeoutMs! / 1000)}s): ${bin} ${args.join(' ')}`))
      }, opts.timeoutMs)
    }
    const handleData = (buf: Buffer, isErr: boolean) => {
      const text = buf.toString('utf8')
      if (isErr) stderr += text
      else stdout += text
      for (const line of text.split(/\r?\n/)) {
        if (line.trim()) opts.onLine?.(line.trim())
      }
    }
    child.stdout.on('data', (d: Buffer) => handleData(d, false))
    child.stderr.on('data', (d: Buffer) => handleData(d, true))
    child.on('error', (err) => {
      if (timer) clearTimeout(timer)
      reject(err)
    })
    child.on('close', (code) => {
      if (timer) clearTimeout(timer)
      if (code === 0) resolve({ stdout, stderr })
      else reject(new Error(`命令退出码 ${code}: ${(stderr || stdout).slice(-400)}`))
    })
  })
}

async function computeFileSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256')
    fs.createReadStream(filePath)
      .on('data', chunk => hash.update(chunk))
      .on('end', () => resolve(hash.digest('hex')))
      .on('error', reject)
  })
}

async function extractStandaloneArchive(archivePath: string, targetDir: string): Promise<void> {
  await fsp.rm(targetDir, { recursive: true, force: true }).catch(() => {})
  await fsp.mkdir(targetDir, { recursive: true })

  if (archivePath.endsWith('.zip')) {
    if (process.platform === 'win32') {
      try {
        await execFileAsync('tar.exe', ['-xf', archivePath, '-C', targetDir], { timeout: 180_000 })
        return
      } catch {
        const psCmd = `Expand-Archive -LiteralPath '${archivePath.replace(/'/g, "''")}' -DestinationPath '${targetDir.replace(/'/g, "''")}' -Force`
        await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psCmd], { timeout: 180_000 })
        return
      }
    }
    await execFileAsync('unzip', ['-o', '-q', archivePath, '-d', targetDir], { timeout: 180_000 })
    return
  }

  await execFileAsync('tar', ['-xzf', archivePath, '-C', targetDir], { timeout: 180_000 })
}

async function downloadAndInstallStandalonePlugin(baseDir: string): Promise<SubtitleEraserStatusPayload> {
  const customMirrorBase = process.env.TUOTU_PLUGIN_MIRROR_BASE?.trim() || undefined
  const manifestUrl = getPluginManifestUrl()
  const platformKey = getCurrentPluginPlatformKey()

  installState.progress = 5
  installState.stage = '正在连接国内高速加速源获取绿色引擎清单…'
  appendInstallLog(`检查路线 B 独立绿色引擎清单（目标平台: ${platformKey}）…`)

  const mfResult = await fetchWithDomesticFallback(manifestUrl, {
    customMirrorBase,
    assetRelativePath: 'subtitle-eraser-manifest.json',
    connectTimeoutMs: 12_000,
    onAttempt: (cand) => appendInstallLog(`尝试下载源: ${cand.sourceLabel}`),
    onFailure: (cand, reason) => appendInstallLog(`节点暂不可用 (${cand.sourceLabel}): ${reason}`),
  })

  const manifest = await mfResult.response.json() as SubtitleEraserPluginManifest
  const asset = manifest?.platforms?.[platformKey]
  if (!asset?.url) {
    const supported = Object.keys(manifest?.platforms || {}).join(', ') || '无'
    throw new Error(`远端清单暂未包含当前平台 (${platformKey}) 的绿色包（已有平台: ${supported}）`)
  }

  appendInstallLog(`✓ 已连接 ${mfResult.sourceLabel}（引擎版本 v${manifest.version || '1.2.0'}）`)
  installState.progress = 10
  installState.stage = `正在从国内加速源高速下载独立绿色引擎包（约 ${Math.max(1, Math.round((asset.size || STANDALONE_PLUGIN_APPROX_MB * 1024 * 1024) / 1024 / 1024))} MB）…`

  await fsp.mkdir(baseDir, { recursive: true })
  const archiveName = asset.filename || path.basename(new URL(asset.url).pathname) || `subtitle-eraser-${platformKey}.tar.gz`
  const archivePath = path.join(baseDir, `${archiveName}.part`)

  let activeSourceLabel = mfResult.sourceLabel
  try {
    const dlResult = await fetchWithDomesticFallback(asset.url, {
      customMirrorBase,
      assetRelativePath: archiveName,
      connectTimeoutMs: 15_000,
      onAttempt: (cand) => appendInstallLog(`开始下载绿色包: ${cand.sourceLabel}`),
      onFailure: (cand, reason) => appendInstallLog(`切换备用国内节点 (${cand.sourceLabel}): ${reason}`),
    })
    activeSourceLabel = dlResult.sourceLabel
    appendInstallLog(`✓ 命中高速下载节点: ${activeSourceLabel}`)

    if (!dlResult.response.body) {
      throw new Error('下载响应体为空')
    }
    const totalBytes = asset.size || Number(dlResult.response.headers.get('content-length') || 0)
    const ws = fs.createWriteStream(archivePath)
    let downloaded = 0
    let lastLogAt = 0
    const reader = dlResult.response.body.getReader()
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (value) {
          downloaded += value.byteLength
          if (!ws.write(Buffer.from(value))) {
            await new Promise<void>(r => ws.once('drain', r))
          }
          if (totalBytes > 0) {
            const ratio = Math.min(1, downloaded / totalBytes)
            installState.progress = Math.round(10 + 72 * ratio)
            const now = Date.now()
            if (now - lastLogAt > 1500) {
              lastLogAt = now
              installState.stage = `正在高速下载 (${(downloaded / 1024 / 1024).toFixed(1)} / ${(totalBytes / 1024 / 1024).toFixed(1)} MB) · ${activeSourceLabel}`
            }
          }
        }
      }
    } finally {
      await new Promise<void>((resolve, reject) => {
        ws.on('error', reject)
        ws.end(() => resolve())
      })
    }

    installState.progress = 84
    installState.stage = '正在校验 SHA-256 完整性…'
    if (asset.sha256) {
      const actualHash = await computeFileSha256(archivePath)
      if (actualHash.toLowerCase() !== asset.sha256.toLowerCase()) {
        throw new Error(`绿色包 SHA-256 校验失败（期望 ${asset.sha256.slice(0, 12)}…，实际 ${actualHash.slice(0, 12)}…），已中止安装`)
      }
      appendInstallLog(`✓ SHA-256 完整性校验通过 (${actualHash.slice(0, 12)}…)`)
    }

    installState.progress = 88
    installState.stage = '正在解压独立绿色引擎包…'
    const standaloneDir = getStandaloneDirPath(baseDir)
    await extractStandaloneArchive(archivePath, standaloneDir)

    const exePath = getStandaloneEraserBinPath(baseDir)
    if (!fs.existsSync(exePath)) {
      throw new Error(`解压后未找到独立引擎可执行文件: ${exePath}`)
    }

    if (process.platform !== 'win32') {
      await fsp.chmod(exePath, 0o755).catch(() => {})
    }
    if (process.platform === 'darwin') {
      // 清除 macOS 下载隔离属性，防止 Gatekeeper 拦截首次运行
      try {
        execFileSync('xattr', ['-cr', standaloneDir], { stdio: 'ignore', timeout: 10_000 })
      } catch { /* ignore */ }
    }

    installState.progress = 93
    installState.stage = '正在验证纯 ONNX 引擎与硬件加速设备…'
    const testRes = await runCommandStreaming(exePath, ['--self-test'], {
      timeoutMs: 120_000,
      onLine: appendInstallLog,
    })
    const lastJsonLine = testRes.stdout.trim().split(/\r?\n/).reverse().find(l => l.trim().startsWith('{'))
    const parsedTest = lastJsonLine ? JSON.parse(lastJsonLine) : { ok: true, device: 'cpu' }
    if (!parsedTest?.ok) {
      throw new Error('独立绿色引擎自检未通过')
    }

    const metaData: InstallMetaFile = {
      engine: 'standalone_onnx',
      pluginVersion: manifest.version || parsedTest.version || '1.2.0',
      device: parsedTest.device || 'cpu',
      providers: Array.isArray(parsedTest.providers) ? parsedTest.providers : undefined,
      downloadSource: activeSourceLabel,
      onnxruntimeVersion: parsedTest.onnxruntime_version || '',
      installedAt: new Date().toISOString(),
    }
    await fsp.writeFile(getInstallMetaPath(baseDir), JSON.stringify(metaData, null, 2), 'utf8')

    installState.status = 'completed'
    installState.progress = 100
    installState.stage = `安装完成（已启用 ${predictDeviceInfo(parsedTest.device).label}）`
    appendInstallLog(`✓ 路线 B 独立绿色引擎已就绪（免 Python · 设备: ${parsedTest.device} · 下载源: ${activeSourceLabel}）`)
    return await getSubtitleEraserStatus()
  } finally {
    await fsp.rm(archivePath, { force: true }).catch(() => {})
  }
}

async function downloadFileWithMirrorFallback(
  spec: SubtitleEraserModelSpec,
  destPath: string,
  progressStart: number,
  progressEnd: number,
): Promise<void> {
  try {
    if (fs.existsSync(destPath) && fs.statSync(destPath).size >= spec.minBytes) {
      appendInstallLog(`✓ 已存在 ${spec.filename}，跳过重复下载`)
      installState.progress = progressEnd
      return
    }
  } catch {}

  await fsp.mkdir(path.dirname(destPath), { recursive: true })
  const partPath = `${destPath}.part`
  let lastErr: Error | null = null

  for (const url of spec.urls) {
    try {
      appendInstallLog(`正在下载 ${spec.label} (${spec.approxSizeMb} MB): ${url}`)
      const resp = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(300_000) })
      if (!resp.ok || !resp.body) {
        throw new Error(`HTTP ${resp.status}`)
      }
      const totalBytes = Number(resp.headers.get('content-length') || 0)
      const ws = fs.createWriteStream(partPath)
      let downloaded = 0
      const reader = resp.body.getReader()
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          if (value) {
            downloaded += value.byteLength
            if (!ws.write(Buffer.from(value))) {
              await new Promise<void>(r => ws.once('drain', r))
            }
            if (totalBytes > 0) {
              const ratio = Math.min(1, downloaded / totalBytes)
              installState.progress = Math.round(progressStart + (progressEnd - progressStart) * ratio)
            }
          }
        }
      } finally {
        await new Promise<void>((resolve, reject) => {
          ws.on('error', reject)
          ws.end(() => resolve())
        })
      }

      const stat = fs.statSync(partPath)
      if (stat.size < spec.minBytes) {
        throw new Error(`文件体积异常 (${stat.size} bytes < ${spec.minBytes})`)
      }
      await fsp.rename(partPath, destPath)
      installState.progress = progressEnd
      appendInstallLog(`✓ 下载完成 ${spec.filename} (${(stat.size / 1024 / 1024).toFixed(1)} MB)`)
      return
    } catch (err: any) {
      lastErr = err instanceof Error ? err : new Error(String(err))
      await fsp.rm(partPath, { force: true }).catch(() => {})
      appendInstallLog(`下载源失败，切换备用源: ${lastErr.message}`)
    }
  }

  throw new Error(`下载 ${spec.filename} 失败: ${lastErr?.message || '所有镜像均不可达'}`)
}

async function runLegacyPythonVenvBootstrap(baseDir: string, py: CompatiblePythonInfo): Promise<SubtitleEraserStatusPayload> {
  const venvDir = path.join(baseDir, 'venv')
  const venvPy = getVenvPythonPath(baseDir)
  const modelsDir = getModelsDirPath(baseDir)

  await fsp.mkdir(baseDir, { recursive: true })
  await fsp.mkdir(modelsDir, { recursive: true })
  const scriptPath = await ensureSttnEraserScript(baseDir)

  installState.stage = `正在创建隔离环境（Python ${py.version}）…`
  installState.progress = 15
  if (!fs.existsSync(venvPy)) {
    if (py.viaUv && py.uvBin) {
      appendInstallLog(`使用 uv 创建 Python 3.12 虚拟环境: ${venvDir}`)
      await runCommandStreaming(py.uvBin, ['venv', '--python', '3.12', '--seed', venvDir], {
        timeoutMs: 180_000,
        onLine: appendInstallLog,
      })
    } else if (py.bin) {
      appendInstallLog(`使用 ${py.bin} 创建隔离虚拟环境: ${venvDir}`)
      await runCommandStreaming(py.bin, [...py.argsPrefix, '-m', 'venv', venvDir], {
        timeoutMs: 120_000,
        onLine: appendInstallLog,
      })
    }
  } else {
    appendInstallLog(`复用已有隔离虚拟环境: ${venvDir}`)
  }
  installState.progress = 25

  installState.stage = '正在从国内清华 PyPI 镜像安装推理依赖…'
  const pkgs = ['numpy', 'opencv-python-headless', 'onnxruntime', 'torch']
  const installPkgs = async (useMirror: boolean) => {
    const mirrorArgs = useMirror ? ['-i', 'https://pypi.tuna.tsinghua.edu.cn/simple'] : []
    if (py.uvBin) {
      await runCommandStreaming(
        py.uvBin,
        ['pip', 'install', '--python', venvPy, ...mirrorArgs, ...pkgs],
        { timeoutMs: 600_000, onLine: appendInstallLog },
      )
    } else {
      await runCommandStreaming(
        venvPy,
        ['-m', 'pip', 'install', '--upgrade', ...mirrorArgs, ...pkgs],
        { timeoutMs: 600_000, onLine: appendInstallLog },
      )
    }
  }

  try {
    appendInstallLog('优先使用国内清华大学 PyPI 镜像安装推理依赖…')
    await installPkgs(true)
  } catch (mirrorErr: any) {
    appendInstallLog(`镜像源安装失败，回退官方 PyPI: ${mirrorErr?.message || mirrorErr}`)
    await installPkgs(false)
  }
  installState.progress = 55

  installState.stage = '正在从国内 HF-Mirror 下载 PP-OCRv4_det 文字检测小模型 (4.5 MB)…'
  await downloadFileWithMirrorFallback(
    SUBTITLE_ERASER_MODELS[0],
    path.join(modelsDir, SUBTITLE_ERASER_MODELS[0].filename),
    55,
    65,
  )

  installState.stage = '正在从国内 HF-Mirror 下载 STTN 视频修复模型 (63.2 MB)…'
  await downloadFileWithMirrorFallback(
    SUBTITLE_ERASER_MODELS[1],
    path.join(modelsDir, SUBTITLE_ERASER_MODELS[1].filename),
    65,
    92,
  )

  installState.stage = '正在加载小模型并验证硬件加速设备…'
  const testRes = await runCommandStreaming(
    venvPy,
    [scriptPath, '--self-test', '--models-dir', modelsDir],
    { timeoutMs: 120_000, onLine: appendInstallLog },
  )
  const lastJsonLine = testRes.stdout.trim().split(/\r?\n/).reverse().find(l => l.trim().startsWith('{'))
  const parsedTest = lastJsonLine ? JSON.parse(lastJsonLine) : { ok: true, device: 'cpu' }
  if (!parsedTest?.ok) {
    throw new Error('模型加载自检未通过')
  }

  await fsp.writeFile(
    getInstallMetaPath(baseDir),
    JSON.stringify({
      engine: 'python_venv',
      scriptVersion: STTN_ERASER_SCRIPT_VERSION,
      device: parsedTest.device || 'cpu',
      downloadSource: '国内清华 PyPI + HF-Mirror',
      torchVersion: parsedTest.torch_version || '',
      onnxruntimeVersion: parsedTest.onnxruntime_version || '',
      installedAt: new Date().toISOString(),
    } satisfies InstallMetaFile, null, 2),
    'utf8',
  )

  installState.status = 'completed'
  installState.progress = 100
  installState.stage = `安装完成（已启用 ${predictDeviceInfo(parsedTest.device).label}）`
  appendInstallLog(`✓ 路线 B AI 去字幕小模型已全部就绪（设备: ${parsedTest.device}）`)
  return await getSubtitleEraserStatus()
}

async function runInstallJob(): Promise<SubtitleEraserStatusPayload> {
  const baseDir = resolveSubtitleEraserHome()

  installState.status = 'installing'
  installState.progress = 3
  installState.stage = '正在准备下载路线 B 独立绿色引擎包…'
  installState.error = null
  installState.logs = []

  try {
    try {
      return await downloadAndInstallStandalonePlugin(baseDir)
    } catch (standaloneErr: any) {
      const isNotPublishedYet = Boolean(standaloneErr?.notFoundOnly)
      const py = findCompatiblePython()
      if (isNotPublishedYet && py.found && process.env.TUOTU_DISABLE_LEGACY_VENV_FALLBACK !== '1') {
        appendInstallLog('远端预编译绿色包尚未发布完成，检测到本机有兼容 Python，自动平滑切换国内清华源 + HF-Mirror 本地初始化…')
        return await runLegacyPythonVenvBootstrap(baseDir, py)
      }
      throw standaloneErr
    }
  } catch (err: any) {
    installState.status = 'failed'
    installState.error = err?.message || String(err)
    installState.stage = '安装失败'
    appendInstallLog(`✗ ${installState.error}`)
    throw err
  } finally {
    installState.promise = null
  }
}

export async function startSubtitleEraserInstall(opts?: { sync?: boolean }): Promise<SubtitleEraserStatusPayload> {
  if (installState.promise) {
    if (opts?.sync) return await installState.promise
    return await getSubtitleEraserStatus()
  }
  const job = runInstallJob()
  installState.promise = job
  if (opts?.sync) {
    return await job
  }
  job.catch(() => {})
  return await getSubtitleEraserStatus()
}

/**
 * 路线 B：使用本地 PP-OCRv4_det + STTN（优先独立纯 ONNX 二进制，兼容历史 venv）对裁剪后的字幕条带进行神经修复
 */
export async function eraseSubtitleStripRouteB(opts: {
  absSourceVideo: string
  absOutStripVideo: string
  x: number
  y: number
  w: number
  h: number
  fps: number
  activeIntervals: Array<[number, number]> | null
}): Promise<void> {
  const baseDir = resolveSubtitleEraserHome()
  const runtime = resolveActiveEraserRuntime(baseDir)
  if (!runtime) {
    throw new Error('路线 B（AI 高清去字幕独立引擎）尚未下载安装，请先在界面点击一键高速下载或执行 ./pds translate install-eraser --wait')
  }
  const bin = ffmpegPath
  if (!bin) throw new Error('FFmpeg 不可用，无法执行路线 B 字幕擦除')

  const w = Math.max(16, opts.w - (opts.w % 2))
  const h = Math.max(16, opts.h - (opts.h % 2))
  await fsp.mkdir(path.dirname(opts.absOutStripVideo), { recursive: true })

  const tempInStrip = `${opts.absOutStripVideo}.in.mp4`
  const targetFps = Math.max(1, Number(opts.fps) || 24)
  try {
    // 1. 仅裁剪字幕条带到临时输入视频（强制 fps 与主画面同步，避免 VFR 帧漂移）
    await execFileAsync(bin, [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-i', opts.absSourceVideo,
      '-vf', `fps=${targetFps},crop=${w}:${h}:${opts.x}:${opts.y}`,
      '-an',
      '-c:v', 'libx264',
      '-preset', 'ultrafast',
      '-crf', '13',
      '-pix_fmt', 'yuv420p',
      tempInStrip,
    ], { timeout: 180_000 })

    // 2. 执行去字幕推理（优先独立纯 ONNX 二进制，零 Python 依赖）
    if (runtime.mode === 'standalone_onnx') {
      const cliArgs = [
        '--input-strip', tempInStrip,
        '--output-strip', opts.absOutStripVideo,
        '--ffmpeg-bin', bin,
      ]
      if (runtime.modelsDir) {
        cliArgs.push('--models-dir', runtime.modelsDir)
      }
      if (opts.activeIntervals) {
        cliArgs.push('--intervals-json', JSON.stringify(opts.activeIntervals))
      }
      await runCommandStreaming(runtime.bin, cliArgs, { timeoutMs: 900_000 })
    } else {
      const scriptPath = await ensureSttnEraserScript(baseDir)
      const pyArgs = [
        scriptPath,
        '--models-dir', runtime.modelsDir,
        '--input-strip', tempInStrip,
        '--output-strip', opts.absOutStripVideo,
        '--ffmpeg-bin', bin,
      ]
      if (opts.activeIntervals) {
        pyArgs.push('--intervals-json', JSON.stringify(opts.activeIntervals))
      }
      await runCommandStreaming(runtime.pythonBin, pyArgs, { timeoutMs: 900_000 })
    }
  } finally {
    await fsp.rm(tempInStrip, { force: true }).catch(() => {})
  }
}
