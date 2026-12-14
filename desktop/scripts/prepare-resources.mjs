/**
 * 打包资源准备 — 组装 desktop/resources/（electron-builder extraResources 的来源）
 *
 * 1. frontend/           ← nuxt generate 产物（.output/public，含 index.html）
 * 2. workspace-template/ ← backend/workspace（skills + prompts，首启动拷入 userData）
 * 3. bin-<os>-<arch>/    ← ffmpeg/ffprobe 按平台与架构分目录（electron-builder 宏各取所需，
 *                          避免 mac 包带 exe、win 包带 mac 二进制白白 +144MB）
 */
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import { createRequire } from 'module'
import { createGunzip } from 'node:zlib'
import { pipeline } from 'node:stream/promises'
import { Readable } from 'node:stream'
import { prepareMacMedia } from './prepare-mac-media.mjs'
import { assertWindowsX64 } from './validate-windows-package.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DESKTOP = path.resolve(__dirname, '..')
const REPO = path.resolve(DESKTOP, '..')
const RES = path.join(DESKTOP, 'resources')

fs.rmSync(RES, { recursive: true, force: true })
fs.mkdirSync(RES, { recursive: true })

// 1. 前端静态产物（强制校验为生产构建，防止本地同时开着 nuxt dev 污染 .nuxt 导致打包白屏）
const frontendSrc = path.join(REPO, 'frontend', '.output', 'public')
const indexHtmlPath = path.join(frontendSrc, 'index.html')
if (!fs.existsSync(indexHtmlPath)) {
  console.error('缺少前端产物：请先在 frontend/ 执行 npm run generate')
  process.exit(1)
}
const indexHtml = fs.readFileSync(indexHtmlPath, 'utf8')
if (indexHtml.includes('/@vite/client') || indexHtml.includes('/node_modules/nuxt/')) {
  console.error(
    '前端产物疑似被开发模式（nuxt dev）污染：index.html 包含 @vite/client 或 node_modules/nuxt/ 路径。'
    + '请先停止 nuxt dev，清理 frontend/.nuxt 与 frontend/.output 后重新执行 npm run generate。',
  )
  process.exit(1)
}
const entryMatch = indexHtml.match(/src="(\/_nuxt\/[^"]+\.js)"/)
if (!entryMatch || !fs.existsSync(path.join(frontendSrc, entryMatch[1].replace(/^\//, '')))) {
  console.error(`前端产物缺少有效的生产入口脚本（index.html 解析结果: ${entryMatch?.[1] ?? '无'}）`)
  process.exit(1)
}
fs.cpSync(frontendSrc, path.join(RES, 'frontend'), { recursive: true })
console.log('resources/frontend ✓')

// 2. workspace 模板（skills 技能 + prompts 提示词）
const workspaceSrc = path.join(REPO, 'backend', 'workspace')
fs.cpSync(workspaceSrc, path.join(RES, 'workspace-template'), { recursive: true })
console.log('resources/workspace-template ✓')

// 2b. 内置离线精选媒体（配乐 / 音色 / 音效）
const curatedMediaSrc = path.join(REPO, 'backend', 'assets', 'curated')
if (fs.existsSync(curatedMediaSrc)) {
  fs.cpSync(curatedMediaSrc, path.join(RES, 'curated-media'), { recursive: true })
  console.log('resources/curated-media ✓')
} else {
  console.warn('提示: 未找到 backend/assets/curated，跳过内置媒体拷贝')
}

// 2c. 外部 Agent 技能包（.agents/skills）与独立 pds CLI bundle
const agentSkillsSrc = path.join(REPO, '.agents', 'skills')
if (fs.existsSync(agentSkillsSrc)) {
  fs.cpSync(agentSkillsSrc, path.join(RES, 'agent-skills'), {
    recursive: true,
    filter: (src) => {
      const base = path.basename(src)
      return base !== '.DS_Store' && base !== '__pycache__' && !base.endsWith('.pyc')
    },
  })
  console.log('resources/agent-skills ✓')
} else {
  console.warn('提示: 未找到 .agents/skills，跳过外部 Agent 技能包拷贝')
}

const pdsCliSrc = path.join(DESKTOP, 'build', 'pds.mjs')
if (!fs.existsSync(pdsCliSrc)) {
  console.error('缺少 pds CLI 产物：请先在 desktop/ 执行 npm run build:backend')
  process.exit(1)
}
fs.mkdirSync(path.join(RES, 'pds-cli'), { recursive: true })
fs.copyFileSync(pdsCliSrc, path.join(RES, 'pds-cli', 'pds.mjs'))
console.log('resources/pds-cli/pds.mjs ✓')

// 3. macOS 两种架构独立准备；ffprobe-static 的 arm64 目录实际可能含 x64 二进制，
//    因此两种媒体工具统一使用 ffmpeg-static 对应版本的官方发布产物。
const req = createRequire(import.meta.url)
if (process.platform === 'darwin') await prepareMacMedia(DESKTOP, RES)
const binWin = path.join(RES, 'bin-win-x64')
fs.mkdirSync(binWin, { recursive: true })

// 3b. Windows 二进制（原生 Windows CI 或 PREPARE_WIN_MEDIA=1 时自动准备；非 win 宿主且未要求时缺失仅警告）
const winBinDir = path.join(DESKTOP, 'build', 'win-bin')
const ffmpegWinCache = path.join(winBinDir, 'ffmpeg.exe')
const ffprobeWinCache = path.join(winBinDir, 'ffprobe.exe')
const needWinMedia = process.platform === 'win32' || process.env.PREPARE_WIN_MEDIA === '1'
const ffmpegReleaseTag = req('ffmpeg-static/package.json')['ffmpeg-static']['binary-release-tag']

async function downloadWinMediaBinary(toolName, destPath) {
  fs.mkdirSync(path.dirname(destPath), { recursive: true })
  const tempPath = `${destPath}.part`
  const url = `https://github.com/eugeneware/ffmpeg-static/releases/download/${ffmpegReleaseTag}/${toolName}-win32-x64.gz`
  console.log(`[media] downloading ${toolName}.exe for win32-x64 (${ffmpegReleaseTag})`)
  try {
    const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(300_000) })
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} downloading ${url}`)
    await pipeline(Readable.fromWeb(res.body), createGunzip(), fs.createWriteStream(tempPath))
    assertWindowsX64(tempPath)
    fs.renameSync(tempPath, destPath)
  } finally {
    fs.rmSync(tempPath, { force: true })
  }
}

let ffmpegWinSrc = fs.existsSync(ffmpegWinCache) ? ffmpegWinCache : ''
if (!ffmpegWinSrc && process.platform === 'win32') {
  try {
    const nativeFfmpeg = req('ffmpeg-static')
    if (nativeFfmpeg && fs.existsSync(nativeFfmpeg)) ffmpegWinSrc = nativeFfmpeg
  } catch { /* ignore */ }
}
if (!ffmpegWinSrc && needWinMedia) {
  await downloadWinMediaBinary('ffmpeg', ffmpegWinCache)
  ffmpegWinSrc = ffmpegWinCache
}

let ffprobeWinSrc = path.join(path.dirname(req.resolve('ffprobe-static/package.json')), 'bin', 'win32', 'x64', 'ffprobe.exe')
if (!fs.existsSync(ffprobeWinSrc)) {
  if (fs.existsSync(ffprobeWinCache)) {
    ffprobeWinSrc = ffprobeWinCache
  } else if (needWinMedia) {
    await downloadWinMediaBinary('ffprobe', ffprobeWinCache)
    ffprobeWinSrc = ffprobeWinCache
  }
}

if (!ffmpegWinSrc) {
  console.warn('提示: 缺少 build/win-bin/ffmpeg.exe，Windows 包将无法内置 ffmpeg。' +
    `可设置 PREPARE_WIN_MEDIA=1 自动下载或手动获取: https://github.com/eugeneware/ffmpeg-static/releases/download/${ffmpegReleaseTag}/ffmpeg-win32-x64.gz`)
}
if (ffmpegWinSrc && fs.existsSync(ffmpegWinSrc) && fs.existsSync(ffprobeWinSrc)) {
  assertWindowsX64(ffmpegWinSrc)
  assertWindowsX64(ffprobeWinSrc)
  fs.copyFileSync(ffmpegWinSrc, path.join(binWin, 'ffmpeg.exe'))
  fs.copyFileSync(ffprobeWinSrc, path.join(binWin, 'ffprobe.exe'))
  console.log('resources/bin-win-x64 ✓')
}
