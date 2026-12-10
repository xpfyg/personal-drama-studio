/**
 * 文本与多模态大模型深度思考桥接层（Deep-Thinking & Multi-Turn reasoning_content Bridge）
 *
 * 设计目标：
 * 1. 默认开启深度思考（充分利用拓途 new-api / tokensatu.cn 及官方端点的推理能力）；
 *    仅当环境变量显式配置 AI_DISABLE_THINKING=true 时关闭。
 * 2. 彻底解决 @ai-sdk/openai v3 多轮工具调用丢失 reasoning_content 导致 new-api / DeepSeek / Kimi / GLM
 *    报 HTTP 400（"The reasoning_content in the thinking mode must be passed back to the API"）的问题：
 *    - 响应侧：对 JSON 与 SSE 流式响应零延迟旁路捕获 reasoning_content，并在转发 chunk 给 AI SDK 之前同步写入 LRU 缓存；
 *    - 请求侧：对后续轮次中的 assistant(tool_calls) 消息自动回填原始 reasoning_content。
 * 3. 模型家族感知参数分发 + HTTP 400 自动降级重试（max_tokens 上限自适应 / 不支持思考参数自动剔除并记忆）。
 */
import crypto from 'node:crypto'
import type { RequestContext } from '@mastra/core/request-context'
import { logTaskWarn } from '../utils/task-logger.js'
import { markReasoningStepCompleted, notifyReasoningProgress } from '../agents/context.js'

export const DEFAULT_THINKING_MAX_TOKENS = Number(process.env.AI_MAX_TOKENS || 32768)

const MAX_REASONING_CACHE_SIZE = 512
const reasoningCache = new Map<string, string>()

interface ModelFallbackCap {
  maxTokensCap?: number
  disableThinkingParam?: boolean
  stripTemperature?: boolean
}
const modelFallbackCaps = new Map<string, ModelFallbackCap>()

/** 默认开启深度思考；仅当 AI_DISABLE_THINKING=true 时显式关闭 */
export function isDeepThinkingEnabled(): boolean {
  return (process.env.AI_DISABLE_THINKING ?? 'false').toLowerCase() !== 'true'
}

export function isOfficialTextHost(baseURL: string): boolean {
  return /api\.openai\.com|generativelanguage\.googleapis\.com|api\.anthropic\.com/.test(baseURL)
}

export function isOfficialOpenAIHost(baseURL: string): boolean {
  return /api\.openai\.com/.test(baseURL)
}

function lruSet(key: string, value: string): void {
  if (!key) return
  if (reasoningCache.has(key)) reasoningCache.delete(key)
  reasoningCache.set(key, value)
  if (reasoningCache.size > MAX_REASONING_CACHE_SIZE) {
    const oldest = reasoningCache.keys().next().value
    if (oldest !== undefined) reasoningCache.delete(oldest)
  }
}

function lruGet(key: string): string | undefined {
  if (!key) return undefined
  const val = reasoningCache.get(key)
  if (val !== undefined) {
    reasoningCache.delete(key)
    reasoningCache.set(key, val)
  }
  return val
}

/** 仅供测试清理缓存与能力记忆 */
export function resetThinkingBridgeCachesForTest(): void {
  reasoningCache.clear()
  modelFallbackCaps.clear()
}

export function buildAssistantSignature(content: unknown, toolCalls: unknown): string {
  const textPart = typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((p: any) => (typeof p === 'string' ? p : p?.text || '')).join('')
      : ''
  const tcPart = Array.isArray(toolCalls)
    ? toolCalls
        .map((tc: any) => {
          const fn = tc?.function || {}
          const name = String(fn.name || tc?.name || '')
          const args = typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? '')
          return `${name}:${args}`
        })
        .join('|')
    : ''
  return crypto.createHash('sha1').update(`${textPart}\n${tcPart}`).digest('hex').slice(0, 20)
}

function isStrictReasoningContentModel(modelName: string): boolean {
  return /(?:deepseek|kimi|glm|qwen|doubao|seed|minimax-m[23])/i.test(modelName)
}

function isTemperatureForbiddenModel(providerName: string, baseURL: string, modelName: string, thinkingActive: boolean): boolean {
  if (!thinkingActive) return false
  if (providerName === 'anthropic') return true
  if (/(?:^|\/)(?:deepseek-(?:reasoner|r1)|o[134](?:$|[-_]))/i.test(modelName)) return true
  if (isOfficialOpenAIHost(baseURL) && /(?:^|\/)(?:o[134](?:$|[-_])|gpt-[5-9])/i.test(modelName)) return true
  return false
}

export interface ThinkingPatchResult {
  openaiPatch: Record<string, any>
  geminiThinkingConfig?: Record<string, any>
  anthropicThinking?: { type: 'enabled'; budget_tokens: number }
  stripTemperature?: boolean
  minMaxTokens?: number
}

function parseEnvJsonPatch(envVar: string): Record<string, any> | null {
  const raw = process.env[envVar]
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

/** 按服务商与模型家族解析深度思考参数（默认开启深度思考；仅 AI_DISABLE_THINKING=true 时关闭） */
export function resolveThinkingPatch(opts: {
  providerName: string
  baseURL: string
  modelName: string
  deepThinking?: boolean
}): ThinkingPatchResult {
  const provider = opts.providerName.toLowerCase()
  const model = String(opts.modelName || '').trim()
  const enabled = opts.deepThinking ?? isDeepThinkingEnabled()

  // 仅当显式关闭深度思考时走旧版关思考补丁
  if (!enabled) {
    if (isOfficialTextHost(opts.baseURL) || provider === 'anthropic') {
      return { openaiPatch: {} }
    }
    if (provider === 'gemini') {
      const isGemini3Plus = /gemini-(?:[3-9]|\d{2})/i.test(model)
      return {
        openaiPatch: {},
        geminiThinkingConfig: isGemini3Plus
          ? { thinkingLevel: 'low' }
          : { thinkingBudget: 0, includeThoughts: false },
      }
    }
    const customOff = parseEnvJsonPatch('AI_THINKING_OFF_PATCH')
    if (customOff) return { openaiPatch: customOff }
    if (/qwen/i.test(model)) return { openaiPatch: { enable_thinking: false } }
    if (/deepseek|glm|kimi|doubao|seed/i.test(model)) return { openaiPatch: { thinking: { type: 'disabled' } } }
    return { openaiPatch: { thinking: { type: 'disabled' }, enable_thinking: false, reasoning_effort: 'none' } }
  }

  // ===== 深度思考开启模式（默认） =====
  if (provider === 'gemini') {
    if (/gemini-(?:[3-9]|\d{2})/i.test(model)) {
      return { openaiPatch: {}, geminiThinkingConfig: { thinkingLevel: 'high' } }
    }
    if (/gemini-2\.5/i.test(model)) {
      return { openaiPatch: {}, geminiThinkingConfig: { thinkingBudget: 8192 } }
    }
    return { openaiPatch: {} }
  }

  if (provider === 'anthropic') {
    if (/(?:^|\/)claude-(?:3-7|3\.7|[4-9]|opus-[4-9]|sonnet-[4-9]|fable)/i.test(model)) {
      return {
        openaiPatch: {},
        anthropicThinking: { type: 'enabled', budget_tokens: 8192 },
        stripTemperature: true,
        minMaxTokens: 24576,
      }
    }
    return { openaiPatch: {} }
  }

  // OpenAI 兼容端点（含拓途 new-api / tokensatu.cn、Firemux、Volcengine Ark、DeepSeek、DashScope 等）
  const customOn = parseEnvJsonPatch('AI_THINKING_ON_PATCH')
  if (customOn) return { openaiPatch: customOn }

  const effort = process.env.AI_REASONING_EFFORT || 'high'

  // 1) Qwen 家族（qwen4-max / qwen3.8-max* / qwen3.8-omni-flash / qwen3.7-* 等）
  if (/(?:^|\/)qwen/i.test(model) && !/realtime|embedding|rerank|tts|asr/i.test(model)) {
    return { openaiPatch: { enable_thinking: true } }
  }

  // 2) DeepSeek / GLM / Kimi / Doubao / Seed / MiniMax-M 家族
  if (/(?:^|\/)(?:deepseek|glm-4\.[5-9]|glm-[5-9]|kimi-k(?:2|3)|doubao|seed|minimax-m[23])/i.test(model)) {
    if (/deepseek-(?:reasoner|r1)/i.test(model)) {
      // 原生推理模型自带思考，不重复传 thinking，避免部分渠道拒绝 temperature
      return { openaiPatch: {}, stripTemperature: true }
    }
    return { openaiPatch: { thinking: { type: 'enabled' } } }
  }

  // 3) OpenAI o 系 / GPT-5+ / 通过 new-api 路由的 Claude / Gemini
  if (/(?:^|\/)(?:o[134](?:$|[-_])|gpt-[5-9]|claude-(?:3-7|3\.7|[4-9]|opus-[4-9]|sonnet-[4-9]|fable)|gemini-(?:2\.5|[3-9]))/i.test(model)) {
    return {
      openaiPatch: { reasoning_effort: effort },
      stripTemperature: isTemperatureForbiddenModel(provider, opts.baseURL, model, true),
    }
  }

  return { openaiPatch: {} }
}

/** 为 OpenAI 兼容 messages 中的 assistant(tool_calls) 消息回填之前捕获的 reasoning_content */
export function injectCachedReasoningIntoMessages(
  messages: any[],
  opts: { modelName: string; ensureFieldWhenStrict?: boolean },
): boolean {
  let mutated = false
  const strict = Boolean(opts.ensureFieldWhenStrict && isStrictReasoningContentModel(opts.modelName))

  for (const msg of messages) {
    if (!msg || msg.role !== 'assistant') continue
    if (typeof msg.reasoning_content === 'string') continue

    let cached: string | undefined
    if (Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls) {
        const id = typeof tc?.id === 'string' ? tc.id.trim() : ''
        if (id) {
          cached = lruGet(`tc:${id}`)
          if (cached !== undefined) break
        }
      }
    }
    if (cached === undefined) {
      const sig = buildAssistantSignature(msg.content, msg.tool_calls)
      cached = lruGet(`sig:${sig}`)
    }

    if (cached !== undefined) {
      msg.reasoning_content = cached
      mutated = true
    } else if (strict && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
      // 兜底：若上一轮模型未返回 reasoning_content 或跨重启缺失缓存，补空串避免严校验渠道报 400
      msg.reasoning_content = ''
      mutated = true
    }
  }
  return mutated
}

/** 为单次 VLM / OpenAI 兼容 chat/completions 请求体注入深度思考与合理输出上限 */
export function applyOpenAICompatibleThinkingBody(
  body: Record<string, any>,
  opts: {
    providerName: string
    baseURL: string
    modelName: string
    defaultMaxTokens?: number
    deepThinking?: boolean
  },
): Record<string, any> {
  const out = { ...body }
  const capKey = `${opts.baseURL}|${opts.modelName}`
  const cap = modelFallbackCaps.get(capKey)
  const patch = resolveThinkingPatch({
    providerName: opts.providerName,
    baseURL: opts.baseURL,
    modelName: opts.modelName,
    deepThinking: opts.deepThinking,
  })

  if (!cap?.disableThinkingParam) {
    const hasExplicitThinking =
      out.thinking !== undefined ||
      out.enable_thinking !== undefined ||
      out.reasoning_effort !== undefined
    if (!hasExplicitThinking) {
      Object.assign(out, patch.openaiPatch)
    }
  }

  if (patch.stripTemperature || cap?.stripTemperature) {
    delete out.temperature
  }

  const desiredMax = opts.defaultMaxTokens ?? DEFAULT_THINKING_MAX_TOKENS
  if (desiredMax > 0 && !isOfficialOpenAIHost(opts.baseURL)) {
    const effectiveMax = cap?.maxTokensCap ? Math.min(desiredMax, cap.maxTokensCap) : desiredMax
    out.max_tokens = effectiveMax
  }

  if (Array.isArray(out.messages)) {
    injectCachedReasoningIntoMessages(out.messages, {
      modelName: opts.modelName,
      ensureFieldWhenStrict: opts.deepThinking ?? isDeepThinkingEnabled(),
    })
  }
  return out
}

function commitCapturedReasoning(
  reasoning: string,
  content: string,
  toolCalls: Array<{ id?: string; function?: { name?: string; arguments?: string } }>,
): void {
  if (!reasoning) return
  for (const tc of toolCalls) {
    const id = typeof tc?.id === 'string' ? tc.id.trim() : ''
    if (id) lruSet(`tc:${id}`, reasoning)
  }
  const sig = buildAssistantSignature(content, toolCalls)
  lruSet(`sig:${sig}`, reasoning)
}

/** 零延迟旁路捕获响应中的 reasoning_content（兼容 JSON 与 SSE 流式，先落缓存再转发给 AI SDK） */
async function tapResponseReasoning(
  resp: Response,
  requestContext?: RequestContext,
): Promise<Response> {
  if (!resp.ok) return resp
  const ct = String(resp.headers.get('content-type') || '').toLowerCase()

  // 1) 非流式 JSON 响应
  if (ct.includes('application/json')) {
    const rawText = await resp.text()
    try {
      const parsed = JSON.parse(rawText) as any
      const msg = parsed?.choices?.[0]?.message
      const rc = typeof msg?.reasoning_content === 'string'
        ? msg.reasoning_content
        : (typeof msg?.reasoning === 'string' ? msg.reasoning : '')
      if (rc) {
        commitCapturedReasoning(rc, msg?.content || '', Array.isArray(msg?.tool_calls) ? msg.tool_calls : [])
        notifyReasoningProgress(requestContext, rc.length, rc.length, rc, true)
        markReasoningStepCompleted(requestContext, rc.length)
      }
    } catch { /* 非标准 JSON 忽略 */ }
    return new Response(rawText, {
      status: resp.status,
      statusText: resp.statusText,
      headers: resp.headers,
    })
  }

  // 2) 流式 SSE 响应：在 transform 中先解析落缓存，再原样 enqueue 字节流给 @ai-sdk/openai
  if (ct.includes('text/event-stream') && resp.body) {
    const decoder = new TextDecoder()
    let sseBuffer = ''
    let turnReasoning = ''
    let turnContent = ''
    let stepMarkedDone = false
    const toolCallsByIndex = new Map<number, { id?: string; function: { name: string; arguments: string } }>()

    const snapshotToolCalls = () =>
      [...toolCallsByIndex.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, v]) => v)

    const flushCache = (markStep: boolean) => {
      if (turnReasoning) {
        commitCapturedReasoning(turnReasoning, turnContent, snapshotToolCalls())
        if (markStep && !stepMarkedDone) {
          stepMarkedDone = true
          markReasoningStepCompleted(requestContext, turnReasoning.length)
        }
      }
    }

    const processLine = (line: string) => {
      const trimmed = line.trim()
      if (!trimmed.startsWith('data:')) return
      const payload = trimmed.slice(5).trim()
      if (!payload) return
      if (payload === '[DONE]') {
        flushCache(true)
        return
      }
      try {
        const chunk = JSON.parse(payload) as any
        const choice = chunk?.choices?.[0]
        const delta = choice?.delta
        if (delta) {
          const rcDelta = typeof delta.reasoning_content === 'string'
            ? delta.reasoning_content
            : (typeof delta.reasoning === 'string' ? delta.reasoning : '')
          if (rcDelta) {
            turnReasoning += rcDelta
            notifyReasoningProgress(requestContext, turnReasoning.length, rcDelta.length, rcDelta, true)
          }
          if (typeof delta.content === 'string') {
            turnContent += delta.content
          }
          if (Array.isArray(delta.tool_calls)) {
            for (const tcDelta of delta.tool_calls) {
              const idx = typeof tcDelta?.index === 'number' ? tcDelta.index : 0
              let entry = toolCallsByIndex.get(idx)
              if (!entry) {
                entry = { id: undefined, function: { name: '', arguments: '' } }
                toolCallsByIndex.set(idx, entry)
              }
              if (typeof tcDelta.id === 'string' && tcDelta.id) entry.id = tcDelta.id
              if (typeof tcDelta.function?.name === 'string') entry.function.name += tcDelta.function.name
              if (typeof tcDelta.function?.arguments === 'string') entry.function.arguments += tcDelta.function.arguments
            }
            // 一旦出现 tool_call id 即提前刷新缓存，消除流末尾与下一步工具调用的竞态
            if (turnReasoning) flushCache(false)
          }
        }
        if (choice?.finish_reason) {
          flushCache(true)
        }
      } catch { /* 忽略注释或非 JSON 行 */ }
    }

    const tapStream = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        sseBuffer += decoder.decode(chunk, { stream: true })
        const lines = sseBuffer.split(/\r?\n/)
        sseBuffer = lines.pop() || ''
        for (const line of lines) processLine(line)
        // 先完成解析与缓存提交，再原样向下游透传字节
        controller.enqueue(chunk)
      },
      flush() {
        const tail = decoder.decode()
        if (tail) sseBuffer += tail
        if (sseBuffer.trim()) processLine(sseBuffer)
        flushCache(true)
      },
    })

    return new Response(resp.body.pipeThrough(tapStream), {
      status: resp.status,
      statusText: resp.statusText,
      headers: resp.headers,
    })
  }

  return resp
}

function parseMaxTokensLimitFromError(errText: string): number | null {
  const bracket = errText.match(/\[\s*\d+\s*,\s*(\d{4,6})\s*\]/)
  if (bracket) {
    const n = Number(bracket[1])
    if (Number.isFinite(n) && n >= 1024) return n
  }
  const leMatch = errText.match(/(?:<=|at most|maximum(?:\s+value)?(?:\s+is)?|cannot exceed|limit(?:ed)?\s+to)\s*(\d{4,6})/i)
  if (leMatch) {
    const n = Number(leMatch[1])
    if (Number.isFinite(n) && n >= 1024) return n
  }
  return null
}

/**
 * 构建统一智能模型 fetch：
 * - 模型家族感知深度思考注入（默认开启）
 * - 多轮工具调用 reasoning_content 自动捕获与回填
 * - 配置温度注入（自动避让禁用温度的推理模型）
 * - 高输出上限（默认 32768）+ HTTP 400 自动降级重试一次
 */
export function createSmartModelFetch(opts: {
  providerName: string
  baseURL: string
  modelName: string
  temperature: number | null
  requestContext?: RequestContext
  baseFetch?: typeof fetch
  deepThinking?: boolean
}): typeof fetch {
  const provider = opts.providerName.toLowerCase()
  const baseFetch = opts.baseFetch || fetch

  return async (input: any, init?: any) => {
    const urlStr = String(typeof input === 'string' ? input : input?.url || '')
    let bodyObj: Record<string, any> | null = null
    let effectiveModel = opts.modelName

    if (init?.body && typeof init.body === 'string') {
      try {
        bodyObj = JSON.parse(init.body)
        if (typeof bodyObj?.model === 'string' && bodyObj.model.trim()) {
          effectiveModel = bodyObj.model.trim()
        } else if (provider === 'gemini') {
          const m = urlStr.match(/\/models\/([^:?/]+)/)
          if (m?.[1]) effectiveModel = m[1]
        }
      } catch {
        bodyObj = null
      }
    }

    if (!bodyObj) {
      const resp = await baseFetch(input, init)
      return tapResponseReasoning(resp, opts.requestContext)
    }

    const capKey = `${opts.baseURL}|${effectiveModel}`
    const cap = modelFallbackCaps.get(capKey)
    const thinkingEnabled = opts.deepThinking ?? isDeepThinkingEnabled()
    const patch = resolveThinkingPatch({
      providerName: provider,
      baseURL: opts.baseURL,
      modelName: effectiveModel,
      deepThinking: thinkingEnabled,
    })

    // 1) Gemini 原生格式
    if (provider === 'gemini' && Array.isArray(bodyObj.contents)) {
      const genCfg: Record<string, any> = { ...(bodyObj.generationConfig || {}) }
      if (!cap?.disableThinkingParam && patch.geminiThinkingConfig && !genCfg.thinkingConfig) {
        genCfg.thinkingConfig = patch.geminiThinkingConfig
      }
      if (opts.temperature !== null && !cap?.stripTemperature) {
        genCfg.temperature = opts.temperature
      }
      const desiredMax = cap?.maxTokensCap
        ? Math.min(DEFAULT_THINKING_MAX_TOKENS, cap.maxTokensCap)
        : DEFAULT_THINKING_MAX_TOKENS
      genCfg.maxOutputTokens = desiredMax
      bodyObj.generationConfig = genCfg
    } else if (provider === 'anthropic') {
      // 2) Anthropic 原生 /v1/messages
      if (!cap?.disableThinkingParam && patch.anthropicThinking && !bodyObj.thinking) {
        bodyObj.thinking = patch.anthropicThinking
        if (patch.minMaxTokens) {
          bodyObj.max_tokens = Math.max(Number(bodyObj.max_tokens || 0), patch.minMaxTokens)
        }
      }
      if (opts.temperature !== null && !patch.stripTemperature && !cap?.stripTemperature) {
        bodyObj.temperature = opts.temperature
      } else if (patch.stripTemperature || cap?.stripTemperature) {
        if (bodyObj.temperature !== undefined && bodyObj.temperature !== 1) delete bodyObj.temperature
      }
    } else if (Array.isArray(bodyObj.messages)) {
      // 3) OpenAI 兼容格式（拓途 new-api / tokensatu.cn 等）
      if (!cap?.disableThinkingParam) {
        const hasExplicit =
          bodyObj.thinking !== undefined ||
          bodyObj.enable_thinking !== undefined ||
          bodyObj.reasoning_effort !== undefined
        if (!hasExplicit) Object.assign(bodyObj, patch.openaiPatch)
      }
      if (opts.temperature !== null && !patch.stripTemperature && !cap?.stripTemperature) {
        bodyObj.temperature = opts.temperature
      } else if (patch.stripTemperature || cap?.stripTemperature) {
        delete bodyObj.temperature
      }
      if (!isOfficialOpenAIHost(opts.baseURL)) {
        const desiredMax = cap?.maxTokensCap
          ? Math.min(DEFAULT_THINKING_MAX_TOKENS, cap.maxTokensCap)
          : DEFAULT_THINKING_MAX_TOKENS
        bodyObj.max_tokens = desiredMax
      }
      injectCachedReasoningIntoMessages(bodyObj.messages, {
        modelName: effectiveModel,
        ensureFieldWhenStrict: thinkingEnabled,
      })
    }

    const sendBody = (payload: Record<string, any>) =>
      baseFetch(input, { ...init, body: JSON.stringify(payload) })

    let resp = await sendBody(bodyObj)

    // 4) HTTP 400 自动自愈降级重试一次（仅针对 max_tokens 上限或不被该模型接受的 thinking/temperature 参数）
    if (resp.status === 400) {
      const errText = await resp.clone().text().catch(() => '')
      const isMissingRcError = /reasoning_content/i.test(errText)
      const isMaxTokensError = /max_tokens|max_completion_tokens|maxOutputTokens|maximum.*output|range of max_tokens/i.test(errText)
      const isThinkingParamError = !isMissingRcError && /thinking|enable_thinking|reasoning_effort|thinkingConfig|thinkingLevel|thinkingBudget/i.test(errText)
      const isTempError = /temperature/i.test(errText)

      if (isMaxTokensError || isThinkingParamError || isTempError) {
        const retryBody: Record<string, any> = JSON.parse(JSON.stringify(bodyObj))
        const nextCap: ModelFallbackCap = { ...(modelFallbackCaps.get(capKey) || {}) }
        let changed = false

        if (isMaxTokensError) {
          const parsedLimit = parseMaxTokensLimitFromError(errText)
          const currentMax = Number(retryBody.max_tokens ?? retryBody.generationConfig?.maxOutputTokens ?? DEFAULT_THINKING_MAX_TOKENS)
          const lowered = parsedLimit
            ? Math.min(parsedLimit, currentMax - 1 > 0 ? parsedLimit : currentMax)
            : (currentMax > 16384 ? 16384 : 8192)
          if (retryBody.generationConfig?.maxOutputTokens !== undefined) {
            retryBody.generationConfig.maxOutputTokens = lowered
            changed = true
          } else if (retryBody.max_tokens !== undefined) {
            retryBody.max_tokens = lowered
            changed = true
          }
          nextCap.maxTokensCap = lowered
        }

        if (isThinkingParamError) {
          for (const k of ['thinking', 'enable_thinking', 'reasoning_effort']) {
            if (k in retryBody) {
              delete retryBody[k]
              changed = true
            }
          }
          if (retryBody.generationConfig?.thinkingConfig) {
            delete retryBody.generationConfig.thinkingConfig
            changed = true
          }
          nextCap.disableThinkingParam = true
        }

        if (isTempError) {
          if ('temperature' in retryBody) {
            delete retryBody.temperature
            changed = true
          }
          if (retryBody.generationConfig?.temperature !== undefined) {
            delete retryBody.generationConfig.temperature
            changed = true
          }
          nextCap.stripTemperature = true
        }

        if (changed) {
          modelFallbackCaps.set(capKey, nextCap)
          logTaskWarn('ThinkingBridge', 'auto-fallback-retry', {
            model: effectiveModel,
            maxTokensCap: nextCap.maxTokensCap,
            disableThinkingParam: nextCap.disableThinkingParam,
            stripTemperature: nextCap.stripTemperature,
            reason: errText.slice(0, 180),
          })
          resp = await sendBody(retryBody)
        }
      }
    }

    return tapResponseReasoning(resp, opts.requestContext)
  }
}
