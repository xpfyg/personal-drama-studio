/**
 * Native Local Blender 5.x EEVEE Whitebox Rendering Service
 *
 * 工作台白模预演底层渲染引擎：
 * - 强制要求本机安装 Blender（推荐 Blender 5.3+），无静默降级；
 * - 无头直连 Blender `BLENDER_EEVEE` 硬件渲染，自动产出可编辑 `.blend` 工程 + 高清 MP4 + 12 帧带时间戳质检图。
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import sharp from 'sharp'
import { STORAGE_ROOT } from '../utils/paths.js'
import { ffmpegPath } from '../utils/ffmpeg.js'
import type { ClayScene } from './clay-render.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

export const BLENDER_DOWNLOAD_URL = 'https://www.blender.org/download/'

export interface BlenderEngineStatus {
  available: boolean
  required: true
  engine: 'BLENDER_EEVEE'
  binary_path: string | null
  version: string | null
  install_url: string
}

const versionCache = new Map<string, string>()

function findBlenderInWindowsProgramFiles(): string[] {
  const out: string[] = []
  const roots = [process.env['ProgramFiles'] || 'C:\\Program Files', process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)']
  for (const root of roots) {
    const bfDir = path.join(root, 'Blender Foundation')
    if (!fs.existsSync(bfDir)) continue
    try {
      const entries = fs.readdirSync(bfDir).sort().reverse()
      for (const entry of entries) {
        const exe = path.join(bfDir, entry, 'blender.exe')
        if (fs.existsSync(exe)) out.push(exe)
      }
    } catch { /* ignore */ }
  }
  return out
}

export function detectBlenderBinary(): string | null {
  if (process.env.HUOBAO_SIMULATE_NO_BLENDER === '1') return null

  const candidates: string[] = []
  if (process.env.BLENDER_BIN?.trim()) candidates.push(process.env.BLENDER_BIN.trim())

  if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Blender.app/Contents/MacOS/Blender',
      path.join(os.homedir(), 'Applications/Blender.app/Contents/MacOS/Blender'),
    )
  } else if (process.platform === 'win32') {
    candidates.push(...findBlenderInWindowsProgramFiles())
  } else {
    candidates.push('/usr/bin/blender', '/usr/local/bin/blender', '/snap/bin/blender')
  }

  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p
  }

  try {
    const cmd = process.platform === 'win32' ? 'where' : 'which'
    const found = execFileSync(cmd, ['blender'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      .split(/\r?\n/)
      .map(s => s.trim())
      .find(Boolean)
    if (found && fs.existsSync(found)) return found
  } catch { /* not in PATH */ }

  return null
}

function readBlenderVersion(binaryPath: string): string {
  const cached = versionCache.get(binaryPath)
  if (cached) return cached
  try {
    const out = execFileSync(binaryPath, ['--version'], { encoding: 'utf8', timeout: 8000, stdio: ['ignore', 'pipe', 'ignore'] })
    const first = out.split(/\r?\n/).map(s => s.trim()).find(Boolean) || 'Blender'
    versionCache.set(binaryPath, first)
    return first
  } catch {
    return 'Blender'
  }
}

export function getBlenderEngineStatus(): BlenderEngineStatus {
  const binaryPath = detectBlenderBinary()
  if (!binaryPath) {
    return {
      available: false,
      required: true,
      engine: 'BLENDER_EEVEE',
      binary_path: null,
      version: null,
      install_url: BLENDER_DOWNLOAD_URL,
    }
  }
  return {
    available: true,
    required: true,
    engine: 'BLENDER_EEVEE',
    binary_path: binaryPath,
    version: readBlenderVersion(binaryPath),
    install_url: BLENDER_DOWNLOAD_URL,
  }
}

export function assertBlenderInstalled(): { binaryPath: string; version: string } {
  const st = getBlenderEngineStatus()
  if (!st.available || !st.binary_path) {
    throw new Error(
      `未检测到本机 Blender 引擎。工作台白模预演要求本机必须安装 Blender（推荐 Blender 5.3+，macOS 默认路径 /Applications/Blender.app，或通过环境变量 BLENDER_BIN 指定路径；下载地址 ${BLENDER_DOWNLOAD_URL}）。`,
    )
  }
  return { binaryPath: st.binary_path, version: st.version || 'Blender' }
}

function resolveBlenderDriverPath(): string {
  const candidates = [
    path.join(__dirname, 'blender', 'scene_from_json_driver.py'),
    path.resolve(__dirname, '../../src/services/blender/scene_from_json_driver.py'),
    path.resolve(process.cwd(), 'src/services/blender/scene_from_json_driver.py'),
    path.resolve(process.cwd(), 'backend/src/services/blender/scene_from_json_driver.py'),
  ]
  for (const p of candidates) {
    if (fs.existsSync(p)) return p
  }
  throw new Error('缺少内置 Blender 白模驱动脚本 scene_from_json_driver.py，请检查工作台后端安装完整性。')
}

async function runProcessAsync(
  bin: string,
  args: string[],
  timeoutMs: number,
  label: string,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      try { child.kill('SIGKILL') } catch {}
    }, timeoutMs)

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString()
      if (stdout.length > 8000) stdout = stdout.slice(-8000)
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString()
      if (stderr.length > 8000) stderr = stderr.slice(-8000)
    })
    child.on('error', (err) => {
      clearTimeout(timer)
      reject(new Error(`${label} 启动失败: ${err.message}`))
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (timedOut) {
        reject(new Error(`${label} 渲染超时（>${Math.round(timeoutMs / 1000)}s）`))
      } else if (code === 0) {
        resolve({ stdout, stderr })
      } else {
        const tail = (stderr || stdout).slice(-500)
        reject(new Error(`${label} 失败 (exit ${code}): ${tail}`))
      }
    })
  })
}

async function buildTimestampedContactSheetFromFrames(
  framePaths: string[],
  fps: number,
  outAbsPath: string,
  maxCells = 12,
): Promise<boolean> {
  if (!framePaths.length) return false
  const total = framePaths.length
  const count = Math.min(maxCells, total)
  const indices: number[] = []
  for (let i = 0; i < count; i++) {
    indices.push(Math.round((i * (total - 1)) / Math.max(1, count - 1)))
  }

  const firstMeta = await sharp(framePaths[indices[0]]).metadata()
  const sw = firstMeta.width || 720
  const sh = firstMeta.height || 1280
  const portrait = sh > sw
  const cols = count >= 8 ? 4 : Math.max(1, count)
  const rows = Math.ceil(count / cols)
  const tw = portrait ? 270 : 480
  const th = Math.round(tw * (sh / Math.max(1, sw)))

  const composites: sharp.OverlayOptions[] = []
  for (let cellIdx = 0; cellIdx < indices.length; cellIdx++) {
    const fIdx = indices[cellIdx]
    const fPath = framePaths[fIdx]
    const row = Math.floor(cellIdx / cols)
    const col = cellIdx % cols
    const left = col * tw
    const top = row * th
    const cellBuf = await sharp(fPath).resize(tw, th, { fit: 'cover' }).png().toBuffer()
    composites.push({ input: cellBuf, left, top })

    const tSec = (fIdx / Math.max(1, fps)).toFixed(2)
    const label = `f${String(fIdx + 1).padStart(3, '0')} | ${tSec}s`
    const badgeSvg = Buffer.from(
      `<svg width="118" height="22" xmlns="http://www.w3.org/2000/svg">` +
      `<rect x="0" y="0" width="118" height="22" rx="4" fill="rgba(12,16,24,0.84)"/>` +
      `<text x="8" y="15" font-family="monospace, sans-serif" font-size="11" font-weight="600" fill="#f1f5f9">${label}</text>` +
      `</svg>`,
    )
    composites.push({ input: badgeSvg, left: left + 6, top: top + 6 })
  }

  await fsp.mkdir(path.dirname(outAbsPath), { recursive: true })
  await sharp({
    create: {
      width: cols * tw,
      height: rows * th,
      channels: 3,
      background: { r: 18, g: 22, b: 30 },
    },
  })
    .composite(composites)
    .jpeg({ quality: 88 })
    .toFile(outAbsPath)
  return fs.existsSync(outAbsPath)
}

export async function renderClaySceneViaBlenderEevee(
  scene: ClayScene,
  opts: {
    fps: number
    outMp4AbsPath: string
    projectSlug: string
    eeveeSamples?: number
  },
): Promise<{
  blendRelUrl: string
  blendAbsPath: string
  contactSheetRelUrl: string | null
  blenderVersion: string
}> {
  const { binaryPath, version } = assertBlenderInstalled()
  const driverPath = resolveBlenderDriverPath()

  const projectDir = path.join(STORAGE_ROOT, 'clay-projects', opts.projectSlug)
  await fsp.mkdir(projectDir, { recursive: true })
  const blendFilename = `${opts.projectSlug}.blend`
  const blendAbsPath = path.join(projectDir, blendFilename)
  const blendRelUrl = `static/clay-projects/${opts.projectSlug}/${blendFilename}`

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hb-blender-clay-'))
  const framesDir = path.join(tmpDir, 'frames')
  const sceneJsonPath = path.join(tmpDir, 'scene.json')
  const driverArgsPath = path.join(tmpDir, 'driver_args.json')

  try {
    await fsp.mkdir(framesDir, { recursive: true })
    await fsp.writeFile(sceneJsonPath, JSON.stringify(scene, null, 2), 'utf8')
    await fsp.writeFile(
      driverArgsPath,
      JSON.stringify({
        scene_json_path: sceneJsonPath,
        blend_out_path: blendAbsPath,
        frames_dir: framesDir,
        fps: opts.fps,
        eevee_samples: opts.eeveeSamples ?? 8,
      }),
      'utf8',
    )

    await runProcessAsync(
      binaryPath,
      ['-b', '--factory-startup', '-P', driverPath, '--', driverArgsPath],
      8 * 60_000,
      'Blender 5.x EEVEE 白模渲染',
    )

    const frameFiles = (await fsp.readdir(framesDir))
      .filter(f => /^frame_\d+\.png$/i.test(f))
      .sort()
      .map(f => path.join(framesDir, f))

    if (!frameFiles.length) {
      throw new Error('Blender EEVEE 渲染未产出 PNG 帧序列，请检查场景参数或本机 Blender 环境。')
    }

    await fsp.mkdir(path.dirname(opts.outMp4AbsPath), { recursive: true })
    const ffBin = ffmpegPath || 'ffmpeg'
    await runProcessAsync(
      ffBin,
      [
        '-y',
        '-framerate', String(opts.fps),
        '-start_number', '1',
        '-i', path.join(framesDir, 'frame_%04d.png'),
        '-c:v', 'libx264',
        '-preset', 'fast',
        '-crf', '18',
        '-pix_fmt', 'yuv420p',
        '-movflags', '+faststart',
        opts.outMp4AbsPath,
      ],
      120_000,
      'FFmpeg 白模 MP4 编码',
    )

    let contactSheetRelUrl: string | null = null
    try {
      const sheetName = `clay-sheet-${opts.projectSlug}.jpg`
      const sheetAbs = path.join(STORAGE_ROOT, 'qa', sheetName)
      const ok = await buildTimestampedContactSheetFromFrames(frameFiles, opts.fps, sheetAbs, 12)
      if (ok) contactSheetRelUrl = `static/qa/${sheetName}`
    } catch {
      contactSheetRelUrl = null
    }

    return {
      blendRelUrl,
      blendAbsPath,
      contactSheetRelUrl,
      blenderVersion: version,
    }
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
  }
}
