import { Hono } from 'hono'
import { eq } from 'drizzle-orm'
import { db, getInsertId, schema } from '../db/index.js'
import { success, notFound, created, badRequest, now } from '../utils/response.js'
import { toSnakeCase } from '../utils/transform.js'
import { joinProviderUrl } from '../services/adapters/url.js'
import { isOfficialProvider, parseConfigTemperature } from '../services/ai.js'
import { extractFiremuxOrigin, getFiremuxPricingSnapshot, isFiremuxBaseUrl, isTokensatuBaseUrl } from '../services/firemux-pricing.js'
import { assertSafeProbeUrl, SsrfBlockedError } from '../utils/ssrf-guard.js'
import { redactUrl, logTaskError, logTaskProgress, logTaskSuccess } from '../utils/task-logger.js'

const app = new Hono()

/** 脱敏 API Key：保留前缀与后 4 位供核对，不向客户端下发明文密钥 */
export function maskApiKey(raw?: string | null): string {
  const s = String(raw || '').trim()
  if (!s) return ''
  if (s.length <= 8) return '****'
  return `${s.slice(0, 3)}****${s.slice(-4)}`
}

/** 归一化 temperature 入参：null=未设置；合法值 0~2；非法抛错 */
function normalizeTemperature(v: any): number | null {
  if (v === null || v === undefined || v === '') return null
  const n = Number(v)
  if (!Number.isFinite(n) || n < 0 || n > 2) throw new Error('invalid temperature')
  return n
}

/** 把 settings JSON 中的 temperature 透出为顶层字段，并对 api_key 执行全链路脱敏 */
function withParsedFields(r: any) {
  const hasApiKey = Boolean(String(r.apiKey || '').trim())
  return {
    ...toSnakeCase(r),
    api_key: '',
    has_api_key: hasApiKey,
    api_key_masked: maskApiKey(r.apiKey),
    is_firemux: isFiremuxBaseUrl(r.baseUrl),
    is_tokensatu: isTokensatuBaseUrl(r.baseUrl),
    model: r.model ? JSON.parse(r.model) : [],
    temperature: parseConfigTemperature(r.settings),
  }
}

function bearerHeaders(apiKey?: string, withJson = false) {
  const headers: Record<string, string> = {}
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`
  if (withJson) headers['Content-Type'] = 'application/json'
  return headers
}

function geminiHeaders(apiKey?: string, withJson = false) {
  const headers: Record<string, string> = {}
  if (apiKey) {
    headers['x-goog-api-key'] = apiKey
  }
  if (withJson) headers['Content-Type'] = 'application/json'
  return headers
}

function anthropicHeaders(apiKey?: string, withJson = false) {
  const headers: Record<string, string> = {
    'anthropic-version': '2023-06-01',
  }
  if (apiKey) headers['x-api-key'] = apiKey
  if (withJson) headers['Content-Type'] = 'application/json'
  return headers
}

function buildProbe(serviceType: string, provider: string, baseUrl: string, model?: string, apiKey?: string, verifyModel = false) {
  const p = provider.toLowerCase()
  const m = model || ''

  if (p === 'gemini') {
    // 探针统一走 generateContent:文本运行时(AI SDK)走的就是它,官方与中转站都支持;
    // interactions 端点很多中转站未配置,探它会误报 500。
    // 用最小合法请求体而非空体——空体在部分中转站会触发上游认证失败的误报
    const modelName = m || 'gemini-3.1-pro-preview'
    const url = new URL(joinProviderUrl(baseUrl, '/v1beta', `/models/${modelName}:generateContent`))
    if (apiKey) url.searchParams.set('key', apiKey)
    return {
      method: 'POST',
      url: url.toString(),
      headers: geminiHeaders(apiKey, true),
      body: { contents: [{ parts: [{ text: 'hi' }] }] },
    }
  }

  if (p === 'anthropic') {
    const modelName = m || 'claude-sonnet-5-5'
    return {
      method: 'POST',
      url: joinProviderUrl(baseUrl, '/v1', '/messages'),
      headers: anthropicHeaders(apiKey, true),
      body: {
        model: modelName,
        max_tokens: 16,
        messages: [{ role: 'user', content: 'hi' }],
      },
    }
  }

  if (p === 'openai') {
    if (verifyModel && m) {
      if (serviceType === 'video') {
        return {
          method: 'POST',
          url: joinProviderUrl(baseUrl, '/v1', '/videos'),
          headers: bearerHeaders(apiKey, true),
          body: { model: m },
        }
      }
      if (serviceType === 'image') {
        return {
          method: 'POST',
          url: joinProviderUrl(baseUrl, '/v1', '/images/generations'),
          headers: bearerHeaders(apiKey, true),
          body: { model: m },
        }
      }
      if (serviceType === 'audio' || serviceType === 'tts') {
        if (/^dramadub(?:[-_:/].+)?$/i.test(m)) {
          return {
            method: 'GET',
            url: joinProviderUrl(baseUrl, '/v1', '/models'),
            headers: bearerHeaders(apiKey),
            body: undefined,
          }
        }
        return {
          method: 'POST',
          url: joinProviderUrl(baseUrl, '/v1', '/audio/speech'),
          headers: bearerHeaders(apiKey, true),
          body: { model: m, input: '' },
        }
      }
      if (serviceType === 'text') {
        return {
          method: 'POST',
          url: joinProviderUrl(baseUrl, '/v1', '/chat/completions'),
          headers: bearerHeaders(apiKey, true),
          body: { model: m },
        }
      }
    }
    return {
      method: 'GET',
      url: joinProviderUrl(baseUrl, '/v1', '/models'),
      headers: bearerHeaders(apiKey),
      body: undefined,
    }
  }

  if (p === 'volcengine') {
    const isVideoTaskApi = serviceType === 'video'
    const isAudioGenApi = serviceType === 'audio' || serviceType === 'tts' || serviceType === 'music'
    const path = isVideoTaskApi
      ? '/contents/generations/tasks'
      : isAudioGenApi
        ? '/contents/generations'
        : serviceType === 'text'
          ? '/chat/completions'
          : '/images/generations'
    const defaultModel = isAudioGenApi
      ? 'doubao-seed-audio-1-5-261128'
      : ''
    const probeModel = m || defaultModel
    return {
      method: 'POST',
      url: joinProviderUrl(baseUrl, '/api/v3', path),
      headers: bearerHeaders(apiKey, true),
      body: (isVideoTaskApi || isAudioGenApi) && probeModel ? { model: probeModel, content: [] } : {},
    }
  }

  if (p === 'mimo') {
    return {
      method: 'GET',
      url: joinProviderUrl(baseUrl, '/v1', '/models'),
      headers: bearerHeaders(apiKey),
      body: undefined,
    }
  }

  if (p === 'suno') {
    return {
      method: 'GET',
      url: joinProviderUrl(baseUrl, '/v1', '/models'),
      headers: bearerHeaders(apiKey),
      body: undefined,
    }
  }

  if (p === 'minimax') {
    const url = serviceType === 'tts'
      ? joinProviderUrl(baseUrl, '/v1', '/t2a_v2')
      : serviceType === 'music'
        ? joinProviderUrl(baseUrl, '/v1', '/music_generation')
        : joinProviderUrl(baseUrl, '/v2', '/video_generation')
    return {
      method: 'POST',
      url,
      headers: bearerHeaders(apiKey, true),
      body: {},
    }
  }

  if (p === 'aliyun') {
    // Wan 3.0 仅支持异步提交；空请求体不会创建计费任务，仅用于验证地域端点与鉴权是否可达。
    return {
      method: 'POST',
      url: joinProviderUrl(baseUrl, '/api/v1', '/services/aigc/video-generation/video-synthesis'),
      headers: {
        ...bearerHeaders(apiKey, true),
        'X-DashScope-Async': 'enable',
      },
      body: {},
    }
  }

  return {
    method: 'GET',
    url: joinProviderUrl(baseUrl, '', m ? `/${m}` : '/'),
    headers: bearerHeaders(apiKey),
    body: undefined,
  }
}

export type DiscoveredModelType = 'text' | 'image' | 'video' | 'audio' | 'tts' | 'music'

const CHANNEL_UNAVAILABLE_RE = /No available channel|model_not_found|InvalidEndpointOrModel\.NotFound|does not exist/i
const UPSTREAM_UNAVAILABLE_RE = /Arrearage|overdue-payment|not activated|InvalidApiKey|insufficient balance|余额不足/i

/** 根据网关元数据（New API /api/pricing）与模型名启发式推断服务类型 */
export function inferDiscoveredModelType(
  modelId: string,
  meta?: {
    tags?: string
    supported_endpoint_types?: string[]
    billing_usage_schema?: Record<string, any> | null
  } | null,
): DiscoveredModelType {
  const eps = Array.isArray(meta?.supported_endpoint_types) ? meta!.supported_endpoint_types : []
  const schemaKeys = meta?.billing_usage_schema && typeof meta.billing_usage_schema === 'object'
    ? Object.keys(meta.billing_usage_schema)
    : []
  const tags = String(meta?.tags || '')

  if (
    /^dramadub(?:[-_:/].+)?$/i.test(modelId)
    || schemaKeys.includes('seg_count')
    || (/配音|译制/i.test(tags) && !/文生视频|图生视频|视频生成/i.test(tags))
  ) {
    return 'audio'
  }

  if (
    eps.includes('image-generation')
    || schemaKeys.some(k => k === 'image_count' || k === 'images_above_1_5k' || k === 'images_up_to_1_5k')
  ) {
    return 'image'
  }
  if (
    /视频|video/i.test(tags)
    || schemaKeys.includes('video_input')
    || (schemaKeys.includes('resolution') && schemaKeys.includes('seconds'))
  ) {
    return 'video'
  }
  if (/音频|\baudio\b/i.test(tags) && !/video|视频|推理|多模态|对话/i.test(tags)) return 'audio'
  if (/音乐|music/i.test(tags)) return 'music'
  if (/语音合成|\btts\b/i.test(tags)) return 'tts'

  if (/seedance|veo|kling|jimeng|sora|vidu|runway|luma|hailuo|minimax-?h3|pika|(?:^|[-_/])wan\d*.*video|happywan|cogvideo|hunyuan-video/i.test(modelId)) {
    return 'video'
  }
  if (/seedream|image|dall-e|flux|midjourney|\bmj\b|ideogram|recraft|stable-diffusion|sdxl|kolors|banana/i.test(modelId)) {
    return 'image'
  }
  if (/seed-audio/i.test(modelId)) return 'audio'
  if (/music|suno|udio|incho/i.test(modelId)) return 'music'
  if (/\btts\b|voicedesign|speech-/i.test(modelId)) return 'tts'
  return 'text'
}

export function evaluateOpenAIModelProbe(
  status: number,
  bodyText: string,
  deep = false,
): { available: boolean; code?: string; reason?: string } {
  if (status === 503 || status === 404 || CHANNEL_UNAVAILABLE_RE.test(bodyText)) {
    return { available: false, code: 'ChannelUnavailable', reason: extractProbeReason(bodyText, `HTTP ${status}`) }
  }
  if (status === 401 || status === 403 || status === 429 || UPSTREAM_UNAVAILABLE_RE.test(bodyText)) {
    return { available: false, code: 'UpstreamUnavailable', reason: extractProbeReason(bodyText, `HTTP ${status}`) }
  }
  if (deep) {
    return status === 200
      ? { available: true }
      : { available: false, code: 'ProbeFailed', reason: extractProbeReason(bodyText, `HTTP ${status}`) }
  }
  if (status === 200 || status === 204 || status === 400) {
    return { available: true }
  }
  // New API 音频插件（如 doubao-seed-audio@1.0.0）已命中有效渠道并在 convertRequest 校验空 input 时返回 500 convert_request_failed（零计费）
  if (status === 500 && /convert_request_failed|input is required/i.test(bodyText)) {
    return { available: true }
  }
  return { available: false, code: 'ProbeFailed', reason: extractProbeReason(bodyText, `HTTP ${status}`) }
}

function extractProbeReason(bodyText: string, fallback: string): string {
  try {
    const parsed = JSON.parse(bodyText)
    const msg = parsed?.error?.message || parsed?.message
    if (typeof msg === 'string' && msg.trim()) return msg.trim().slice(0, 180)
  } catch { /* non-JSON */ }
  return (bodyText || fallback).trim().slice(0, 180)
}

async function runWithConcurrency<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let nextIdx = 0
  const workers = Array.from({ length: Math.min(limit, Math.max(1, items.length)) }, async () => {
    while (nextIdx < items.length) {
      const idx = nextIdx++
      results[idx] = await fn(items[idx])
    }
  })
  await Promise.all(workers)
  return results
}

// GET /ai-configs?service_type=text
app.get('/', async (c) => {
  const serviceType = c.req.query('service_type')
  let rows = await db.select().from(schema.aiServiceConfigs)
  if (serviceType) rows = rows.filter(r => r.serviceType === serviceType)

  const parsed = rows.map(withParsedFields)
  return success(c, parsed)
})

// POST /ai-configs
app.post('/', async (c) => {
  const body = await c.req.json()
  const ts = now()

  // 验证必填字段
  if (!body.service_type || !body.provider) {
    return badRequest(c, '需要 service_type 与 provider')
  }
  if (!isOfficialProvider(body.service_type, body.provider)) {
    return badRequest(c, '不支持的 service_type/provider')
  }

  let temperature: number | null = null
  if ('temperature' in body) {
    try {
      temperature = normalizeTemperature(body.temperature)
    } catch {
      return badRequest(c, 'temperature 须为 0 到 2 之间的数字')
    }
  }

  let resolvedApiKey = String(body.api_key || '').trim()
  if (!resolvedApiKey && body.reuse_key_from_config_id) {
    const [donor] = await db.select().from(schema.aiServiceConfigs)
      .where(eq(schema.aiServiceConfigs.id, Number(body.reuse_key_from_config_id)))
    const donorOrigin = extractFiremuxOrigin(donor?.baseUrl)
    if (donor?.apiKey && donorOrigin && donorOrigin === extractFiremuxOrigin(body.base_url)) {
      resolvedApiKey = donor.apiKey
    }
  }

  const res = await db.insert(schema.aiServiceConfigs).values({
    serviceType: body.service_type,
    provider: body.provider,
    name: body.name || `${body.provider}-${body.service_type}`,
    baseUrl: String(body.base_url || '').trim(),
    apiKey: resolvedApiKey,
    model: JSON.stringify(body.model || []),
    priority: body.priority || 0,
    isActive: true,
    settings: temperature !== null ? JSON.stringify({ temperature }) : null,
    createdAt: ts,
    updatedAt: ts,
  })

  const [row] = await db.select().from(schema.aiServiceConfigs)
    .where(eq(schema.aiServiceConfigs.id, getInsertId(res)))

  return created(c, withParsedFields(row))
})

// POST /ai-configs/test
app.post('/test', async (c) => {
  const body = await c.req.json()
  if (!body.service_type || !body.provider || !body.base_url) {
    return badRequest(c, '需要 service_type、provider 与 base_url')
  }
  if (!isOfficialProvider(body.service_type, body.provider)) {
    return badRequest(c, '不支持的 service_type/provider')
  }

  // 编辑态未重填明文 api_key 时，允许按配置 id 读取库内密钥探测
  let effectiveApiKey = typeof body.api_key === 'string' ? body.api_key.trim() : ''
  if (!effectiveApiKey && body.id) {
    const [saved] = await db.select().from(schema.aiServiceConfigs).where(eq(schema.aiServiceConfigs.id, Number(body.id)))
    if (saved) effectiveApiKey = saved.apiKey || ''
  }

  const model = Array.isArray(body.model) ? body.model[0] : body.model
  const verifyModel = body.verify_model === true
  const probe = buildProbe(body.service_type, body.provider, body.base_url, model, effectiveApiKey, verifyModel)
  const probeUrl = redactUrl(probe.url)

  try {
    await assertSafeProbeUrl(probe.url)
  } catch (err) {
    if (err instanceof SsrfBlockedError) return badRequest(c, err.message)
    throw err
  }

  logTaskProgress('AIConfig', 'probe-start', {
    serviceType: body.service_type,
    provider: body.provider,
    method: probe.method,
    url: probeUrl,
  })

  try {
    const resp = await fetch(probe.url, {
      method: probe.method,
      headers: probe.headers,
      body: probe.body ? JSON.stringify(probe.body) : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    })
    const text = await resp.text()
    const isModelNotOpen = resp.status === 404 && /ModelNotOpen/i.test(text)

    if (verifyModel && body.provider.toLowerCase() === 'openai' && model) {
      const evalRes = evaluateOpenAIModelProbe(resp.status, text, false)
      const payload = {
        ok: evalRes.available,
        reachable: evalRes.available,
        code: evalRes.code,
        status: resp.status,
        status_text: resp.statusText,
        method: probe.method,
        url: probeUrl,
        message: evalRes.available
          ? `模型 ${model} 渠道可用`
          : `模型 ${model} 当前不可用（${evalRes.reason || `HTTP ${resp.status}`}），请运行 ./pds models --type ${body.service_type} --verify 查询当前可用模型并切换`,
        response_preview: text.slice(0, 240),
      }
      if (evalRes.available) {
        logTaskSuccess('AIConfig', 'probe-done', { provider: body.provider, model, status: resp.status, url: probeUrl })
      } else {
        logTaskError('AIConfig', 'probe-unexpected', { provider: body.provider, model, status: resp.status, url: probeUrl })
      }
      return success(c, payload)
    }

    const isVolcZeroCostProbeOk =
      body.provider.toLowerCase() === 'volcengine'
      && resp.status === 400
      && /content is required|content field cannot be empty/i.test(text)
    const reachable = isModelNotOpen || isVolcZeroCostProbeOk || [200, 204, 400, 401, 403].includes(resp.status)
    const payload = {
      ok: resp.ok || isVolcZeroCostProbeOk,
      reachable,
      code: isModelNotOpen ? 'ModelNotOpen' : undefined,
      status: resp.status,
      status_text: resp.statusText,
      method: probe.method,
      url: probeUrl,
      message: isModelNotOpen
        ? '鉴权与端点正常，但当前火山方舟账号尚未开通该模型，请前往火山方舟控制台「开通管理」(https://console.volcengine.com/ark/region:ark+cn-beijing/openManagement) 启用该模型'
        : isVolcZeroCostProbeOk
          ? '端点可访问，鉴权与火山方舟模型开通状态正常'
          : reachable
            ? (resp.ok ? '端点可访问，认证与路径基本正常' : '端点已响应，请根据状态码判断认证或路径是否正确')
            : '端点未按预期响应，请检查 Base URL 和代理前缀',
      response_preview: text.slice(0, 240),
    }
    if (reachable) {
      logTaskSuccess('AIConfig', 'probe-done', {
        provider: body.provider,
        status: resp.status,
        url: probeUrl,
      })
    } else {
      logTaskError('AIConfig', 'probe-unexpected', {
        provider: body.provider,
        status: resp.status,
        url: probeUrl,
      })
    }
    return success(c, payload)
  } catch (error: any) {
    logTaskError('AIConfig', 'probe-failed', {
      provider: body.provider,
      url: probeUrl,
      error: error.message,
    })
    return success(c, {
      ok: false,
      reachable: false,
      method: probe.method,
      url: probeUrl,
      message: error.message || '请求失败',
      response_preview: '',
    })
  }
})

// POST /ai-configs/models — 实时查询网关当前可用模型（不暴露明文 API Key，支持零计费渠道探测）
app.post('/models', async (c) => {
  const body = await c.req.json().catch(() => ({}))
  const requestedType = typeof body.service_type === 'string' && body.service_type.trim()
    ? body.service_type.trim().toLowerCase()
    : undefined
  const verify = body.verify === true || body.deep === true
  const deep = body.deep === true

  const allRows = await db.select().from(schema.aiServiceConfigs)
  const activeSorted = allRows
    .filter(r => r.isActive)
    .sort((a, b) => (b.priority || 0) - (a.priority || 0))

  const configuredByType: Record<string, any> = {}
  for (const stype of ['text', 'image', 'video', 'audio', 'tts', 'music']) {
    const top = activeSorted.find(r => r.serviceType === stype)
    if (!top) continue
    const models: string[] = top.model ? JSON.parse(top.model) : []
    configuredByType[stype] = {
      config_id: top.id,
      name: top.name,
      provider: top.provider,
      base_url: top.baseUrl,
      is_tokensatu: isTokensatuBaseUrl(top.baseUrl),
      default_model: models[0] || null,
      models,
    }
  }

  let target = body.config_id
    ? allRows.find(r => r.id === Number(body.config_id))
    : undefined
  if (!target && requestedType) {
    target = activeSorted.find(r => r.serviceType === requestedType)
  }
  if (!target) {
    target = activeSorted.find(r => isTokensatuBaseUrl(r.baseUrl))
      || activeSorted.find(r => (r.provider || '').toLowerCase() === 'openai')
      || activeSorted[0]
  }
  if (!target) return badRequest(c, '尚未配置任何启用的 AI 服务')

  const targetModels: string[] = target.model ? JSON.parse(target.model) : []
  const provider = (target.provider || '').toLowerCase()
  const baseUrl = String(target.baseUrl || '').trim()

  if (provider !== 'openai' || !baseUrl) {
    return success(c, {
      gateway: {
        config_id: target.id,
        name: target.name,
        provider: target.provider,
        base_url: baseUrl,
        is_tokensatu: isTokensatuBaseUrl(baseUrl),
        live_discovery_supported: false,
      },
      configured_by_type: configuredByType,
      total_remote_models: targetModels.length,
      models: targetModels.map((id, idx) => ({
        id,
        inferred_type: (target!.serviceType || 'text') as DiscoveredModelType,
        configured: true,
        is_default: idx === 0,
        available: null,
        reason: null,
        tags: '',
        description: '',
      })),
    })
  }

  const modelsUrl = joinProviderUrl(baseUrl, '/v1', '/models')
  try {
    await assertSafeProbeUrl(modelsUrl)
  } catch (err) {
    if (err instanceof SsrfBlockedError) return badRequest(c, err.message)
    throw err
  }

  const modelsResp = await fetch(modelsUrl, {
    method: 'GET',
    headers: bearerHeaders(target.apiKey),
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  })
  if (!modelsResp.ok) {
    const errText = await modelsResp.text()
    return badRequest(c, `拉取网关模型列表失败 (HTTP ${modelsResp.status}): ${extractProbeReason(errText, modelsResp.statusText)}`)
  }
  const modelsJson = await modelsResp.json() as any
  const remoteList: any[] = Array.isArray(modelsJson?.data) ? modelsJson.data : []

  // 可选拉取 New API /api/pricing 元数据（标签、端点类型、计费 schema），提高未知新模型的类型分类准确度
  const pricingMeta = new Map<string, any>()
  try {
    const origin = new URL(baseUrl).origin
    const pricingUrl = `${origin}/api/pricing`
    await assertSafeProbeUrl(pricingUrl)
    const pResp = await fetch(pricingUrl, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(5_000) })
    if (pResp.ok) {
      const pJson = await pResp.json() as any
      for (const item of Array.isArray(pJson?.data) ? pJson.data : []) {
        if (item?.model_name) pricingMeta.set(String(item.model_name), item)
      }
    }
  } catch { /* 非 New API 网关或超时时静默跳过 */ }

  // 汇总同 baseUrl 下所有启用配置已收纳的模型，标记 configured / is_default
  const sameOriginConfigs = activeSorted.filter(r => {
    try { return new URL(r.baseUrl).origin === new URL(baseUrl).origin } catch { return r.id === target!.id }
  })
  const configuredSet = new Set<string>()
  const defaultSet = new Set<string>()
  for (const cfg of sameOriginConfigs) {
    const list: string[] = cfg.model ? JSON.parse(cfg.model) : []
    for (const m of list) configuredSet.add(m)
    if (configuredByType[cfg.serviceType]?.config_id === cfg.id && list[0]) {
      defaultSet.add(`${cfg.serviceType}:${list[0]}`)
    }
  }

  let discovered = remoteList
    .map((m: any) => {
      const id = String(m?.id || '').trim()
      if (!id) return null
      const meta = pricingMeta.get(id)
      const inferred_type = inferDiscoveredModelType(id, {
        tags: meta?.tags,
        supported_endpoint_types: meta?.supported_endpoint_types || m?.supported_endpoint_types,
        billing_usage_schema: meta?.billing_usage_schema,
      })
      return {
        id,
        inferred_type,
        configured: configuredSet.has(id),
        is_default: defaultSet.has(`${inferred_type}:${id}`),
        available: null as boolean | null,
        code: undefined as string | undefined,
        reason: null as string | null,
        tags: String(meta?.tags || ''),
        description: String(meta?.description || '').replace(/\s+/g, ' ').slice(0, 120),
      }
    })
    .filter((x): x is NonNullable<typeof x> => Boolean(x))

  if (requestedType) {
    discovered = discovered.filter(item => item.inferred_type === requestedType)
  }

  if (verify && discovered.length > 0) {
    discovered = await runWithConcurrency(discovered, 6, async (item) => {
      try {
        if (item.inferred_type === 'text' && deep) {
          const url = joinProviderUrl(baseUrl, '/v1', '/chat/completions')
          const resp = await fetch(url, {
            method: 'POST',
            headers: bearerHeaders(target!.apiKey, true),
            body: JSON.stringify({
              model: item.id,
              messages: [{ role: 'user', content: '1' }],
              max_tokens: 1,
              thinking: { type: 'disabled' },
              enable_thinking: false,
            }),
            redirect: 'error',
            signal: AbortSignal.timeout(12_000),
          })
          const txt = await resp.text()
          const ev = evaluateOpenAIModelProbe(resp.status, txt, true)
          return { ...item, available: ev.available, code: ev.code, reason: ev.reason || null }
        }
        const probe = buildProbe(item.inferred_type, 'openai', baseUrl, item.id, target!.apiKey, true)
        if (probe.method === 'GET') {
          return { ...item, available: true }
        }
        const resp = await fetch(probe.url, {
          method: probe.method,
          headers: probe.headers,
          body: probe.body ? JSON.stringify(probe.body) : undefined,
          redirect: 'error',
          signal: AbortSignal.timeout(12_000),
        })
        const txt = await resp.text()
        const ev = evaluateOpenAIModelProbe(resp.status, txt, false)
        return { ...item, available: ev.available, code: ev.code, reason: ev.reason || null }
      } catch (err: any) {
        return { ...item, available: false, code: 'ProbeError', reason: String(err?.message || 'probe failed').slice(0, 120) }
      }
    })
  }

  return success(c, {
    gateway: {
      config_id: target.id,
      name: target.name,
      provider: target.provider,
      base_url: baseUrl,
      is_tokensatu: isTokensatuBaseUrl(baseUrl),
      live_discovery_supported: true,
    },
    configured_by_type: configuredByType,
    total_remote_models: remoteList.length,
    verified: verify,
    deep_verified: deep,
    models: discovered,
  })
})

// GET /ai-configs/firemux-pricing — 返回缓存/实时的 Firemux 模型价格表（供前端预估与单价提示）
app.get('/firemux-pricing', async (c) => {
  const baseUrl = c.req.query('base_url') || undefined
  const snapshot = await getFiremuxPricingSnapshot(baseUrl)
  return success(c, snapshot)
})

// GET /ai-configs/:id
app.get('/:id', async (c) => {
  const id = Number(c.req.param('id'))
  const [row] = await db.select().from(schema.aiServiceConfigs).where(eq(schema.aiServiceConfigs.id, id))
  if (!row) return notFound(c)
  return success(c, withParsedFields(row))
})

// PUT /ai-configs/:id
app.put('/:id', async (c) => {
  const id = Number(c.req.param('id'))
  const body = await c.req.json()
  const [existing] = await db.select().from(schema.aiServiceConfigs).where(eq(schema.aiServiceConfigs.id, id))
  if (!existing) return notFound(c)

  const serviceType = 'service_type' in body ? body.service_type : existing.serviceType
  const provider = 'provider' in body ? body.provider : existing.provider
  if (!isOfficialProvider(serviceType, provider)) {
    return badRequest(c, '不支持的 service_type/provider')
  }

  const updates: Record<string, any> = { updatedAt: now() }

  if ('service_type' in body) updates.serviceType = body.service_type
  if ('provider' in body) updates.provider = body.provider
  if ('name' in body) updates.name = body.name
  if ('base_url' in body) updates.baseUrl = String(body.base_url || '').trim()
  // 脱敏保护：前端未输入新密钥（空串）时保留数据库已有密钥；仅显式 clear_api_key 时清空
  if (body.clear_api_key === true) {
    updates.apiKey = ''
  } else if (typeof body.api_key === 'string' && body.api_key.trim() !== '') {
    updates.apiKey = body.api_key.trim()
  }
  if ('model' in body) updates.model = JSON.stringify(body.model)
  if ('priority' in body) updates.priority = body.priority
  if ('is_active' in body) updates.isActive = body.is_active
  if ('temperature' in body) {
    let temperature: number | null
    try {
      temperature = normalizeTemperature(body.temperature)
    } catch {
      return badRequest(c, 'temperature 须为 0 到 2 之间的数字')
    }
    // 与已有 settings 合并，清空的 temperature 从 JSON 中移除
    let settings: Record<string, any> = {}
    try { settings = existing.settings ? JSON.parse(existing.settings) : {} } catch { settings = {} }
    if (temperature === null) delete settings.temperature
    else settings.temperature = temperature
    updates.settings = Object.keys(settings).length ? JSON.stringify(settings) : null
  }

  await db.update(schema.aiServiceConfigs).set(updates).where(eq(schema.aiServiceConfigs.id, id))
  return success(c)
})

// DELETE /ai-configs/:id
app.delete('/:id', async (c) => {
  const id = Number(c.req.param('id'))
  await db.delete(schema.aiServiceConfigs).where(eq(schema.aiServiceConfigs.id, id))
  return success(c)
})

// GET /ai-providers
export const aiProviders = new Hono()
aiProviders.get('/', async (c) => {
  const rows = await db.select().from(schema.aiServiceProviders)
  const parsed = rows.map(r => ({
    ...toSnakeCase(r),
    preset_models: r.presetModels ? JSON.parse(r.presetModels) : [],
  }))
  return success(c, parsed)
})

export default app
