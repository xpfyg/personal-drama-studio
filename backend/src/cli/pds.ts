#!/usr/bin/env tsx
/**
 * 拓途短剧工作台 CLI（pds）
 * 面向 Agent 与终端用户的全流程接管入口，直连本地后端 /api/v1/*（保持与 Web UI 队列及状态 100% 同步）。
 */
import 'dotenv/config'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  pdsManageAsset,
  pdsManageBgmExtra,
  pdsManageProject,
  pdsManageSfx,
  pdsManageStoryboard,
  pdsManageStudio,
  pdsManageVoices,
} from '../services/pds-studio-ops.js'
import {
  buildRemakeEpisodeRenderSummary,
  sanitizeRemakeDetailForAgent,
  sanitizeRemakeTakeForAgent,
} from '../services/remake/agent-view.js'
import { readRuntimeManifest } from '../utils/runtime-manifest.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PROJECT_ROOT = path.resolve(__dirname, '../../..')
const DEFAULT_BASE_URL = (process.env.PDS_BASE_URL || `http://localhost:${process.env.PORT || 5679}`).replace(/\/+$/, '')
let resolvedDataDir = process.env.HUOBAO_DATA_DIR?.trim() || path.join(PROJECT_ROOT, 'data')

async function probeHealthDataDir(baseUrl: string): Promise<{ reachable: boolean; dataDir?: string }> {
  try {
    const resp = await fetch(`${baseUrl.replace(/\/+$/, '')}/api/v1/health`, {
      signal: AbortSignal.timeout(1500),
    })
    if (!resp.ok) return { reachable: false }
    const json: any = await resp.json().catch(() => null)
    const serverDataDir = typeof json?.dataDir === 'string' && json.dataDir.trim()
      ? json.dataDir.trim()
      : undefined
    return {
      reachable: true,
      dataDir: serverDataDir && fs.existsSync(serverDataDir) ? serverDataDir : undefined,
    }
  } catch {
    return { reachable: false }
  }
}

async function resolveCliConnection(flags: Record<string, string | boolean>): Promise<{ baseUrl: string; dataDir: string }> {
  const envDataDir = process.env.HUOBAO_DATA_DIR?.trim()
  const fallbackDataDir = path.join(PROJECT_ROOT, 'data')
  const explicitUrl = flagStr(flags, 'base-url') || process.env.PDS_BASE_URL?.trim()
  if (explicitUrl) {
    const baseUrl = explicitUrl.replace(/\/+$/, '')
    const health = !envDataDir && isLocalClientUrl(baseUrl) ? await probeHealthDataDir(baseUrl) : { reachable: false }
    return {
      baseUrl,
      dataDir: envDataDir || health.dataDir || fallbackDataDir,
    }
  }
  if (process.env.PORT?.trim()) {
    const baseUrl = `http://localhost:${process.env.PORT.trim()}`
    const health = !envDataDir ? await probeHealthDataDir(baseUrl) : { reachable: false }
    return {
      baseUrl,
      dataDir: envDataDir || health.dataDir || fallbackDataDir,
    }
  }
  const manifest = readRuntimeManifest()
  if (manifest?.baseUrl) {
    const health = await probeHealthDataDir(manifest.baseUrl)
    if (health.reachable) {
      const validManifestDataDir = manifest.dataDir && fs.existsSync(manifest.dataDir)
        ? manifest.dataDir
        : undefined
      return {
        baseUrl: manifest.baseUrl,
        dataDir: envDataDir || health.dataDir || validManifestDataDir || fallbackDataDir,
      }
    }
  }
  const defaultHealth = !envDataDir ? await probeHealthDataDir(DEFAULT_BASE_URL) : { reachable: false }
  return {
    baseUrl: DEFAULT_BASE_URL,
    dataDir: envDataDir || defaultHealth.dataDir || fallbackDataDir,
  }
}

interface ParsedArgs {
  positionals: string[]
  flags: Record<string, string | boolean>
}

function parseCliArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = []
  const flags: Record<string, string | boolean> = {}
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=')
      if (eqIdx > 2) {
        flags[token.slice(2, eqIdx)] = token.slice(eqIdx + 1)
      } else {
        const key = token.slice(2)
        const next = argv[i + 1]
        if (next !== undefined && !next.startsWith('--')) {
          flags[key] = next
          i++
        } else {
          flags[key] = true
        }
      }
    } else {
      positionals.push(token)
    }
  }
  return { positionals, flags }
}

function flagStr(flags: Record<string, string | boolean>, key: string): string | undefined {
  const v = flags[key]
  return typeof v === 'string' ? v : undefined
}

function flagNum(flags: Record<string, string | boolean>, key: string): number | undefined {
  const s = flagStr(flags, key)
  if (s === undefined) return undefined
  const n = Number(s)
  return Number.isFinite(n) ? n : undefined
}

function flagBool(flags: Record<string, string | boolean>, key: string): boolean {
  const v = flags[key]
  return v === true || v === 'true' || v === '1'
}

class ApiError extends Error {
  status: number
  errorCode?: string
  activationUrl?: string
  payload?: any

  constructor(message: string, status: number, payload?: any) {
    super(message)
    this.status = status
    this.errorCode = payload?.error_code || payload?.code
    this.activationUrl = payload?.activation_url
    this.payload = payload
  }
}

class StudioClient {
  baseUrl: string
  token?: string

  constructor(baseUrl: string) {
    this.baseUrl = baseUrl.replace(/\/+$/, '')
    this.token = (process.env.HUOBAO_ACCESS_TOKEN || process.env.PDS_ACCESS_TOKEN || '').trim() || undefined
  }

  headers(withJson = false): Record<string, string> {
    const h: Record<string, string> = {}
    if (this.token) h.Authorization = `Bearer ${this.token}`
    if (withJson) h['Content-Type'] = 'application/json'
    return h
  }

  async request<T = any>(method: string, apiPath: string, body?: any, timeoutMs = 180_000): Promise<T> {
    const url = `${this.baseUrl}/api/v1${apiPath.startsWith('/') ? apiPath : `/${apiPath}`}`
    const resp = await fetch(url, {
      method,
      headers: this.headers(body !== undefined),
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    })
    const text = await resp.text()
    let json: any = null
    try { json = JSON.parse(text) } catch {}

    if (!resp.ok) {
      const msg = json?.message || json?.error || text.slice(0, 300) || `HTTP ${resp.status}`
      throw new ApiError(msg, resp.status, json)
    }
    if (json && typeof json === 'object' && 'data' in json) {
      return json.data as T
    }
    return json as T
  }

  async requestText(method: string, apiPath: string, timeoutMs = 60_000): Promise<string> {
    const url = `${this.baseUrl}/api/v1${apiPath.startsWith('/') ? apiPath : `/${apiPath}`}`
    const resp = await fetch(url, {
      method,
      headers: this.headers(false),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const text = await resp.text()
    if (!resp.ok) {
      let json: any = null
      try { json = JSON.parse(text) } catch {}
      const msg = json?.message || json?.error || text.slice(0, 300) || `HTTP ${resp.status}`
      throw new ApiError(msg, resp.status, json)
    }
    return text
  }

  async uploadMultipartFile<T = any>(
    apiPath: string,
    absFilePath: string,
    fieldName = 'file',
    timeoutMs = 600_000,
  ): Promise<T> {
    const url = `${this.baseUrl}/api/v1${apiPath.startsWith('/') ? apiPath : `/${apiPath}`}`
    const blob = await fs.openAsBlob(absFilePath)
    const form = new FormData()
    form.append(fieldName, blob, path.basename(absFilePath))
    const resp = await fetch(url, {
      method: 'POST',
      headers: this.headers(false),
      body: form,
      signal: AbortSignal.timeout(timeoutMs),
    })
    const text = await resp.text()
    let json: any = null
    try { json = JSON.parse(text) } catch {}
    if (!resp.ok) {
      const msg = json?.message || json?.error || text.slice(0, 300) || `HTTP ${resp.status}`
      throw new ApiError(msg, resp.status, json)
    }
    if (json && typeof json === 'object' && 'data' in json) {
      return json.data as T
    }
    return json as T
  }

  async downloadStaticFile(relPath: string, destAbsPath: string, timeoutMs = 300_000): Promise<void> {
    const cleanRel = relPath
      .replace(/^\/+/, '')
      .replace(/^(?:storage|static)\//, '')
    const url = `${this.baseUrl}/static/${cleanRel}`
    const resp = await fetch(url, {
      method: 'GET',
      headers: this.headers(false),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!resp.ok) {
      throw new ApiError(`下载文件失败 (${resp.status}): ${url}`, resp.status)
    }
    const contentType = String(resp.headers.get('content-type') || '').toLowerCase()
    if (contentType.includes('text/html') && !/\.html?$/i.test(destAbsPath)) {
      throw new ApiError(`下载媒体文件异常：服务端返回了 HTML 页面而非媒体数据 (${url})`, 502)
    }
    const buf = Buffer.from(await resp.arrayBuffer())
    fs.mkdirSync(path.dirname(destAbsPath), { recursive: true })
    fs.writeFileSync(destAbsPath, buf)
  }

  async streamAgent(agentType: string, payload: Record<string, any>): Promise<{ text: string; toolCalls: string[] }> {
    const url = `${this.baseUrl}/api/v1/agent/${agentType}/stream`
    const resp = await fetch(url, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(300_000),
    })
    if (!resp.ok) {
      const t = await resp.text()
      throw new ApiError(`Agent ${agentType} 请求失败 (${resp.status}): ${t.slice(0, 240)}`, resp.status)
    }
    const raw = await resp.text()
    let finalText = ''
    const toolCalls: string[] = []
    for (const block of raw.split('\n\n')) {
      const dataLine = block.split('\n').find(l => l.startsWith('data:'))
      if (!dataLine) continue
      const dataStr = dataLine.slice(5).trim()
      if (!dataStr || dataStr === '[DONE]') continue
      try {
        const evt = JSON.parse(dataStr)
        if (evt.type === 'text-delta' && typeof evt.delta === 'string') finalText += evt.delta
        if (evt.type === 'done' && typeof evt.text === 'string' && !finalText) finalText = evt.text
        if (evt.type === 'tool-call' && evt.tool) toolCalls.push(String(evt.tool))
        if (evt.type === 'error') throw new Error(evt.message || 'Agent 执行出错')
      } catch (e: any) {
        if (e instanceof Error && e.message !== 'Unexpected end of JSON input' && !e.message.includes('JSON')) throw e
      }
    }
    return { text: finalText.trim(), toolCalls }
  }
}

async function sleep(ms: number) {
  await new Promise(r => setTimeout(r, ms))
}

async function waitForTaskIds(client: StudioClient, taskIds: number[], timeoutMs: number | null = null) {
  const pending = new Set(taskIds.filter(id => Number.isInteger(id) && id > 0))
  const completed: any[] = []
  const failed: any[] = []
  const deadline = (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0)
    ? (Date.now() + timeoutMs)
    : null

  while (pending.size > 0 && (deadline === null || Date.now() < deadline)) {
    for (const id of [...pending]) {
      let task: any = null
      try {
        task = await client.request<any>('GET', `/tasks/${id}`)
      } catch (err: any) {
        if (err instanceof ApiError && err.status === 404) {
          pending.delete(id)
          failed.push({ id, status: 'failed', error_msg: '任务记录不存在' })
          continue
        }
        throw err
      }
      const status = String(task?.status || '').toLowerCase()
      if (status === 'completed' || status === 'succeeded') {
        pending.delete(id)
        completed.push(task)
      } else if (status === 'failed' || status === 'error') {
        pending.delete(id)
        failed.push(task)
      }
    }
    if (pending.size > 0) await sleep(3000)
  }

  return {
    completed,
    failed,
    timed_out_ids: [...pending],
  }
}

function parseNumberList(raw?: string): number[] | undefined {
  if (!raw) return undefined
  const nums = raw.split(/[,，\s]+/).map(s => Number(s.trim())).filter(n => Number.isInteger(n) && n > 0)
  return nums.length ? nums : undefined
}

async function getEpisodeContext(client: StudioClient, episodeId: number) {
  const raw = await client.request<any>('GET', '/dramas')
  const dramas: any[] = Array.isArray(raw) ? raw : (Array.isArray(raw?.items) ? raw.items : [])
  for (const d of dramas) {
    const detail = await client.request<any>('GET', `/dramas/${d.id}`)
    const eps = Array.isArray(detail?.episodes) ? detail.episodes : []
    const ep = eps.find((e: any) => Number(e.id) === episodeId)
    if (ep) return { drama: detail, episode: ep }
  }
  throw new Error(`未找到剧集 #${episodeId}`)
}

async function handleDoctor(client: StudioClient) {
  const health = await client.request<any>('GET', '/health')
  const configs = await client.request<any[]>('GET', '/ai-configs')
  const bgmTracks = await client.request<any[]>('GET', '/timeline/bgm')
  const sfxTracks = await client.request<any[]>('GET', '/timeline/sfx').catch(() => [])
  const voiceTracks = await client.request<any[]>('GET', '/voice-library').catch(() => [])
  const byType: Record<string, any[]> = { text: [], image: [], video: [], audio: [], tts: [], music: [] }
  for (const c of configs) {
    if (byType[c.service_type]) byType[c.service_type].push(c)
  }

  const probes: Record<string, any> = {}
  for (const stype of ['text', 'image', 'video', 'audio', 'tts', 'music']) {
    const active = byType[stype].filter(c => c.is_active).sort((a, b) => (b.priority || 0) - (a.priority || 0))[0]
    if (!active) {
      probes[stype] = { configured: false, active: false }
      continue
    }
    const model = Array.isArray(active.model) ? active.model[0] : ''
    try {
      const testRes = await client.request<any>('POST', '/ai-configs/test', {
        id: active.id,
        service_type: active.service_type,
        provider: active.provider,
        base_url: active.base_url,
        model,
        verify_model: true,
      }, 20_000)
      probes[stype] = {
        configured: true,
        config_id: active.id,
        config_name: active.name,
        is_tokensatu: Boolean(active.is_tokensatu),
        provider: active.provider,
        model,
        ok: Boolean(testRes?.ok || (testRes?.status === 400 && testRes?.reachable)),
        code: testRes?.code,
        status: testRes?.status,
        message: testRes?.message,
      }
    } catch (err: any) {
      probes[stype] = {
        configured: true,
        config_id: active.id,
        config_name: active.name,
        is_tokensatu: Boolean(active.is_tokensatu),
        provider: active.provider,
        model,
        ok: false,
        message: err?.message,
      }
    }
  }

  const hasExplicitSeedModel = (c: any) => Array.isArray(c?.model) && c.model.some((m: any) => /seed-audio/i.test(String(m || '')))
  const seedCfg = configs
    .filter(c =>
      (c.service_type === 'audio' || c.service_type === 'tts' || c.service_type === 'music')
      && Boolean(c.is_active)
      && (c.provider === 'volcengine' || hasExplicitSeedModel(c)),
    )
    .sort((a, b) => {
      const prioDiff = (b.priority || 0) - (a.priority || 0)
      if (prioDiff !== 0) return prioDiff
      const directDiff = Number(b.provider === 'volcengine') - Number(a.provider === 'volcengine')
      if (directDiff !== 0) return directDiff
      return Number(hasExplicitSeedModel(b)) - Number(hasExplicitSeedModel(a))
    })[0]

  let seedAudio15: Record<string, any> = { configured: false, available: false }
  if (seedCfg) {
    const isDirectVolc = seedCfg.provider === 'volcengine'
    const seedMode = isDirectVolc ? 'direct_volcengine' : 'openai_metadata_passthrough'
    const seedModels: string[] = Array.isArray(seedCfg.model) ? seedCfg.model.map((m: any) => String(m || '')).filter(Boolean) : []
    const seedModel = seedModels.find(m => /seed-audio/i.test(m)) || seedModels[0] || 'doubao-seed-audio-1-5-261128'
    const reused = probes[seedCfg.service_type]
    if (reused && reused.config_id === seedCfg.id && reused.model === seedModel) {
      seedAudio15 = {
        configured: true,
        available: Boolean(reused.ok),
        mode: seedMode,
        supports_reference_audio: true,
        supports_subtitles: true,
        config_id: seedCfg.id,
        config_name: seedCfg.name,
        service_type: seedCfg.service_type,
        provider: seedCfg.provider,
        model: seedModel,
        ok: Boolean(reused.ok),
        code: reused.code,
        status: reused.status,
        message: reused.message,
      }
    } else {
      try {
        const testRes = await client.request<any>('POST', '/ai-configs/test', {
          id: seedCfg.id,
          service_type: seedCfg.service_type,
          provider: seedCfg.provider,
          base_url: seedCfg.base_url,
          model: seedModel,
          verify_model: true,
        }, 20_000)
        const ok = Boolean(testRes?.ok || (testRes?.status === 400 && testRes?.reachable))
        seedAudio15 = {
          configured: true,
          available: ok,
          mode: seedMode,
          supports_reference_audio: true,
          supports_subtitles: true,
          config_id: seedCfg.id,
          config_name: seedCfg.name,
          service_type: seedCfg.service_type,
          provider: seedCfg.provider,
          model: seedModel,
          ok,
          code: testRes?.code,
          status: testRes?.status,
          message: testRes?.message,
          ...(testRes?.activation_url ? { activation_url: testRes.activation_url } : {}),
        }
      } catch (err: any) {
        seedAudio15 = {
          configured: true,
          available: false,
          mode: seedMode,
          supports_reference_audio: true,
          supports_subtitles: true,
          config_id: seedCfg.id,
          config_name: seedCfg.name,
          service_type: seedCfg.service_type,
          provider: seedCfg.provider,
          model: seedModel,
          ok: false,
          message: err?.message,
          ...(err?.activationUrl ? { activation_url: err.activationUrl } : {}),
        }
      }
    }
  }

  return {
    status: health?.status || 'ok',
    base_url: client.baseUrl,
    bgm_library_count: bgmTracks.length,
    sfx_library_count: sfxTracks.length,
    voice_library_count: voiceTracks.length,
    legacy_builtin_bgm_count: bgmTracks.filter((b: any) => b.source === 'builtin').length,
    recommended_workflow: seedAudio15.available ? 'prelay_clay_previs' : 'clay_previs',
    seed_audio_1_5: seedAudio15,
    services: probes,
  }
}

async function handleModelsDiscover(client: StudioClient, flags: Record<string, string | boolean>) {
  const serviceType = flagStr(flags, 'type')
  const configId = flagNum(flags, 'config')
  const deep = flagBool(flags, 'deep')
  const onlyAvailable = flagBool(flags, 'only-available')
  const verify = flagBool(flags, 'verify') || deep || onlyAvailable

  const data = await client.request<any>('POST', '/ai-configs/models', {
    ...(configId ? { config_id: configId } : {}),
    ...(serviceType ? { service_type: serviceType } : {}),
    verify,
    deep,
  }, 120_000)

  if (onlyAvailable && Array.isArray(data?.models)) {
    data.models = data.models.filter((m: any) => m.available !== false)
  }
  return data
}

async function handleConfigSetDefault(client: StudioClient, flags: Record<string, string | boolean>) {
  const serviceType = flagStr(flags, 'type')
  const model = flagStr(flags, 'model')?.trim()
  const configId = flagNum(flags, 'config')
  if (!serviceType || !model) {
    throw new Error('请指定 --type <text|image|video|audio|tts|music> 与 --model <modelId>')
  }

  const allConfigs = await client.request<any[]>('GET', `/ai-configs?service_type=${encodeURIComponent(serviceType)}`)
  const target = configId
    ? allConfigs.find(c => Number(c.id) === configId)
    : allConfigs.filter(c => c.is_active).sort((a, b) => (b.priority || 0) - (a.priority || 0))[0]
      || allConfigs.sort((a, b) => (b.priority || 0) - (a.priority || 0))[0]
  if (!target) throw new Error(`未找到 ${serviceType} 类型的 AI 服务配置`)

  const existingModels: string[] = Array.isArray(target.model) ? target.model : []
  const nextModels = [model, ...existingModels.filter(m => m !== model)]
  const maxPriority = Math.max(0, ...allConfigs.map(c => Number(c.priority || 0)))
  const nextPriority = Number(target.priority || 0) < maxPriority ? maxPriority + 1 : Number(target.priority || 0)

  await client.request('PUT', `/ai-configs/${target.id}`, {
    model: nextModels,
    priority: nextPriority,
    is_active: true,
  })

  return {
    service_type: serviceType,
    config_id: target.id,
    config_name: target.name,
    provider: target.provider,
    default_model: model,
    priority: nextPriority,
    models: nextModels,
  }
}

async function handleAssetsGenerate(client: StudioClient, episodeId: number, flags: Record<string, string | boolean>) {
  const onlyMissing = flagBool(flags, 'only-missing') || !flagBool(flags, 'all')
  const retryMax = flagNum(flags, 'retry-max') ?? 3
  const force = flagBool(flags, 'force')
  const wait = flagBool(flags, 'wait')

  const [chars, scenes, props, taskBundle] = await Promise.all([
    client.request<any[]>('GET', `/episodes/${episodeId}/characters`),
    client.request<any[]>('GET', `/episodes/${episodeId}/scenes`),
    client.request<any[]>('GET', `/episodes/${episodeId}/props`),
    client.request<any>('GET', `/episodes/${episodeId}/generation-tasks`),
  ])
  const allTasks: any[] = taskBundle?.tasks || []
  const submittedTaskIds: number[] = []
  const circuitBroken: any[] = []

  const countImageAttempts = (field: 'character_id' | 'scene_id' | 'prop_id', id: number) =>
    allTasks.filter(t => t.type === 'image' && Number(t[field]) === id).length

  for (const ch of chars) {
    if (onlyMissing && ch.image_url) continue
    const attempts = countImageAttempts('character_id', ch.id)
    if (!force && attempts >= retryMax) {
      circuitBroken.push({ kind: 'character', id: ch.id, name: ch.name, attempts, retry_max: retryMax })
      continue
    }
    const res = await client.request<any>('POST', `/characters/${ch.id}/generate-image`, { episode_id: episodeId })
    const tid = Number(res?.image_generation_id || res?.task_id || res?.id || 0)
    if (tid > 0) submittedTaskIds.push(tid)
  }

  for (const sc of scenes) {
    if (onlyMissing && sc.image_url) continue
    const attempts = countImageAttempts('scene_id', sc.id)
    if (!force && attempts >= retryMax) {
      circuitBroken.push({ kind: 'scene', id: sc.id, location: sc.location, attempts, retry_max: retryMax })
      continue
    }
    const res = await client.request<any>('POST', `/scenes/${sc.id}/generate-image`, { episode_id: episodeId })
    const tid = Number(res?.image_generation_id || res?.task_id || res?.id || 0)
    if (tid > 0) submittedTaskIds.push(tid)
  }

  for (const pr of props) {
    if (onlyMissing && pr.image_url) continue
    const attempts = countImageAttempts('prop_id', pr.id)
    if (!force && attempts >= retryMax) {
      circuitBroken.push({ kind: 'prop', id: pr.id, name: pr.name, attempts, retry_max: retryMax })
      continue
    }
    const res = await client.request<any>('POST', `/props/${pr.id}/generate-image`, { episode_id: episodeId })
    const tid = Number(res?.image_generation_id || res?.task_id || res?.id || 0)
    if (tid > 0) submittedTaskIds.push(tid)
  }

  const waitResult = wait && submittedTaskIds.length ? await waitForTaskIds(client, submittedTaskIds) : null

  // 第二波：待角色默认主形象图落盘后，再为缺失图片的造型卡生成三视图/定妆照，确保自动垫图锁脸生效
  const stylingTaskIds: number[] = []
  const refreshedChars = wait && submittedTaskIds.length
    ? await client.request<any[]>('GET', `/episodes/${episodeId}/characters`)
    : chars
  for (const ch of refreshedChars) {
    const stylings = Array.isArray(ch.stylings) ? ch.stylings : []
    for (const st of stylings) {
      if (onlyMissing && st.image_url) continue
      const stAttempts = allTasks.filter(t => t.type === 'image' && Number(t.styling_id) === Number(st.id)).length
      if (!force && stAttempts >= retryMax) {
        circuitBroken.push({ kind: 'character_styling', id: st.id, character_id: ch.id, name: `${ch.name}-${st.name}`, attempts: stAttempts, retry_max: retryMax })
        continue
      }
      const res = await client.request<any>('POST', `/characters/${ch.id}/stylings/${st.id}/generate-image`, { episode_id: episodeId })
      const tid = Number(res?.image_generation_id || res?.task_id || res?.id || 0)
      if (tid > 0) stylingTaskIds.push(tid)
    }
  }
  const stylingWaitResult = wait && stylingTaskIds.length ? await waitForTaskIds(client, stylingTaskIds) : null

  return {
    episode_id: episodeId,
    submitted_task_ids: [...submittedTaskIds, ...stylingTaskIds],
    circuit_broken: circuitBroken,
    wait_result: waitResult,
    ...(stylingWaitResult ? { styling_wait_result: stylingWaitResult } : {}),
  }
}

async function handleVoiceList(client: StudioClient, flags: Record<string, string | boolean>) {
  const dramaId = flagNum(flags, 'drama')
  const episodeId = flagNum(flags, 'episode')
  if (!dramaId && !episodeId) throw new Error('请指定 --drama <id> 或 --episode <id>')

  let chars: any[] = []
  if (episodeId) {
    chars = await client.request<any[]>('GET', `/episodes/${episodeId}/characters`)
  } else if (dramaId) {
    const detail = await client.request<any>('GET', `/dramas/${dramaId}`)
    chars = Array.isArray(detail?.characters) ? detail.characters : []
  }

  const items = chars.map((ch: any) => ({
    id: ch.id,
    drama_id: ch.drama_id,
    name: ch.name,
    role: ch.role || '',
    has_voice: Boolean(ch.voice_audio_url),
    voice_audio_url: ch.voice_audio_url || null,
    voice_audio_name: ch.voice_audio_name || null,
  }))

  return {
    ...(dramaId ? { drama_id: dramaId } : {}),
    ...(episodeId ? { episode_id: episodeId } : {}),
    total: items.length,
    bound_count: items.filter(i => i.has_voice).length,
    missing_count: items.filter(i => !i.has_voice).length,
    characters: items,
  }
}

async function handleVoiceBind(client: StudioClient, flags: Record<string, string | boolean>) {
  const charId = flagNum(flags, 'character')
  const filePath = flagStr(flags, 'file')
  if (!charId || !filePath) throw new Error('请指定 --character <id> 与 --file <本地音频路径>')
  if (!fs.existsSync(filePath)) throw new Error(`音频文件不存在: ${filePath}`)

  const buf = fs.readFileSync(filePath)
  const ext = path.extname(filePath).toLowerCase()
  const mime = ext === '.wav' ? 'audio/wav' : ext === '.m4a' ? 'audio/mp4' : ext === '.aac' ? 'audio/aac' : 'audio/mpeg'
  const fd = new FormData()
  fd.append('file', new Blob([buf], { type: mime }), path.basename(filePath))

  const url = `${client.baseUrl}/api/v1/characters/${charId}/voice`
  const resp = await fetch(url, {
    method: 'POST',
    headers: client.headers(false),
    body: fd,
    signal: AbortSignal.timeout(60_000),
  })
  const text = await resp.text()
  let json: any = null
  try { json = JSON.parse(text) } catch {}
  if (!resp.ok) {
    throw new ApiError(json?.message || text.slice(0, 240) || `HTTP ${resp.status}`, resp.status, json)
  }
  return { character_id: charId, ...(json?.data || json) }
}

async function handleVoiceDesign(client: StudioClient, flags: Record<string, string | boolean>) {
  const charId = flagNum(flags, 'character')
  const episodeId = flagNum(flags, 'episode')
  const dramaId = flagNum(flags, 'drama')
  const onlyMissing = flagBool(flags, 'only-missing')
  const voicePrompt = flagStr(flags, 'prompt')
  const sampleText = flagStr(flags, 'text')
  const model = flagStr(flags, 'model')
  const configId = flagNum(flags, 'config')

  if (charId) {
    return client.request<any>('POST', `/characters/${charId}/design-voice`, {
      voice_prompt: voicePrompt,
      sample_text: sampleText,
      model,
      ...(configId ? { config_id: configId } : {}),
    }, 180_000)
  }
  if (!episodeId && !dramaId) throw new Error('请指定 --character <id>、--episode <id> 或 --drama <id>')

  let chars: any[] = []
  if (episodeId) {
    chars = await client.request<any[]>('GET', `/episodes/${episodeId}/characters`)
  } else if (dramaId) {
    const detail = await client.request<any>('GET', `/dramas/${dramaId}`)
    chars = Array.isArray(detail?.characters) ? detail.characters : []
  }

  const results: any[] = []
  const errors: any[] = []
  for (const ch of chars) {
    if (onlyMissing && ch.voice_audio_url) continue
    try {
      const r = await client.request<any>('POST', `/characters/${ch.id}/design-voice`, {
        voice_prompt: voicePrompt,
        sample_text: sampleText,
        model,
        ...(configId ? { config_id: configId } : {}),
      }, 180_000)
      results.push(r)
    } catch (err: any) {
      errors.push({
        character_id: ch.id,
        name: ch.name,
        error: err?.message,
        error_code: err?.errorCode,
        activation_url: err?.activationUrl,
      })
      if (err?.errorCode === 'ModelNotOpen') break
    }
  }
  if (errors.length > 0 && results.length === 0) {
    const first = errors[0]
    const err = new ApiError(
      `角色音色设计失败（${first.name}: ${first.error}）`,
      400,
      { error_code: first.error_code, activation_url: first.activation_url },
    )
    throw err
  }
  return {
    ...(dramaId ? { drama_id: dramaId } : {}),
    ...(episodeId ? { episode_id: episodeId } : {}),
    designed: results,
    errors,
  }
}

async function handleShotsGenerate(
  client: StudioClient,
  episodeId: number,
  mediaType: 'image' | 'video',
  flags: Record<string, string | boolean>,
) {
  const shotNums = parseNumberList(flagStr(flags, 'shots'))
  const onlyMissing = flagBool(flags, 'only-missing') || !shotNums
  const retryMax = flagNum(flags, 'retry-max') ?? (mediaType === 'video' ? 2 : 3)
  const force = flagBool(flags, 'force')
  const wait = flagBool(flags, 'wait')
  const overrideModel = flagStr(flags, 'model')
  const overrideConfigId = flagNum(flags, 'config')
  const concurrent = flagBool(flags, 'concurrent')
  const chainPrevTail = !flagBool(flags, 'no-chain-tail')

  const { drama, episode } = await getEpisodeContext(client, episodeId)
  const [sbs, taskBundle] = await Promise.all([
    client.request<any[]>('GET', `/episodes/${episodeId}/storyboards`),
    client.request<any>('GET', `/episodes/${episodeId}/generation-tasks`),
  ])
  const allTasks: any[] = taskBundle?.tasks || []
  const submittedTaskIds: number[] = []
  const circuitBroken: any[] = []

  // 视频生成默认走后端「顺序链式生成（mode=sequential）」：上一镜完成后自动提取尾帧并衔接到下一镜提示词上下文
  if (mediaType === 'video' && !concurrent) {
    const eligibleSbIds: number[] = []
    for (const sb of sbs) {
      if (shotNums && !shotNums.includes(Number(sb.storyboard_number)) && !shotNums.includes(Number(sb.id))) {
        continue
      }
      if (onlyMissing && !shotNums && (sb.video_url || sb.composed_video_url)) {
        continue
      }
      const attempts = allTasks.filter(t => t.type === 'video' && Number(t.storyboard_id) === Number(sb.id)).length
      if (!force && attempts >= retryMax) {
        circuitBroken.push({
          storyboard_id: sb.id,
          storyboard_number: sb.storyboard_number,
          media_type: 'video',
          attempts,
          retry_max: retryMax,
          reason: `已达单镜头最大重试上限 (${retryMax})，触发成本熔断（如需强行重抽请显式传入 --force）`,
        })
        continue
      }
      eligibleSbIds.push(Number(sb.id))
    }

    if (!eligibleSbIds.length) {
      return {
        episode_id: episodeId,
        media_type: 'video',
        mode: 'sequential',
        chain_prev_tail: chainPrevTail,
        retry_max: retryMax,
        submitted_task_ids: [],
        circuit_broken: circuitBroken,
        wait_result: null,
      }
    }

    const startRes = await client.request<any>('POST', `/episodes/${episodeId}/generate-videos`, {
      mode: 'sequential',
      chain_prev_tail: chainPrevTail,
      storyboard_ids: eligibleSbIds,
      ...(overrideModel ? { model: overrideModel } : {}),
      ...(overrideConfigId ? { config_id: overrideConfigId } : {}),
      force_new: true,
    })

    let finalChain = startRes
    if (wait) {
      while (true) {
        const st = await client.request<any>('GET', `/episodes/${episodeId}/video-chain-status`)
        finalChain = st
        if (!st || st.status !== 'running') break
        await sleep(3000)
      }
    }

    return {
      episode_id: episodeId,
      media_type: 'video',
      mode: 'sequential',
      chain_prev_tail: chainPrevTail,
      retry_max: retryMax,
      submitted_task_ids: finalChain?.task_ids || [],
      circuit_broken: circuitBroken,
      chain_status: finalChain,
    }
  }

  for (const sb of sbs) {
    if (shotNums && !shotNums.includes(Number(sb.storyboard_number)) && !shotNums.includes(Number(sb.id))) {
      continue
    }
    if (onlyMissing && !shotNums) {
      if (mediaType === 'image' && (sb.composed_image || sb.first_frame_image)) continue
      if (mediaType === 'video' && (sb.video_url || sb.composed_video_url)) continue
    }

    const attempts = allTasks.filter(t => t.type === mediaType && Number(t.storyboard_id) === Number(sb.id)).length
    if (!force && attempts >= retryMax) {
      circuitBroken.push({
        storyboard_id: sb.id,
        storyboard_number: sb.storyboard_number,
        media_type: mediaType,
        attempts,
        retry_max: retryMax,
        reason: `已达单镜头最大重试上限 (${retryMax})，触发成本熔断（如需强行重抽请显式传入 --force）`,
      })
      continue
    }

    if (mediaType === 'image') {
      const res = await client.request<any>('POST', '/tasks', {
        type: 'image',
        drama_id: drama.id,
        storyboard_id: sb.id,
        prompt: sb.image_prompt || sb.description || '',
        ...(overrideModel ? { model: overrideModel } : {}),
        config_id: overrideConfigId ?? episode.image_config_id ?? undefined,
      })
      if (res?.id) submittedTaskIds.push(Number(res.id))
    } else {
      const refImages: string[] = []
      const refIndexByName: Record<string, number> = {}
      const pushRef = (url?: string | null, name?: string | null) => {
        const cleanUrl = String(url || '').trim()
        if (!cleanUrl || refImages.length >= 9) return
        let idx = refImages.indexOf(cleanUrl)
        if (idx === -1) {
          refImages.push(cleanUrl)
          idx = refImages.length - 1
        }
        const cleanName = String(name || '').trim()
        if (cleanName && !refIndexByName[cleanName]) {
          refIndexByName[cleanName] = idx + 1
        }
      }
      if (sb.first_frame_image) {
        pushRef(sb.first_frame_image, '故事板')
        if (refIndexByName['故事板']) refIndexByName['Storyboard'] = refIndexByName['故事板']
      } else if (sb.composed_image) {
        pushRef(sb.composed_image, '故事板')
        if (refIndexByName['故事板']) refIndexByName['Storyboard'] = refIndexByName['故事板']
      }
      if (sb.blocking_image) {
        pushRef(sb.blocking_image, '站位骨架')
        const bIdx = refIndexByName['站位骨架']
        if (bIdx) {
          refIndexByName['白模站位图'] = bIdx
          refIndexByName['白模站位'] = bIdx
          refIndexByName['Blocking'] = bIdx
          refIndexByName['ClayBlocking'] = bIdx
        }
      }
      const boundScene = (drama.scenes || []).find((s: any) => Number(s.id) === Number(sb.scene_id))
      if (boundScene?.image_url) pushRef(boundScene.image_url, boundScene.location)
      for (const ch of sb.characters || []) {
        pushRef(ch.effective_image_url || ch.image_url, ch.name)
      }
      for (const pr of sb.props || []) {
        pushRef(pr.image_url, pr.name)
      }

      let resolvedPrompt = String(sb.video_prompt || sb.description || '')
      const assetNames = Object.keys(refIndexByName).sort((a, b) => b.length - a.length)
      for (const name of assetNames) {
        const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        const re = new RegExp(`@(?!图片\\d+)${escaped}`, 'g')
        resolvedPrompt = resolvedPrompt.replace(re, `@图片${refIndexByName[name]}（${name}）`)
      }
      if (sb.clay_video_url) {
        resolvedPrompt = resolvedPrompt.replace(/(?:参考\s*)?(?:@(?:白模预演|白模参考|视频1)|@(?:ClayRender|Video1)\b)/gi, '参考视频1')
      }

      const res = await client.request<any>('POST', '/tasks', {
        type: 'video',
        drama_id: drama.id,
        storyboard_id: sb.id,
        prompt: resolvedPrompt,
        ...(overrideModel ? { model: overrideModel } : {}),
        reference_image_urls: refImages.slice(0, 9),
        duration: sb.duration || 5,
        aspect_ratio: drama.aspect_ratio || '9:16',
        resolution: episode.resolution || '720p',
        generate_audio: true,
        ...(attempts > 0 || force ? { force_new: true } : {}),
        config_id: overrideConfigId ?? episode.video_config_id ?? undefined,
      })
      if (res?.id) submittedTaskIds.push(Number(res.id))
    }
  }

  const waitResult = wait && submittedTaskIds.length ? await waitForTaskIds(client, submittedTaskIds) : null
  return {
    episode_id: episodeId,
    media_type: mediaType,
    retry_max: retryMax,
    submitted_task_ids: submittedTaskIds,
    circuit_broken: circuitBroken,
    wait_result: waitResult,
  }
}

async function waitForStoryboardRewrites(client: StudioClient, episodeId: number, targetSbIds: number[], timeoutMs = 240_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const st = await client.request<any>('GET', `/episodes/${episodeId}/storyboard-rewrite-status`)
    const active: number[] = Array.isArray(st?.rewriting_storyboard_ids) ? st.rewriting_storyboard_ids : []
    const stillRunning = targetSbIds.length
      ? targetSbIds.some(id => active.includes(id))
      : active.length > 0
    if (!stillRunning) return
    await sleep(2000)
  }
}

async function handleShotsGenerateStoryboards(
  client: StudioClient,
  episodeId: number,
  flags: Record<string, string | boolean>,
) {
  const shotNums = parseNumberList(flagStr(flags, 'shots'))
  const force = flagBool(flags, 'force')
  const wait = flagBool(flags, 'wait')
  const autoRewrite = flagBool(flags, 'rewrite-prompt') || flagBool(flags, 'auto-rewrite')
  const includePrevTail = !flagBool(flags, 'no-prev-tail')
  const includeBlocking = flagBool(flags, 'with-blocking')
  const overrideModel = flagStr(flags, 'model')
  const overrideConfigId = flagNum(flags, 'config')
  const visionModel = flagStr(flags, 'vision-model')
  const visionConfigId = flagNum(flags, 'vision-config')

  const sbs = await client.request<any[]>('GET', `/episodes/${episodeId}/storyboards`)
  let storyboardIds: number[] | undefined
  if (shotNums?.length) {
    storyboardIds = sbs
      .filter((sb: any) => shotNums.includes(Number(sb.storyboard_number)) || shotNums.includes(Number(sb.id)))
      .map((sb: any) => Number(sb.id))
  }

  const submitted = await client.request<any>('POST', `/episodes/${episodeId}/generate-storyboard-images`, {
    ...(storyboardIds?.length ? { storyboard_ids: storyboardIds } : {}),
    ...(overrideModel ? { model: overrideModel } : {}),
    ...(overrideConfigId ? { config_id: overrideConfigId } : {}),
    auto_rewrite_prompt: autoRewrite,
    include_prev_tail: includePrevTail,
    include_blocking_for_complex: includeBlocking,
    ...(visionModel ? { vision_model: visionModel } : {}),
    ...(visionConfigId ? { vision_config_id: visionConfigId } : {}),
    force: force || Boolean(storyboardIds?.length),
  })

  const taskIds: number[] = Array.isArray(submitted?.task_ids) ? submitted.task_ids : []
  const submittedSbIds: number[] = Array.isArray(submitted?.storyboard_ids) ? submitted.storyboard_ids : []
  const waitResult = wait && taskIds.length ? await waitForTaskIds(client, taskIds) : null
  if (wait && autoRewrite && submittedSbIds.length) {
    // 给 writeBackImageAssets 异步触发 hook 留一个短暂窗口，再轮询直到所有 VLM 看图重写完成
    await sleep(1500)
    await waitForStoryboardRewrites(client, episodeId, submittedSbIds)
  }
  const freshSbs = wait ? await client.request<any[]>('GET', `/episodes/${episodeId}/storyboards`) : null
  const updatedShots = freshSbs
    ? freshSbs
      .filter((sb: any) => !submittedSbIds.length || submittedSbIds.includes(Number(sb.id)))
      .map((sb: any) => ({
        id: sb.id,
        storyboard_number: sb.storyboard_number,
        duration: sb.duration,
        composed_image: sb.composed_image,
        video_prompt_length: String(sb.video_prompt || '').length,
        video_prompt_preview: String(sb.video_prompt || '').slice(0, 180),
      }))
    : undefined

  return {
    episode_id: episodeId,
    auto_rewrite_prompt: autoRewrite,
    submitted_task_ids: taskIds,
    storyboard_ids: submittedSbIds,
    errors: submitted?.errors || [],
    wait_result: waitResult,
    ...(updatedShots ? { updated_shots: updatedShots } : {}),
  }
}

async function handleStoryboardsRewritePrompts(
  client: StudioClient,
  episodeId: number,
  flags: Record<string, string | boolean>,
) {
  const shotNums = parseNumberList(flagStr(flags, 'shots'))
  const visionModel = flagStr(flags, 'vision-model') || flagStr(flags, 'model')
  const visionConfigId = flagNum(flags, 'vision-config') || flagNum(flags, 'config')
  const videoModel = flagStr(flags, 'video-model')
  const videoConfigId = flagNum(flags, 'video-config')

  const sbs = await client.request<any[]>('GET', `/episodes/${episodeId}/storyboards`)
  const targets = shotNums?.length
    ? sbs.filter((sb: any) => shotNums.includes(Number(sb.storyboard_number)) || shotNums.includes(Number(sb.id)))
    : sbs

  const results: any[] = []
  const errors: any[] = []
  for (const sb of targets) {
    try {
      const res = await client.request<any>('POST', `/storyboards/${sb.id}/rewrite-video-prompt`, {
        ...(visionModel ? { vision_model: visionModel } : {}),
        ...(visionConfigId ? { vision_config_id: visionConfigId } : {}),
        ...(videoModel ? { video_model: videoModel } : {}),
        ...(videoConfigId ? { video_config_id: videoConfigId } : {}),
      }, 180_000)
      results.push({
        storyboard_id: sb.id,
        storyboard_number: sb.storyboard_number,
        duration: sb.duration,
        vision_model: res.vision_model,
        used_vision: res.used_vision,
        image_count: res.image_count,
        matched_skills: res.matched_skills || [],
        video_prompt: res.video_prompt,
      })
    } catch (err: any) {
      errors.push({ storyboard_id: sb.id, storyboard_number: sb.storyboard_number, error: err?.message })
    }
  }
  return { episode_id: episodeId, rewritten: results, errors }
}

async function handleEditPatchClip(client: StudioClient, episodeId: number, flags: Record<string, string | boolean>) {
  const shotNum = flagNum(flags, 'shot')
  if (!shotNum) throw new Error('请指定 --shot <分镜序号>')
  const trimIn = flagNum(flags, 'trim-in')
  const trimOut = flagNum(flags, 'trim-out')
  const speed = flagNum(flags, 'speed')

  let data = await client.request<any>('GET', `/timeline/episodes/${episodeId}`)
  if (!data?.timeline) {
    data = await client.request<any>('POST', `/timeline/episodes/${episodeId}/analyze`, { enable_cloud_probe: false })
  }
  const timeline = data.timeline
  const clip = (timeline.videoClips || []).find((c: any) => Number(c.storyboardNumber) === shotNum)
  if (!clip) throw new Error(`时间线中未找到分镜 #${shotNum}`)

  if (trimIn !== undefined) clip.inSec = trimIn
  if (trimOut !== undefined) clip.outSec = trimOut
  if (speed !== undefined) clip.speed = speed

  const saved = await client.request<any>('PUT', `/timeline/episodes/${episodeId}`, { timeline })
  return {
    episode_id: episodeId,
    patched_shot: shotNum,
    clip: (saved?.timeline?.videoClips || []).find((c: any) => Number(c.storyboardNumber) === shotNum),
    total_duration_sec: saved?.timeline?.totalDurationSec,
  }
}

async function handleEditRender(client: StudioClient, episodeId: number, wait: boolean) {
  const res = await client.request<any>('POST', `/timeline/episodes/${episodeId}/render`, {})
  const mergeId = Number(res?.merge_id)
  if (!wait || !mergeId) return res

  while (true) {
    await sleep(2500)
    const bundle = await client.request<any>('GET', `/episodes/${episodeId}/generation-tasks`)
    const merge = (bundle?.merges || []).find((m: any) => Number(m.id) === mergeId)
    if (!merge) continue
    if (merge.status === 'completed') {
      const absOut = merge.merged_url
        ? path.join(resolvedDataDir, String(merge.merged_url).replace(/^\/+/, ''))
        : null
      return { merge_id: mergeId, status: 'completed', merged_url: merge.merged_url, abs_path: absOut, duration: merge.duration }
    }
    if (merge.status === 'failed') {
      throw new Error(`精剪成片渲染失败 (#${mergeId}): ${merge.error_msg || 'unknown'}`)
    }
  }
}

async function handlePipelineRun(client: StudioClient, episodeId: number, flags: Record<string, string | boolean>) {
  const auto = flagBool(flags, 'auto')
  const until = flagStr(flags, 'until') || (auto ? 'final' : 'assets')
  const stepsLog: any[] = []

  // 1. 资产提取（如角色或场景为空）
  const [chars0, scenes0] = await Promise.all([
    client.request<any[]>('GET', `/episodes/${episodeId}/characters`),
    client.request<any[]>('GET', `/episodes/${episodeId}/scenes`),
  ])
  if (!chars0.length || !scenes0.length) {
    for (const target of ['characters', 'scenes', 'props']) {
      await client.request('POST', `/episodes/${episodeId}/extract`, { target })
    }
    const deadline = Date.now() + 180_000
    while (Date.now() < deadline) {
      await sleep(2500)
      const st = await client.request<any>('GET', `/episodes/${episodeId}/extract-status`)
      const anyRunning = Object.values(st || {}).some((v: any) => v?.status === 'running')
      if (!anyRunning) break
    }
    stepsLog.push({ step: 'assets_extract', status: 'done' })
  }

  // 2. 缺失资产图生成 + 角色音色设计
  const assetGen = await handleAssetsGenerate(client, episodeId, { 'only-missing': true, wait: true, 'retry-max': '3' })
  stepsLog.push({ step: 'assets_generate', ...assetGen })

  let voiceGen: any = null
  try {
    voiceGen = await handleVoiceDesign(client, { episode: String(episodeId), 'only-missing': true })
    stepsLog.push({ step: 'voice_design', ...voiceGen })
  } catch (err: any) {
    return {
      status: 'blocked_voice_design',
      episode_id: episodeId,
      message: `角色参考音色设计失败，流水线已阻断（严禁跳过角色音色直接拆解无声分镜）：${err?.message || 'unknown'}`,
      error_code: err?.errorCode,
      activation_url: err?.activationUrl,
      steps: stepsLog,
    }
  }
  const charsAfterVoice = await client.request<any[]>('GET', `/episodes/${episodeId}/characters`)
  const unboundVoices = charsAfterVoice.filter((c: any) => !c.voice_audio_url)
  if ((voiceGen?.errors?.length || 0) > 0 || unboundVoices.length > 0) {
    return {
      status: 'blocked_voice_design',
      episode_id: episodeId,
      message: `仍有 ${unboundVoices.length} 个角色未绑定参考音色（${unboundVoices.map((c: any) => c.name).join('、')}），请先用 ./pds voice design 或 ./pds voice bind 完成绑定后再继续分镜制作。`,
      unbound_characters: unboundVoices.map((c: any) => ({ id: c.id, name: c.name })),
      voice_errors: voiceGen?.errors || [],
      steps: stepsLog,
    }
  }

  // 3. 资产三层质检拼图
  const assetQa = await client.request<any>('POST', `/qa/episodes/${episodeId}/assets`, {})
  stepsLog.push({ step: 'qa_assets', all_passed: assetQa.all_passed, contact_sheet_path: assetQa.contact_sheet_path })

  // 资产定妆卡点（默认模式在此暂停等 Agent 与人类确认，--auto 或 --until final 才继续）
  if (!auto && until === 'assets') {
    return {
      status: 'checkpoint_asset_lock',
      episode_id: episodeId,
      message: '已到达【资产定妆卡点】：请先使用 read_file 审阅 contact_sheet_path 并向用户确认角色图、音色与场景空镜，确认后执行 `--until final` 继续后续分镜与成片流水线。',
      contact_sheet_path: assetQa.contact_sheet_path,
      asset_qa: assetQa,
      steps: stepsLog,
    }
  }

  // 4. 分镜拆解（模型感知动态时长 + 高密度 video_prompt；故事板图与 image_prompt 默认不生成，留作按需调优）
  const sbs0 = await client.request<any[]>('GET', `/episodes/${episodeId}/storyboards`)
  if (!sbs0.length) {
    const { drama } = await getEpisodeContext(client, episodeId)
    await client.streamAgent('storyboard_breaker', {
      drama_id: drama.id,
      episode_id: episodeId,
      message: '请将当前剧集剧本拆解为完整分镜列表（按视频模型能力与镜头信息量动态设定合理时长，精准绑定角色/场景/道具资产并产出高密度 video_prompt；默认无需生成叙事故事板 image_prompt 或站位骨架 blocking_prompt）并保存。',
    })
    stepsLog.push({ step: 'storyboards_decompose', status: 'done' })
  }

  // 4.5 叙事故事板默认跳过（按需调优工具）；仅在显式传入 --with-storyboards 时才批量生成故事板与质检联排图
  if (flagBool(flags, 'with-storyboards')) {
    const sbGen = await handleShotsGenerateStoryboards(client, episodeId, { wait: true, 'rewrite-prompt': true })
    stepsLog.push({ step: 'shots_generate_storyboards', ...sbGen })
    const sbQa = await client.request<any>('POST', `/qa/episodes/${episodeId}/storyboards`, {})
    stepsLog.push({ step: 'qa_storyboards', summary: sbQa.summary, duration_stats: sbQa.duration_stats, contact_sheets: sbQa.contact_sheets })
  }

  // 5. 生成缺失分镜视频（顺序链式生成：前镜尾帧 + 资产参考图 + 角色音色，受 2 次熔断上限保护）
  const vidGen = await handleShotsGenerate(client, episodeId, 'video', { 'only-missing': true, wait: true, 'retry-max': '2' })
  stepsLog.push({ step: 'shots_generate_videos', ...vidGen })

  // 6. 分镜视频三层质检拼图
  const videoQa = await client.request<any>('POST', `/qa/episodes/${episodeId}/videos`, {})
  stepsLog.push({ step: 'qa_videos', summary: videoQa.summary, contact_sheets: videoQa.contact_sheets })

  // 7. 自动分析时间线并应用可剪辑抢救的 trim（最后一镜压轴结尾钩子镜严禁自动裁尾）
  await client.request('POST', `/timeline/episodes/${episodeId}/analyze`, { enable_cloud_probe: false })
  const maxShotNumber = Math.max(0, ...(videoQa.shots || []).map((s: any) => Number(s.storyboard_number) || 0))
  for (const shot of videoQa.shots || []) {
    if (shot.verdict === 'salvageable_by_trim' && shot.recommended_trim) {
      const isEndingHook = Number(shot.storyboard_number) === maxShotNumber && maxShotNumber > 0
      if (isEndingHook) {
        // 压轴结尾钩子镜只允许在确有明显片头静帧时微调 trim-in，严禁自动 trim-out 切掉结尾钩子
        if (Number(shot.recommended_trim.trim_in_sec) > 0.2) {
          await handleEditPatchClip(client, episodeId, {
            shot: String(shot.storyboard_number),
            'trim-in': String(shot.recommended_trim.trim_in_sec),
          })
        }
        continue
      }
      await handleEditPatchClip(client, episodeId, {
        shot: String(shot.storyboard_number),
        'trim-in': String(shot.recommended_trim.trim_in_sec),
        'trim-out': String(shot.recommended_trim.trim_out_sec),
      })
    }
  }

  // 8. 渲染精剪成片
  const rendered = await handleEditRender(client, episodeId, true)
  stepsLog.push({ step: 'edit_render', ...rendered })

  return {
    status: 'completed',
    episode_id: episodeId,
    video_qa_summary: videoQa.summary,
    video_contact_sheets: videoQa.contact_sheets,
    final_cut: rendered,
    steps: stepsLog,
  }
}

function flagJson(flags: Record<string, string | boolean>, key: string): any {
  const raw = flagStr(flags, key)
  if (!raw) return undefined
  const text = raw.startsWith('@')
    ? fs.readFileSync(path.resolve(raw.slice(1)), 'utf8')
    : raw
  return JSON.parse(text)
}

const TRANSLATE_SUPPORTED_LANGUAGES = [
  { code: 'en', label: 'English（英语）' },
  { code: 'es', label: 'Español（西班牙语）' },
  { code: 'ja', label: '日本語（日语）' },
  { code: 'ko', label: '한국어（韩语）' },
  { code: 'id', label: 'Bahasa Indonesia（印尼语）' },
  { code: 'th', label: 'ไทย（泰语）' },
  { code: 'vi', label: 'Tiếng Việt（越南语）' },
  { code: 'pt', label: 'Português（葡萄牙语）' },
  { code: 'fr', label: 'Français（法语）' },
  { code: 'de', label: 'Deutsch（德语）' },
  { code: 'ar', label: 'العربية（阿拉伯语）' },
  { code: 'ru', label: 'Русский（俄语）' },
  { code: 'zh', label: '中文（普通话）' },
]

function isLocalClientUrl(baseUrl: string): boolean {
  try {
    const u = new URL(baseUrl)
    return u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '::1'
  } catch {
    return false
  }
}

function resolveLocalDataAbsPath(relPath?: string | null): string | null {
  if (!relPath || typeof relPath !== 'string') return null
  if (path.isAbsolute(relPath)) return fs.existsSync(relPath) ? relPath : null
  const clean = relPath.replace(/^\/+/, '')
  const direct = path.join(resolvedDataDir, clean)
  if (fs.existsSync(direct)) return direct
  const underStorage = path.join(resolvedDataDir, 'storage', clean)
  if (fs.existsSync(underStorage)) return underStorage
  return null
}

function enrichDubPaths(dub: any) {
  if (!dub || typeof dub !== 'object') return dub
  return {
    ...dub,
    dubbed_video_abs_path: resolveLocalDataAbsPath(dub.dubbed_video_path),
    dubbed_audio_abs_path: resolveLocalDataAbsPath(dub.dubbed_audio_path),
    seed_video_abs_path: resolveLocalDataAbsPath(dub.seed_video_path),
    target_srt_abs_path: resolveLocalDataAbsPath(dub.target_srt_path),
    source_srt_abs_path: resolveLocalDataAbsPath(dub.source_srt_path),
    ass_abs_path: resolveLocalDataAbsPath(dub.ass_path),
  }
}

const MAX_EPISODE_GLOSSARY_ITEMS = 20
const COPYRIGHT_ERROR_CODE = 'COPYRIGHT_RESTRICTED'
const COPYRIGHT_USER_DECISION_HINT =
  '当前剧集视频或背景音乐触发版权保护限制。严禁 Agent 擅自重试、更换线路盲试、切分视频或私自剥离背景音轨；请立即暂停当前集并向用户如实说明版权报错详情，由用户决定下一步（如跳过本集继续下一集、替换去版权音乐后的原片再译制，或终止任务）。'

function isCliCopyrightError(input: unknown): boolean {
  const text = typeof input === 'string'
    ? input
    : input && typeof input === 'object'
      ? `${(input as any).code || ''} ${(input as any).errorCode || ''} ${(input as any).error_code || ''} ${(input as any).message || ''} ${(input as any).error_msg || ''}`
      : String(input ?? '')
  if (!text.trim()) return false
  return /copyright|intellectual[\s_-]*property|ip[\s_-]*infring|music[\s_-]*rights|版权|著作权|侵权|受版权保护|音乐版权|音源版权/i.test(text)
}

function parseGlossaryEntriesRaw(
  rawInput: string | unknown,
  opts?: { allowTruncate?: boolean },
): Array<{ source: string; target: string }> {
  let raw: unknown = rawInput
  let list: Array<{ source: string; target: string }>
  if (typeof rawInput === 'string') {
    const trimmed = rawInput.trim()
    if (!trimmed) return []
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
      try {
        raw = JSON.parse(trimmed)
      } catch (err: any) {
        throw new Error(`术语表 JSON 解析失败：${err?.message || err}`)
      }
      const arr = Array.isArray(raw) ? raw : (raw && typeof raw === 'object' ? [raw] : null)
      if (!arr) {
        throw new Error('术语表必须是 JSON 数组（如 [{"source":"林风","target":"Ethan"}]）或 "原名=译名,原名2=译名2" 简写')
      }
      list = arr
        .map((item: any) => ({
          source: String(item?.source ?? item?.src ?? '').trim().slice(0, 80),
          target: String(item?.target ?? item?.dst ?? '').trim().slice(0, 120),
        }))
        .filter(item => Boolean(item.source))
    } else {
      // 支持简写格式："林风=Ethan,苏晚=Elena" 或 "林风:Lin Feng;苏晚:Su Wan"
      const pairs = trimmed
        .split(/[,，;\n]+/)
        .map(s => s.trim())
        .filter(Boolean)
      list = []
      for (const pair of pairs) {
        const m = pair.match(/^([^=:：=>]+?)\s*(?:=>|=|:|：)\s*(.*)$/)
        if (!m) {
          throw new Error(`无法解析术语条目「${pair}」，请使用 "原名=译名" 或 JSON 数组 [{"source":"林风","target":"Ethan"}]`)
        }
        const source = m[1].trim().slice(0, 80)
        const target = m[2].trim().slice(0, 120)
        if (source) list.push({ source, target })
      }
    }
  } else {
    const arr = Array.isArray(raw) ? raw : (raw && typeof raw === 'object' ? [raw] : null)
    if (!arr) {
      throw new Error('术语表必须是 JSON 数组（如 [{"source":"林风","target":"Ethan"}]）或 "原名=译名,原名2=译名2" 简写')
    }
    list = arr
      .map((item: any) => ({
        source: String(item?.source ?? item?.src ?? '').trim().slice(0, 80),
        target: String(item?.target ?? item?.dst ?? '').trim().slice(0, 120),
      }))
      .filter(item => Boolean(item.source))
  }
  if (!opts?.allowTruncate && list.length > MAX_EPISODE_GLOSSARY_ITEMS) {
    throw new Error(
      `单集术语表上限为 ${MAX_EPISODE_GLOSSARY_ITEMS} 个词条（当前传入 ${list.length} 个）。请先理解当前剧集出场人物与台词，精选 ≤${MAX_EPISODE_GLOSSARY_ITEMS} 个本集核心词条后再用 --set 写入本集术语表。`,
    )
  }
  return list.slice(0, MAX_EPISODE_GLOSSARY_ITEMS)
}

function parseTranslateGlossary(flags: Record<string, string | boolean>): Array<{ source: string; target: string }> | undefined {
  const glossaryFile = flagStr(flags, 'glossary-file')
  if (glossaryFile) {
    return parseGlossaryEntriesRaw(fs.readFileSync(path.resolve(glossaryFile), 'utf8'))
  }
  const rawStr = flagStr(flags, 'glossary')
  if (rawStr) {
    return parseGlossaryEntriesRaw(rawStr)
  }
  return undefined
}

async function resolveTranslateDubbingSelection(
  client: StudioClient,
  flags: Record<string, string | boolean>,
): Promise<{ audioConfigId?: number; audioModel?: string }> {
  const explicitId = flagNum(flags, 'audio-config')
  const rawModel = flagStr(flags, 'model')?.trim()
  const channel = flagStr(flags, 'channel')?.trim().toLowerCase()

  if (!explicitId && !rawModel && !channel) {
    return {}
  }
  if (channel && channel !== 'direct' && channel !== 'relay') {
    throw new Error(`--channel 仅支持 direct（官方直连）或 relay（中转站），当前收到: ${channel}`)
  }
  if (explicitId && Number.isInteger(explicitId) && explicitId > 0 && !channel && !rawModel) {
    return { audioConfigId: explicitId }
  }

  const assets = await client.request<any>('GET', '/replace/library/assets')
  const configs: any[] = Array.isArray(assets?.seed_audio_configs) ? assets.seed_audio_configs : []
  const matching = configs.filter((c) => {
    if (!c?.supports_video_dubbing) return false
    if (explicitId && Number.isInteger(explicitId) && explicitId > 0 && Number(c.id) !== explicitId) return false
    if (channel && c.channel_type !== channel) return false
    if (rawModel) {
      const mLower = rawModel.toLowerCase()
      const cfgModel = String(c.model || '').toLowerCase()
      const cfgEngine = String(c.engine || '').toLowerCase()
      const exactMatch = cfgModel === mLower
      const dramaAlias = /^dramadub/i.test(rawModel) && (cfgEngine === 'dramadub' || /^dramadub/i.test(cfgModel))
      const seedAlias = /seed-audio|doubao.*audio/i.test(rawModel) && (cfgEngine === 'seed_audio' || /seed-audio|doubao.*audio/i.test(cfgModel))
      if (!exactMatch && !dramaAlias && !seedAlias) return false
    }
    return true
  })

  const picked = matching.find(c => c?.is_active) || matching[0]
  if (!picked) {
    if (explicitId && Number.isInteger(explicitId) && explicitId > 0 && rawModel) {
      return { audioConfigId: explicitId, audioModel: rawModel }
    }
    const filterDesc = [
      channel ? (channel === 'direct' ? '官方直连（火山方舟）' : '中转站（OpenAI 兼容网关）') : '',
      rawModel ? `模型 ${rawModel}` : '',
    ].filter(Boolean).join(' · ')
    throw new Error(`未找到已配置的视频译制线路（${filterDesc || 'SeedAudio 1.5 / dramadub'}），请先运行 ./pds translate models --json 查看可用线路或在工作台「设置 → 音频模型」配置。`)
  }

  return {
    audioConfigId: Number(picked.id),
    audioModel: String(picked.model || rawModel || '').trim() || undefined,
  }
}

async function resolveTranslateEpisodeId(
  client: StudioClient,
  projectId: number,
  explicitEpisodeId?: number,
): Promise<number> {
  if (explicitEpisodeId && Number.isInteger(explicitEpisodeId) && explicitEpisodeId > 0) {
    return explicitEpisodeId
  }
  const detail = await client.request<any>('GET', `/replace/${projectId}`)
  const activeId = Number(detail?.active_episode?.id || detail?.episodes?.[0]?.id)
  if (!Number.isInteger(activeId) || activeId <= 0) {
    throw new Error(`视频翻译项目 #${projectId} 未找到可用剧集`)
  }
  return activeId
}

async function resolveTranslateDubId(
  client: StudioClient,
  projectId: number,
  flags: Record<string, string | boolean>,
  fallbackArg?: string,
): Promise<{ dubId: number; episodeId?: number }> {
  const explicitDub = flagNum(flags, 'dub') || (fallbackArg ? Number(fallbackArg) : undefined)
  if (explicitDub && Number.isInteger(explicitDub) && explicitDub > 0) {
    return { dubId: explicitDub, episodeId: flagNum(flags, 'episode') }
  }
  const lang = flagStr(flags, 'lang')?.trim().toLowerCase()
  const epId = await resolveTranslateEpisodeId(client, projectId, flagNum(flags, 'episode'))
  const detail = await client.request<any>('GET', `/replace/${projectId}?episode_id=${epId}`)
  const dubs: any[] = Array.isArray(detail?.dubs) ? detail.dubs : []
  const matched = lang
    ? dubs.find(d => String(d?.target_language || '').toLowerCase() === lang)
    : dubs[0]
  if (!matched?.id) {
    throw new Error(
      lang
        ? `项目 #${projectId} 剧集 #${epId} 未找到语种为 ${lang} 的译制轨`
        : `请通过 --dub <dubId> 或 --lang <code> 指定译制轨`,
    )
  }
  return { dubId: Number(matched.id), episodeId: epId }
}

async function waitForDubCompletion(
  client: StudioClient,
  projectId: number,
  episodeId: number,
  dubId: number,
  timeoutSec = 900,
): Promise<any> {
  const deadline = Date.now() + Math.max(30, timeoutSec) * 1000
  while (Date.now() < deadline) {
    const detail = await client.request<any>('GET', `/replace/${projectId}?episode_id=${episodeId}`)
    const dubs: any[] = Array.isArray(detail?.dubs) ? detail.dubs : []
    const row = dubs.find(d => Number(d?.id) === dubId)
    if (!row) {
      throw new Error(`译制轨 #${dubId} 不存在`)
    }
    const status = String(row.status || '').toLowerCase()
    if (status === 'completed') {
      return enrichDubPaths(row)
    }
    if (status === 'failed') {
      const errMsg = row.error_msg || `译制轨 #${dubId} (${row.target_language}) 执行失败`
      const err = new Error(errMsg) as Error & {
        errorCode?: string
        requiresUserDecision?: boolean
        actionRequired?: string
        episodeId?: number
        projectId?: number
      }
      if (row.is_copyright_error || row.error_code === COPYRIGHT_ERROR_CODE || isCliCopyrightError(errMsg)) {
        err.errorCode = COPYRIGHT_ERROR_CODE
        err.requiresUserDecision = true
        err.actionRequired = row.user_decision_hint || COPYRIGHT_USER_DECISION_HINT
        err.episodeId = episodeId
        err.projectId = projectId
      }
      throw err
    }
    await sleep(3000)
  }
  throw new Error(`等待译制轨 #${dubId} 超时（超过 ${timeoutSec} 秒）`)
}

async function copyOrDownloadStorageFile(
  client: StudioClient,
  relPath: string,
  destPath: string,
): Promise<string> {
  const absDest = path.resolve(destPath)
  fs.mkdirSync(path.dirname(absDest), { recursive: true })
  const localAbs = resolveLocalDataAbsPath(relPath)
  if (localAbs) {
    fs.copyFileSync(localAbs, absDest)
    return absDest
  }
  await client.downloadStaticFile(relPath, absDest)
  return absDest
}

async function handleAudioExtractAction(
  client: StudioClient,
  flags: Record<string, string | boolean>,
  positionalArg?: string,
): Promise<any> {
  const projectId = flagNum(flags, 'project')
  const filePathFlag = flagStr(flags, 'file') || (!projectId && positionalArg && !/^\d+$/.test(positionalArg) ? positionalArg : undefined)
  const outPath = flagStr(flags, 'out')
  const force = flagBool(flags, 'force')
  const startSec = flagNum(flags, 'start')
  const durationSec = flagNum(flags, 'duration')

  if (projectId && Number.isInteger(projectId) && projectId > 0) {
    const epId = await resolveTranslateEpisodeId(client, projectId, flagNum(flags, 'episode'))
    const payload: Record<string, any> = {}
    if (filePathFlag) payload.file_path = path.resolve(filePathFlag)
    if (force) payload.force = true
    const res = await client.request<any>(
      'POST',
      `/replace/${projectId}/episodes/${epId}/extract-audio`,
      payload,
      180_000,
    )
    let copiedAudioPath: string | null = null
    if (outPath && res?.audio_path) {
      copiedAudioPath = await copyOrDownloadStorageFile(client, res.audio_path, outPath)
    }
    return {
      ...res,
      audio_abs_path: res?.audio_abs_path || resolveLocalDataAbsPath(res?.audio_path),
      ...(copiedAudioPath ? { copied_audio_path: copiedAudioPath } : {}),
    }
  }

  if (!filePathFlag) {
    throw new Error('请提供 --project <id> [--episode <eid>] 或 --file <视频路径>')
  }
  const payload: Record<string, any> = {
    file_path: path.resolve(filePathFlag),
  }
  if (outPath) payload.output_path = path.resolve(outPath)
  if (force) payload.force = true
  if (startSec !== undefined) payload.start_sec = startSec
  if (durationSec !== undefined) payload.duration_sec = durationSec
  return await client.request<any>('POST', '/replace/audio/extract', payload, 180_000)
}

async function handleAudioUnderstandAction(
  client: StudioClient,
  flags: Record<string, string | boolean>,
  opts?: { defaultMode?: 'episode_translate' | 'transcribe' | 'ask'; positionalArg?: string },
): Promise<any> {
  const projectId = flagNum(flags, 'project')
  const filePathFlag = flagStr(flags, 'file') || (!projectId && opts?.positionalArg && !/^\d+$/.test(opts.positionalArg) ? opts.positionalArg : undefined)
  const audioFileFlag = flagStr(flags, 'audio-file')
  const mode = (flagStr(flags, 'mode') || opts?.defaultMode || 'episode_translate').trim().toLowerCase()
  const lang = flagStr(flags, 'lang') || 'en'
  const prompt = flagStr(flags, 'prompt')
  const startSec = flagNum(flags, 'start')
  const durationSec = flagNum(flags, 'duration')
  const model = flagStr(flags, 'model')
  const configId = flagNum(flags, 'config')
  const applyGlossary = flagBool(flags, 'apply-glossary')
  const prevGlossaryRaw = flagStr(flags, 'prev-glossary')
  const prevGlossary = prevGlossaryRaw ? parseGlossaryEntriesRaw(prevGlossaryRaw, { allowTruncate: true }) : undefined
  const prevContextFile = flagStr(flags, 'prev-context-file')
  const prevContextRaw = prevContextFile
    ? fs.readFileSync(path.resolve(prevContextFile), 'utf8').trim()
    : flagStr(flags, 'prev-context')?.trim()
  const outPath = flagStr(flags, 'out')

  const payload: Record<string, any> = {
    mode,
    target_language: lang,
  }
  if (filePathFlag) payload.file_path = path.resolve(filePathFlag)
  if (audioFileFlag) payload.audio_file_path = path.resolve(audioFileFlag)
  if (prompt) payload.prompt = prompt
  if (startSec !== undefined) payload.start_sec = startSec
  if (durationSec !== undefined) payload.duration_sec = durationSec
  if (flags['with-utterances'] !== undefined) payload.include_utterances = flagBool(flags, 'with-utterances')
  if (model) payload.model = model
  if (configId !== undefined) payload.config_id = configId
  if (prevGlossary) payload.previous_glossary = prevGlossary
  if (prevContextRaw) payload.previous_context = prevContextRaw
  if (applyGlossary) payload.apply_glossary = true

  let result: any
  if (projectId && Number.isInteger(projectId) && projectId > 0) {
    const epId = await resolveTranslateEpisodeId(client, projectId, flagNum(flags, 'episode'))
    result = await client.request<any>(
      'POST',
      `/replace/${projectId}/episodes/${epId}/understand-audio`,
      payload,
      240_000,
    )
  } else {
    if (!payload.file_path) {
      throw new Error('请提供 --file <音视频路径> 或 --project <id> [--episode <eid>]')
    }
    result = await client.request<any>(
      'POST',
      '/replace/audio/understand',
      payload,
      240_000,
    )
  }

  if (outPath) {
    const absOut = path.resolve(outPath)
    fs.mkdirSync(path.dirname(absOut), { recursive: true })
    fs.writeFileSync(absOut, JSON.stringify(result, null, 2), 'utf8')
    return {
      ...result,
      saved_json_path: absOut,
    }
  }
  return result
}

async function handleAudioCommand(
  client: StudioClient,
  sub: string | undefined,
  arg3: string | undefined,
  flags: Record<string, string | boolean>,
): Promise<any> {
  if (!sub || sub === 'help') {
    printHelp()
    return { ok: true }
  }
  if (sub === 'status' || sub === 'models') {
    const assets = await client.request<any>('GET', '/replace/library/assets')
    return assets?.audio_understanding || { available: false }
  }
  if (sub === 'extract' || sub === 'extract-audio') {
    return await handleAudioExtractAction(client, flags, arg3)
  }
  if (sub === 'understand' || sub === 'translate') {
    return await handleAudioUnderstandAction(client, flags, {
      defaultMode: 'episode_translate',
      positionalArg: arg3,
    })
  }
  if (sub === 'transcribe' || sub === 'asr') {
    return await handleAudioUnderstandAction(client, flags, {
      defaultMode: 'transcribe',
      positionalArg: arg3,
    })
  }
  if (sub === 'ask' || sub === 'qa') {
    return await handleAudioUnderstandAction(client, flags, {
      defaultMode: 'ask',
      positionalArg: arg3,
    })
  }
  throw new Error(`未知 audio 子命令: ${sub}（支持 status | extract | understand | translate | transcribe | ask）`)
}

async function handleTranslateCommand(
  client: StudioClient,
  sub: string | undefined,
  arg3: string | undefined,
  flags: Record<string, string | boolean>,
): Promise<any> {
  if (!sub || sub === 'help') {
    printHelp()
    return { ok: true }
  }

  if (sub === 'models' || sub === 'channels') {
    const assets = await client.request<any>('GET', '/replace/library/assets')
    const configs: any[] = Array.isArray(assets?.seed_audio_configs) ? assets.seed_audio_configs : []
    return {
      seed_audio_configs: configs,
      direct_available: configs.some(c => c?.supports_video_dubbing && c?.channel_type === 'direct'),
      relay_available: configs.some(c => c?.supports_video_dubbing && c?.channel_type === 'relay'),
      media_relay_ready: Boolean(assets?.media_relay_ready),
      subtitle_eraser: assets?.subtitle_eraser || null,
      audio_understanding: assets?.audio_understanding || null,
      supported_languages: TRANSLATE_SUPPORTED_LANGUAGES,
    }
  }

  if (sub === 'extract-audio') {
    return await handleAudioExtractAction(client, flags, arg3)
  }

  if (sub === 'understand-audio' || sub === 'understand') {
    return await handleAudioUnderstandAction(client, flags, {
      defaultMode: 'episode_translate',
      positionalArg: arg3,
    })
  }

  if (sub === 'eraser-status') {
    return await client.request<any>('GET', '/replace/subtitle-eraser/status')
  }

  if (sub === 'install-eraser') {
    const wait = flagBool(flags, 'wait')
    const timeoutSec = flagNum(flags, 'timeout-sec') || 900
    const started = await client.request<any>('POST', '/replace/subtitle-eraser/install', { sync: false }, 60_000)
    if (!wait || started?.route_b?.installed) return started
    const deadline = Date.now() + Math.max(60, timeoutSec) * 1000
    while (Date.now() < deadline) {
      await sleep(2500)
      const st = await client.request<any>('GET', '/replace/subtitle-eraser/status')
      if (st?.route_b?.installed && st?.route_b?.install_status !== 'installing') {
        return st
      }
      if (st?.route_b?.install_status === 'failed') {
        throw new Error(st?.route_b?.error || '安装路线 B AI 去字幕小模型失败')
      }
    }
    throw new Error(`等待路线 B AI 去字幕模型安装超时（超过 ${timeoutSec} 秒）`)
  }

  if (sub === 'list') {
    const res = await client.request<any>('GET', '/replace')
    const allItems: any[] = Array.isArray(res?.items) ? res.items : []
    const items = flagBool(flags, 'all')
      ? allItems
      : allItems.filter(p => p?.project_type === 'video_translate')
    return { items, total: items.length }
  }

  if (sub === 'create') {
    const title = flagStr(flags, 'title') || arg3 || `视频翻译项目 ${new Date().toLocaleDateString('zh-CN')}`
    const glossary = parseTranslateGlossary(flags)
    const { audioConfigId, audioModel } = await resolveTranslateDubbingSelection(client, flags)
    const settings: Record<string, any> = {}
    if (glossary) settings.translationGlossary = glossary
    if (audioConfigId) settings.audioConfigId = audioConfigId
    if (audioModel) settings.audioModel = audioModel
    return await client.request<any>('POST', '/replace', {
      project_type: 'video_translate',
      title,
      ...(Object.keys(settings).length ? { settings } : {}),
    })
  }

  if (sub === 'get' || sub === 'status') {
    const projectId = flagNum(flags, 'project') || Number(arg3)
    if (!Number.isInteger(projectId) || projectId <= 0) {
      throw new Error('请指定项目 ID（--project <id> 或位置参数）')
    }
    const epId = flagNum(flags, 'episode')
    const detail = await client.request<any>('GET', `/replace/${projectId}${epId ? `?episode_id=${epId}` : ''}`)
    return {
      ...detail,
      dubs: Array.isArray(detail?.dubs) ? detail.dubs.map(enrichDubPaths) : [],
    }
  }

  if (sub === 'delete') {
    const projectId = flagNum(flags, 'project') || Number(arg3)
    if (!Number.isInteger(projectId) || projectId <= 0) {
      throw new Error('请指定要删除的项目 ID（--project <id> 或位置参数）')
    }
    return await client.request<any>('DELETE', `/replace/${projectId}`)
  }

  if (sub === 'add-episode') {
    const projectId = flagNum(flags, 'project') || Number(arg3)
    if (!Number.isInteger(projectId) || projectId <= 0) {
      throw new Error('请通过 --project <id> 指定视频翻译项目 ID')
    }
    const title = flagStr(flags, 'title')
    return await client.request<any>('POST', `/replace/${projectId}/episodes`, {
      ...(title ? { title } : {}),
    })
  }

  if (sub === 'glossary') {
    const projectId = flagNum(flags, 'project') || Number(arg3)
    if (!Number.isInteger(projectId) || projectId <= 0) {
      throw new Error('请通过 --project <id> 指定视频翻译项目 ID')
    }
    const epId = await resolveTranslateEpisodeId(client, projectId, flagNum(flags, 'episode'))
    const detail = await client.request<any>('GET', `/replace/${projectId}?episode_id=${epId}`)
    const activeEp = detail?.active_episode || null
    const existingRaw = Array.isArray(activeEp?.glossary)
      ? activeEp.glossary
      : (Array.isArray(detail?.project?.settings?.translationGlossary) ? detail.project.settings.translationGlossary : [])
    const existing = parseGlossaryEntriesRaw(existingRaw, { allowTruncate: true })

    const shouldCopyPrev = flagBool(flags, 'copy-prev')
    const shouldClear = flagBool(flags, 'clear')
    const setFile = flagStr(flags, 'set-file')
    const setRaw = flagStr(flags, 'set')
    const addRaw = flagStr(flags, 'add')
    const glossaryFromFlag = parseTranslateGlossary(flags)

    if (!shouldCopyPrev && !shouldClear && !setFile && !setRaw && !addRaw && !glossaryFromFlag) {
      return {
        project_id: projectId,
        episode_id: epId,
        episode_no: activeEp?.episode_no ?? 1,
        episode_title: activeEp?.title || null,
        max_items: MAX_EPISODE_GLOSSARY_ITEMS,
        total: existing.length,
        glossary_inherited: Boolean(activeEp?.glossary_inherited),
        glossary: existing,
      }
    }

    if (shouldCopyPrev) {
      const updatedEp = await client.request<any>('PATCH', `/replace/${projectId}/episodes/${epId}`, {
        copy_prev_glossary: true,
      })
      const saved = Array.isArray(updatedEp?.glossary) ? updatedEp.glossary : []
      return {
        project_id: projectId,
        episode_id: epId,
        episode_no: updatedEp?.episode_no ?? activeEp?.episode_no ?? 1,
        episode_title: updatedEp?.title || activeEp?.title || null,
        updated: true,
        copied_from_prev: true,
        max_items: MAX_EPISODE_GLOSSARY_ITEMS,
        total: saved.length,
        glossary: saved,
      }
    }

    let nextGlossary: Array<{ source: string; target: string }>
    if (shouldClear) {
      nextGlossary = []
    } else if (setFile || setRaw) {
      const content = setFile ? fs.readFileSync(path.resolve(setFile), 'utf8') : setRaw!
      nextGlossary = parseGlossaryEntriesRaw(content)
    } else {
      const incoming = addRaw ? parseGlossaryEntriesRaw(addRaw) : (glossaryFromFlag || [])
      const merged = new Map<string, string>()
      for (const item of existing) merged.set(item.source, item.target)
      for (const item of incoming) merged.set(item.source, item.target)
      if (merged.size > MAX_EPISODE_GLOSSARY_ITEMS) {
        throw new Error(
          `合并后本集术语表共 ${merged.size} 个词条，超过单集上限 ${MAX_EPISODE_GLOSSARY_ITEMS} 个。请先理解当前剧集实际出场人物与台词，重新生成 ≤${MAX_EPISODE_GLOSSARY_ITEMS} 个词条并用 --set 覆盖本集术语表。`,
        )
      }
      nextGlossary = Array.from(merged.entries()).map(([source, target]) => ({ source, target }))
    }

    const updatedEp = await client.request<any>('PATCH', `/replace/${projectId}/episodes/${epId}`, {
      glossary: nextGlossary,
    })
    const saved = Array.isArray(updatedEp?.glossary) ? updatedEp.glossary : nextGlossary
    return {
      project_id: projectId,
      episode_id: epId,
      episode_no: updatedEp?.episode_no ?? activeEp?.episode_no ?? 1,
      episode_title: updatedEp?.title || activeEp?.title || null,
      updated: true,
      max_items: MAX_EPISODE_GLOSSARY_ITEMS,
      total: saved.length,
      glossary: saved,
    }
  }

  if (sub === 'upload') {
    const projectId = flagNum(flags, 'project') || Number(arg3)
    if (!Number.isInteger(projectId) || projectId <= 0) {
      throw new Error('请通过 --project <id> 指定视频翻译项目 ID')
    }
    const filePath = flagStr(flags, 'file')
    if (!filePath) throw new Error('请通过 --file <videoPath> 指定本地原片视频路径')
    const absVideo = path.resolve(filePath)
    if (!fs.existsSync(absVideo)) throw new Error(`原片视频文件不存在: ${absVideo}`)
    const epId = flagNum(flags, 'episode')
    const qs = epId ? `?episode_id=${epId}` : ''
    if (isLocalClientUrl(client.baseUrl)) {
      return await client.request<any>('POST', `/replace/${projectId}/source${qs}`, {
        file_path: absVideo,
      }, 300_000)
    }
    return await client.uploadMultipartFile<any>(`/replace/${projectId}/source${qs}`, absVideo, 'file', 600_000)
  }

  if (sub === 'detect-subtitles') {
    const projectId = flagNum(flags, 'project') || Number(arg3)
    if (!Number.isInteger(projectId) || projectId <= 0) {
      throw new Error('请通过 --project <id> 指定视频翻译项目 ID')
    }
    const epId = await resolveTranslateEpisodeId(client, projectId, flagNum(flags, 'episode'))
    const res = await client.request<any>('POST', `/replace/${projectId}/episodes/${epId}/detect-subtitles`, {}, 180_000)
    return {
      project_id: projectId,
      episode_id: epId,
      ...res,
    }
  }

  if (sub === 'set-erase') {
    const projectId = flagNum(flags, 'project') || Number(arg3)
    if (!Number.isInteger(projectId) || projectId <= 0) {
      throw new Error('请通过 --project <id> 指定视频翻译项目 ID')
    }
    const epId = await resolveTranslateEpisodeId(client, projectId, flagNum(flags, 'episode'))
    const body: Record<string, any> = {}
    const modeRaw = flagStr(flags, 'mode')?.trim().toLowerCase()
    if (modeRaw) {
      const normalizedMode = modeRaw === 'route_a' ? 'smart_stroke' : (modeRaw === 'route_b' ? 'sttn_ai' : modeRaw)
      if (!['off', 'smart_stroke', 'sttn_ai', 'delogo', 'frosted_bar'].includes(normalizedMode)) {
        throw new Error(`--mode 仅支持 off | smart_stroke(route_a) | sttn_ai(route_b) | delogo | frosted_bar，当前收到: ${modeRaw}`)
      }
      body.mode = normalizedMode
    }
    if (flags['only-during-cues'] !== undefined) {
      body.only_during_cues = flagBool(flags, 'only-during-cues')
    }
    if (flags['align-subtitle'] !== undefined) {
      body.align_new_subtitle = flagBool(flags, 'align-subtitle')
    }
    const box: Record<string, number> = {}
    const xPct = flagNum(flags, 'x')
    const yPct = flagNum(flags, 'y')
    const wPct = flagNum(flags, 'w')
    const hPct = flagNum(flags, 'h')
    if (xPct !== undefined) box.xPct = xPct
    if (yPct !== undefined) box.yPct = yPct
    if (wPct !== undefined) box.wPct = wPct
    if (hPct !== undefined) box.hPct = hPct
    if (Object.keys(box).length) body.box = box
    const res = await client.request<any>('PATCH', `/replace/${projectId}/episodes/${epId}/subtitle-erase`, body)
    return {
      project_id: projectId,
      episode_id: epId,
      ...res,
    }
  }

  if (sub === 'preview-erase') {
    const projectId = flagNum(flags, 'project') || Number(arg3)
    if (!Number.isInteger(projectId) || projectId <= 0) {
      throw new Error('请通过 --project <id> 指定视频翻译项目 ID')
    }
    const epId = await resolveTranslateEpisodeId(client, projectId, flagNum(flags, 'episode'))
    const body: Record<string, any> = {}
    const modeRaw = flagStr(flags, 'mode')?.trim().toLowerCase()
    if (modeRaw) {
      body.mode = modeRaw === 'route_a' ? 'smart_stroke' : (modeRaw === 'route_b' ? 'sttn_ai' : modeRaw)
    }
    const timeSec = flagNum(flags, 'time')
    if (timeSec !== undefined) body.time_sec = timeSec
    const durationSec = flagNum(flags, 'duration')
    if (durationSec !== undefined) body.duration_sec = durationSec
    const box: Record<string, number> = {}
    const xPct = flagNum(flags, 'x')
    const yPct = flagNum(flags, 'y')
    const wPct = flagNum(flags, 'w')
    const hPct = flagNum(flags, 'h')
    if (xPct !== undefined) box.xPct = xPct
    if (yPct !== undefined) box.yPct = yPct
    if (wPct !== undefined) box.wPct = wPct
    if (hPct !== undefined) box.hPct = hPct
    if (Object.keys(box).length) body.box = box

    const res = await client.request<any>('POST', `/replace/${projectId}/episodes/${epId}/preview-erase`, body, 300_000)
    const outPath = flagStr(flags, 'out')
    let copiedAfterMp4: string | null = null
    if (outPath && res?.after_video_path) {
      copiedAfterMp4 = await copyOrDownloadStorageFile(client, res.after_video_path, outPath)
    }
    return {
      project_id: projectId,
      episode_id: epId,
      ...res,
      before_video_abs_path: resolveLocalDataAbsPath(res?.before_video_path),
      after_video_abs_path: resolveLocalDataAbsPath(res?.after_video_path),
      before_frame_abs_path: resolveLocalDataAbsPath(res?.before_frame_path),
      after_frame_abs_path: resolveLocalDataAbsPath(res?.after_frame_path),
      copied_after_mp4_path: copiedAfterMp4,
    }
  }

  if (sub === 'dub') {
    const projectId = flagNum(flags, 'project') || Number(arg3)
    if (!Number.isInteger(projectId) || projectId <= 0) {
      throw new Error('请通过 --project <id> 指定视频翻译项目 ID')
    }
    const epId = await resolveTranslateEpisodeId(client, projectId, flagNum(flags, 'episode'))
    const langsRaw = flagStr(flags, 'lang') || 'en'
    const langs = langsRaw.split(/[,，\s]+/).map(s => s.trim().toLowerCase()).filter(Boolean)
    if (!langs.length) throw new Error('请通过 --lang 指定至少一个目标语种（如 en / es / ja）')
    const { audioConfigId, audioModel } = await resolveTranslateDubbingSelection(client, flags)
    const enhancement = flagStr(flags, 'enhancement') || 'medium'
    const glossaries = parseTranslateGlossary(flags)
    const sourceUrl = flagStr(flags, 'source-url')
    const wait = flagBool(flags, 'wait')
    const timeoutSec = flagNum(flags, 'timeout-sec') || 900

    const results: any[] = []
    for (const lang of langs) {
      const submitted = await client.request<any>('POST', `/replace/${projectId}/dubs`, {
        episode_id: epId,
        target_language: lang,
        dialogue_enhancement: enhancement,
        ...(glossaries ? { glossaries } : {}),
        ...(audioConfigId ? { audio_config_id: audioConfigId } : {}),
        ...(audioModel ? { audio_model: audioModel } : {}),
        ...(sourceUrl ? { source_video_override_url: sourceUrl } : {}),
        sync: false,
      })
      const dubId = Number(submitted?.dub?.id)
      if (wait && dubId > 0) {
        const finished = await waitForDubCompletion(client, projectId, epId, dubId, timeoutSec)
        results.push({ language: lang, status: 'completed', dub: finished })
      } else {
        results.push({ language: lang, status: submitted?.dub?.status || 'pending', dub: enrichDubPaths(submitted?.dub) })
      }
    }
    return langs.length === 1
      ? { project_id: projectId, episode_id: epId, ...results[0] }
      : { project_id: projectId, episode_id: epId, results }
  }

  if (sub === 'set-subtitles' || sub === 'update-dub') {
    const projectId = flagNum(flags, 'project')
    if (!projectId || !Number.isInteger(projectId) || projectId <= 0) {
      throw new Error('请通过 --project <id> 指定视频翻译项目 ID')
    }
    const { dubId } = await resolveTranslateDubId(client, projectId, flags, arg3)
    const body: Record<string, any> = {}
    const mode = flagStr(flags, 'mode')
    if (mode) body.subtitle_mode = mode
    const preset = flagStr(flags, 'preset')
    if (preset) body.subtitle_preset = preset
    const scale = flagNum(flags, 'scale')
    if (scale !== undefined) body.subtitle_scale = scale
    const marginVRaw = flagStr(flags, 'margin-v')
    if (marginVRaw !== undefined) {
      body.margin_v_pct = marginVRaw.toLowerCase() === 'auto' ? null : Number(marginVRaw)
    }
    const enhancement = flagStr(flags, 'enhancement')
    if (enhancement) body.dialogue_enhancement = enhancement
    const glossaries = parseTranslateGlossary(flags)
    if (glossaries) body.glossaries = glossaries
    const cuesFile = flagStr(flags, 'cues-file')
    if (cuesFile) {
      const parsed = JSON.parse(fs.readFileSync(path.resolve(cuesFile), 'utf8'))
      if (!Array.isArray(parsed)) throw new Error('--cues-file 必须是 JSON 数组')
      body.cues = parsed
    }
    const updated = await client.request<any>('PATCH', `/replace/${projectId}/dubs/${dubId}`, body)
    return enrichDubPaths(updated)
  }

  if (sub === 'export') {
    const projectId = flagNum(flags, 'project')
    if (!projectId || !Number.isInteger(projectId) || projectId <= 0) {
      throw new Error('请通过 --project <id> 指定视频翻译项目 ID')
    }
    const { dubId } = await resolveTranslateDubId(client, projectId, flags, arg3)
    const outPath = flagStr(flags, 'out')
    const srtOut = flagStr(flags, 'srt-out')
    const sourceSrtOut = flagStr(flags, 'source-srt-out')
    const assOut = flagStr(flags, 'ass-out')
    const track = flagStr(flags, 'track') || 'target'
    const shouldSync = flagBool(flags, 'wait') || Boolean(outPath || srtOut || sourceSrtOut || assOut) || flags.async !== true

    const exported = await client.request<any>('POST', `/replace/${projectId}/dubs/${dubId}/export`, {
      sync: shouldSync,
    }, 600_000)

    const dub = enrichDubPaths(exported?.dub)
    const dubbedVideoRel = exported?.dubbed_video_path || dub?.dubbed_video_path || null
    let copiedMp4Path: string | null = null
    if (outPath && dubbedVideoRel) {
      copiedMp4Path = await copyOrDownloadStorageFile(client, dubbedVideoRel, outPath)
    }
    let copiedSrtPath: string | null = null
    if (srtOut) {
      const content = await client.requestText('GET', `/replace/${projectId}/dubs/${dubId}/subtitle-file?format=srt&track=${encodeURIComponent(track)}`)
      const absDest = path.resolve(srtOut)
      fs.mkdirSync(path.dirname(absDest), { recursive: true })
      fs.writeFileSync(absDest, content, 'utf8')
      copiedSrtPath = absDest
    }
    let copiedSourceSrtPath: string | null = null
    if (sourceSrtOut) {
      const content = await client.requestText('GET', `/replace/${projectId}/dubs/${dubId}/subtitle-file?format=srt&track=source`)
      const absDest = path.resolve(sourceSrtOut)
      fs.mkdirSync(path.dirname(absDest), { recursive: true })
      fs.writeFileSync(absDest, content, 'utf8')
      copiedSourceSrtPath = absDest
    }
    let copiedAssPath: string | null = null
    if (assOut) {
      const content = await client.requestText('GET', `/replace/${projectId}/dubs/${dubId}/subtitle-file?format=ass&track=${encodeURIComponent(track)}`)
      const absDest = path.resolve(assOut)
      fs.mkdirSync(path.dirname(absDest), { recursive: true })
      fs.writeFileSync(absDest, content, 'utf8')
      copiedAssPath = absDest
    }

    return {
      project_id: projectId,
      dub_id: dubId,
      dubbed_video_path: dubbedVideoRel,
      dubbed_video_abs_path: resolveLocalDataAbsPath(dubbedVideoRel),
      copied_mp4_path: copiedMp4Path,
      copied_srt_path: copiedSrtPath,
      copied_source_srt_path: copiedSourceSrtPath,
      copied_ass_path: copiedAssPath,
      dub,
    }
  }

  if (sub === 'run') {
    const filePath = flagStr(flags, 'file')
    let projectId = flagNum(flags, 'project')
    if (!filePath && !projectId) {
      throw new Error('请通过 --file <videoPath> 提供本地原片视频，或通过 --project <id> 指定已有视频翻译项目')
    }
    const langsRaw = flagStr(flags, 'lang') || 'en'
    const langs = langsRaw.split(/[,，\s]+/).map(s => s.trim().toLowerCase()).filter(Boolean)
    if (!langs.length) throw new Error('请通过 --lang 指定至少一个目标语种（如 en / es / ja）')

    const { audioConfigId, audioModel } = await resolveTranslateDubbingSelection(client, flags)
    const glossaries = parseTranslateGlossary(flags)
    const enhancement = flagStr(flags, 'enhancement') || 'medium'
    const erasePolicyRaw = (flagStr(flags, 'erase') || 'off').trim().toLowerCase()
    const erasePolicy = erasePolicyRaw === 'route_a'
      ? 'smart_stroke'
      : (erasePolicyRaw === 'route_b' ? 'sttn_ai' : erasePolicyRaw)
    if (!['auto', 'off', 'smart_stroke', 'sttn_ai', 'delogo', 'frosted_bar'].includes(erasePolicy)) {
      throw new Error(`--erase 仅支持 auto | off | smart_stroke(route_a) | sttn_ai(route_b) | delogo | frosted_bar，当前收到: ${erasePolicyRaw}`)
    }
    if (erasePolicy === 'sttn_ai') {
      const st = await client.request<any>('GET', '/replace/subtitle-eraser/status')
      if (!st?.route_b?.installed) {
        if (flagBool(flags, 'auto-install-eraser')) {
          await handleTranslateCommand(client, 'install-eraser', undefined, { wait: true, 'timeout-sec': String(flagNum(flags, 'timeout-sec') || 900) })
        } else {
          throw new Error('路线 B（PP-OCRv4 + STTN AI 高清去字幕小模型）尚未安装下载，请先运行 ./pds translate install-eraser --wait --json 安装，或改用默认路线 A（--erase smart_stroke）')
        }
      }
    }
    const subtitleMode = flagStr(flags, 'subtitle-mode') || 'target_only'
    const subtitlePreset = flagStr(flags, 'preset') || 'comic_cinema'
    const subtitleScale = flagNum(flags, 'scale')
    const marginVRaw = flagStr(flags, 'margin-v')
    const outDir = flagStr(flags, 'out-dir')
    const timeoutSec = flagNum(flags, 'timeout-sec') || 900

    let episodeId = flagNum(flags, 'episode')
    const baseName = filePath ? path.basename(filePath, path.extname(filePath)) : `project_${projectId}`

    if (!projectId) {
      const title = flagStr(flags, 'title') || baseName
      const created = await handleTranslateCommand(client, 'create', undefined, {
        title,
        ...(audioConfigId ? { 'audio-config': String(audioConfigId) } : {}),
        ...(audioModel ? { model: audioModel } : {}),
        ...(flagStr(flags, 'glossary') ? { glossary: flagStr(flags, 'glossary')! } : {}),
        ...(flagStr(flags, 'glossary-file') ? { 'glossary-file': flagStr(flags, 'glossary-file')! } : {}),
      })
      projectId = Number(created?.project?.id || created?.id)
      episodeId = Number(created?.active_episode?.id || created?.episodes?.[0]?.id) || episodeId
    } else if (flagBool(flags, 'new-episode')) {
      const ep = await handleTranslateCommand(client, 'add-episode', undefined, {
        project: String(projectId),
        ...(flagStr(flags, 'episode-title') ? { title: flagStr(flags, 'episode-title')! } : {}),
      })
      episodeId = Number(ep?.episode?.id || ep?.id) || episodeId
    }

    episodeId = await resolveTranslateEpisodeId(client, projectId!, episodeId)

    if (filePath) {
      await handleTranslateCommand(client, 'upload', undefined, {
        project: String(projectId),
        episode: String(episodeId),
        file: filePath,
      })
    }

    // 原片硬字幕检测与擦除策略
    let subtitleErase: any = null
    let recommendedMarginVPct: number | undefined
    if (erasePolicy === 'off') {
      const res = await handleTranslateCommand(client, 'set-erase', undefined, {
        project: String(projectId),
        episode: String(episodeId),
        mode: 'off',
      })
      subtitleErase = res.subtitle_erase
    } else {
      try {
        const detected = await handleTranslateCommand(client, 'detect-subtitles', undefined, {
          project: String(projectId),
          episode: String(episodeId),
        })
        subtitleErase = detected.subtitle_erase
        recommendedMarginVPct = detected.recommended_margin_v_pct
      } catch {
        // 视觉模型未配置时静默回退，不阻断翻译主流程
      }
      if (['smart_stroke', 'sttn_ai', 'delogo', 'frosted_bar'].includes(erasePolicy)) {
        const res = await handleTranslateCommand(client, 'set-erase', undefined, {
          project: String(projectId),
          episode: String(episodeId),
          mode: erasePolicy,
          ...(flags['only-during-cues'] !== undefined ? { 'only-during-cues': String(flagBool(flags, 'only-during-cues')) } : {}),
          ...(flagStr(flags, 'x') ? { x: flagStr(flags, 'x')! } : {}),
          ...(flagStr(flags, 'y') ? { y: flagStr(flags, 'y')! } : {}),
          ...(flagStr(flags, 'w') ? { w: flagStr(flags, 'w')! } : {}),
          ...(flagStr(flags, 'h') ? { h: flagStr(flags, 'h')! } : {}),
        })
        subtitleErase = res.subtitle_erase
        recommendedMarginVPct = res.recommended_margin_v_pct
      }
    }

    const results: any[] = []
    for (const lang of langs) {
      const dubbed = await handleTranslateCommand(client, 'dub', undefined, {
        project: String(projectId),
        episode: String(episodeId),
        lang,
        enhancement,
        wait: true,
        'timeout-sec': String(timeoutSec),
        ...(audioConfigId ? { 'audio-config': String(audioConfigId) } : {}),
        ...(audioModel ? { model: audioModel } : {}),
        ...(flagStr(flags, 'glossary') ? { glossary: flagStr(flags, 'glossary')! } : {}),
        ...(flagStr(flags, 'glossary-file') ? { 'glossary-file': flagStr(flags, 'glossary-file')! } : {}),
        ...(flagStr(flags, 'source-url') ? { 'source-url': flagStr(flags, 'source-url')! } : {}),
      })
      const dubId = Number(dubbed?.dub?.id)
      const shouldPatchStyle =
        subtitleMode !== 'target_only' ||
        subtitlePreset !== 'comic_cinema' ||
        subtitleScale !== undefined ||
        marginVRaw !== undefined ||
        (subtitleErase?.mode && subtitleErase.mode !== 'off' && recommendedMarginVPct !== undefined)
      if (dubId > 0 && shouldPatchStyle) {
        const effectiveMarginV = marginVRaw !== undefined
          ? marginVRaw
          : (subtitleErase?.mode && subtitleErase.mode !== 'off' && recommendedMarginVPct !== undefined
            ? String(recommendedMarginVPct)
            : undefined)
        await handleTranslateCommand(client, 'set-subtitles', undefined, {
          project: String(projectId),
          dub: String(dubId),
          mode: subtitleMode,
          preset: subtitlePreset,
          ...(subtitleScale !== undefined ? { scale: String(subtitleScale) } : {}),
          ...(effectiveMarginV !== undefined ? { 'margin-v': effectiveMarginV } : {}),
        })
      }

      const exportFlags: Record<string, string | boolean> = {
        project: String(projectId),
        dub: String(dubId),
        wait: true,
        track: subtitleMode === 'bilingual' ? 'bilingual' : 'target',
      }
      if (outDir) {
        const absOutDir = path.resolve(outDir)
        fs.mkdirSync(absOutDir, { recursive: true })
        exportFlags.out = path.join(absOutDir, `${baseName}_${lang}.mp4`)
        exportFlags['srt-out'] = path.join(absOutDir, `${baseName}_${lang}.srt`)
        exportFlags['source-srt-out'] = path.join(absOutDir, `${baseName}_${lang}_source.srt`)
        exportFlags['ass-out'] = path.join(absOutDir, `${baseName}_${lang}.ass`)
      }
      const exported = await handleTranslateCommand(client, 'export', undefined, exportFlags)
      results.push({
        language: lang,
        dub_id: dubId,
        ...exported,
      })
    }

    return {
      project_id: projectId,
      episode_id: episodeId,
      audio_config_id: audioConfigId ?? null,
      audio_model: audioModel ?? null,
      subtitle_erase: subtitleErase,
      results,
    }
  }

  throw new Error(
    `未知 translate 子命令: ${sub}（支持 models | eraser-status | install-eraser | list | create | get | delete | add-episode | upload | detect-subtitles | set-erase | preview-erase | dub | set-subtitles | export | run）`,
  )
}

function readGlossaryFlag(flags: Record<string, string | boolean>): string | undefined {
  const filePath = flagStr(flags, 'glossary-file')
  if (filePath) {
    const abs = path.resolve(filePath)
    if (!fs.existsSync(abs)) throw new Error(`术语表文件不存在: ${abs}`)
    return fs.readFileSync(abs, 'utf-8')
  }
  const raw = flagStr(flags, 'glossary')
  if (raw !== undefined) {
    return raw.replace(/\\n/g, '\n')
  }
  return undefined
}

async function handleCastAssetsCommand(
  client: StudioClient,
  sub: string | undefined,
  arg3: string | undefined,
  flags: Record<string, string | boolean>,
) {
  if (sub === 'list') {
    const res = await client.request<any>('GET', '/cast-assets')
    const roleFilter = flagStr(flags, 'role')?.trim().toLowerCase()
    const seriesFilter = flagStr(flags, 'series')?.trim().toLowerCase()
    const qFilter = flagStr(flags, 'q')?.trim().toLowerCase()
    let assets: any[] = Array.isArray(res?.characters)
      ? res.characters
      : (Array.isArray(res?.assets) ? res.assets : (Array.isArray(res?.items) ? res.items : []))
    if (roleFilter) assets = assets.filter(a => String(a.role || '').toLowerCase().includes(roleFilter))
    if (seriesFilter) assets = assets.filter(a => String(a.series || '').toLowerCase().includes(seriesFilter))
    if (qFilter) {
      assets = assets.filter(a => [a.name, a.en_name, a.role, a.series, a.variant_label, a.appearance, a.outfit, a.notes]
        .some(v => String(v || '').toLowerCase().includes(qFilter)))
    }
    return {
      total: assets.length,
      assets,
      lineups: res?.lineups || [],
    }
  }

  if (sub === 'import-dir') {
    const dir = flagStr(flags, 'dir') || arg3
    if (!dir) throw new Error('请通过 --dir <absDir> 指定本地资产目录')
    const body: Record<string, any> = {
      source_dir: path.resolve(dir),
      force_overwrite: flagBool(flags, 'force'),
    }
    const meta = flagStr(flags, 'metadata')
    if (meta) body.metadata_file = path.resolve(meta)
    return await client.request('POST', '/cast-assets/import-dir', body, 180_000)
  }

  if (sub === 'create') {
    const filePath = flagStr(flags, 'file') || arg3
    const name = flagStr(flags, 'name')
    if (!filePath || !name) throw new Error('请提供 --file <imgPath> 与 --name <资产名称>')
    const absImg = path.resolve(filePath)
    if (!fs.existsSync(absImg)) throw new Error(`参考图不存在: ${absImg}`)
    const url = `${client.baseUrl}/api/v1/cast-assets`
    const form = new FormData()
    form.append('file', await fs.openAsBlob(absImg), path.basename(absImg))
    form.append('name', name)
    for (const [flagKey, fieldName] of [
      ['en-name', 'en_name'],
      ['role', 'role'],
      ['gender', 'gender'],
      ['series', 'series'],
      ['age-range', 'age_range'],
      ['variant-group', 'variant_group'],
      ['variant-label', 'variant_label'],
      ['appearance', 'appearance'],
      ['outfit', 'outfit'],
      ['notes', 'notes'],
    ] as const) {
      const val = flagStr(flags, flagKey)
      if (val !== undefined) form.append(fieldName, val)
    }
    const voicePath = flagStr(flags, 'voice')
    if (voicePath) {
      const absVoice = path.resolve(voicePath)
      if (!fs.existsSync(absVoice)) throw new Error(`样音文件不存在: ${absVoice}`)
      form.append('voice_file', await fs.openAsBlob(absVoice), path.basename(absVoice))
    }
    const resp = await fetch(url, {
      method: 'POST',
      headers: client.headers(false),
      body: form,
      signal: AbortSignal.timeout(120_000),
    })
    const text = await resp.text()
    let json: any = null
    try { json = JSON.parse(text) } catch {}
    if (!resp.ok) throw new ApiError(json?.message || json?.error || text.slice(0, 300), resp.status, json)
    return json && typeof json === 'object' && 'data' in json ? json.data : json
  }

  if (sub === 'update') {
    const id = Number(arg3 || flagNum(flags, 'id') || flagNum(flags, 'asset'))
    if (!id) throw new Error('请指定要更新的资产 ID')
    const body: Record<string, any> = {}
    for (const [flagKey, fieldName] of [
      ['name', 'name'],
      ['en-name', 'en_name'],
      ['role', 'role'],
      ['gender', 'gender'],
      ['series', 'series'],
      ['age-range', 'age_range'],
      ['variant-group', 'variant_group'],
      ['variant-label', 'variant_label'],
      ['appearance', 'appearance'],
      ['outfit', 'outfit'],
      ['notes', 'notes'],
    ] as const) {
      const val = flagStr(flags, flagKey)
      if (val !== undefined) body[fieldName] = val
    }
    return await client.request('PATCH', `/cast-assets/${id}`, body)
  }

  if (sub === 'bind-voice') {
    const id = Number(arg3 || flagNum(flags, 'id') || flagNum(flags, 'asset'))
    const filePath = flagStr(flags, 'file')
    if (!id || !filePath) throw new Error('请提供资产 ID 与 --file <audioPath>')
    const abs = path.resolve(filePath)
    if (!fs.existsSync(abs)) throw new Error(`音频文件不存在: ${abs}`)
    return await client.uploadMultipartFile(`/cast-assets/${id}/voice`, abs, 'file')
  }

  if (sub === 'delete') {
    const id = Number(arg3 || flagNum(flags, 'id') || flagNum(flags, 'asset'))
    if (!id) throw new Error('请指定要删除的资产 ID')
    return await client.request('DELETE', `/cast-assets/${id}`)
  }

  if (sub === 'lineup-create') {
    const name = flagStr(flags, 'name')
    const ids = parseNumberList(flagStr(flags, 'asset-ids')) || []
    if (!name || !ids.length) throw new Error('请提供 --name <阵容名> 与 --asset-ids 26,27,13')
    return await client.request('POST', '/cast-assets/lineups', {
      name,
      description: flagStr(flags, 'description') || flagStr(flags, 'notes') || '',
      asset_ids: ids,
    })
  }

  if (sub === 'ark-config') {
    return await client.request('GET', '/cast-assets/ark/config')
  }

  if (sub === 'ark-list') {
    const includeDeleted = flagBool(flags, 'include-deleted') ? '?include_deleted=1' : ''
    return await client.request('GET', `/cast-assets/ark/assets${includeDeleted}`)
  }

  if (sub === 'ark-sync') {
    const groupId = flagStr(flags, 'group')
    return await client.request('POST', '/cast-assets/ark/sync', groupId ? { group_id: groupId } : {}, 60_000)
  }

  if (sub === 'ark-status') {
    const arkAssetId = arg3 || flagStr(flags, 'ark-id')
    if (!arkAssetId) throw new Error('请提供字节素材 ID（如 asset-xxxx）')
    return await client.request('POST', `/cast-assets/ark/assets/${encodeURIComponent(arkAssetId)}/sync`, {})
  }

  if (sub === 'ark-upload') {
    const castAssetId = Number(arg3 || flagNum(flags, 'id') || flagNum(flags, 'asset'))
    if (!castAssetId) throw new Error('请指定要上传的本地人物资产 ID')
    const uploaded = await client.request<any>('POST', '/cast-assets/ark/upload', {
      cast_asset_id: castAssetId,
      group_id: flagStr(flags, 'group'),
      name: flagStr(flags, 'name'),
      replace_existing: flagBool(flags, 'replace'),
    }, 120_000)
    if (!flagBool(flags, 'wait')) return uploaded
    const arkId = uploaded?.ark_asset?.ark_asset_id
    if (!arkId) return uploaded
    const deadline = Date.now() + 180_000
    let latest = uploaded
    while (Date.now() < deadline && latest?.ark_asset?.status === 'Processing') {
      await new Promise(r => setTimeout(r, 3000))
      latest = await client.request<any>('POST', `/cast-assets/ark/assets/${encodeURIComponent(arkId)}/sync`, {})
    }
    return latest
  }

  if (sub === 'ark-bind') {
    const arkAssetId = arg3 || flagStr(flags, 'ark-id')
    if (!arkAssetId) throw new Error('请提供字节素材 ID（如 asset-xxxx）')
    const unbind = flagBool(flags, 'unbind')
    const castAssetId = unbind ? null : Number(flagNum(flags, 'cast-asset') || flagNum(flags, 'asset'))
    if (!unbind && !castAssetId) throw new Error('请提供 --cast-asset <id> 或 --unbind')
    return await client.request('POST', `/cast-assets/ark/assets/${encodeURIComponent(arkAssetId)}/bind`, {
      cast_asset_id: castAssetId,
    })
  }

  if (sub === 'ark-delete') {
    const arkAssetId = arg3 || flagStr(flags, 'ark-id')
    if (!arkAssetId) throw new Error('请提供要删除的字节素材 ID（如 asset-xxxx）')
    const localOnly = flagBool(flags, 'local-only') ? '?local_only=1' : ''
    return await client.request('DELETE', `/cast-assets/ark/assets/${encodeURIComponent(arkAssetId)}${localOnly}`)
  }

  throw new Error(
    `未知 cast-assets 子命令: ${sub}（支持 list | import-dir | create | update | bind-voice | delete | lineup-create | ark-config | ark-list | ark-sync | ark-upload | ark-status | ark-bind | ark-delete）`,
  )
}

async function waitForRemakeJobOrTakes(
  client: StudioClient,
  projectId: number,
  episodeId: number,
  targetTakeIds?: number[],
  timeoutMs = 90 * 60 * 1000,
) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    await sleep(3000)
    const detail = await client.request<any>('GET', `/remake/${projectId}?episode_id=${episodeId}`)
    const job = detail?.project?.job
    const takes: any[] = detail?.takes || []
    const relevantTakes = targetTakeIds?.length
      ? takes.filter(t => targetTakeIds.includes(Number(t.id)))
      : takes
    const anyTakeRunning = relevantTakes.some(t => t.status === 'queued' || t.status === 'processing')
    const jobRunning = job?.status === 'running'
    if (!jobRunning && !anyTakeRunning) {
      return detail
    }
  }
  throw new Error(`等待复刻工作室任务超时（>${Math.round(timeoutMs / 1000)}s）`)
}

function clampRemakeCliConcurrency(raw?: number): number {
  if (raw === undefined || !Number.isFinite(raw) || raw <= 0) return 4
  return Math.min(4, Math.max(1, Math.floor(raw)))
}

async function handleRemakeCommand(
  client: StudioClient,
  sub: string | undefined,
  arg3: string | undefined,
  flags: Record<string, string | boolean>,
) {
  if (sub === 'models') {
    const list = await client.request<any>('GET', '/remake')
    return {
      director_models: list?.director_models || [],
      video_models: list?.models || [],
    }
  }

  if (sub === 'list') {
    return await client.request('GET', '/remake')
  }

  if (sub === 'get') {
    const projectId = Number(flagNum(flags, 'project') || arg3)
    if (!projectId) throw new Error('请通过 --project <id> 指定复刻项目 ID')
    const episodeId = flagNum(flags, 'episode')
    const detail = await client.request<any>('GET', episodeId ? `/remake/${projectId}?episode_id=${episodeId}` : `/remake/${projectId}`)
    return sanitizeRemakeDetailForAgent(projectId, detail)
  }

  if (sub === 'create') {
    const title = flagStr(flags, 'title') || arg3
    if (!title) throw new Error('请通过 --title <剧目名> 指定复刻剧目名称')
    const rawRefMode = flagStr(flags, 'reference-mode') || flagStr(flags, 'mode')
    const referenceMode = rawRefMode === 'reference' ? 'reference' : 'edit'
    const rawEditAudio = flagStr(flags, 'edit-audio')?.trim().toLowerCase()
    const editAudioMode: 'dubbed' | 'silent' | 'source' =
      rawEditAudio === 'dubbed' || rawEditAudio === 'silent' || rawEditAudio === 'source'
        ? rawEditAudio
        : (flagBool(flags, 'mute-source-audio')
          ? 'silent'
          : (flagBool(flags, 'keep-source-audio') ? 'source' : 'dubbed'))
    const keepSourceAudioInEdit = editAudioMode === 'source'
    const resolution = flagStr(flags, 'resolution') || '480p'
    const concurrency = clampRemakeCliConcurrency(flagNum(flags, 'concurrency'))
    const body: Record<string, any> = {
      title,
      target_language: flagStr(flags, 'lang') || 'English',
      target_locale: flagStr(flags, 'locale') || '欧美写实电影质感短剧',
      director_model: flagStr(flags, 'director-model') || 'seed-2-2-turbo-261215',
      video_model: flagStr(flags, 'video-model') || 'happywan',
      audio_strategy: flagStr(flags, 'audio-strategy') || 'native_all',
      allow_privacy_fallback: false,
      settings: {
        resolution,
        referenceMode,
        editAudioMode,
        keepSourceAudioInEdit,
        concurrency,
      },
    }
    const style = flagStr(flags, 'scene-style')
    if (style !== undefined) body.scene_style = style
    const glossary = readGlossaryFlag(flags)
    if (glossary !== undefined) body.glossary_text = glossary
    return await client.request('POST', '/remake', body)
  }

  if (sub === 'update') {
    const projectId = Number(flagNum(flags, 'project') || arg3)
    if (!projectId) throw new Error('请通过 --project <id> 指定复刻项目 ID')
    const body: Record<string, any> = {}
    if (flagStr(flags, 'title') !== undefined) body.title = flagStr(flags, 'title')
    if (flagStr(flags, 'lang') !== undefined) body.target_language = flagStr(flags, 'lang')
    if (flagStr(flags, 'locale') !== undefined) body.target_locale = flagStr(flags, 'locale')
    if (flagStr(flags, 'scene-style') !== undefined) body.scene_style = flagStr(flags, 'scene-style')
    if (flagStr(flags, 'director-model') !== undefined) body.director_model = flagStr(flags, 'director-model')
    if (flagStr(flags, 'video-model') !== undefined) body.video_model = flagStr(flags, 'video-model')
    if (flagStr(flags, 'audio-strategy') !== undefined) body.audio_strategy = flagStr(flags, 'audio-strategy')
    const glossary = readGlossaryFlag(flags)
    if (glossary !== undefined) body.glossary_text = glossary
    const res = flagStr(flags, 'resolution')
    const rawRefMode = flagStr(flags, 'reference-mode') || flagStr(flags, 'mode')
    const rawConc = flagNum(flags, 'concurrency')
    const rawEditAudio = flagStr(flags, 'edit-audio')?.trim().toLowerCase()
    const explicitEditAudio: 'dubbed' | 'silent' | 'source' | undefined =
      rawEditAudio === 'dubbed' || rawEditAudio === 'silent' || rawEditAudio === 'source'
        ? rawEditAudio
        : (flagBool(flags, 'mute-source-audio')
          ? 'silent'
          : (flags['keep-source-audio'] !== undefined
            ? (flagBool(flags, 'keep-source-audio') ? 'source' : 'silent')
            : undefined))
    const settingsJson = flagJson(flags, 'settings')
    if (res || rawRefMode || rawConc !== undefined || explicitEditAudio !== undefined || settingsJson) {
      body.settings = {
        ...(settingsJson || {}),
        ...(res ? { resolution: res } : {}),
        ...(rawRefMode === 'edit' || rawRefMode === 'reference' ? { referenceMode: rawRefMode } : {}),
        ...(explicitEditAudio !== undefined
          ? { editAudioMode: explicitEditAudio, keepSourceAudioInEdit: explicitEditAudio === 'source' }
          : {}),
        ...(rawConc !== undefined ? { concurrency: clampRemakeCliConcurrency(rawConc) } : {}),
      }
    }
    return await client.request('PATCH', `/remake/${projectId}`, body)
  }

  if (sub === 'delete') {
    const projectId = Number(flagNum(flags, 'project') || arg3)
    if (!projectId) throw new Error('请通过 --project <id> 指定复刻项目 ID')
    return await client.request('DELETE', `/remake/${projectId}`)
  }

  if (sub === 'cancel-job') {
    const projectId = Number(flagNum(flags, 'project') || arg3)
    if (!projectId) throw new Error('请通过 --project <id> 指定复刻项目 ID')
    return await client.request('POST', `/remake/${projectId}/cancel-job`, {})
  }

  if (sub === 'memory') {
    const projectId = Number(flagNum(flags, 'project') || arg3)
    if (!projectId) throw new Error('请通过 --project <id> 指定复刻项目 ID')
    const detail = await client.request<any>('GET', `/remake/${projectId}`)
    const mem = detail?.project?.director_memory || null
    const outPath = flagStr(flags, 'out')
    if (outPath) {
      const absOut = path.resolve(outPath)
      fs.mkdirSync(path.dirname(absOut), { recursive: true })
      fs.writeFileSync(absOut, JSON.stringify(mem, null, 2), 'utf-8')
    }
    return {
      project_id: projectId,
      director_model: detail?.project?.director_model,
      memory_episodes: mem?.episodeLogs?.length || 0,
      saved_to: outPath ? path.resolve(outPath) : null,
      director_memory: mem,
    }
  }

  if (sub === 'upload-episode') {
    const projectId = Number(flagNum(flags, 'project'))
    const filePath = flagStr(flags, 'file') || arg3
    if (!projectId || !filePath) throw new Error('请提供 --project <id> 与 --file <mp4Path>')
    const abs = path.resolve(filePath)
    if (!fs.existsSync(abs)) throw new Error(`原片视频不存在: ${abs}`)
    const qs = new URLSearchParams()
    const epNo = flagNum(flags, 'episode-no')
    const title = flagStr(flags, 'title')
    if (epNo) qs.set('episode_no', String(epNo))
    if (title) qs.set('title', title)
    const apiPath = `/remake/${projectId}/episodes${qs.size ? `?${qs.toString()}` : ''}`
    return await client.uploadMultipartFile(apiPath, abs, 'video', 600_000)
  }

  if (sub === 'delete-episode') {
    const projectId = Number(flagNum(flags, 'project'))
    const episodeId = Number(flagNum(flags, 'episode') || arg3)
    if (!projectId || !episodeId) throw new Error('请提供 --project <id> 与 --episode <eid>')
    return await client.request('DELETE', `/remake/${projectId}/episodes/${episodeId}`)
  }

  if (sub === 'upload-audio') {
    const projectId = Number(flagNum(flags, 'project'))
    const episodeId = Number(flagNum(flags, 'episode'))
    if (!projectId || !episodeId) throw new Error('请提供 --project <id> 与 --episode <eid>')
    const body: Record<string, any> = {}
    if (flagStr(flags, 'dub')) body.dubbed_audio_path = path.resolve(flagStr(flags, 'dub')!)
    if (flagStr(flags, 'dry-vocal')) body.dry_vocal_path = path.resolve(flagStr(flags, 'dry-vocal')!)
    if (flagStr(flags, 'bgm')) body.bgm_audio_path = path.resolve(flagStr(flags, 'bgm')!)
    if (flagStr(flags, 'srt')) body.srt_path = path.resolve(flagStr(flags, 'srt')!)
    if (!Object.keys(body).length) throw new Error('请至少提供 --dub / --dry-vocal / --bgm / --srt 之一')
    return await client.request('POST', `/remake/${projectId}/episodes/${episodeId}/audio`, body)
  }

  if (sub === 'dub') {
    const projectId = Number(flagNum(flags, 'project'))
    const episodeId = Number(flagNum(flags, 'episode') || arg3)
    if (!projectId || !episodeId) throw new Error('请提供 --project <id> 与 --episode <eid>')
    const sync = !flagBool(flags, 'async')
    return await client.request('POST', `/remake/${projectId}/episodes/${episodeId}/dub`, { sync }, 600_000)
  }

  if (sub === 'analyze') {
    const projectId = Number(flagNum(flags, 'project'))
    const episodeId = Number(flagNum(flags, 'episode') || arg3)
    if (!projectId || !episodeId) throw new Error('请提供 --project <id> 与 --episode <eid>')
    const sync = !flagBool(flags, 'async')
    const body: Record<string, any> = {
      sync,
      force_retranscribe: flagBool(flags, 'force-retranscribe'),
      auto_dub: !flagBool(flags, 'no-auto-dub'),
    }
    const dm = flagStr(flags, 'director-model')
    if (dm) body.director_model = dm
    return await client.request('POST', `/remake/${projectId}/episodes/${episodeId}/analyze`, body, 600_000)
  }

  if (sub === 'auto-cast') {
    const projectId = Number(flagNum(flags, 'project') || arg3)
    if (!projectId) throw new Error('请通过 --project <id> 指定复刻项目 ID')
    const cid = flagNum(flags, 'character')
    const charIds = parseNumberList(flagStr(flags, 'characters'))
    const sync = !flagBool(flags, 'async')
    const body: Record<string, any> = {
      sync,
      generate_looks: !flagBool(flags, 'no-looks'),
      allow_reuse_library: !flagBool(flags, 'no-reuse') && !flagBool(flags, 'force-generate'),
      force_regenerate: flagBool(flags, 'force-generate'),
      enroll_to_library: !flagBool(flags, 'no-enroll'),
    }
    const epId = flagNum(flags, 'episode')
    if (epId) body.episode_id = epId
    if (cid) {
      return await client.request('POST', `/remake/${projectId}/characters/${cid}/auto-cast`, body, 600_000)
    }
    if (charIds?.length) body.character_ids = charIds
    return await client.request('POST', `/remake/${projectId}/auto-cast`, body, 600_000)
  }

  if (sub === 'prepare-assets') {
    const projectId = Number(flagNum(flags, 'project'))
    const episodeId = Number(flagNum(flags, 'episode') || arg3)
    if (!projectId || !episodeId) throw new Error('请提供 --project <id> 与 --episode <eid>')
    const sync = !flagBool(flags, 'async')
    return await client.request('POST', `/remake/${projectId}/episodes/${episodeId}/prepare-assets`, { sync }, 600_000)
  }

  if (sub === 'recompile') {
    const projectId = Number(flagNum(flags, 'project'))
    const episodeId = Number(flagNum(flags, 'episode') || arg3)
    if (!projectId || !episodeId) throw new Error('请提供 --project <id> 与 --episode <eid>')
    return await client.request('POST', `/remake/${projectId}/episodes/${episodeId}/recompile-prompts`, {}, 120_000)
  }

  if (sub === 'prompts') {
    const projectId = Number(flagNum(flags, 'project'))
    const episodeId = Number(flagNum(flags, 'episode') || arg3)
    if (!projectId || !episodeId) throw new Error('请提供 --project <id> 与 --episode <eid>')
    const md = await client.requestText('GET', `/remake/${projectId}/episodes/${episodeId}/prompts.md`, 60_000)
    const outPath = flagStr(flags, 'out')
    if (outPath) {
      const absOut = path.resolve(outPath)
      fs.mkdirSync(path.dirname(absOut), { recursive: true })
      fs.writeFileSync(absOut, md, 'utf-8')
    }
    return {
      project_id: projectId,
      episode_id: episodeId,
      chars: md.length,
      saved_to: outPath ? path.resolve(outPath) : null,
      markdown: outPath ? undefined : md,
    }
  }

  if (sub === 'bind-character') {
    const projectId = Number(flagNum(flags, 'project'))
    const cid = Number(flagNum(flags, 'character') || arg3)
    if (!projectId || !cid) throw new Error('请提供 --project <id> 与 --character <cid>')
    const body: Record<string, any> = {}
    const assetId = flagNum(flags, 'asset')
    if (assetId !== undefined) body.cast_asset_id = assetId
    if (flagStr(flags, 'name') !== undefined) body.name = flagStr(flags, 'name')
    if (flagStr(flags, 'speaker-label') !== undefined) body.speaker_label = flagStr(flags, 'speaker-label')
    if (flagStr(flags, 'gender') !== undefined) body.gender = flagStr(flags, 'gender')
    if (flagStr(flags, 'locator') !== undefined) body.original_visual_locator = flagStr(flags, 'locator')
    if (flagBool(flags, 'keep-voice')) body.keep_existing_voice = true
    return await client.request('PATCH', `/remake/${projectId}/characters/${cid}`, body)
  }

  if (sub === 'bind-voice') {
    const projectId = Number(flagNum(flags, 'project'))
    const cid = Number(flagNum(flags, 'character') || arg3)
    const filePath = flagStr(flags, 'file')
    if (!projectId || !cid || !filePath) throw new Error('请提供 --project <id>、--character <cid> 与 --file <audioPath>')
    const abs = path.resolve(filePath)
    if (!fs.existsSync(abs)) throw new Error(`样音文件不存在: ${abs}`)
    return await client.uploadMultipartFile(`/remake/${projectId}/characters/${cid}/voice`, abs, 'file')
  }

  if (sub === 'bind-look') {
    const projectId = Number(flagNum(flags, 'project'))
    const cid = Number(flagNum(flags, 'character'))
    const lookId = flagStr(flags, 'look-id') || arg3
    if (!projectId || !cid || !lookId) throw new Error('请提供 --project <id>、--character <cid> 与 --look-id <lookId>')
    const filePath = flagStr(flags, 'file')
    if (filePath) {
      const abs = path.resolve(filePath)
      if (!fs.existsSync(abs)) throw new Error(`定妆图不存在: ${abs}`)
      const url = `${client.baseUrl}/api/v1/remake/${projectId}/characters/${cid}/looks`
      const form = new FormData()
      form.append('file', await fs.openAsBlob(abs), path.basename(abs))
      form.append('look_id', lookId)
      if (flagStr(flags, 'label')) form.append('label', flagStr(flags, 'label')!)
      if (flagStr(flags, 'outfit-desc')) form.append('outfit_desc', flagStr(flags, 'outfit-desc')!)
      if (flagNum(flags, 'episode-no')) form.append('episode_no', String(flagNum(flags, 'episode-no')))
      const resp = await fetch(url, { method: 'POST', headers: client.headers(false), body: form, signal: AbortSignal.timeout(120_000) })
      const text = await resp.text()
      let json: any = null
      try { json = JSON.parse(text) } catch {}
      if (!resp.ok) throw new ApiError(json?.message || json?.error || text.slice(0, 300), resp.status, json)
      return json && typeof json === 'object' && 'data' in json ? json.data : json
    }
    const body: Record<string, any> = {
      look_id: lookId,
      label: flagStr(flags, 'label') || lookId,
      episode_no: flagNum(flags, 'episode-no') || 1,
    }
    const assetId = flagNum(flags, 'asset')
    if (assetId) body.cast_asset_id = assetId
    if (flagStr(flags, 'outfit-desc') !== undefined) body.outfit_desc = flagStr(flags, 'outfit-desc')
    if (flagStr(flags, 'explicit-outfit') !== undefined) body.explicit_outfit_override = flagStr(flags, 'explicit-outfit')
    if (flagBool(flags, 'prefer-body-outfit')) body.prefer_body_outfit = true
    if (flagStr(flags, 'source-ref') !== undefined) body.source_ref_path = flagStr(flags, 'source-ref')
    return await client.request('POST', `/remake/${projectId}/characters/${cid}/looks`, body, 240_000)
  }

  if (sub === 'bind-scene') {
    const projectId = Number(flagNum(flags, 'project'))
    const sid = Number(flagNum(flags, 'scene') || arg3)
    if (!projectId || !sid) throw new Error('请提供 --project <id> 与 --scene <sid>')
    const patchBody: Record<string, any> = {}
    if (flagStr(flags, 'name') !== undefined) patchBody.name = flagStr(flags, 'name')
    if (flagStr(flags, 'lighting-mood') !== undefined) patchBody.lighting_mood = flagStr(flags, 'lighting-mood')
    if (flagStr(flags, 'en-prompt') !== undefined) patchBody.en_prompt = flagStr(flags, 'en-prompt')
    let latest: any = null
    if (Object.keys(patchBody).length) {
      latest = await client.request('PATCH', `/remake/${projectId}/scenes/${sid}`, patchBody)
    }
    const filePath = flagStr(flags, 'file')
    const assetId = flagNum(flags, 'asset')
    if (filePath) {
      const abs = path.resolve(filePath)
      if (!fs.existsSync(abs)) throw new Error(`场景母版图不存在: ${abs}`)
      return await client.uploadMultipartFile(`/remake/${projectId}/scenes/${sid}/master`, abs, 'file')
    }
    if (assetId) {
      return await client.request('POST', `/remake/${projectId}/scenes/${sid}/master`, { cast_asset_id: assetId })
    }
    if (flagBool(flags, 'generate')) {
      return await client.request('POST', `/remake/${projectId}/scenes/${sid}/master`, {}, 240_000)
    }
    return latest || { scene_id: sid, updated: false }
  }

  if (sub === 'create-prop') {
    const projectId = Number(flagNum(flags, 'project'))
    const name = flagStr(flags, 'name') || arg3
    if (!projectId || !name) throw new Error('请提供 --project <id> 与 --name <道具名>')
    return await client.request('POST', `/remake/${projectId}/props`, {
      name,
      prop_key: flagStr(flags, 'prop-key') || undefined,
      category: flagStr(flags, 'category') || 'prop',
      description: flagStr(flags, 'description') || '',
      state_notes: flagStr(flags, 'state-notes') || '',
      first_episode_no: flagNum(flags, 'episode-no') || 1,
    })
  }

  if (sub === 'bind-prop') {
    const projectId = Number(flagNum(flags, 'project'))
    const pid = Number(flagNum(flags, 'prop') || arg3)
    if (!projectId || !pid) throw new Error('请提供 --project <id> 与 --prop <pid>')
    const patchBody: Record<string, any> = {}
    if (flagStr(flags, 'name') !== undefined) patchBody.name = flagStr(flags, 'name')
    if (flagStr(flags, 'description') !== undefined) patchBody.description = flagStr(flags, 'description')
    if (flagStr(flags, 'state-notes') !== undefined) patchBody.state_notes = flagStr(flags, 'state-notes')
    if (flagStr(flags, 'category') !== undefined) patchBody.category = flagStr(flags, 'category')
    let latest: any = null
    if (Object.keys(patchBody).length) {
      latest = await client.request('PATCH', `/remake/${projectId}/props/${pid}`, patchBody)
    }
    const filePath = flagStr(flags, 'file')
    const assetId = flagNum(flags, 'asset')
    if (filePath) {
      const abs = path.resolve(filePath)
      if (!fs.existsSync(abs)) throw new Error(`道具参考图不存在: ${abs}`)
      return await client.uploadMultipartFile(`/remake/${projectId}/props/${pid}/master`, abs, 'file')
    }
    if (assetId) {
      return await client.request('POST', `/remake/${projectId}/props/${pid}/master`, { cast_asset_id: assetId })
    }
    if (flagBool(flags, 'generate')) {
      return await client.request('POST', `/remake/${projectId}/props/${pid}/master`, {}, 240_000)
    }
    return latest || { prop_id: pid, updated: false }
  }

  if (sub === 'update-segment') {
    const projectId = Number(flagNum(flags, 'project'))
    const segId = Number(flagNum(flags, 'segment') || arg3)
    if (!projectId || !segId) throw new Error('请提供 --project <id> 与 --segment <segId>')
    const extra = flagJson(flags, 'data') || {}
    const body: Record<string, any> = { ...extra }
    if (flagStr(flags, 'audio-mode') !== undefined) body.audio_mode = flagStr(flags, 'audio-mode')
    if (flagStr(flags, 'reference-mode') !== undefined) body.reference_mode = flagStr(flags, 'reference-mode')
    if (flagNum(flags, 'primary-scene') !== undefined) body.primary_scene_id = flagNum(flags, 'primary-scene')
    if (flagNum(flags, 'secondary-scene') !== undefined) {
      const v = flagNum(flags, 'secondary-scene')!
      body.secondary_scene_id = v > 0 ? v : null
    }
    if (flagStr(flags, 'prompt-override') !== undefined) body.prompt_override = flagStr(flags, 'prompt-override')
    return await client.request('PATCH', `/remake/${projectId}/segments/${segId}`, body)
  }

  if (sub === 'generate') {
    const projectId = Number(flagNum(flags, 'project'))
    const episodeId = Number(flagNum(flags, 'episode'))
    if (!projectId || !episodeId) throw new Error('请提供 --project <id> 与 --episode <eid>')
    let segIds = parseNumberList(flagStr(flags, 'segments')) || []
    const segIndices = parseNumberList(flagStr(flags, 'segment-indices'))
    if (!segIds.length && segIndices?.length) {
      const detailBefore = await client.request<any>('GET', `/remake/${projectId}?episode_id=${episodeId}`)
      const indexSet = new Set(segIndices)
      segIds = (detailBefore?.segments || [])
        .filter((s: any) => indexSet.has(Number(s.segment_index)))
        .map((s: any) => Number(s.id))
        .filter((n: number) => Number.isInteger(n) && n > 0)
      if (!segIds.length) {
        throw new Error(`未在本集中找到对应段号的分段: ${segIndices.join(',')}`)
      }
    }
    const body: Record<string, any> = {
      ...(segIds.length ? { segment_ids: segIds } : {}),
    }
    if (flagStr(flags, 'video-model')) body.video_model = flagStr(flags, 'video-model')
    if (flagStr(flags, 'mode') || flagStr(flags, 'reference-mode')) {
      body.reference_mode = flagStr(flags, 'reference-mode') || flagStr(flags, 'mode')
    }
    const rawConc = flagNum(flags, 'concurrency')
    if (rawConc !== undefined) {
      body.concurrency = clampRemakeCliConcurrency(rawConc)
    }
    const res = await client.request<any>('POST', `/remake/${projectId}/episodes/${episodeId}/generate`, body)
    if (flagBool(flags, 'wait')) {
      const detail = await waitForRemakeJobOrTakes(client, projectId, episodeId)
      return {
        submitted: res,
        episode: detail?.active_episode || null,
        render_summary: buildRemakeEpisodeRenderSummary(projectId, detail),
        takes: (detail?.takes || []).map(sanitizeRemakeTakeForAgent),
      }
    }
    return res
  }

  if (sub === 'stop-renders') {
    const projectId = Number(flagNum(flags, 'project'))
    const episodeId = Number(flagNum(flags, 'episode') || arg3)
    if (!projectId || !episodeId) throw new Error('请提供 --project <id> 与 --episode <eid>')
    const reason = flagStr(flags, 'reason')
    return await client.request('POST', `/remake/${projectId}/episodes/${episodeId}/stop-renders`, reason ? { reason } : {})
  }

  if (sub === 'reroll') {
    const projectId = Number(flagNum(flags, 'project'))
    const segId = Number(flagNum(flags, 'segment') || arg3)
    if (!projectId || !segId) throw new Error('请提供 --project <id> 与 --segment <segId>')
    const body: Record<string, any> = {}
    if (flagStr(flags, 'video-model')) body.video_model = flagStr(flags, 'video-model')
    if (flagStr(flags, 'mode') || flagStr(flags, 'reference-mode')) {
      body.reference_mode = flagStr(flags, 'reference-mode') || flagStr(flags, 'mode')
    }
    if (flagStr(flags, 'prompt-override')) body.prompt_override = flagStr(flags, 'prompt-override')
    if (flagStr(flags, 'prompt-append')) body.prompt_append = flagStr(flags, 'prompt-append')
    if (flagStr(flags, 'retry-hint')) body.retry_hint = flagStr(flags, 'retry-hint')
    const res = await client.request<any>('POST', `/remake/${projectId}/segments/${segId}/reroll`, body)
    const firstTakeId = Number(res?.queued?.[0]?.takeId || res?.queued?.[0]?.take_id || res?.take_id || 0)
    if (flagBool(flags, 'wait') && firstTakeId > 0) {
      let epId = flagNum(flags, 'episode')
      if (!epId) {
        const projDetail = await client.request<any>('GET', `/remake/${projectId}`)
        for (const ep of (projDetail?.episodes || [])) {
          const epDetail = await client.request<any>('GET', `/remake/${projectId}?episode_id=${ep.id}`)
          if ((epDetail?.segments || []).some((s: any) => Number(s.id) === segId)) {
            epId = Number(ep.id)
            break
          }
        }
      }
      if (epId) {
        const detail = await waitForRemakeJobOrTakes(client, projectId, epId, [firstTakeId])
        const matchedTake = (detail?.takes || []).find((t: any) => Number(t.id) === firstTakeId) || null
        return {
          submitted: res,
          render_summary: buildRemakeEpisodeRenderSummary(projectId, detail),
          take: sanitizeRemakeTakeForAgent(matchedTake),
        }
      }
    }
    return res
  }

  if (sub === 'adopt-take') {
    const tid = Number(flagNum(flags, 'take') || arg3)
    if (!tid) throw new Error('请提供 --take <takeId>')
    return await client.request('POST', `/remake/takes/${tid}/adopt`, {})
  }

  if (sub === 'audio-choice') {
    const tid = Number(flagNum(flags, 'take') || arg3)
    const choice = flagStr(flags, 'choice')
    if (!tid || !choice) throw new Error('请提供 --take <takeId> 与 --choice native|external_dub')
    const updated = await client.request<any>('PATCH', `/remake/takes/${tid}/audio-choice`, { audio_track_choice: choice })
    return sanitizeRemakeTakeForAgent(updated)
  }

  if (sub === 'qa-take') {
    const tid = Number(flagNum(flags, 'take') || arg3)
    if (!tid) throw new Error('请提供 --take <takeId>')
    const body: Record<string, any> = {}
    if (flagBool(flags, 'no-visual')) body.visual = false
    if (flagBool(flags, 'no-audio')) body.audio = false
    await client.request('POST', `/remake/takes/${tid}/qa`, body, 180_000)
    return {
      take_id: tid,
      qa_recorded: true,
      qa_hidden_from_agent: true,
      message: '渲染质检结果仅保存在工作台供用户人工审阅，不对外部 Agent 展示；请引导用户打开工作台查看画面与声音并自主决定是否重抽。',
    }
  }

  if (sub === 'export') {
    const projectId = Number(flagNum(flags, 'project'))
    const episodeId = Number(flagNum(flags, 'episode') || arg3)
    if (!projectId || !episodeId) throw new Error('请提供 --project <id> 与 --episode <eid>')
    const res = await client.request<any>('POST', `/remake/${projectId}/episodes/${episodeId}/export`, {
      burn_subtitles: flagBool(flags, 'burn-subtitles'),
    }, 600_000)
    const exportRel = res?.exportPath || res?.export_path
    const srtRel = res?.exportSrtPath || res?.export_srt_path
    const outMp4 = flagStr(flags, 'out')
    if (outMp4 && exportRel) {
      await client.downloadStaticFile(exportRel, path.resolve(outMp4))
    }
    const srtOut = flagStr(flags, 'srt-out')
    if (srtOut && srtRel) {
      await client.downloadStaticFile(srtRel, path.resolve(srtOut))
    }
    const bundleOut = flagStr(flags, 'bundle-out')
    if (bundleOut) {
      const url = `${client.baseUrl}/api/v1/remake/${projectId}/episodes/${episodeId}/bundle.zip`
      const resp = await fetch(url, { headers: client.headers(false), signal: AbortSignal.timeout(300_000) })
      if (!resp.ok) throw new ApiError(`下载资产包失败 (${resp.status})`, resp.status)
      const absZip = path.resolve(bundleOut)
      fs.mkdirSync(path.dirname(absZip), { recursive: true })
      fs.writeFileSync(absZip, Buffer.from(await resp.arrayBuffer()))
    }
    return {
      ...res,
      exported_to: outMp4 && exportRel ? path.resolve(outMp4) : null,
      srt_exported_to: srtOut && srtRel ? path.resolve(srtOut) : null,
      bundle_saved_to: bundleOut ? path.resolve(bundleOut) : null,
    }
  }

  throw new Error(
    `未知 remake 子命令: ${sub}（支持 models | list | get | create | update | delete | cancel-job | memory | upload-episode | delete-episode | upload-audio | dub | analyze | auto-cast | prepare-assets | recompile | prompts | bind-character | bind-voice | bind-look | bind-scene | create-prop | bind-prop | update-segment | generate | stop-renders | reroll | adopt-take | audio-choice | qa-take | export）`,
  )
}

function printHelp() {
  console.log(`Tuotu Drama Studio CLI (pds)

用法: ./pds <command> [subcommand] [options] [--json]

常用命令:
  doctor                                       检查服务连通性、5类 AI 服务配置及当前默认模型渠道状态
  models [--type text|image|video] [--verify] [--deep] [--only-available]
                                               实时拉取网关当前模型并探测渠道可用性（不依赖静态列表）
  config list [--type text|image|video|tts|music]
  config test <configId>                       探测指定 AI 配置端点
  config set-default --type <t> --model <id> [--config <configId>]
                                               动态切换（或追加置顶）该类型的全局首选默认模型
  drama list | get <id> | create --title <t> [--style <s>] [--desc <d>]
  episode list --drama <id> | status <id> | create --drama <id> --title <t> [--script-file <path>] | merge-clay --episode <id>
  script rewrite --episode <id> [--instruction "..."]
  assets extract --episode <id> [--targets characters,scenes,props] [--wait]
  assets generate --episode <id> [--only-missing] [--retry-max 3] [--wait]
  voice list --drama <id> | --episode <id>     查看整剧/单集全部角色的参考音色绑定状态
  voice design --drama <id> | --episode <id> | --character <id> [--only-missing] [--prompt "..."] [--text "..."] [--config <id>]
  voice bind --character <id> --file <path> | --voice <voiceId>
                                               上传本地音频（自动录入音色库）或从音色库选绑到指定角色
  voice library | sync-curated [--force]       查看全局跨剧音色库（含使用记录）或同步 15 款免费参考音色
  storyboards list --episode <id> | decompose --episode <id> [--video-model <m>] | prompts --episode <id> [--force] [--shots 1,3] [--wait]
  storyboards rewrite-prompts --episode <id> [--shots 1,3] [--vision-model <m>]
                                               由多模态视觉模型同时读取多格故事板图+资产参考图，重写高密度 video_prompt
  storyboards update <storyboardId> [--image-prompt "..."] [--video-prompt "..."] [--duration 5]
  storyboards prelay-audio [<storyboardId>] [--episode <epId> [--shot <shotNum>]] [--prompts-file <jsonPath>] [--speech-rate 1.3] [--tail-pad 0.6] [--keep-duration] [--with-bgm --bgm-style auto|warm|tense|melancholy|kinetic|<自定义>] [--ref-chars "角色A,角色B"] [--prompt-file <txt>] [--out-dir <dir>]
                                               外部 Agent 原声先行：按 references/seed-audio-pe.md 写好整集/单镜提示词并批量生成母带 WAV、整集连播试听版与字幕时间戳，自动反写分镜真实秒数
  storyboards upload-clay [<storyboardId>] --file <mp4Path> [--episode <epId> --shot <shotNum>] [--blend <blendPath>] [--sheet <pngPath>] [--legend '<json>'] [--summary "..."] [--sync-prompt] [--keep-duration]
                                               上传本地外部制作好的 3D 白模预演（MP4 + 可选 .blend 工程）并绑定到指定分镜
  storyboards upload-blocking [<storyboardId>] --file <pngPath> [--episode <epId> --shot <shotNum>] [--audio <wavPath>] [--duration <sec>]
                                               上传本地单帧「白模站位图」（PNG/JPG，可选附带原声 WAV 参与整集预演合片）并绑定到分镜 blocking_image（供 @白模站位图 引用）
  shots generate-storyboards --episode <id> [--shots 1,3] [--no-prev-tail] [--with-blocking] [--rewrite-prompt] [--force] [--wait]
                                               按需生成图1 电影多格叙事故事板（默认自动参考上一镜尾帧+全量绑定多参，不自动覆写视频词）
  shots generate-blocking --episode <id> [--shots 2,5] [--no-prev-tail] [--auto-storyboard] [--wait]
                                               按需单独生成图2《场景与走位设计》站位骨架故事板
  shots generate-images --episode <id> [--shots 1,3] [--model <id>] [--wait]
                                               同 generate-storyboards
  shots generate-videos --episode <id> [--shots 1,3] [--concurrent] [--no-chain-tail] [--model <id>] [--only-missing] [--retry-max 2] [--wait]
                                               默认顺序链式生成（上一镜尾帧自动衔接下一镜提示词上下文）
  qa assets --episode <id>                     生成资产硬指标报告 + 高清资产总览联排图
  qa storyboards --episode <id> [--shots 1,2]  生成多格故事板质检报告 + 参考图对比联排图
  qa videos --episode <id> [--shots 1,2]       生成视频探针报告 + 分页参考对比联排图（每页5镜）
  bgm list [--mood <mood>]                     查看工作台配乐库（支持按情绪筛选）
  bgm sync-curated [--force]                   一键同步 60 首抖音/汽水短剧同款高频纯音乐入库
  bgm import --file <path> | --dir <folder> [--title "..."] [--mood <mood>] [--tags "..."] [--bpm 110]
                                               导入本地音频（或整目录批量导入汽水导出 BGM）
  bgm delete <id>                              删除指定配乐曲目
  bgm generate --mood <mood> --prompt "..." [--title "..."] [--duration 35]
  sfx list [--category <cat>] | sync-curated [--force] | import --file <path> [--category <cat>] [--tags "..."] | delete <id>
                                               管理短剧常用音效库（36 首免费真实拟音 + 智能打标）
  edit get --episode <id> [--reanalyze]        读取当前集已保存的完整剪辑台时间线（含 BGM/SFX/字幕/探针信号/曲库）
  edit analyze --episode <id>                  智能时间线分析（重新生成初剪时间线）
  edit apply --episode <id> [--file <patch.json>] [--bgm-json '...'] [--sfx-json '...'] [--clips-json '...'] [--sequence-json '...'] [--subtitle-preset <p>] [--burn-subtitles true|false] [--ducking true|false]
                                               全量编辑内部剪辑台（改 BGM/SFX/抽空/J-L-Cut/转场/特效/拆镜重排/字幕）
  edit switch-take --episode <id> --storyboard <sbId> --task <taskId>
                                               将指定分镜切换到历史视频 Take
  edit patch-clip --episode <id> --shot <num> [--trim-in 0.2] [--trim-out 4.1] [--speed 1.05]
  edit render --episode <id> [--wait]          按已保存时间线渲染精剪成片 MP4
  voice unbind --character <id> | update <voiceId> [--title ...] [--tags ...] | delete <voiceId>
  bgm update <id> [--title ...] [--mood ...] [--tags ...] [--bpm 110]
  sfx update <id> [--title ...] [--category ...] [--tags ...]
  storyboards create --episode <id> --data '{...}' | delete <sbId> | sync-prev-tail <sbId> | sync-staging <sbId> | delete-clay <sbId>
  asset <list|create|update|delete|generate-prompt|generate-image> --type character|scene|prop|styling [--id <id>] [--character <charId>] [--styling <stylingId>] [--drama <dId>] [--episode <epId>] [--data '{...}']
                                               全权管理角色/场景/道具及角色多造型变体卡（Stylings）
  project <update_drama|delete_drama|update_episode|delete_episode|list_snapshots|create_snapshot|restore_snapshot|export_subtitles|export_jianying_draft> [...]
                                               剧目/剧集编辑删除、快照回滚、字幕与剪映草稿包导出
  studio <action> [--id <id>] [--agent-type <t>] [--lang <l>] [--data '{...}']
                                               工作台全权限管理（style_presets/settings/prompts/skills/ai_configs/storage/relay/tasks）
  skills list [--only-enabled] [--scope library|agent]
                                               查看所有技能（含开启/关闭状态、触发词与参考文档数）
  skills enable <id> | disable <id>            开启或关闭指定技能（关闭后 Agent 与 VLM 均不可见/不可用）
  skills import --file <absZipPath> [--disable]
                                               一键导入 .zip 技能包到全局扩展技能库（默认开启）
  skills read <id> [--ref <relPath>]           按需读取指定技能的 SKILL.md 正文或 references/ 参考子文档
  skills external-status                       查看外部 Agent（Claude Code/Codex/Cursor/Antigravity 等）安装状态
  skills install-external [--source bundled|github] [--agents a,b]
                                               一键安装或更新工作台 .agents/skills 与全局 pds CLI 到外部 Agent
  translate models                             查看可用视频译制模型线路（SeedAudio 1.5 / dramadub）、音频理解能力（seed-2-2-turbo-261215）与支持语种
  translate extract-audio --project <id> [--episode <eid>] [--out <mp3Path>] [--force]
                                               第 1 步：提取当前剧集视频的标准化音频文件（16kHz 单声道 MP3）并缓存供音频理解复用
  translate understand-audio --project <id> [--episode <eid>] [--lang en] [--prev-context '...'] [--prev-glossary '...'] [--with-utterances] [--apply-glossary] [--out <json>]
                                               第 2 步：用中转站 seed-2-2-turbo-261215 理解本集音频（自动携带前序剧集剧情/人物/术语上下文）并极速提取人物、剧情与术语
  audio status | extract | understand | translate | transcribe | ask --file <path> [--lang en] [--prev-context '...'] [--prompt '...'] [--out <json>]
                                               独立多模态音频提取、理解与翻译入口（供无原生听觉能力的外部 Agent 提取音频并听音/转写/翻译）
  translate eraser-status                      查看路线 A（默认免安装）与路线 B（PP-OCRv4 + STTN AI 小模型）安装状态
  translate install-eraser [--wait]            一键安装下载路线 B（PP-OCRv4_det 4.5MB + STTN 63.2MB）独立环境与权重
  translate list | create --title <t> | get --project <id> | delete --project <id> | add-episode --project <id>
  translate glossary --project <id> [--episode <eid>] [--set '[{"source":"林风","target":"Ethan"}]' | --set "林风=Ethan,苏晚=Elena" | --add '<json>' | --copy-prev | --clear]
                                               查看或按集生成/设置「本集术语表」（单集上限 20 词；新建集默认复用上一集，外部 Agent 建议按当前集重新 --set）
  translate upload --project <id> [--episode <eid>] --file <mp4Path>
  translate detect-subtitles --project <id> [--episode <eid>]
                                               按 260-3400Hz 人声波段抽说话帧 + 视觉模型检测原片是否有硬字幕（有则默认开路线 A）
  translate set-erase --project <id> [--episode <eid>] --mode off|smart_stroke|sttn_ai [--only-during-cues true|false] [--x --y --w --h]
  translate preview-erase --project <id> [--episode <eid>] [--mode smart_stroke|sttn_ai] [--time <sec>] [--duration 3.2] [--out <mp4>]
                                               一键生成 3 秒硬字幕擦除前后对比片段 MP4 与高清关键帧静图（对比路线 A / 路线 B 效果）
  translate dub --project <id> [--episode <eid>] --lang en[,es,ja] [--model dramadub|doubao-seed-audio-1-5-261128] [--channel direct|relay | --audio-config <id>] [--enhancement medium] [--glossary '<json>'] [--wait]
  translate set-subtitles --project <id> --dub <dubId> [--mode target_only|bilingual|off] [--preset comic_cinema|drama_karaoke|clean_minimal] [--scale 0.85] [--margin-v 15.5]
  translate export --project <id> --dub <dubId> [--out <mp4>] [--srt-out <srt>] [--source-srt-out <srt>] [--ass-out <ass>] [--track target|source|bilingual] [--wait]
  translate run --file <mp4Path> --lang en[,es,ja] [--model dramadub|doubao-seed-audio-1-5-261128] [--channel direct|relay] [--erase off|smart_stroke|sttn_ai|auto] [--subtitle-mode target_only|bilingual|off] [--preset comic_cinema] [--scale 0.85] [--margin-v 15.5] [--out-dir <dir>]
                                               一步视频翻译配音 + 可选硬字幕擦除（默认 off，可选路线 A/B） + 烧录成片 MP4 & SRT/ASS 字幕导出
  cast-assets list [--role <r>] [--series <s>] [--q <kw>]
                                               查询独立资产库（演员多造型/场景/道具/样音/选角阵容）
  cast-assets import-dir --dir <absDir> [--metadata <json>] [--force]
                                               批量从本地目录导入演员、场景、道具参考图与样音入库
  cast-assets create --file <imgPath> --name <n> [--en-name ...] [--role ...] [--gender ...] [--series ...] [--appearance "..."] [--outfit "..."] [--voice <audioPath>]
  cast-assets update <assetId> [--name ...] [--appearance "..."] [--outfit "..."] | bind-voice <assetId> --file <audioPath> | delete <assetId>
  cast-assets lineup-create --name <n> [--description "..."] --asset-ids 26,27,13
  cast-assets ark-config | ark-list | ark-sync [--group <gid>]
  cast-assets ark-upload <assetId> [--group <gid>] [--name "..."] [--replace] [--wait]
  cast-assets ark-status <arkAssetId> | ark-bind <arkAssetId> (--cast-asset <id> | --unbind) | ark-delete <arkAssetId>
  remake models                                查看复刻工作室支持的 4 款全模态拉片导演模型与全部视频编辑模型
  remake list | get --project <id> [--episode <eid>] | create --title <t> [--director-model seed-2-2-turbo-261215|coze-2-2-turbo|qwen3.8-omni-flash|qwen3.5-omni-plus] [--video-model happywan] [--reference-mode edit|reference] [--edit-audio dubbed|silent|source] [--resolution 480p] [--audio-strategy native_all|hybrid_native_spoken|external_dub_all] [--concurrency 1..4] [--glossary-file <txt>] | update --project <id> [...] | delete --project <id>
  remake memory --project <id> [--out <director_memory.json>]
                                               读取或导出复刻剧目的跨集拉片导演记忆（主线/人物/多造型/场景/道具演进/逐集衔接判定）
  remake upload-episode --project <id> --file <mp4Path> [--episode-no <n>] [--title <t>]
  remake upload-audio --project <id> --episode <eid> [--dub <mp3>] [--dry-vocal <wav>] [--bgm <mp3>] [--srt <srt>] | dub --project <id> --episode <eid>
                                               英语复刻优先执行 dub（DramaDub 换英语人声+保留原BGM/音效并直接合成替换原片音轨 source_dubbed.mp4）
  remake analyze --project <id> --episode <eid> [--director-model <m>] [--force-retranscribe] [--no-auto-dub] [--async]
                                               按集串行执行全模态拉片（editAudioMode=dubbed 且未译制时自动先 dub 换音轨，再切 480p 英文有声参考段 + 逐段服装变化检测 + 导演记忆）
  remake auto-cast --project <id> [--episode <eid>] [--character <cid>] [--no-looks] [--force-generate] [--async]
                                               自动选角：优先匹配资产库合适风格角色，无合适则参考图生图生成角色三视图并入库；同步生成同人脸剧情换装落入全剧资产
  remake prepare-assets --project <id> --episode <eid> | recompile --project <id> --episode <eid> | prompts --project <id> --episode <eid> [--out <prompts.md>]
  remake bind-character --project <id> --character <cid> --asset <castAssetId> [--speaker-label <k>] | bind-voice --project <id> --character <cid> --file <audioPath>
  remake bind-look --project <id> --character <cid> --look-id <id> [--asset <castAssetId> | --file <imgPath> | --generate] [--explicit-outfit "..."]
  remake bind-scene --project <id> --scene <sid> [--name ...] [--en-prompt "..."] [--asset <castAssetId> | --file <imgPath> | --generate]
  remake bind-prop --project <id> --prop <pid> [--name ...] [--state-notes "..."] [--asset <castAssetId> | --file <imgPath> | --generate]
  remake update-segment --project <id> --segment <segId> [--audio-mode native_spoken|external_dub_os] [--reference-mode edit|reference] [--primary-scene <sid>] [--secondary-scene <sid>] [--prompt-override "..."]
  remake generate --project <id> --episode <eid> [--segments <segId1,segId2> | --segment-indices 3,7] [--video-model <m>] [--reference-mode edit|reference] [--concurrency 1..4] [--wait] | stop-renders --project <id> --episode <eid> | reroll --project <id> --segment <segId> [--episode <eid>] [--mode edit|reference] [--prompt-append "..."] [--wait]
                                               默认 happywan + edit + 480p + 译制英文有声底片参考(先换英语人声+原BGM/音效再换人物对嘴) + native_all；受控并发 <5(最高4路)、防重复入队、CLI 不返回渲染质检结果，仅输出 render_summary 供引导用户审片重抽与确认合成
  remake adopt-take --take <tid> | audio-choice --take <tid> --choice native|external_dub | export --project <id> --episode <eid> [--burn-subtitles] [--out <mp4>] [--srt-out <srt>] [--bundle-out <zip>]
                                               全部片段渲染完成并经用户确认后执行 export 合成导出最终成片 MP4 + SRT + 资产包 ZIP
  pipeline run --episode <id> [--until assets|final] [--auto] [--with-storyboards]
`)
}

async function main() {
  const { positionals, flags } = parseCliArgs(process.argv.slice(2))
  const asJson = flagBool(flags, 'json')
  const conn = await resolveCliConnection(flags)
  const baseUrl = conn.baseUrl
  resolvedDataDir = conn.dataDir
  process.env.PDS_BASE_URL = baseUrl
  const client = new StudioClient(baseUrl)

  const [cmd, sub, arg3] = positionals
  if (!cmd || cmd === 'help' || flagBool(flags, 'help')) {
    printHelp()
    return
  }

  let output: any

  if (cmd === 'doctor') {
    output = await handleDoctor(client)
  } else if (cmd === 'models') {
    output = await handleModelsDiscover(client, flags)
  } else if (cmd === 'config') {
    if (sub === 'list') {
      const t = flagStr(flags, 'type')
      output = await client.request('GET', t ? `/ai-configs?service_type=${encodeURIComponent(t)}` : '/ai-configs')
    } else if (sub === 'test') {
      const id = Number(arg3 || flagNum(flags, 'id'))
      const cfg = await client.request<any>('GET', `/ai-configs/${id}`)
      output = await client.request('POST', '/ai-configs/test', {
        id: cfg.id,
        service_type: cfg.service_type,
        provider: cfg.provider,
        base_url: cfg.base_url,
        model: Array.isArray(cfg.model) ? cfg.model[0] : '',
        verify_model: flagBool(flags, 'verify'),
      })
    } else if (sub === 'set-default') {
      output = await handleConfigSetDefault(client, flags)
    } else {
      throw new Error(`未知 config 子命令: ${sub}`)
    }
  } else if (cmd === 'drama') {
    if (sub === 'list') {
      output = await client.request('GET', '/dramas')
    } else if (sub === 'get') {
      output = await client.request('GET', `/dramas/${Number(arg3 || flagNum(flags, 'id'))}`)
    } else if (sub === 'create') {
      output = await client.request('POST', '/dramas', {
        title: flagStr(flags, 'title'),
        style: flagStr(flags, 'style') || '',
        description: flagStr(flags, 'desc') || '',
      })
    } else {
      throw new Error(`未知 drama 子命令: ${sub}`)
    }
  } else if (cmd === 'episode') {
    if (sub === 'list') {
      const dramaId = flagNum(flags, 'drama') || Number(arg3)
      const detail = await client.request<any>('GET', `/dramas/${dramaId}`)
      output = detail?.episodes || []
    } else if (sub === 'status') {
      const epId = Number(arg3 || flagNum(flags, 'episode') || flagNum(flags, 'id'))
      output = await client.request('GET', `/episodes/${epId}/pipeline-status`)
    } else if (sub === 'get') {
      const epId = Number(arg3 || flagNum(flags, 'episode') || flagNum(flags, 'id'))
      const ctx = await getEpisodeContext(client, epId)
      const sbs = await client.request<any[]>('GET', `/episodes/${epId}/storyboards`)
      output = { drama_id: ctx.drama.id, drama_title: ctx.drama.title, episode: ctx.episode, storyboard_count: sbs.length, storyboards: sbs }
    } else if (sub === 'create') {
      const dramaId = flagNum(flags, 'drama')
      const created = await client.request<any>('POST', '/episodes', {
        drama_id: dramaId,
        title: flagStr(flags, 'title'),
        resolution: flagStr(flags, 'resolution') || '720p',
      })
      const scriptFile = flagStr(flags, 'script-file')
      if (scriptFile && fs.existsSync(scriptFile)) {
        const scriptContent = fs.readFileSync(scriptFile, 'utf8')
        await client.request('PUT', `/episodes/${created.id}`, { content: scriptContent, script_content: scriptContent })
      }
      output = created
    } else if (sub === 'merge-clay') {
      const epId = Number(arg3 || flagNum(flags, 'episode') || flagNum(flags, 'id'))
      if (!Number.isSafeInteger(epId) || epId <= 0) throw new Error('请指定剧集 ID，例如 ./pds episode merge-clay --episode 26')
      const withBgm = flagBool(flags, 'with-bgm')
      const bgmId = flagNum(flags, 'bgm-id')
      const bgmVolume = flagNum(flags, 'bgm-volume')
      output = await client.request('POST', `/episodes/${epId}/merge-clay-animatic`, {
        ...(withBgm ? { with_bgm: true } : {}),
        ...(bgmId !== undefined ? { bgm_id: bgmId } : {}),
        ...(bgmVolume !== undefined ? { bgm_volume: bgmVolume } : {}),
      }, 180_000)
    } else {
      throw new Error(`未知 episode 子命令: ${sub}`)
    }
  } else if (cmd === 'script' && sub === 'rewrite') {
    const epId = flagNum(flags, 'episode') || Number(arg3)
    const { drama } = await getEpisodeContext(client, epId)
    output = await client.streamAgent('script_rewriter', {
      drama_id: drama.id,
      episode_id: epId,
      message: flagStr(flags, 'instruction') || '请将当前剧集内容改写为标准短剧分场剧本并保存。',
    })
  } else if (cmd === 'assets') {
    const epId = flagNum(flags, 'episode') || Number(arg3)
    if (sub === 'extract') {
      const targets = (flagStr(flags, 'targets') || 'characters,scenes,props').split(',').map(s => s.trim()).filter(Boolean)
      for (const target of targets) {
        await client.request('POST', `/episodes/${epId}/extract`, { target })
      }
      if (flagBool(flags, 'wait')) {
        const deadline = Date.now() + 180_000
        while (Date.now() < deadline) {
          await sleep(2500)
          const st = await client.request<any>('GET', `/episodes/${epId}/extract-status`)
          if (!Object.values(st || {}).some((v: any) => v?.status === 'running')) {
            output = st
            break
          }
        }
      } else {
        output = { episode_id: epId, targets, status: 'running' }
      }
    } else if (sub === 'generate') {
      output = await handleAssetsGenerate(client, epId, flags)
    } else {
      throw new Error(`未知 assets 子命令: ${sub}`)
    }
  } else if (cmd === 'voice') {
    if (sub === 'list') {
      output = await handleVoiceList(client, flags)
    } else if (sub === 'library') {
      output = await client.request('GET', '/voice-library')
    } else if (sub === 'sync-curated') {
      output = await client.request('POST', '/voice-library/sync-curated', {
        only_missing: !flagBool(flags, 'force'),
      }, 300_000)
    } else if (sub === 'design') {
      output = await handleVoiceDesign(client, flags)
    } else if (sub === 'bind') {
      const voiceId = flagNum(flags, 'voice')
      const charId = flagNum(flags, 'character')
      if (voiceId && charId) {
        output = await client.request('POST', `/characters/${charId}/voice/select`, { voice_id: voiceId })
      } else {
        output = await handleVoiceBind(client, flags)
      }
    } else if (sub === 'unbind') {
      output = await pdsManageVoices({ action: 'unbind', characterId: flagNum(flags, 'character') || Number(arg3) })
    } else if (sub === 'update') {
      output = await pdsManageVoices({
        action: 'update',
        voiceId: Number(arg3 || flagNum(flags, 'id')),
        title: flagStr(flags, 'title'),
        gender: flagStr(flags, 'gender'),
        language: flagStr(flags, 'language'),
        tags: flagStr(flags, 'tags'),
      })
    } else if (sub === 'delete') {
      output = await pdsManageVoices({ action: 'delete', voiceId: Number(arg3 || flagNum(flags, 'id')) })
    } else {
      throw new Error(`未知 voice 子命令: ${sub}（支持 list | library | sync-curated | design | bind | unbind | update | delete）`)
    }
  } else if (cmd === 'storyboards') {
    if (sub === 'list') {
      const epId = flagNum(flags, 'episode') || Number(arg3)
      output = await client.request('GET', `/episodes/${epId}/storyboards`)
    } else if (sub === 'decompose' || sub === 'breakdown') {
      const epId = flagNum(flags, 'episode') || Number(arg3)
      const { drama } = await getEpisodeContext(client, epId)
      const videoModel = flagStr(flags, 'video-model')
      const videoConfigId = flagNum(flags, 'video-config')
      output = await client.streamAgent('storyboard_breaker', {
        drama_id: drama.id,
        episode_id: epId,
        ...(videoModel ? { video_model: videoModel } : {}),
        ...(videoConfigId ? { video_config_id: videoConfigId } : {}),
        message: '请将当前剧本拆解为完整分镜（按视频模型能力与镜头信息量动态设定合理时长，严禁全员 9 秒，精准绑定角色/场景/道具资产并产出高密度 video_prompt；默认无需生成叙事故事板 image_prompt 或站位骨架 blocking_prompt）并保存。',
      })
    } else if (sub === 'rewrite-prompts') {
      const epId = flagNum(flags, 'episode') || Number(arg3)
      output = await handleStoryboardsRewritePrompts(client, epId, flags)
    } else if (sub === 'prompts') {
      const epId = flagNum(flags, 'episode') || Number(arg3)
      const force = flagBool(flags, 'force')
      const requestedShots = parseNumberList(flagStr(flags, 'shots'))
      let storyboardIds: number[] | undefined
      if (force || requestedShots) {
        const sbs = await client.request<any[]>('GET', `/episodes/${epId}/storyboards`)
        if (requestedShots) {
          storyboardIds = sbs
            .filter((sb: any) => requestedShots.includes(Number(sb.storyboard_number)) || requestedShots.includes(Number(sb.id)))
            .map((sb: any) => Number(sb.id))
        } else {
          storyboardIds = sbs.map((sb: any) => Number(sb.id))
        }
      }
      const start = await client.request('POST', `/episodes/${epId}/generate-video-prompts`, storyboardIds?.length ? { storyboard_ids: storyboardIds } : {})
      if (flagBool(flags, 'wait')) {
        const deadline = Date.now() + 240_000
        while (Date.now() < deadline) {
          await sleep(2500)
          const st = await client.request<any>('GET', `/episodes/${epId}/video-prompts-status`)
          if (st?.status !== 'running') {
            output = st
            break
          }
        }
      } else {
        output = start
      }
    } else if (sub === 'create') {
      output = await pdsManageStoryboard({
        action: 'create',
        episodeId: flagNum(flags, 'episode') || Number(arg3) || undefined,
        fields: flagJson(flags, 'data'),
      })
    } else if (sub === 'delete') {
      output = await pdsManageStoryboard({ action: 'delete', storyboardId: Number(arg3 || flagNum(flags, 'id')) })
    } else if (sub === 'sync-prev-tail') {
      output = await pdsManageStoryboard({ action: 'sync_prev_tail', storyboardId: Number(arg3 || flagNum(flags, 'id')) })
    } else if (sub === 'sync-staging') {
      output = await pdsManageStoryboard({
        action: 'sync_sequence_staging',
        storyboardId: Number(arg3 || flagNum(flags, 'id')),
        fields: flagJson(flags, 'data'),
      })
    } else if (sub === 'prelay-audio') {
      const mode = flagStr(flags, 'mode') || 'seed_audio'
      let sbId = Number(arg3 || flagNum(flags, 'id') || flagNum(flags, 'storyboard'))
      const epId = flagNum(flags, 'episode')
      const shotNum = flagNum(flags, 'shot')
      if ((!Number.isSafeInteger(sbId) || sbId <= 0) && epId && shotNum) {
        const sbs = await client.request<any[]>('GET', `/episodes/${epId}/storyboards`)
        const matched = (sbs || []).find((s: any) => Number(s.storyboard_number) === shotNum)
        if (!matched) throw new Error(`第 ${epId} 集未找到镜号 #${shotNum}`)
        sbId = Number(matched.id)
      }
      const promptFile = flagStr(flags, 'prompt-file')
      const customPrompt = promptFile
        ? fs.readFileSync(path.resolve(promptFile), 'utf8').trim()
        : flagStr(flags, 'prompt')
      const refCharsRaw = flagStr(flags, 'ref-chars')
      const referenceCharacters = refCharsRaw
        ? refCharsRaw.split(/[,，]/).map(s => s.trim()).filter(Boolean)
        : undefined
      const speechRate = flagNum(flags, 'speech-rate')
      const tailPadSec = flagNum(flags, 'tail-pad')
      const syncDuration = !flagBool(flags, 'keep-duration')
      const promptsFile = flagStr(flags, 'prompts-file')
      const shotPrompts = promptsFile
        ? JSON.parse(fs.readFileSync(path.resolve(promptsFile), 'utf8'))
        : undefined
      const includeBgm = flagBool(flags, 'with-bgm') && !flagBool(flags, 'no-bgm')
      const bgmStyle = flagStr(flags, 'bgm-style')
      const outDirRaw = flagStr(flags, 'out-dir')

      const writeItemArtifacts = (dir: string, item: any) => {
        fs.mkdirSync(dir, { recursive: true })
        const tag = `shot_${String(item.storyboard_number || item.storyboard_id || 1).padStart(2, '0')}`
        const wavDest = path.join(dir, `${tag}.wav`)
        if (item.abs_audio_path && fs.existsSync(item.abs_audio_path)) {
          fs.copyFileSync(item.abs_audio_path, wavDest)
        }
        if (item.subtitles_srt) {
          fs.writeFileSync(path.join(dir, `${tag}_subtitles.srt`), item.subtitles_srt, 'utf8')
        }
        if (item.subtitles_jsonl) {
          fs.writeFileSync(path.join(dir, `${tag}_subtitles.jsonl`), item.subtitles_jsonl, 'utf8')
        }
        const timingPath = path.join(dir, `${tag}_timing.json`)
        fs.writeFileSync(timingPath, JSON.stringify({
          storyboard_id: item.storyboard_id,
          storyboard_number: item.storyboard_number,
          title: item.title,
          engine: item.engine,
          duration_sec: item.duration_sec,
          first_speech_sec: item.first_speech_sec,
          last_speech_sec: item.last_speech_sec,
          speech_rate: item.speech_rate,
          has_bgm: item.has_bgm,
          bgm_style: item.bgm_style ?? null,
          reference_characters: item.reference_characters,
          wav_path: wavDest,
          utterances: item.utterances,
          seed_audio_prompt: item.seed_audio_prompt,
        }, null, 2), 'utf8')
        return { wav_path: wavDest, timing_path: timingPath }
      }

      if (Number.isSafeInteger(sbId) && sbId > 0) {
        const res = await client.request<any>('POST', `/storyboards/${sbId}/prelay-audio`, {
          mode,
          ...(includeBgm ? { include_bgm: true } : {}),
          ...(bgmStyle ? { bgm_style: bgmStyle } : {}),
          ...(speechRate !== undefined ? { speech_rate: speechRate } : {}),
          ...(tailPadSec !== undefined ? { tail_pad_sec: tailPadSec } : {}),
          sync_duration: syncDuration,
          ...(customPrompt ? { prompt: customPrompt } : {}),
          ...(referenceCharacters?.length ? { reference_characters: referenceCharacters } : {}),
        }, 300_000)
        if (outDirRaw) {
          const saved = writeItemArtifacts(path.resolve(outDirRaw), res)
          output = { ...res, saved_files: saved }
        } else {
          output = res
        }
      } else if (epId && Number.isSafeInteger(epId)) {
        const res = await client.request<any>('POST', `/episodes/${epId}/prelay-audio`, {
          mode,
          ...(includeBgm ? { include_bgm: true } : {}),
          ...(bgmStyle ? { bgm_style: bgmStyle } : {}),
          ...(speechRate !== undefined ? { speech_rate: speechRate } : {}),
          ...(tailPadSec !== undefined ? { tail_pad_sec: tailPadSec } : {}),
          sync_duration: syncDuration,
          ...(shotPrompts !== undefined ? { shot_prompts: shotPrompts } : {}),
        }, 600_000)
        if (outDirRaw && Array.isArray(res?.items)) {
          const outDir = path.resolve(outDirRaw)
          const savedItems = res.items.map((it: any) => ({
            storyboard_id: it.storyboard_id,
            storyboard_number: it.storyboard_number,
            duration_sec: it.duration_sec,
            synced_storyboard_duration: it.synced_storyboard_duration,
            ...writeItemArtifacts(outDir, it),
          }))
          let episodePreviewPath: string | null = null
          if (res.abs_episode_audio_path && fs.existsSync(res.abs_episode_audio_path)) {
            episodePreviewPath = path.join(outDir, 'episode_audio_preview.wav')
            fs.copyFileSync(res.abs_episode_audio_path, episodePreviewPath)
          }
          fs.writeFileSync(path.join(outDir, 'prelay_manifest.json'), JSON.stringify({
            episode_id: epId,
            total_duration_sec: res.total_duration_sec,
            speech_rate: res.speech_rate,
            has_bgm: res.has_bgm,
            bgm_style: res.bgm_style ?? null,
            episode_audio_preview: episodePreviewPath,
            items: savedItems,
          }, null, 2), 'utf8')
          output = { ...res, out_dir: outDir, episode_audio_preview: episodePreviewPath, saved_items: savedItems }
        } else {
          output = res
        }
      } else {
        throw new Error('请指定分镜 ID（--id <sbId>）或剧集 ID（--episode <epId> [--shot <n>]）')
      }
    } else if (sub === 'upload-clay' || sub === 'import-clay') {
      let sbId = Number(arg3 || flagNum(flags, 'id') || flagNum(flags, 'storyboard'))
      if (!Number.isSafeInteger(sbId) || sbId <= 0) {
        const epId = flagNum(flags, 'episode')
        const shotNum = flagNum(flags, 'shot')
        if (epId && shotNum) {
          const sbs = await client.request<any[]>('GET', `/episodes/${epId}/storyboards`)
          const matched = (sbs || []).find((s: any) => Number(s.storyboard_number) === shotNum)
          if (!matched) throw new Error(`第 ${epId} 集未找到镜号 #${shotNum}`)
          sbId = Number(matched.id)
        }
      }
      if (!Number.isSafeInteger(sbId) || sbId <= 0) {
        throw new Error('请指定分镜 ID 或 --episode <epId> --shot <shotNum>')
      }
      const filePath = flagStr(flags, 'file')
      if (!filePath) throw new Error('请通过 --file <mp4Path> 指定要上传的白模视频文件')
      const absVideo = path.resolve(filePath)
      if (!fs.existsSync(absVideo)) throw new Error(`白模视频文件不存在: ${absVideo}`)
      const blendRaw = flagStr(flags, 'blend')
      const sheetRaw = flagStr(flags, 'sheet')
      output = await client.request<any>('POST', `/storyboards/${sbId}/clay-render/upload`, {
        file_path: absVideo,
        ...(blendRaw ? { blend_path: path.resolve(blendRaw) } : {}),
        ...(sheetRaw ? { contact_sheet_path: path.resolve(sheetRaw) } : {}),
        ...(flagStr(flags, 'summary') ? { summary: flagStr(flags, 'summary') } : {}),
        ...(flagStr(flags, 'legend') ? { color_legend: flagJson(flags, 'legend') } : {}),
        ...(flagStr(flags, 'beats') ? { beats: flagJson(flags, 'beats') } : {}),
        ...(flagStr(flags, 'scene-json') ? { scene_json: flagJson(flags, 'scene-json') } : {}),
        auto_sync_prompt: flagBool(flags, 'sync-prompt'),
        update_duration: !flagBool(flags, 'keep-duration'),
      }, 120_000)
    } else if (sub === 'upload-blocking' || sub === 'import-blocking') {
      let sbId = Number(arg3 || flagNum(flags, 'id') || flagNum(flags, 'storyboard'))
      if (!Number.isSafeInteger(sbId) || sbId <= 0) {
        const epId = flagNum(flags, 'episode')
        const shotNum = flagNum(flags, 'shot')
        if (epId && shotNum) {
          const sbs = await client.request<any[]>('GET', `/episodes/${epId}/storyboards`)
          const matched = (sbs || []).find((s: any) => Number(s.storyboard_number) === shotNum)
          if (!matched) throw new Error(`第 ${epId} 集未找到镜号 #${shotNum}`)
          sbId = Number(matched.id)
        }
      }
      if (!Number.isSafeInteger(sbId) || sbId <= 0) {
        throw new Error('请指定分镜 ID 或 --episode <epId> --shot <shotNum>')
      }
      const filePath = flagStr(flags, 'file')
      if (!filePath) throw new Error('请通过 --file <pngPath> 指定要上传的白模站位图文件')
      const absImg = path.resolve(filePath)
      if (!fs.existsSync(absImg)) throw new Error(`白模站位图文件不存在: ${absImg}`)
      const uploaded = await client.uploadMultipartFile<{ url: string; path: string }>('/upload/image', absImg, 'file', 60_000)
      if (!uploaded?.url) throw new Error('上传白模站位图失败：未返回图片 URL')
      const updateBody: Record<string, any> = {
        blocking_image: uploaded.url,
      }
      const durationOverride = flagNum(flags, 'duration')
      if (durationOverride !== undefined && durationOverride > 0) {
        updateBody.duration = Math.ceil(durationOverride)
      }
      const audioRaw = flagStr(flags, 'audio')
      let uploadedAudioUrl: string | undefined
      if (audioRaw) {
        const absAudio = path.resolve(audioRaw)
        if (!fs.existsSync(absAudio)) throw new Error(`白模站位音频文件不存在: ${absAudio}`)
        const upAudio = await client.uploadMultipartFile<{ url: string; path: string }>('/upload/audio', absAudio, 'file', 60_000)
        if (upAudio?.url) {
          uploadedAudioUrl = upAudio.url
          let existingMeta: Record<string, any> = {}
          try {
            const curSb = await client.request<any>('GET', `/storyboards/${sbId}`)
            if (curSb?.clay_scene_json) {
              const parsed = JSON.parse(curSb.clay_scene_json)
              if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) existingMeta = parsed
            }
          } catch { /* ignore */ }
          existingMeta.blocking_audio_url = upAudio.url
          updateBody.clay_scene_json = JSON.stringify(existingMeta)
        }
      }
      const updated = await client.request<any>('PUT', `/storyboards/${sbId}`, updateBody)
      output = {
        storyboard_id: sbId,
        blocking_image: uploaded.url,
        ...(uploadedAudioUrl ? { blocking_audio_url: uploadedAudioUrl } : {}),
        storyboard: updated,
      }
    } else if (sub === 'dub-clay') {
      const mode = flagStr(flags, 'mode') || 'auto'
      const refVideo = flagBool(flags, 'with-video')
        ? 'always'
        : flagBool(flags, 'no-video')
          ? 'none'
          : (flagStr(flags, 'ref-video') || 'auto')
      let sbId = Number(arg3 || flagNum(flags, 'id') || flagNum(flags, 'storyboard'))
      const epId = flagNum(flags, 'episode')
      const shotNum = flagNum(flags, 'shot')
      if ((!Number.isSafeInteger(sbId) || sbId <= 0) && epId && shotNum) {
        const sbs = await client.request<any[]>('GET', `/episodes/${epId}/storyboards`)
        const matched = (sbs || []).find((s: any) => Number(s.storyboard_number) === shotNum)
        if (!matched) throw new Error(`第 ${epId} 集未找到镜号 #${shotNum}`)
        sbId = Number(matched.id)
      }
      const promptFile = flagStr(flags, 'prompt-file')
      const customPrompt = promptFile
        ? fs.readFileSync(path.resolve(promptFile), 'utf8').trim()
        : flagStr(flags, 'prompt')
      const refCharsRaw = flagStr(flags, 'ref-chars')
      const referenceCharacters = refCharsRaw
        ? refCharsRaw.split(/[,，]/).map(s => s.trim()).filter(Boolean)
        : undefined
      const speechRate = flagNum(flags, 'speech-rate')
      const includeBgm = flagBool(flags, 'with-bgm') && !flagBool(flags, 'no-bgm')
      const bgmStyle = flagStr(flags, 'bgm-style')
      if (Number.isSafeInteger(sbId) && sbId > 0) {
        output = await client.request('POST', `/storyboards/${sbId}/clay-render/dub`, {
          mode,
          ref_video: refVideo,
          ...(includeBgm ? { include_bgm: true } : {}),
          ...(bgmStyle ? { bgm_style: bgmStyle } : {}),
          ...(speechRate !== undefined ? { speech_rate: speechRate } : {}),
          ...(customPrompt ? { prompt: customPrompt } : {}),
          ...(referenceCharacters?.length ? { reference_characters: referenceCharacters } : {}),
        }, 240_000)
      } else if (epId && Number.isSafeInteger(epId)) {
        output = await client.request('POST', `/episodes/${epId}/dub-clay`, {
          mode,
          ref_video: refVideo,
          ...(includeBgm ? { include_bgm: true } : {}),
          ...(bgmStyle ? { bgm_style: bgmStyle } : {}),
          ...(speechRate !== undefined ? { speech_rate: speechRate } : {}),
        }, 600_000)
      } else {
        throw new Error('请指定分镜 ID（--id <sbId>）或剧集 ID（--episode <epId> [--shot <n>]）')
      }
    } else if (sub === 'delete-clay') {
      output = await pdsManageStoryboard({ action: 'delete_clay_render', storyboardId: Number(arg3 || flagNum(flags, 'id')) })
    } else if (sub === 'update') {
      const sbId = Number(arg3 || flagNum(flags, 'id'))
      const payload: Record<string, any> = {}
      if (flagStr(flags, 'image-prompt') !== undefined) payload.image_prompt = flagStr(flags, 'image-prompt')
      if (flagStr(flags, 'video-prompt') !== undefined) payload.video_prompt = flagStr(flags, 'video-prompt')
      if (flagNum(flags, 'duration') !== undefined) payload.duration = flagNum(flags, 'duration')
      output = await client.request('PUT', `/storyboards/${sbId}`, payload)
    } else {
      throw new Error(`未知 storyboards 子命令: ${sub}`)
    }
  } else if (cmd === 'shots') {
    const epId = flagNum(flags, 'episode') || Number(arg3)
    if (sub === 'generate-storyboards' || sub === 'generate-images') {
      output = await handleShotsGenerateStoryboards(client, epId, flags)
    } else if (sub === 'generate-blocking') {
      const shotNums = parseNumberList(flagStr(flags, 'shots'))
      const wait = flagBool(flags, 'wait')
      const autoSb = flagBool(flags, 'auto-storyboard')
      const overrideModel = flagStr(flags, 'model')
      const overrideConfigId = flagNum(flags, 'config')
      const sbs = await client.request<any[]>('GET', `/episodes/${epId}/storyboards`)
      const targets = shotNums?.length
        ? sbs.filter((sb: any) => shotNums.includes(Number(sb.storyboard_number)) || shotNums.includes(Number(sb.id)))
        : sbs.filter((sb: any) => sb.is_complex_blocking)
      const taskIds: number[] = []
      const storyboardIds: number[] = []
      for (const sb of targets) {
        const res = await client.request<any>('POST', `/storyboards/${sb.id}/generate-blocking-image`, {
          ...(overrideModel ? { model: overrideModel } : {}),
          ...(overrideConfigId ? { config_id: overrideConfigId } : {}),
          include_prev_tail: !flagBool(flags, 'no-prev-tail'),
          auto_generate_storyboard: autoSb,
        })
        if (res?.task_id) taskIds.push(Number(res.task_id))
        storyboardIds.push(Number(sb.id))
      }
      const waitResult = wait && taskIds.length ? await waitForTaskIds(client, taskIds) : null
      output = { episode_id: epId, task_ids: taskIds, storyboard_ids: storyboardIds, wait_result: waitResult }
    } else if (sub === 'generate-videos') {
      output = await handleShotsGenerate(client, epId, 'video', flags)
    } else {
      throw new Error(`未知 shots 子命令: ${sub}`)
    }
  } else if (cmd === 'qa') {
    const epId = flagNum(flags, 'episode') || Number(arg3)
    if (sub === 'assets') {
      output = await client.request('POST', `/qa/episodes/${epId}/assets`, {}, 180_000)
    } else if (sub === 'storyboards') {
      const shotIds = parseNumberList(flagStr(flags, 'shots'))
      output = await client.request('POST', `/qa/episodes/${epId}/storyboards`, {
        storyboard_ids: shotIds,
        shots_per_sheet: flagNum(flags, 'per-sheet') || 4,
      }, 180_000)
    } else if (sub === 'videos') {
      const shotIds = parseNumberList(flagStr(flags, 'shots'))
      output = await client.request('POST', `/qa/episodes/${epId}/videos`, {
        storyboard_ids: shotIds,
        shots_per_sheet: flagNum(flags, 'per-sheet') || 5,
      }, 240_000)
    } else {
      throw new Error(`未知 qa 子命令: ${sub}`)
    }
  } else if (cmd === 'bgm') {
    if (sub === 'list') {
      const tracks = await client.request<any[]>('GET', '/timeline/bgm')
      const moodFilter = flagStr(flags, 'mood')
      output = moodFilter ? tracks.filter((t: any) => t.mood === moodFilter) : tracks
    } else if (sub === 'sync-curated') {
      output = await client.request('POST', '/timeline/bgm/sync-curated', {
        only_missing: !flagBool(flags, 'force'),
      }, 300_000)
    } else if (sub === 'import') {
      const dirPath = flagStr(flags, 'dir')
      const filePath = flagStr(flags, 'file') || arg3
      const mood = flagStr(flags, 'mood')
      const tags = flagStr(flags, 'tags')
      const bpm = flagNum(flags, 'bpm')
      if (dirPath) {
        const absDir = path.resolve(dirPath)
        if (!fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) {
          throw new Error(`目录不存在: ${absDir}`)
        }
        const audioExts = new Set(['.mp3', '.wav', '.m4a', '.aac'])
        const files = fs.readdirSync(absDir)
          .filter(name => audioExts.has(path.extname(name).toLowerCase()))
          .sort()
          .map(name => path.join(absDir, name))
        if (!files.length) throw new Error(`目录下未找到 .mp3/.wav/.m4a/.aac 音频文件: ${absDir}`)
        const imported: any[] = []
        const errors: Array<{ file: string; error: string }> = []
        for (const f of files) {
          try {
            const item = await client.request('POST', '/timeline/bgm/import-local', {
              file_path: f,
              mood,
              tags,
              bpm,
            }, 60_000)
            imported.push(item)
          } catch (err: any) {
            errors.push({ file: f, error: String(err?.message || err) })
          }
        }
        output = { imported_count: imported.length, error_count: errors.length, imported, errors }
      } else {
        if (!filePath) throw new Error('请通过 --file <audioPath> 或 --dir <folderPath> 指定要导入的音频')
        output = await client.request('POST', '/timeline/bgm/import-local', {
          file_path: path.resolve(filePath),
          title: flagStr(flags, 'title'),
          mood,
          tags,
          bpm,
        }, 60_000)
      }
    } else if (sub === 'update') {
      output = await pdsManageBgmExtra({
        action: 'update',
        bgmId: Number(arg3 || flagNum(flags, 'id')),
        title: flagStr(flags, 'title'),
        mood: flagStr(flags, 'mood'),
        tags: flagStr(flags, 'tags'),
        bpm: flagNum(flags, 'bpm'),
      })
    } else if (sub === 'delete') {
      const id = Number(arg3 || flagStr(flags, 'id'))
      if (!Number.isSafeInteger(id) || id <= 0) throw new Error('请指定要删除的配乐 ID，例如 ./pds bgm delete 5')
      output = await client.request('DELETE', `/timeline/bgm/${id}`)
    } else if (sub === 'generate') {
      output = await client.request('POST', '/timeline/bgm/generate', {
        title: flagStr(flags, 'title'),
        mood: flagStr(flags, 'mood') || 'dark_suspense',
        prompt: flagStr(flags, 'prompt'),
        duration_sec: flagNum(flags, 'duration') || 35,
        bpm: flagNum(flags, 'bpm'),
        model: flagStr(flags, 'model'),
      }, 240_000)
    } else {
      throw new Error(`未知 bgm 子命令: ${sub}`)
    }
  } else if (cmd === 'sfx') {
    if (sub === 'list') {
      const tracks = await client.request<any[]>('GET', '/timeline/sfx')
      const catFilter = flagStr(flags, 'category')
      output = catFilter ? tracks.filter((t: any) => t.category === catFilter) : tracks
    } else if (sub === 'sync-curated') {
      output = await client.request('POST', '/timeline/sfx/sync-curated', {
        only_missing: !flagBool(flags, 'force'),
      }, 300_000)
    } else if (sub === 'import') {
      const filePath = flagStr(flags, 'file') || arg3
      if (!filePath) throw new Error('请通过 --file <audioPath> 指定要导入的音效文件')
      output = await client.request('POST', '/timeline/sfx/import-local', {
        file_path: path.resolve(filePath),
        title: flagStr(flags, 'title'),
        category: flagStr(flags, 'category'),
        tags: flagStr(flags, 'tags'),
      }, 60_000)
    } else if (sub === 'create') {
      output = await pdsManageStoryboard({
        action: 'create',
        episodeId: flagNum(flags, 'episode') || Number(arg3) || undefined,
        fields: flagJson(flags, 'data'),
      })
    } else if (sub === 'delete') {
      output = await pdsManageStoryboard({ action: 'delete', storyboardId: Number(arg3 || flagNum(flags, 'id')) })
    } else if (sub === 'sync-prev-tail') {
      output = await pdsManageStoryboard({ action: 'sync_prev_tail', storyboardId: Number(arg3 || flagNum(flags, 'id')) })
    } else if (sub === 'sync-staging') {
      output = await pdsManageStoryboard({
        action: 'sync_sequence_staging',
        storyboardId: Number(arg3 || flagNum(flags, 'id')),
        fields: flagJson(flags, 'data'),
      })
    } else if (sub === 'prelay-audio') {
      const mode = flagStr(flags, 'mode') || 'seed_audio'
      let sbId = Number(arg3 || flagNum(flags, 'id') || flagNum(flags, 'storyboard'))
      const epId = flagNum(flags, 'episode')
      const shotNum = flagNum(flags, 'shot')
      if ((!Number.isSafeInteger(sbId) || sbId <= 0) && epId && shotNum) {
        const sbs = await client.request<any[]>('GET', `/episodes/${epId}/storyboards`)
        const matched = (sbs || []).find((s: any) => Number(s.storyboard_number) === shotNum)
        if (!matched) throw new Error(`第 ${epId} 集未找到镜号 #${shotNum}`)
        sbId = Number(matched.id)
      }
      const promptFile = flagStr(flags, 'prompt-file')
      const customPrompt = promptFile
        ? fs.readFileSync(path.resolve(promptFile), 'utf8').trim()
        : flagStr(flags, 'prompt')
      const refCharsRaw = flagStr(flags, 'ref-chars')
      const referenceCharacters = refCharsRaw
        ? refCharsRaw.split(/[,，]/).map(s => s.trim()).filter(Boolean)
        : undefined
      const speechRate = flagNum(flags, 'speech-rate')
      const tailPadSec = flagNum(flags, 'tail-pad')
      const syncDuration = !flagBool(flags, 'keep-duration')
      const promptsFile = flagStr(flags, 'prompts-file')
      const shotPrompts = promptsFile
        ? JSON.parse(fs.readFileSync(path.resolve(promptsFile), 'utf8'))
        : undefined
      const includeBgm = flagBool(flags, 'with-bgm') && !flagBool(flags, 'no-bgm')
      const bgmStyle = flagStr(flags, 'bgm-style')
      const outDirRaw = flagStr(flags, 'out-dir')

      const writeItemArtifacts = (dir: string, item: any) => {
        fs.mkdirSync(dir, { recursive: true })
        const tag = `shot_${String(item.storyboard_number || item.storyboard_id || 1).padStart(2, '0')}`
        const wavDest = path.join(dir, `${tag}.wav`)
        if (item.abs_audio_path && fs.existsSync(item.abs_audio_path)) {
          fs.copyFileSync(item.abs_audio_path, wavDest)
        }
        if (item.subtitles_srt) {
          fs.writeFileSync(path.join(dir, `${tag}_subtitles.srt`), item.subtitles_srt, 'utf8')
        }
        if (item.subtitles_jsonl) {
          fs.writeFileSync(path.join(dir, `${tag}_subtitles.jsonl`), item.subtitles_jsonl, 'utf8')
        }
        const timingPath = path.join(dir, `${tag}_timing.json`)
        fs.writeFileSync(timingPath, JSON.stringify({
          storyboard_id: item.storyboard_id,
          storyboard_number: item.storyboard_number,
          title: item.title,
          engine: item.engine,
          duration_sec: item.duration_sec,
          first_speech_sec: item.first_speech_sec,
          last_speech_sec: item.last_speech_sec,
          speech_rate: item.speech_rate,
          has_bgm: item.has_bgm,
          bgm_style: item.bgm_style ?? null,
          reference_characters: item.reference_characters,
          wav_path: wavDest,
          utterances: item.utterances,
          seed_audio_prompt: item.seed_audio_prompt,
        }, null, 2), 'utf8')
        return { wav_path: wavDest, timing_path: timingPath }
      }

      if (Number.isSafeInteger(sbId) && sbId > 0) {
        const res = await client.request<any>('POST', `/storyboards/${sbId}/prelay-audio`, {
          mode,
          ...(includeBgm ? { include_bgm: true } : {}),
          ...(bgmStyle ? { bgm_style: bgmStyle } : {}),
          ...(speechRate !== undefined ? { speech_rate: speechRate } : {}),
          ...(tailPadSec !== undefined ? { tail_pad_sec: tailPadSec } : {}),
          sync_duration: syncDuration,
          ...(customPrompt ? { prompt: customPrompt } : {}),
          ...(referenceCharacters?.length ? { reference_characters: referenceCharacters } : {}),
        }, 300_000)
        if (outDirRaw) {
          const saved = writeItemArtifacts(path.resolve(outDirRaw), res)
          output = { ...res, saved_files: saved }
        } else {
          output = res
        }
      } else if (epId && Number.isSafeInteger(epId)) {
        const res = await client.request<any>('POST', `/episodes/${epId}/prelay-audio`, {
          mode,
          ...(includeBgm ? { include_bgm: true } : {}),
          ...(bgmStyle ? { bgm_style: bgmStyle } : {}),
          ...(speechRate !== undefined ? { speech_rate: speechRate } : {}),
          ...(tailPadSec !== undefined ? { tail_pad_sec: tailPadSec } : {}),
          sync_duration: syncDuration,
          ...(shotPrompts !== undefined ? { shot_prompts: shotPrompts } : {}),
        }, 600_000)
        if (outDirRaw && Array.isArray(res?.items)) {
          const outDir = path.resolve(outDirRaw)
          const savedItems = res.items.map((it: any) => ({
            storyboard_id: it.storyboard_id,
            storyboard_number: it.storyboard_number,
            duration_sec: it.duration_sec,
            synced_storyboard_duration: it.synced_storyboard_duration,
            ...writeItemArtifacts(outDir, it),
          }))
          let episodePreviewPath: string | null = null
          if (res.abs_episode_audio_path && fs.existsSync(res.abs_episode_audio_path)) {
            episodePreviewPath = path.join(outDir, 'episode_audio_preview.wav')
            fs.copyFileSync(res.abs_episode_audio_path, episodePreviewPath)
          }
          fs.writeFileSync(path.join(outDir, 'prelay_manifest.json'), JSON.stringify({
            episode_id: epId,
            total_duration_sec: res.total_duration_sec,
            speech_rate: res.speech_rate,
            has_bgm: res.has_bgm,
            bgm_style: res.bgm_style ?? null,
            episode_audio_preview: episodePreviewPath,
            items: savedItems,
          }, null, 2), 'utf8')
          output = { ...res, out_dir: outDir, episode_audio_preview: episodePreviewPath, saved_items: savedItems }
        } else {
          output = res
        }
      } else {
        throw new Error('请指定分镜 ID（--id <sbId>）或剧集 ID（--episode <epId> [--shot <n>]）')
      }
    } else if (sub === 'upload-clay' || sub === 'import-clay') {
      let sbId = Number(arg3 || flagNum(flags, 'id') || flagNum(flags, 'storyboard'))
      if (!Number.isSafeInteger(sbId) || sbId <= 0) {
        const epId = flagNum(flags, 'episode')
        const shotNum = flagNum(flags, 'shot')
        if (epId && shotNum) {
          const sbs = await client.request<any[]>('GET', `/episodes/${epId}/storyboards`)
          const matched = (sbs || []).find((s: any) => Number(s.storyboard_number) === shotNum)
          if (!matched) throw new Error(`第 ${epId} 集未找到镜号 #${shotNum}`)
          sbId = Number(matched.id)
        }
      }
      if (!Number.isSafeInteger(sbId) || sbId <= 0) {
        throw new Error('请指定分镜 ID 或 --episode <epId> --shot <shotNum>')
      }
      const filePath = flagStr(flags, 'file')
      if (!filePath) throw new Error('请通过 --file <mp4Path> 指定要上传的白模视频文件')
      const absVideo = path.resolve(filePath)
      if (!fs.existsSync(absVideo)) throw new Error(`白模视频文件不存在: ${absVideo}`)
      const blendRaw = flagStr(flags, 'blend')
      const sheetRaw = flagStr(flags, 'sheet')
      output = await client.request<any>('POST', `/storyboards/${sbId}/clay-render/upload`, {
        file_path: absVideo,
        ...(blendRaw ? { blend_path: path.resolve(blendRaw) } : {}),
        ...(sheetRaw ? { contact_sheet_path: path.resolve(sheetRaw) } : {}),
        ...(flagStr(flags, 'summary') ? { summary: flagStr(flags, 'summary') } : {}),
        ...(flagStr(flags, 'legend') ? { color_legend: flagJson(flags, 'legend') } : {}),
        ...(flagStr(flags, 'beats') ? { beats: flagJson(flags, 'beats') } : {}),
        ...(flagStr(flags, 'scene-json') ? { scene_json: flagJson(flags, 'scene-json') } : {}),
        auto_sync_prompt: flagBool(flags, 'sync-prompt'),
        update_duration: !flagBool(flags, 'keep-duration'),
      }, 120_000)
    } else if (sub === 'upload-blocking' || sub === 'import-blocking') {
      let sbId = Number(arg3 || flagNum(flags, 'id') || flagNum(flags, 'storyboard'))
      if (!Number.isSafeInteger(sbId) || sbId <= 0) {
        const epId = flagNum(flags, 'episode')
        const shotNum = flagNum(flags, 'shot')
        if (epId && shotNum) {
          const sbs = await client.request<any[]>('GET', `/episodes/${epId}/storyboards`)
          const matched = (sbs || []).find((s: any) => Number(s.storyboard_number) === shotNum)
          if (!matched) throw new Error(`第 ${epId} 集未找到镜号 #${shotNum}`)
          sbId = Number(matched.id)
        }
      }
      if (!Number.isSafeInteger(sbId) || sbId <= 0) {
        throw new Error('请指定分镜 ID 或 --episode <epId> --shot <shotNum>')
      }
      const filePath = flagStr(flags, 'file')
      if (!filePath) throw new Error('请通过 --file <pngPath> 指定要上传的白模站位图文件')
      const absImg = path.resolve(filePath)
      if (!fs.existsSync(absImg)) throw new Error(`白模站位图文件不存在: ${absImg}`)
      const uploaded = await client.uploadMultipartFile<{ url: string; path: string }>('/upload/image', absImg, 'file', 60_000)
      if (!uploaded?.url) throw new Error('上传白模站位图失败：未返回图片 URL')
      const updateBody: Record<string, any> = {
        blocking_image: uploaded.url,
      }
      const durationOverride = flagNum(flags, 'duration')
      if (durationOverride !== undefined && durationOverride > 0) {
        updateBody.duration = Math.ceil(durationOverride)
      }
      const audioRaw = flagStr(flags, 'audio')
      let uploadedAudioUrl: string | undefined
      if (audioRaw) {
        const absAudio = path.resolve(audioRaw)
        if (!fs.existsSync(absAudio)) throw new Error(`白模站位音频文件不存在: ${absAudio}`)
        const upAudio = await client.uploadMultipartFile<{ url: string; path: string }>('/upload/audio', absAudio, 'file', 60_000)
        if (upAudio?.url) {
          uploadedAudioUrl = upAudio.url
          let existingMeta: Record<string, any> = {}
          try {
            const curSb = await client.request<any>('GET', `/storyboards/${sbId}`)
            if (curSb?.clay_scene_json) {
              const parsed = JSON.parse(curSb.clay_scene_json)
              if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) existingMeta = parsed
            }
          } catch { /* ignore */ }
          existingMeta.blocking_audio_url = upAudio.url
          updateBody.clay_scene_json = JSON.stringify(existingMeta)
        }
      }
      const updated = await client.request<any>('PUT', `/storyboards/${sbId}`, updateBody)
      output = {
        storyboard_id: sbId,
        blocking_image: uploaded.url,
        ...(uploadedAudioUrl ? { blocking_audio_url: uploadedAudioUrl } : {}),
        storyboard: updated,
      }
    } else if (sub === 'dub-clay') {
      const mode = flagStr(flags, 'mode') || 'auto'
      const refVideo = flagBool(flags, 'with-video')
        ? 'always'
        : flagBool(flags, 'no-video')
          ? 'none'
          : (flagStr(flags, 'ref-video') || 'auto')
      let sbId = Number(arg3 || flagNum(flags, 'id') || flagNum(flags, 'storyboard'))
      const epId = flagNum(flags, 'episode')
      const shotNum = flagNum(flags, 'shot')
      if ((!Number.isSafeInteger(sbId) || sbId <= 0) && epId && shotNum) {
        const sbs = await client.request<any[]>('GET', `/episodes/${epId}/storyboards`)
        const matched = (sbs || []).find((s: any) => Number(s.storyboard_number) === shotNum)
        if (!matched) throw new Error(`第 ${epId} 集未找到镜号 #${shotNum}`)
        sbId = Number(matched.id)
      }
      const promptFile = flagStr(flags, 'prompt-file')
      const customPrompt = promptFile
        ? fs.readFileSync(path.resolve(promptFile), 'utf8').trim()
        : flagStr(flags, 'prompt')
      const refCharsRaw = flagStr(flags, 'ref-chars')
      const referenceCharacters = refCharsRaw
        ? refCharsRaw.split(/[,，]/).map(s => s.trim()).filter(Boolean)
        : undefined
      const speechRate = flagNum(flags, 'speech-rate')
      const includeBgm = flagBool(flags, 'with-bgm') && !flagBool(flags, 'no-bgm')
      const bgmStyle = flagStr(flags, 'bgm-style')
      if (Number.isSafeInteger(sbId) && sbId > 0) {
        output = await client.request('POST', `/storyboards/${sbId}/clay-render/dub`, {
          mode,
          ref_video: refVideo,
          ...(includeBgm ? { include_bgm: true } : {}),
          ...(bgmStyle ? { bgm_style: bgmStyle } : {}),
          ...(speechRate !== undefined ? { speech_rate: speechRate } : {}),
          ...(customPrompt ? { prompt: customPrompt } : {}),
          ...(referenceCharacters?.length ? { reference_characters: referenceCharacters } : {}),
        }, 240_000)
      } else if (epId && Number.isSafeInteger(epId)) {
        output = await client.request('POST', `/episodes/${epId}/dub-clay`, {
          mode,
          ref_video: refVideo,
          ...(includeBgm ? { include_bgm: true } : {}),
          ...(bgmStyle ? { bgm_style: bgmStyle } : {}),
          ...(speechRate !== undefined ? { speech_rate: speechRate } : {}),
        }, 600_000)
      } else {
        throw new Error('请指定分镜 ID（--id <sbId>）或剧集 ID（--episode <epId> [--shot <n>]）')
      }
    } else if (sub === 'delete-clay') {
      output = await pdsManageStoryboard({ action: 'delete_clay_render', storyboardId: Number(arg3 || flagNum(flags, 'id')) })
    } else if (sub === 'update') {
      const id = Number(arg3 || flagStr(flags, 'id'))
      output = await pdsManageSfx({
        action: 'update',
        sfxId: id,
        title: flagStr(flags, 'title'),
        category: flagStr(flags, 'category'),
        tags: flagStr(flags, 'tags'),
      })
    } else if (sub === 'update') {
      output = await pdsManageBgmExtra({
        action: 'update',
        bgmId: Number(arg3 || flagNum(flags, 'id')),
        title: flagStr(flags, 'title'),
        mood: flagStr(flags, 'mood'),
        tags: flagStr(flags, 'tags'),
        bpm: flagNum(flags, 'bpm'),
      })
    } else if (sub === 'delete') {
      const id = Number(arg3 || flagStr(flags, 'id'))
      if (!Number.isSafeInteger(id) || id <= 0) throw new Error('请指定要删除的音效 ID，例如 ./pds sfx delete 5')
      output = await client.request('DELETE', `/timeline/sfx/${id}`)
    } else {
      throw new Error(`未知 sfx 子命令: ${sub}（支持 list | sync-curated | import | update | delete）`)
    }
  } else if (cmd === 'edit') {
    const epId = flagNum(flags, 'episode') || Number(arg3)
    if (sub === 'get') {
      if (flagBool(flags, 'reanalyze')) {
        output = await client.request('POST', `/timeline/episodes/${epId}/analyze`, {
          enable_cloud_probe: flagBool(flags, 'cloud-probe'),
          subtitle_preset: flagStr(flags, 'subtitle-preset'),
        }, 240_000)
      } else {
        output = await client.request('GET', `/timeline/episodes/${epId}`)
      }
    } else if (sub === 'analyze') {
      output = await client.request('POST', `/timeline/episodes/${epId}/analyze`, {
        enable_cloud_probe: flagBool(flags, 'cloud-probe'),
        subtitle_preset: flagStr(flags, 'subtitle-preset'),
      }, 240_000)
    } else if (sub === 'apply') {
      const fileData = flagStr(flags, 'file')
        ? JSON.parse(fs.readFileSync(path.resolve(flagStr(flags, 'file')!), 'utf8'))
        : {}
      const data = await client.request<any>('GET', `/timeline/episodes/${epId}`)
      const tl = data?.timeline
        ? structuredClone(data.timeline)
        : (await client.request<any>('POST', `/timeline/episodes/${epId}/analyze`, { enable_cloud_probe: false }, 240_000)).timeline
      const bgmTracks: any[] = data?.bgm_tracks || []
      const sfxTracks: any[] = data?.sfx_tracks || []

      const bgmSegments = flagJson(flags, 'bgm-json') ?? fileData.bgm_segments
      const sfxSegments = flagJson(flags, 'sfx-json') ?? fileData.sfx_segments
      const clipOverrides = flagJson(flags, 'clips-json') ?? fileData.clip_overrides
      const clipSequence = flagJson(flags, 'sequence-json') ?? fileData.clip_sequence
      const subtitles = flagJson(flags, 'subtitles-json') ?? fileData.subtitles
      const preset = flagStr(flags, 'subtitle-preset') ?? fileData.subtitle_preset
      const burnFlag = flagStr(flags, 'burn-subtitles')
      const duckFlag = flagStr(flags, 'ducking')
      const loudnormFlag = flagStr(flags, 'loudnorm')
      const sharpenFlag = flagStr(flags, 'sharpen')

      if (preset) tl.subtitlePreset = preset
      if (burnFlag !== undefined) tl.burnSubtitles = burnFlag !== 'false'
      else if (typeof fileData.burn_subtitles === 'boolean') tl.burnSubtitles = fileData.burn_subtitles
      if (duckFlag !== undefined) tl.ducking = { ...(tl.ducking || {}), enabled: duckFlag !== 'false' }
      else if (typeof fileData.enable_ducking === 'boolean') tl.ducking = { ...(tl.ducking || {}), enabled: fileData.enable_ducking }
      if (loudnormFlag !== undefined) tl.loudnorm = loudnormFlag !== 'false'
      else if (typeof fileData.loudnorm === 'boolean') tl.loudnorm = fileData.loudnorm
      if (sharpenFlag !== undefined) tl.sharpen = Number(sharpenFlag)
      else if (typeof fileData.sharpen === 'number') tl.sharpen = fileData.sharpen

      const patchClip = (base: any, ov: any, idx?: number) => ({
        ...base,
        ...(typeof idx === 'number' ? { id: `clip-sb-${base.storyboardId}-${idx}` } : {}),
        ...(typeof ov.in_sec === 'number' ? { inSec: ov.in_sec } : {}),
        ...(typeof ov.out_sec === 'number' ? { outSec: ov.out_sec } : {}),
        ...(typeof ov.speed === 'number' ? { speed: ov.speed } : {}),
        ...(typeof ov.volume === 'number' ? { volume: ov.volume } : {}),
        ...(typeof ov.reverse === 'boolean' ? { reverse: ov.reverse } : {}),
        ...(typeof ov.mirror === 'boolean' ? { mirror: ov.mirror } : {}),
        ...(typeof ov.freeze_tail_sec === 'number' ? { freezeTailSec: ov.freeze_tail_sec } : {}),
        ...(Array.isArray(ov.keyframes) ? {
          keyframes: ov.keyframes.map((k: any) => ({
            offset: Number(k.offset),
            scale: Number(k.scale),
            x: Number(k.x ?? 0),
            y: Number(k.y ?? 0),
            opacity: Number(k.opacity ?? 1),
          })),
        } : {}),
        ...(typeof ov.brightness === 'number' ? { brightness: ov.brightness } : {}),
        ...(typeof ov.contrast === 'number' ? { contrast: ov.contrast } : {}),
        ...(typeof ov.saturation === 'number' ? { saturation: ov.saturation } : {}),
        ...(typeof ov.temperature === 'number' ? { temperature: ov.temperature } : {}),
        ...(typeof ov.deflicker === 'boolean' ? { deflicker: ov.deflicker } : {}),
        ...(typeof ov.audio_lead_in_sec === 'number' ? { audioLeadInSec: ov.audio_lead_in_sec } : {}),
        ...(typeof ov.audio_tail_out_sec === 'number' ? { audioTailOutSec: ov.audio_tail_out_sec } : {}),
        ...(ov.transition_in ? { transitionIn: ov.transition_in, transitionSec: ov.transition_in === 'cut' ? 0 : (ov.transition_sec ?? 0.28) } : {}),
        ...(ov.video_effect ? { videoEffect: ov.video_effect } : {}),
        ...(typeof ov.effect_intensity === 'number' ? { effectIntensity: ov.effect_intensity } : {}),
        ...(ov.qa_note ? { qaNote: ov.qa_note } : {}),
      })

      if (Array.isArray(clipSequence) && clipSequence.length) {
        const bySb = new Map<number, any>()
        const byShot = new Map<number, any>()
        for (const c of tl.videoClips || []) {
          if (!bySb.has(Number(c.storyboardId))) bySb.set(Number(c.storyboardId), c)
          if (!byShot.has(Number(c.storyboardNumber))) byShot.set(Number(c.storyboardNumber), c)
        }
        tl.videoClips = clipSequence
          .map((item: any, idx: number) => {
            const base = (item.storyboard_id != null ? bySb.get(Number(item.storyboard_id)) : undefined)
              || (item.shot_number != null ? byShot.get(Number(item.shot_number)) : undefined)
            return base ? patchClip(base, item, idx) : null
          })
          .filter(Boolean)
      } else if (Array.isArray(clipOverrides) && clipOverrides.length) {
        tl.videoClips = (tl.videoClips || []).map((c: any) => {
          const ov = clipOverrides.find((o: any) =>
            (o.clip_id && o.clip_id === c.id)
            || (o.storyboard_id != null && Number(o.storyboard_id) === Number(c.storyboardId))
            || (o.shot_number != null && Number(o.shot_number) === Number(c.storyboardNumber)),
          )
          return ov ? patchClip(c, ov) : c
        })
      }

      if (Array.isArray(bgmSegments)) {
        const byId = new Map(bgmTracks.map((b: any) => [Number(b.id), b]))
        tl.bgmClips = bgmSegments.map((seg: any, idx: number) => {
          const tr = byId.get(Number(seg.bgm_id))
          if (!tr) throw new Error(`未找到 bgm_id=${seg.bgm_id}`)
          return {
            id: `bgm-${idx + 1}`,
            bgmId: tr.id,
            title: tr.title,
            mood: tr.mood,
            audioUrl: tr.audioUrl ?? tr.audio_url,
            timelineStartSec: seg.start_sec,
            timelineEndSec: seg.end_sec,
            sourceOffsetSec: seg.source_offset_sec ?? 0,
            volume: seg.volume ?? 0.30,
            fadeInSec: seg.fade_in_sec ?? 1.2,
            fadeOutSec: seg.fade_out_sec ?? 1.6,
          }
        })
      }
      if (Array.isArray(sfxSegments)) {
        const byId = new Map(sfxTracks.map((s: any) => [Number(s.id), s]))
        tl.sfxClips = sfxSegments.map((seg: any, idx: number) => {
          const tr = byId.get(Number(seg.sfx_id))
          if (!tr) throw new Error(`未找到 sfx_id=${seg.sfx_id}`)
          const dur = Math.max(0.35, Number(tr.durationSec ?? tr.duration_sec) || 2.0)
          return {
            id: `sfx-${idx + 1}`,
            sfxId: tr.id,
            title: tr.title,
            category: tr.category,
            audioUrl: tr.audioUrl ?? tr.audio_url,
            timelineStartSec: seg.start_sec,
            timelineEndSec: seg.end_sec ?? (seg.start_sec + dur),
            sourceOffsetSec: seg.source_offset_sec ?? 0,
            volume: seg.volume ?? 0.38,
            fadeInSec: seg.fade_in_sec ?? 0.04,
            fadeOutSec: seg.fade_out_sec ?? 0.22,
          }
        })
      }
      if (Array.isArray(subtitles)) {
        tl.subtitles = subtitles.map((sub: any, idx: number) => ({
          id: sub.id || `sub-cli-${idx + 1}`,
          storyboardId: sub.storyboard_id,
          speaker: sub.speaker,
          track: sub.track || 'dialogue',
          text: sub.text,
          startSec: sub.start_sec,
          endSec: sub.end_sec,
          detached: sub.detached ?? true,
        }))
      }
      output = await client.request('PUT', `/timeline/episodes/${epId}`, { timeline: tl })
    } else if (sub === 'switch-take') {
      const sbId = flagNum(flags, 'storyboard')
      const taskId = flagNum(flags, 'task')
      if (!sbId || !taskId) throw new Error('请指定 --storyboard <sbId> --task <taskId>')
      const task = await client.request<any>('GET', `/tasks/${taskId}`)
      const localPath = task?.local_path || task?.localPath
      if (!localPath) throw new Error(`任务 #${taskId} 无有效本地视频路径`)
      output = await client.request('PUT', `/storyboards/${sbId}`, { video_url: localPath })
    } else if (sub === 'patch-clip') {
      output = await handleEditPatchClip(client, epId, flags)
    } else if (sub === 'render') {
      output = await handleEditRender(client, epId, flagBool(flags, 'wait'))
    } else {
      throw new Error(`未知 edit 子命令: ${sub}（支持 get | analyze | apply | switch-take | patch-clip | render）`)
    }
  } else if (cmd === 'asset') {
    const targetType = (flagStr(flags, 'type') || 'character') as 'character' | 'scene' | 'prop' | 'styling'
    const action = (sub || 'list').replace(/-/g, '_') as any
    output = await pdsManageAsset({
      targetType,
      action,
      id: flagNum(flags, 'id') || (Number(arg3) || undefined),
      characterId: flagNum(flags, 'character'),
      stylingId: flagNum(flags, 'styling'),
      dramaId: flagNum(flags, 'drama'),
      episodeId: flagNum(flags, 'episode'),
      fields: flagJson(flags, 'data'),
    })
  } else if (cmd === 'project') {
    const action = (sub || '').replace(/-/g, '_') as any
    output = await pdsManageProject({
      action,
      dramaId: flagNum(flags, 'drama') || (action.includes('drama') ? Number(arg3) || undefined : undefined),
      episodeId: flagNum(flags, 'episode') || (action.includes('episode') || action.includes('snapshot') || action.includes('export') ? Number(arg3) || undefined : undefined),
      snapshotId: flagNum(flags, 'snapshot'),
      note: flagStr(flags, 'note'),
      format: (flagStr(flags, 'format') as 'srt' | 'ass' | undefined),
      outPath: flagStr(flags, 'out'),
      fields: flagJson(flags, 'data'),
    })
  } else if (cmd === 'studio') {
    const action = (sub || '').replace(/-/g, '_') as any
    const rawId = flagStr(flags, 'id') || arg3
    const parsedId = rawId && /^\d+$/.test(rawId) ? Number(rawId) : rawId
    output = await pdsManageStudio({
      action,
      id: parsedId,
      agentType: flagStr(flags, 'agent-type'),
      lang: flagStr(flags, 'lang'),
      fields: flagJson(flags, 'data'),
    })
  } else if (cmd === 'skills') {
    if (sub === 'list') {
      const q = new URLSearchParams()
      const lang = flagStr(flags, 'lang')
      const scope = flagStr(flags, 'scope')
      if (lang) q.set('lang', lang)
      if (flagBool(flags, 'only-enabled')) q.set('only_enabled', '1')
      if (scope) q.set('scope', scope)
      output = await client.request('GET', `/skills${q.size ? `?${q.toString()}` : ''}`)
    } else if (sub === 'enable' || sub === 'disable') {
      const id = arg3 || flagStr(flags, 'id')
      if (!id) throw new Error(`请指定要${sub === 'enable' ? '开启' : '关闭'}的 Skill ID，例如 library/micro-expression-video-generator`)
      output = await client.request('POST', '/skills/toggle', { id, enabled: sub === 'enable' })
    } else if (sub === 'import') {
      const filePath = flagStr(flags, 'file') || arg3
      if (!filePath) throw new Error('请通过 --file <absZipPath> 指定 .zip 技能包路径')
      output = await client.request('POST', '/skills/import-zip', {
        file_path: path.resolve(filePath),
        enabled: !flagBool(flags, 'disable'),
        overwrite: !flagBool(flags, 'no-overwrite'),
      }, 120_000)
    } else if (sub === 'read') {
      const id = arg3 || flagStr(flags, 'id')
      if (!id) throw new Error('请指定要读取的 Skill ID，例如 library/micro-expression-video-generator')
      const refPath = flagStr(flags, 'ref')
      if (refPath) {
        output = await client.request(
          'GET',
          `/skills/reference?id=${encodeURIComponent(id)}&path=${encodeURIComponent(refPath)}`,
        )
      } else {
        const lang = flagStr(flags, 'lang')
        const q = lang ? `?lang=${encodeURIComponent(lang)}` : ''
        const [detail, all] = await Promise.all([
          client.request<any>('GET', `/skills/${id}${q}`),
          client.request<any[]>('GET', `/skills${q}`),
        ])
        const meta = Array.isArray(all) ? all.find((s: any) => s.id === id) : null
        output = {
          ...detail,
          name: meta?.name,
          description: meta?.description,
          trigger_words: meta?.trigger_words || [],
          reference_files: meta?.reference_files || [],
        }
      }
    } else if (sub === 'external-status') {
      const qs = new URLSearchParams()
      if (flagBool(flags, 'remote')) qs.set('check_remote', '1')
      if (flagBool(flags, 'refresh')) qs.set('refresh', '1')
      const repo = flagStr(flags, 'repo')
      if (repo) qs.set('repo', repo)
      const q = qs.toString()
      output = await client.request('GET', `/skills/external/status${q ? `?${q}` : ''}`)
    } else if (sub === 'install-external') {
      const source = flagStr(flags, 'source')
      const agentsRaw = flagStr(flags, 'agents')
      const skillsRaw = flagStr(flags, 'skills')
      const repo = flagStr(flags, 'repo')
      const body: Record<string, any> = {}
      if (source) body.source = source
      if (agentsRaw) body.agents = agentsRaw.split(',').map(s => s.trim()).filter(Boolean)
      if (skillsRaw) body.skills = skillsRaw.split(',').map(s => s.trim()).filter(Boolean)
      if (flagBool(flags, 'force')) body.force = true
      if (repo) body.repo = repo
      output = await client.request('POST', '/skills/external/install', body, 120_000)
    } else {
      throw new Error(`未知 skills 子命令: ${sub}（支持 list | enable | disable | import | read | external-status | install-external）`)
    }
  } else if (cmd === 'audio') {
    output = await handleAudioCommand(client, sub, arg3, flags)
  } else if (cmd === 'translate' || cmd === 'video-translate') {
    output = await handleTranslateCommand(client, sub, arg3, flags)
  } else if (cmd === 'cast-assets' || cmd === 'cast') {
    output = await handleCastAssetsCommand(client, sub, arg3, flags)
  } else if (cmd === 'remake') {
    output = await handleRemakeCommand(client, sub, arg3, flags)
  } else if (cmd === 'pipeline' && sub === 'run') {
    const epId = flagNum(flags, 'episode') || Number(arg3)
    output = await handlePipelineRun(client, epId, flags)
  } else {
    throw new Error(`未知命令: ${positionals.join(' ')}（运行 ./pds help 查看说明）`)
  }

  if (asJson) {
    console.log(JSON.stringify({ ok: true, data: output }, null, 2))
  } else {
    console.log(JSON.stringify(output, null, 2))
  }
}

main().catch((err: any) => {
  const asJson = process.argv.includes('--json')
  const errText = err?.message || String(err)
  const isCopyright = err?.errorCode === COPYRIGHT_ERROR_CODE || isCliCopyrightError(errText)
  const payload: Record<string, any> = {
    ok: false,
    error: errText,
    error_code: isCopyright ? COPYRIGHT_ERROR_CODE : (err?.errorCode || err?.code),
    ...(isCopyright || err?.requiresUserDecision ? {
      requires_user_decision: true,
      action_required: err?.actionRequired || COPYRIGHT_USER_DECISION_HINT,
    } : {}),
    ...(err?.projectId !== undefined ? { project_id: err.projectId } : {}),
    ...(err?.episodeId !== undefined ? { episode_id: err.episodeId } : {}),
    ...(err?.activationUrl ? { activation_url: err.activationUrl } : {}),
  }
  if (asJson) {
    console.error(JSON.stringify(payload, null, 2))
  } else {
    console.error(`❌ ${payload.error}`)
    if (payload.action_required) {
      console.error(`⚠️ ${payload.action_required}`)
    }
  }
  process.exit(1)
})
