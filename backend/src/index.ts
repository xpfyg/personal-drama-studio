import 'dotenv/config'
import { configureGlobalHttpDispatcher } from './utils/http-client.js'
import { serve } from '@hono/node-server'
import { serveStatic } from '@hono/node-server/serve-static'
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

import dramas from './routes/dramas.js'
import episodes from './routes/episodes.js'
import storyboards from './routes/storyboards.js'
import scenes from './routes/scenes.js'
import characters from './routes/characters.js'
import tasks from './routes/tasks.js'
import upload from './routes/upload.js'
import aiConfigs, { aiProviders } from './routes/aiConfigs.js'
import stylePresets from './routes/stylePresets.js'
import prompts from './routes/prompts.js'
import agent from './routes/agent.js'
import assistant from './routes/assistant.js'
import merge from './routes/merge.js'
import timeline from './routes/timeline.js'
import voiceLibrary from './routes/voiceLibrary.js'
import qa from './routes/qa.js'
import skills from './routes/skills.js'
import props from './routes/props.js'
import settings from './routes/settings.js'
import storage from './routes/storage.js'
import serverUpdate from './routes/serverUpdate.js'
import replace from './routes/replace.js'
import remake from './routes/remake.js'
import castAssets from './routes/castAssets.js'
import auth from './routes/auth.js'
import { apiAuthMiddleware, staticAuthMiddleware } from './middleware/auth.js'
import { requestLogger, errorHandler } from './middleware/logger.js'
import { resumeInterruptedTasks } from './services/generation.js'
import { resumeInterruptedVideoChains } from './services/video-chain.js'
import { resumeInterruptedReplaceTasks } from './services/replace/runner.js'
import { resumeInterruptedRemakeTasks } from './services/remake/runner.js'
import { resumePendingArkAssetPolls } from './services/volcengine-ark-assets.js'
import { registerInternalAppFetch } from './services/pds-client.js'
import { recoverStaleAssistantSessions } from './services/assistant-runner.js'
import { DATA_ROOT } from './utils/paths.js'
import { writeRuntimeManifest } from './utils/runtime-manifest.js'
import { ensureStartupMysqlImport } from './db/index.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
// 兼容 tsx src/index.ts（上两级）与 node dist/entry/server.mjs（上三级）两种运行深度
const candidateTwoUp = path.resolve(__dirname, '../..')
const projectRoot = path.basename(candidateTwoUp) === 'backend'
  ? path.resolve(__dirname, '../../..')
  : candidateTwoUp

const httpCfg = configureGlobalHttpDispatcher()
console.log(`🌐 HTTP dispatcher ready (connectTimeout=${httpCfg.connectTimeoutMs}ms, headersTimeout=${httpCfg.headersTimeoutMs}ms, proxy=${httpCfg.proxyEnabled ? 'env' : 'direct'})`)

const app = new Hono()

// Middleware
app.use('*', cors({
  origin: ['http://localhost:3013', 'http://localhost:5679'],
  credentials: true,
}))
app.use('*', requestLogger)
app.use('*', errorHandler)

// Health check（version 供部署巡检/更新检查核对当前运行版本，dataDir 供 pds CLI 自动校准真实数据目录）
app.get('/api/v1/health', (c) => c.json({
  status: 'ok',
  version: process.env.HUOBAO_VERSION || undefined,
  dataDir: DATA_ROOT,
  timestamp: new Date().toISOString(),
}))

// API routes
const api = new Hono()
api.use('*', apiAuthMiddleware)
api.route('/auth', auth)
api.route('/dramas', dramas)
api.route('/episodes', episodes)
api.route('/storyboards', storyboards)
api.route('/scenes', scenes)
api.route('/characters', characters)
api.route('/tasks', tasks)
api.route('/upload', upload)
api.route('/ai-configs', aiConfigs)
api.route('/ai-providers', aiProviders)
api.route('/style-presets', stylePresets)
api.route('/prompts', prompts)
api.route('/agent', agent)
api.route('/assistant', assistant)
api.route('/merge', merge)
api.route('/timeline', timeline)
api.route('/voice-library', voiceLibrary)
api.route('/qa', qa)
api.route('/skills', skills)
api.route('/props', props)
api.route('/storage', storage)
api.route('/settings', settings)
api.route('/server-update', serverUpdate)
api.route('/replace', replace)
api.route('/remake', remake)
api.route('/cast-assets', castAssets)

app.route('/api/v1', api)
registerInternalAppFetch(app.fetch)

// Serve static files (storage)
// 生成的图片/视频按 uuid 命名、内容不变，标记为 immutable 让浏览器长缓存
app.use('/static/*', staticAuthMiddleware)
app.use('/static/*', async (c, next) => {
  await next()
  if (c.res.ok) c.header('Cache-Control', 'public, max-age=31536000, immutable')
})
app.use('/static/*', serveStatic({ root: DATA_ROOT }))
// 静态媒体或 API 未命中时直接返回 404，严禁穿透到底部前端 SPA index.html 回退页导致下载到 HTML
app.all('/static/*', (c) => c.json({ code: 404, message: 'Static media file not found' }, 404))
app.all('/api/*', (c) => c.json({ code: 404, message: 'API endpoint not found' }, 404))

// Serve frontend (production build) — 桌面版由主进程注入 FRONTEND_DIST（resources/frontend）；
// 本地服务优先取 nuxt generate 最新产物 frontend/.output/public（回退历史 frontend/dist）
function resolveFrontendDistDir(): string {
  if (process.env.FRONTEND_DIST) return process.env.FRONTEND_DIST
  const nuxtPublicDir = path.join(projectRoot, 'frontend', '.output', 'public')
  const legacyDistDir = path.join(projectRoot, 'frontend', 'dist')
  const nuxtIndex = path.join(nuxtPublicDir, 'index.html')
  const legacyIndex = path.join(legacyDistDir, 'index.html')
  const hasNuxt = fs.existsSync(nuxtIndex)
  const hasLegacy = fs.existsSync(legacyIndex)
  if (hasNuxt && hasLegacy) {
    return fs.statSync(nuxtIndex).mtimeMs >= fs.statSync(legacyIndex).mtimeMs ? nuxtPublicDir : legacyDistDir
  }
  if (hasNuxt) return nuxtPublicDir
  return legacyDistDir
}
const distPath = resolveFrontendDistDir()
app.use('*', serveStatic({ root: distPath }))
app.get('*', serveStatic({ root: distPath, path: 'index.html' }))

const port = Number(process.env.PORT || 5679)
const isDesktop = process.env.HUOBAO_DESKTOP === '1'
let serverListening = false

process.on('uncaughtException', (err) => {
  console.error('[backend uncaughtException]', err)
  if (!serverListening) process.exit(1)
})
process.on('unhandledRejection', (reason) => {
  console.error('[backend unhandledRejection]', reason)
  if (!serverListening) process.exit(1)
})

async function bootstrapServer() {
  await ensureStartupMysqlImport()
  console.log(`🚀 Tuotu Drama Studio server on http://localhost:${port}`)

  const server = serve(
    {
      fetch: app.fetch,
      port,
      ...(isDesktop ? { hostname: '127.0.0.1' } : {}),
    },
    (info) => {
      serverListening = true
      writeRuntimeManifest({
        port: info?.port || port,
        dataDir: DATA_ROOT,
        version: process.env.HUOBAO_VERSION || undefined,
        mode: isDesktop ? 'desktop' : 'server',
      })
      // 端口就绪后在后台恢复中断任务，避免上游网络探测阻塞桌面端 /api/v1/health 首屏加载
      void (async () => {
        await recoverStaleAssistantSessions()
        await resumeInterruptedTasks()
        await resumeInterruptedVideoChains()
        await resumeInterruptedReplaceTasks()
        await resumeInterruptedRemakeTasks()
        resumePendingArkAssetPolls()
      })().catch((err) => {
        console.error('⚠️ 启动后恢复中断任务异常:', err?.message || err)
      })
    },
  )

  server.on('error', (err) => {
    console.error('[backend server error]', err)
    if (!serverListening) process.exit(1)
  })
}

bootstrapServer().catch((err) => {
  console.error('[backend fatal startup error]', err)
  process.exit(1)
})
