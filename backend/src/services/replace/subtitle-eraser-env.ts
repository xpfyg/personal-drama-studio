/**
 * 路线 B（PP-OCRv4_det 4.5MB + STTN 63.2MB 时空 Transformer）本地独立运行环境与小模型下载管理
 *
 * - 默认隔离保存在 ~/.tuotu-drama/subtitle-eraser（可通过 TUOTU_SUBTITLE_ERASER_DIR 覆盖用于测试）
 * - 自动兼容 macOS Apple Silicon (MPS) / NVIDIA CUDA / CPU，并避开尚无 PyTorch wheel 的 Python 3.15
 * - 支持 hf-mirror.com 与 huggingface.co 双源下载、清华 PyPI 镜像回退，以及实时进度日志轮询
 */
import { execFile, execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { ffmpegPath } from '../../utils/ffmpeg.js'
import { STTN_ERASER_PY_SOURCE, STTN_ERASER_SCRIPT_VERSION } from './sttn-eraser-script.js'

const execFileAsync = promisify(execFile)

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

export interface SubtitleEraserStatusPayload {
  route_a: {
    available: boolean
    mode: 'smart_stroke'
    label: string
  }
  route_b: {
    installed: boolean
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
    // PyTorch & ONNXRuntime 官方预编译 wheel 稳定覆盖 Python 3.10–3.13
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
  if (savedDevice === 'mps') return { device: 'mps', label: 'Apple Silicon MPS 硬件加速' }
  if (savedDevice === 'cuda') return { device: 'cuda', label: 'NVIDIA CUDA GPU 加速' }
  if (savedDevice === 'cpu') return { device: 'cpu', label: 'CPU 多核推理' }

  if (process.platform === 'darwin' && process.arch === 'arm64') {
    return { device: 'mps', label: 'Apple Silicon MPS 硬件加速（自动启用）' }
  }
  if (process.platform === 'win32' || process.platform === 'linux') {
    return { device: 'auto', label: '自动检测 NVIDIA CUDA / CPU' }
  }
  return { device: 'cpu', label: 'CPU 多核推理' }
}

function readInstallMeta(baseDir: string): { scriptVersion?: string; device?: string; torchVersion?: string; installedAt?: string } | null {
  const metaPath = getInstallMetaPath(baseDir)
  if (!fs.existsSync(metaPath)) return null
  try {
    return JSON.parse(fs.readFileSync(metaPath, 'utf8'))
  } catch {
    return null
  }
}

export function isSubtitleEraserRouteBInstalled(baseDir = resolveSubtitleEraserHome()): boolean {
  const venvPy = getVenvPythonPath(baseDir)
  if (!fs.existsSync(venvPy)) return false
  const modelsDir = getModelsDirPath(baseDir)
  for (const m of SUBTITLE_ERASER_MODELS) {
    const p = path.join(modelsDir, m.filename)
    try {
      if (fs.statSync(p).size < m.minBytes) return false
    } catch {
      return false
    }
  }
  const meta = readInstallMeta(baseDir)
  return Boolean(meta?.installedAt)
}

export async function getSubtitleEraserStatus(): Promise<SubtitleEraserStatusPayload> {
  const baseDir = resolveSubtitleEraserHome()
  const modelsDir = getModelsDirPath(baseDir)
  const meta = readInstallMeta(baseDir)
  const installed = isSubtitleEraserRouteBInstalled(baseDir)
  const py = findCompatiblePython()
  const dev = predictDeviceInfo(meta?.device)

  const checkModel = (spec: SubtitleEraserModelSpec) => {
    const p = path.join(modelsDir, spec.filename)
    let present = false
    try {
      present = fs.statSync(p).size >= spec.minBytes
    } catch {
      present = false
    }
    return { present, size_mb: spec.approxSizeMb, filename: spec.filename }
  }

  const totalMb = Math.round(SUBTITLE_ERASER_MODELS.reduce((s, m) => s + m.approxSizeMb, 0))

  return {
    route_a: {
      available: true,
      mode: 'smart_stroke',
      label: '路线 A · 笔画级时空无痕擦除（默认，免安装）',
    },
    route_b: {
      installed,
      install_status: installState.status === 'idle' && installed ? 'completed' : installState.status,
      progress: installed && installState.status === 'idle' ? 100 : installState.progress,
      stage: installed && installState.status === 'idle' ? '已就绪' : installState.stage,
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
      download_size_mb: totalMb,
      models: {
        ppocr_det: checkModel(SUBTITLE_ERASER_MODELS[0]),
        sttn: checkModel(SUBTITLE_ERASER_MODELS[1]),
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

async function runInstallJob(): Promise<SubtitleEraserStatusPayload> {
  const baseDir = resolveSubtitleEraserHome()
  const venvDir = path.join(baseDir, 'venv')
  const venvPy = getVenvPythonPath(baseDir)
  const modelsDir = getModelsDirPath(baseDir)

  installState.status = 'installing'
  installState.progress = 5
  installState.stage = '正在检测本机 Python 环境…'
  installState.error = null
  installState.logs = []

  try {
    const py = findCompatiblePython()
    if (!py.found) {
      throw new Error(
        `未检测到兼容的 Python 3.10–3.13 环境。请先安装 Python 3.12（${py.installHint}），完成后重新点击安装。`,
      )
    }

    await fsp.mkdir(baseDir, { recursive: true })
    await fsp.mkdir(modelsDir, { recursive: true })
    const scriptPath = await ensureSttnEraserScript(baseDir)

    // 1. 创建独立虚拟环境（5% -> 20%）
    installState.stage = `正在创建隔离环境（Python ${py.version}）…`
    installState.progress = 10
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
    installState.progress = 20

    // 2. 安装推理依赖：numpy + opencv-python-headless + onnxruntime + torch（20% -> 55%）
    installState.stage = '正在安装 PyTorch / ONNXRuntime / OpenCV 推理依赖…'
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
      appendInstallLog('优先使用国内高速 PyPI 镜像安装推理依赖…')
      await installPkgs(true)
    } catch (mirrorErr: any) {
      appendInstallLog(`镜像源安装失败，回退官方 PyPI: ${mirrorErr?.message || mirrorErr}`)
      await installPkgs(false)
    }
    installState.progress = 55

    // 3. 下载 PP-OCRv4_det (4.5 MB) & STTN (63.2 MB)（55% -> 92%）
    installState.stage = '正在下载 PP-OCRv4_det 文字检测小模型 (4.5 MB)…'
    await downloadFileWithMirrorFallback(
      SUBTITLE_ERASER_MODELS[0],
      path.join(modelsDir, SUBTITLE_ERASER_MODELS[0].filename),
      55,
      65,
    )

    installState.stage = '正在下载 STTN 时空 Transformer 视频修复模型 (63.2 MB)…'
    await downloadFileWithMirrorFallback(
      SUBTITLE_ERASER_MODELS[1],
      path.join(modelsDir, SUBTITLE_ERASER_MODELS[1].filename),
      65,
      92,
    )

    // 4. 运行自检（加载模型 + 验证硬件加速设备）（92% -> 100%）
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
        scriptVersion: STTN_ERASER_SCRIPT_VERSION,
        device: parsedTest.device || 'cpu',
        torchVersion: parsedTest.torch_version || '',
        onnxruntimeVersion: parsedTest.onnxruntime_version || '',
        installedAt: new Date().toISOString(),
      }, null, 2),
      'utf8',
    )

    installState.status = 'completed'
    installState.progress = 100
    installState.stage = `安装完成（已启用 ${predictDeviceInfo(parsedTest.device).label}）`
    appendInstallLog(`✓ 路线 B AI 去字幕小模型已全部就绪（设备: ${parsedTest.device}）`)
    return await getSubtitleEraserStatus()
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
 * 路线 B：使用本地 PP-OCRv4_det + STTN 时空 Transformer 小模型对裁剪后的字幕条带进行神经修复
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
  if (!isSubtitleEraserRouteBInstalled(baseDir)) {
    throw new Error('路线 B（PP-OCRv4 + STTN AI 高清去字幕小模型）尚未安装下载，请先在界面点击一键安装或执行 ./pds translate install-eraser --wait')
  }
  const bin = ffmpegPath
  if (!bin) throw new Error('FFmpeg 不可用，无法执行路线 B 字幕擦除')

  const w = Math.max(16, opts.w - (opts.w % 2))
  const h = Math.max(16, opts.h - (opts.h % 2))
  await fsp.mkdir(path.dirname(opts.absOutStripVideo), { recursive: true })
  const scriptPath = await ensureSttnEraserScript(baseDir)
  const venvPy = getVenvPythonPath(baseDir)
  const modelsDir = getModelsDirPath(baseDir)

  const tempInStrip = `${opts.absOutStripVideo}.in.mp4`
  try {
    // 1. 仅裁剪字幕条带到临时输入视频
    await execFileAsync(bin, [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-i', opts.absSourceVideo,
      '-vf', `crop=${w}:${h}:${opts.x}:${opts.y}`,
      '-an',
      '-c:v', 'libx264',
      '-preset', 'ultrafast',
      '-crf', '13',
      '-pix_fmt', 'yuv420p',
      tempInStrip,
    ], { timeout: 180_000 })

    // 2. 调用隔离 Python STTN 脚本执行 PP-OCRv4_det + STTN 时空修复
    const pyArgs = [
      scriptPath,
      '--models-dir', modelsDir,
      '--input-strip', tempInStrip,
      '--output-strip', opts.absOutStripVideo,
      '--ffmpeg-bin', bin,
    ]
    if (opts.activeIntervals) {
      pyArgs.push('--intervals-json', JSON.stringify(opts.activeIntervals))
    }
    await runCommandStreaming(venvPy, pyArgs, { timeoutMs: 900_000 })
  } finally {
    await fsp.rm(tempInStrip, { force: true }).catch(() => {})
  }
}
