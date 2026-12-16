/**
 * 服务端生产单文件打包脚本 — backend/src/index.ts → backend/dist/entry/server.mjs
 *
 * 目录深度刻意保持在 backend/dist/entry/（距仓库根 3 级），与源码 src/utils、src/db、src/agents
 * 的相对层级完全一致，确保无环境变量裸跑时 DATA_ROOT / SQLITE_PATH / WORKSPACE_DIR 自动锚定仓库根。
 */
import { build } from 'esbuild'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const outfile = path.resolve(__dirname, '../dist/entry/server.mjs')
fs.mkdirSync(path.dirname(outfile), { recursive: true })

const sharedBanner = {
  js: [
    `import { createRequire as __hbCreateRequire } from 'module'`,
    `import __hbPath from 'path'`,
    `import { fileURLToPath as __hbFileURLToPath } from 'url'`,
    `const require = __hbCreateRequire(import.meta.url)`,
    `var __filename = __hbFileURLToPath(import.meta.url)`,
    `var __dirname = __hbPath.dirname(__filename)`,
  ].join('\n'),
}

await build({
  entryPoints: [path.resolve(__dirname, '../src/index.ts')],
  outfile,
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  sourcemap: true,
  external: ['sharp', 'better-sqlite3', 'ffmpeg-static', 'ffprobe-static'],
  banner: sharedBanner,
  logLevel: 'info',
})

const bundledServer = fs.readFileSync(outfile, 'utf8')
const asyncServerModules = [...bundledServer.matchAll(/__esm\(\{async\s*"([^"]+)"/g)].map(m => m[1])
if (asyncServerModules.length > 0) {
  throw new Error(
    `server.mjs 检测到顶层 await 导致的异步 __esm 模块包装 (${asyncServerModules.join(', ')})，`
    + '存在循环依赖静默死锁风险，请移除相关模块顶层 await 改为显式启动函数调用',
  )
}

// 同步构建单文件独立 CLI（pds.mjs）
await build({
  entryPoints: [path.resolve(__dirname, '../src/cli/pds.ts')],
  outfile: path.resolve(__dirname, '../dist/entry/pds.mjs'),
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  sourcemap: false,
  banner: sharedBanner,
  logLevel: 'info',
})

// 复制内嵌 Blender 5.x 白模构建与渲染脚本目录，确保打包后单文件服务端同样可直连本地 Blender
const blenderSrcDir = path.resolve(__dirname, '../src/services/blender')
const blenderDestDir = path.resolve(__dirname, '../dist/entry/blender')
if (fs.existsSync(blenderSrcDir)) {
  fs.cpSync(blenderSrcDir, blenderDestDir, { recursive: true })
}
