/**
 * 进程内免端口 Hono API 客户端桥接
 *
 * 全局导演 Agent 工具通过此客户端调用 `/api/v1/*`，与 `./pds` CLI 共享 100% 一致的路由校验、
 * 任务队列、快照与响应契约，且不依赖 localhost 端口号（兼容 Electron 随机端口、Docker 与单测）。
 */
import { getConfiguredAccessToken } from '../middleware/auth.js'

export type InternalFetchFn = (input: Request) => Response | Promise<Response>

let registeredAppFetch: InternalFetchFn | null = null

export function registerInternalAppFetch(fetchFn: InternalFetchFn) {
  registeredAppFetch = fetchFn
}

export class InternalApiError extends Error {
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

export class InternalStudioClient {
  private buildHeaders(withJson = false): Record<string, string> {
    const headers: Record<string, string> = {}
    const token = getConfiguredAccessToken()
    if (token) headers.Authorization = `Bearer ${token}`
    if (withJson) headers['Content-Type'] = 'application/json'
    return headers
  }

  private buildSignal(timeoutMs?: number | null, abortSignal?: AbortSignal): AbortSignal | undefined {
    const hasTimeout = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
    if (hasTimeout && abortSignal) {
      return AbortSignal.any([abortSignal, AbortSignal.timeout(timeoutMs)])
    }
    if (hasTimeout) return AbortSignal.timeout(timeoutMs)
    return abortSignal
  }

  private async dispatch(
    method: string,
    fullPath: string,
    body?: any,
    timeoutMs: number | null = null,
    abortSignal?: AbortSignal,
  ): Promise<Response> {
    const normalized = fullPath.startsWith('/') ? fullPath : `/${fullPath}`
    const headers = this.buildHeaders(body !== undefined)
    const signal = this.buildSignal(timeoutMs, abortSignal)
    const init: RequestInit = {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      ...(signal ? { signal } : {}),
    }

    if (registeredAppFetch) {
      const req = new Request(`http://internal${normalized}`, init)
      return await registeredAppFetch(req)
    }

    const baseUrl = (process.env.PDS_BASE_URL || `http://127.0.0.1:${process.env.PORT || 5679}`).replace(/\/+$/, '')
    return await fetch(`${baseUrl}${normalized}`, init)
  }

  async requestRaw(
    method: string,
    apiPath: string,
    body?: any,
    timeoutMs: number | null = null,
    abortSignal?: AbortSignal,
  ): Promise<Response> {
    const pathWithPrefix = apiPath.startsWith('/api/v1')
      ? apiPath
      : `/api/v1${apiPath.startsWith('/') ? apiPath : `/${apiPath}`}`
    return this.dispatch(method, pathWithPrefix, body, timeoutMs, abortSignal)
  }

  private async readResponseText(resp: Response, abortSignal?: AbortSignal): Promise<string> {
    if (!abortSignal || !resp.body) {
      if (abortSignal?.aborted) {
        const err = new Error('任务已被用户中止')
        err.name = 'AbortError'
        throw err
      }
      return await resp.text()
    }
    if (abortSignal.aborted) {
      try { await resp.body.cancel() } catch { /* ignore */ }
      const err = new Error('任务已被用户中止')
      err.name = 'AbortError'
      throw err
    }

    const reader = resp.body.getReader()
    const decoder = new TextDecoder()
    let out = ''
    let aborted = false
    const onAbort = () => {
      aborted = true
      void reader.cancel().catch(() => {})
    }
    abortSignal.addEventListener('abort', onAbort, { once: true })
    try {
      while (true) {
        if (aborted || abortSignal.aborted) {
          const err = new Error('任务已被用户中止')
          err.name = 'AbortError'
          throw err
        }
        const { done, value } = await reader.read()
        if (aborted || abortSignal.aborted) {
          const err = new Error('任务已被用户中止')
          err.name = 'AbortError'
          throw err
        }
        if (done) break
        if (value) out += decoder.decode(value, { stream: true })
      }
      out += decoder.decode()
      return out
    } finally {
      abortSignal.removeEventListener('abort', onAbort)
    }
  }

  async request<T = any>(
    method: string,
    apiPath: string,
    body?: any,
    timeoutMs: number | null = null,
    abortSignal?: AbortSignal,
  ): Promise<T> {
    const pathWithPrefix = apiPath.startsWith('/api/v1')
      ? apiPath
      : `/api/v1${apiPath.startsWith('/') ? apiPath : `/${apiPath}`}`
    const resp = await this.dispatch(method, pathWithPrefix, body, timeoutMs, abortSignal)
    const text = await this.readResponseText(resp, abortSignal)
    let json: any = null
    try {
      json = JSON.parse(text)
    } catch { /* non-json response */ }

    if (!resp.ok) {
      const msg = json?.message || json?.error || text.slice(0, 300) || `HTTP ${resp.status}`
      throw new InternalApiError(msg, resp.status, json)
    }
    if (json && typeof json === 'object' && 'data' in json) {
      return json.data as T
    }
    return json as T
  }

  async streamAgent(
    agentType: string,
    payload: Record<string, any>,
    opts?: number | { timeoutMs?: number | null; abortSignal?: AbortSignal },
  ): Promise<{ text: string; toolCalls: string[] }> {
    const timeoutMs = typeof opts === 'number' ? opts : (opts?.timeoutMs ?? null)
    const abortSignal = typeof opts === 'object' && opts ? opts.abortSignal : undefined
    const resp = await this.dispatch('POST', `/api/v1/agent/${agentType}/stream`, payload, timeoutMs, abortSignal)
    if (!resp.ok) {
      const t = await resp.text()
      throw new InternalApiError(`Agent ${agentType} 请求失败 (${resp.status}): ${t.slice(0, 240)}`, resp.status)
    }
    const raw = await this.readResponseText(resp, abortSignal)
    let finalText = ''
    const toolCalls: string[] = []
    for (const block of raw.split('\n\n')) {
      const lines = block.split('\n')
      const eventLine = lines.find(l => l.startsWith('event:'))
      const dataLine = lines.find(l => l.startsWith('data:'))
      if (!dataLine) continue
      const dataStr = dataLine.slice(5).trim()
      if (!dataStr || dataStr === '[DONE]') continue
      const evtName = eventLine ? eventLine.slice(6).trim() : ''
      try {
        const evt = JSON.parse(dataStr)
        if ((evtName === 'done' || evt.type === 'done') && typeof evt.text === 'string') {
          finalText = evt.text
        } else if (evt.type === 'text-delta' && typeof evt.delta === 'string') {
          finalText += evt.delta
        }
        if (evtName === 'tool-call' && evt.toolName) {
          toolCalls.push(String(evt.toolName))
        }
        if (evtName === 'error' || evt.type === 'error') {
          throw new Error(evt.message || 'Agent 执行出错')
        }
      } catch (e: any) {
        if (e instanceof Error && !e.message.includes('JSON')) throw e
      }
    }
    return { text: finalText.trim(), toolCalls }
  }
}

export function createInternalStudioClient() {
  return new InternalStudioClient()
}
