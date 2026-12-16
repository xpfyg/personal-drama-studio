/**
 * esbuild 打包后端 — backend/src → desktop/build/backend.mjs（单文件 ESM）
 *
 * - format esm：backend 顶层 await initDb() 要求 ESM
 * - external 四件套：sharp / better-sqlite3（原生模块，electron-builder 按
 *   Electron ABI 重编并 asarUnpack）、ffmpeg-static / ffprobe-static（postinstall
 *   下载的二进制，且 ffmpeg.ts 经 createRequire 动态引入，无法静态打包）
 * - banner 注入 createRequire：externals 在 ESM 产物里经 require 解析到
 *   desktop/node_modules（与主应用同 ABI 的副本）
 */
import { build } from 'esbuild'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const enableSourcemap = process.env.HUOBAO_SOURCEMAP === '1'
const backendOutfile = path.resolve(__dirname, '../build/backend.mjs')

const sharedBanner = {
  // esbuild 打 CJS→ESM 不垫片 __dirname/__filename/require（fluent-ffmpeg 等依赖），
  // 在产物顶层统一注入；__dirname 指向 build/ 目录，仅 presets 等未用到的模块相对路径受影响
  js: [
    `import { createRequire as __hbCreateRequire } from 'module'`,
    `import __hbPath from 'path'`,
    `import { fileURLToPath as __hbFileURLToPath } from 'url'`,
    `const require = __hbCreateRequire(import.meta.url)`,
    // 用 var：esbuild 对部分 CJS 依赖也会生成 var __filename，重复声明合法
    `var __filename = __hbFileURLToPath(import.meta.url)`,
    `var __dirname = __hbPath.dirname(__filename)`,
  ].join('\n'),
}

await build({
  entryPoints: [path.resolve(__dirname, '../../backend/src/index.ts')],
  outfile: backendOutfile,
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  minifyWhitespace: true,
  minifySyntax: true,
  keepNames: true,
  sourcemap: enableSourcemap,
  external: ['sharp', 'better-sqlite3', 'ffmpeg-static', 'ffprobe-static'],
  banner: sharedBanner,
  logLevel: 'info',
})

if (!enableSourcemap) {
  fs.rmSync(`${backendOutfile}.map`, { force: true })
}

// 打包期硬门禁：禁止出现 esbuild async __esm 顶层 await 包装，防止循环依赖触发启动静默死锁
const bundledBackend = fs.readFileSync(backendOutfile, 'utf8')
const asyncEsmModules = [...bundledBackend.matchAll(/__esm\(\{async\s*"([^"]+)"/g)].map(m => m[1])
if (asyncEsmModules.length > 0) {
  throw new Error(
    `backend.mjs 检测到顶层 await 导致的异步 __esm 模块包装 (${asyncEsmModules.join(', ')})，`
    + '存在循环依赖静默死锁风险，请移除相关模块顶层 await 改为显式启动函数调用',
  )
}

// 单文件独立 CLI（零原生依赖），供安装包用户外部 Agent 免源码调用
await build({
  entryPoints: [path.resolve(__dirname, '../../backend/src/cli/pds.ts')],
  outfile: path.resolve(__dirname, '../build/pds.mjs'),
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  minifyWhitespace: true,
  minifySyntax: true,
  keepNames: true,
  sourcemap: false,
  banner: sharedBanner,
  logLevel: 'info',
})
