#!/usr/bin/env tsx
/**
 * 拓途短剧工作台 CLI（pds）
 * 面向 Agent 与终端用户的全流程接管入口，直连本地后端 /api/v1/*（保持与 Web UI 队列及状态 100% 同步）。
 */
import 'dotenv/config'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PROJECT_ROOT = path.resolve(__dirname, '../../..')
const DEFAULT_BASE_URL = (process.env.PDS_BASE_URL || `http://localhost:${process.env.PORT || 5679}`).replace(/\/+$/, '')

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

async function waitForTaskIds(client: StudioClient, taskIds: number[], timeoutMs = 420_000) {
  const pending = new Set(taskIds.filter(id => Number.isInteger(id) && id > 0))
  const completed: any[] = []
  const failed: any[] = []
  const deadline = Date.now() + timeoutMs

  while (pending.size > 0 && Date.now() < deadline) {
    for (const id of [...pending]) {
      const task = await client.request<any>('GET', `/tasks/${id}`)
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
  const byType: Record<string, any[]> = { text: [], image: [], video: [], tts: [], music: [] }
  for (const c of configs) {
    if (byType[c.service_type]) byType[c.service_type].push(c)
  }

  const probes: Record<string, any> = {}
  for (const stype of ['text', 'image', 'video', 'tts', 'music']) {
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

  return {
    status: health?.status || 'ok',
    base_url: client.baseUrl,
    bgm_library_count: bgmTracks.length,
    legacy_builtin_bgm_count: bgmTracks.filter((b: any) => b.source === 'builtin').length,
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
    throw new Error('请指定 --type <text|image|video|tts|music> 与 --model <modelId>')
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
    if (res?.task_id || res?.id) submittedTaskIds.push(Number(res.task_id || res.id))
  }

  for (const sc of scenes) {
    if (onlyMissing && sc.image_url) continue
    const attempts = countImageAttempts('scene_id', sc.id)
    if (!force && attempts >= retryMax) {
      circuitBroken.push({ kind: 'scene', id: sc.id, location: sc.location, attempts, retry_max: retryMax })
      continue
    }
    const res = await client.request<any>('POST', `/scenes/${sc.id}/generate-image`, { episode_id: episodeId })
    if (res?.task_id || res?.id) submittedTaskIds.push(Number(res.task_id || res.id))
  }

  for (const pr of props) {
    if (onlyMissing && pr.image_url) continue
    const attempts = countImageAttempts('prop_id', pr.id)
    if (!force && attempts >= retryMax) {
      circuitBroken.push({ kind: 'prop', id: pr.id, name: pr.name, attempts, retry_max: retryMax })
      continue
    }
    const res = await client.request<any>('POST', `/props/${pr.id}/generate-image`, { episode_id: episodeId })
    if (res?.task_id || res?.id) submittedTaskIds.push(Number(res.task_id || res.id))
  }

  const waitResult = wait && submittedTaskIds.length ? await waitForTaskIds(client, submittedTaskIds) : null
  return {
    episode_id: episodeId,
    submitted_task_ids: submittedTaskIds,
    circuit_broken: circuitBroken,
    wait_result: waitResult,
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

  const { drama, episode } = await getEpisodeContext(client, episodeId)
  const [sbs, taskBundle] = await Promise.all([
    client.request<any[]>('GET', `/episodes/${episodeId}/storyboards`),
    client.request<any>('GET', `/episodes/${episodeId}/generation-tasks`),
  ])
  const allTasks: any[] = taskBundle?.tasks || []
  const submittedTaskIds: number[] = []
  const circuitBroken: any[] = []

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
        resolvedPrompt = resolvedPrompt.replace(re, `@图片${refIndexByName[name]}${name}`)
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
  const autoRewrite = !flagBool(flags, 'no-auto-rewrite')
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

  const deadline = Date.now() + 300_000
  while (Date.now() < deadline) {
    await sleep(2500)
    const bundle = await client.request<any>('GET', `/episodes/${episodeId}/generation-tasks`)
    const merge = (bundle?.merges || []).find((m: any) => Number(m.id) === mergeId)
    if (!merge) continue
    if (merge.status === 'completed') {
      const absOut = merge.merged_url
        ? path.join(PROJECT_ROOT, 'data', String(merge.merged_url).replace(/^\/+/, ''))
        : null
      return { merge_id: mergeId, status: 'completed', merged_url: merge.merged_url, abs_path: absOut, duration: merge.duration }
    }
    if (merge.status === 'failed') {
      throw new Error(`精剪成片渲染失败 (#${mergeId}): ${merge.error_msg || 'unknown'}`)
    }
  }
  throw new Error(`精剪成片渲染超时 (#${mergeId})`)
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

  // 4. 分镜拆解（模型感知动态时长 + 多格故事板提示词）
  const sbs0 = await client.request<any[]>('GET', `/episodes/${episodeId}/storyboards`)
  if (!sbs0.length) {
    const { drama } = await getEpisodeContext(client, episodeId)
    await client.streamAgent('storyboard_breaker', {
      drama_id: drama.id,
      episode_id: episodeId,
      message: '请将当前剧集剧本拆解为完整分镜列表（按视频模型能力与镜头信息量动态设定合理时长，并生成多格分镜故事板 image_prompt 与高密度 video_prompt）并保存。',
    })
    stepsLog.push({ step: 'storyboards_decompose', status: 'done' })
  }

  // 4.5 生成缺失的多格分镜故事板并自动 VLM 看图精写高密度 video_prompt + 故事板质检联排图
  const sbGen = await handleShotsGenerateStoryboards(client, episodeId, { wait: true })
  stepsLog.push({ step: 'shots_generate_storyboards', ...sbGen })
  const sbQa = await client.request<any>('POST', `/qa/episodes/${episodeId}/storyboards`, {})
  stepsLog.push({ step: 'qa_storyboards', summary: sbQa.summary, duration_stats: sbQa.duration_stats, contact_sheets: sbQa.contact_sheets })

  // 5. 生成缺失分镜视频（@故事板 + 资产参考图 + 角色音色，受 2 次熔断上限保护）
  const vidGen = await handleShotsGenerate(client, episodeId, 'video', { 'only-missing': true, wait: true, 'retry-max': '2' })
  stepsLog.push({ step: 'shots_generate_videos', ...vidGen })

  // 6. 分镜视频三层质检拼图
  const videoQa = await client.request<any>('POST', `/qa/episodes/${episodeId}/videos`, {})
  stepsLog.push({ step: 'qa_videos', summary: videoQa.summary, contact_sheets: videoQa.contact_sheets })

  // 7. 自动分析时间线并应用可剪辑抢救的 trim
  await client.request('POST', `/timeline/episodes/${episodeId}/analyze`, { enable_cloud_probe: false })
  for (const shot of videoQa.shots || []) {
    if (shot.verdict === 'salvageable_by_trim' && shot.recommended_trim) {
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
  episode list --drama <id> | status <id> | create --drama <id> --title <t> [--script-file <path>]
  script rewrite --episode <id> [--instruction "..."]
  assets extract --episode <id> [--targets characters,scenes,props] [--wait]
  assets generate --episode <id> [--only-missing] [--retry-max 3] [--wait]
  voice list --drama <id> | --episode <id>     查看整剧/单集全部角色的参考音色绑定状态
  voice design --drama <id> | --episode <id> | --character <id> [--only-missing] [--prompt "..."] [--text "..."] [--config <id>]
  voice bind --character <id> --file <path>    将本地 MP3/WAV/M4A 音频文件直接上传并绑定到指定角色
  storyboards list --episode <id> | decompose --episode <id> [--video-model <m>] | prompts --episode <id> [--force] [--shots 1,3] [--wait]
  storyboards rewrite-prompts --episode <id> [--shots 1,3] [--vision-model <m>]
                                               由多模态视觉模型同时读取多格故事板图+资产参考图，重写高密度 video_prompt
  storyboards update <storyboardId> [--image-prompt "..."] [--video-prompt "..."] [--duration 5]
  shots generate-storyboards --episode <id> [--shots 1,3] [--no-auto-rewrite] [--force] [--wait]
                                               生成多格分镜故事板图（默认成图后自动 VLM 看图重写视频提示词）
  shots generate-images --episode <id> [--shots 1,3] [--model <id>] [--wait]
                                               同 generate-storyboards
  shots generate-videos --episode <id> [--shots 1,3] [--model <id>] [--only-missing] [--retry-max 2] [--wait]
  qa assets --episode <id>                     生成资产硬指标报告 + 高清资产总览联排图
  qa storyboards --episode <id> [--shots 1,2]  生成多格故事板质检报告 + 参考图对比联排图
  qa videos --episode <id> [--shots 1,2]       生成视频探针报告 + 分页参考对比联排图（每页5镜）
  bgm list | generate --mood <mood> --prompt "..." [--title "..."] [--duration 35]
  edit analyze --episode <id>                  智能时间线分析
  edit patch-clip --episode <id> --shot <num> [--trim-in 0.2] [--trim-out 4.1] [--speed 1.05]
  edit render --episode <id> [--wait]          渲染精剪成片 MP4
  skills list [--only-enabled] [--scope library|agent]
                                               查看所有技能（含开启/关闭状态、触发词与参考文档数）
  skills enable <id> | disable <id>            开启或关闭指定技能（关闭后 Agent 与 VLM 均不可见/不可用）
  skills import --file <absZipPath> [--disable]
                                               一键导入 .zip 技能包到全局扩展技能库（默认开启）
  skills read <id> [--ref <relPath>]           按需读取指定技能的 SKILL.md 正文或 references/ 参考子文档
  pipeline run --episode <id> [--until assets|final] [--auto]
`)
}

async function main() {
  const { positionals, flags } = parseCliArgs(process.argv.slice(2))
  const asJson = flagBool(flags, 'json')
  const baseUrl = flagStr(flags, 'base-url') || DEFAULT_BASE_URL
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
    } else if (sub === 'design') {
      output = await handleVoiceDesign(client, flags)
    } else if (sub === 'bind') {
      output = await handleVoiceBind(client, flags)
    } else {
      throw new Error(`未知 voice 子命令: ${sub}（支持 list | design | bind）`)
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
        message: '请将当前剧本拆解为完整分镜（按视频模型能力与镜头信息量动态设定合理时长，严禁全员 9 秒，并同步生成多格分镜故事板 image_prompt 与高密度 video_prompt）并保存。',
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
      output = await client.request('GET', '/timeline/bgm')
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
  } else if (cmd === 'edit') {
    const epId = flagNum(flags, 'episode') || Number(arg3)
    if (sub === 'analyze') {
      output = await client.request('POST', `/timeline/episodes/${epId}/analyze`, {
        enable_cloud_probe: flagBool(flags, 'cloud-probe'),
        subtitle_preset: flagStr(flags, 'subtitle-preset'),
      }, 240_000)
    } else if (sub === 'patch-clip') {
      output = await handleEditPatchClip(client, epId, flags)
    } else if (sub === 'render') {
      output = await handleEditRender(client, epId, flagBool(flags, 'wait'))
    } else {
      throw new Error(`未知 edit 子命令: ${sub}`)
    }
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
    } else {
      throw new Error(`未知 skills 子命令: ${sub}（支持 list | enable | disable | import | read）`)
    }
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
  const payload = {
    ok: false,
    error: err?.message || String(err),
    error_code: err?.errorCode || err?.code,
    activation_url: err?.activationUrl,
  }
  if (asJson) {
    console.error(JSON.stringify(payload, null, 2))
  } else {
    console.error(`❌ ${payload.error}`)
  }
  process.exit(1)
})
