/**
 * 火山方舟 Seed Audio 1.5（doubao-seed-audio-1-5-261128）统一音频生成客户端
 * 同时服务于：
 * - 角色参考音色设计（tts / preferStem: 'dialogue'）
 * - 短剧情绪纯音乐配乐生成（music / preferStem: 'music'）
 *
 * 端点：POST {baseUrl}/api/v3/contents/generations/tasks -> GET .../tasks/{taskId}
 */
import type { AIConfig } from './ai.js'
import { joinProviderUrl } from './adapters/url.js'
import { logTaskProgress, logTaskWarn } from '../utils/task-logger.js'

export const VOLCENGINE_ARK_ACTIVATION_URL = 'https://console.volcengine.com/ark/region:ark+cn-beijing/openManagement'
export const DEFAULT_VOLCENGINE_AUDIO_MODEL = 'doubao-seed-audio-1-5-261128'

export class VolcengineModelNotOpenError extends Error {
  code = 'ModelNotOpen'
  model: string
  activationUrl = VOLCENGINE_ARK_ACTIVATION_URL

  constructor(model: string, detail?: string) {
    super(
      `火山方舟模型 ${model} 尚未开通（ModelNotOpen），请前往火山方舟控制台「开通管理」一键开通后重试：${VOLCENGINE_ARK_ACTIVATION_URL}${detail ? `（${detail}）` : ''}`,
    )
    this.name = 'VolcengineModelNotOpenError'
    this.model = model
  }
}

export interface VolcengineArkAudioParams {
  prompt: string
  preferStem?: 'dialogue' | 'music'
  durationSec?: number
  outputFormat?: 'mp3' | 'wav'
  timeoutMs?: number
}

export interface VolcengineArkAudioResult {
  buffer: Buffer
  ext: 'mp3' | 'wav'
  upstreamTaskId?: string
  model: string
}

function extractAudioUrlFromPayload(payload: any, preferStem?: 'dialogue' | 'music'): string | null {
  if (!payload || typeof payload !== 'object') return null

  const content = payload.content && typeof payload.content === 'object' ? payload.content : payload.data
  const stems = Array.isArray(content?.stems) ? content.stems : Array.isArray(payload.stems) ? payload.stems : []
  if (preferStem && stems.length > 0) {
    const matched = stems.find((s: any) => String(s?.track_type || s?.type || '').toLowerCase() === preferStem && typeof s?.url === 'string')
    if (matched?.url) return matched.url
  }

  const candidates = [
    content?.audio_url,
    content?.url,
    payload.audio_url,
    payload.data?.audio_url,
    content?.video_url,
  ]
  for (const c of candidates) {
    if (typeof c === 'string' && /^https?:\/\//i.test(c.trim())) {
      return c.trim()
    }
  }
  return null
}

function extractBase64AudioFromPayload(payload: any): Buffer | null {
  const b64 = payload?.content?.audio_base64 || payload?.audio_base64 || payload?.data?.audio_base64
  if (typeof b64 === 'string' && b64.length > 100) {
    return Buffer.from(b64, 'base64')
  }
  const hex = payload?.data?.audio || payload?.content?.audio
  if (typeof hex === 'string' && /^[0-9a-fA-F]+$/.test(hex) && hex.length > 200) {
    return Buffer.from(hex, 'hex')
  }
  return null
}

function guessAudioExt(url: string, contentType: string, fallback: 'mp3' | 'wav'): 'mp3' | 'wav' {
  if (/\.wav(\?|$)/i.test(url) || /audio\/wav|audio\/x-wav/i.test(contentType)) return 'wav'
  if (/\.mp3(\?|$)/i.test(url) || /audio\/mpeg|audio\/mp3/i.test(contentType)) return 'mp3'
  return fallback
}

export async function runVolcengineArkAudioTask(
  config: AIConfig,
  params: VolcengineArkAudioParams,
): Promise<VolcengineArkAudioResult> {
  const model = (config.model || DEFAULT_VOLCENGINE_AUDIO_MODEL).trim()
  const outputFormat = params.outputFormat || 'mp3'
  const submitUrl = joinProviderUrl(config.baseUrl || 'https://ark.cn-beijing.volces.com', '/api/v3', '/contents/generations/tasks')
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${config.apiKey}`,
  }

  const body: Record<string, any> = {
    model,
    content: [{ type: 'text', text: params.prompt }],
    output_format: outputFormat,
  }
  if (params.durationSec && Number.isFinite(params.durationSec)) {
    body.duration = Math.max(3, Math.min(300, Math.round(params.durationSec)))
  }

  logTaskProgress('VolcengineAudio', 'submit', { model, preferStem: params.preferStem, outputFormat })

  const submitResp = await fetch(submitUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  })
  const submitText = await submitResp.text()
  let submitJson: any = null
  try { submitJson = JSON.parse(submitText) } catch {}

  if (!submitResp.ok) {
    const errCode = submitJson?.error?.code || ''
    const errMsg = submitJson?.error?.message || submitText.slice(0, 300)
    if (submitResp.status === 404 && /ModelNotOpen/i.test(`${errCode} ${errMsg}`)) {
      throw new VolcengineModelNotOpenError(model, errMsg)
    }
    throw new Error(`火山方舟音频任务提交失败 (${submitResp.status}): ${errMsg}`)
  }

  // 同步直接返回场景
  const directBuf = extractBase64AudioFromPayload(submitJson)
  if (directBuf && directBuf.length > 1024) {
    return { buffer: directBuf, ext: outputFormat, upstreamTaskId: submitJson?.id, model }
  }
  const directUrl = extractAudioUrlFromPayload(submitJson, params.preferStem)
  if (directUrl) {
    const dl = await fetch(directUrl, { signal: AbortSignal.timeout(45_000) })
    if (!dl.ok) throw new Error(`下载火山方舟音频产物失败 (${dl.status})`)
    const buf = Buffer.from(await dl.arrayBuffer())
    if (buf.length <= 1024) throw new Error('火山方舟返回的音频文件为空或过小')
    return {
      buffer: buf,
      ext: guessAudioExt(directUrl, dl.headers.get('content-type') || '', outputFormat),
      upstreamTaskId: submitJson?.id,
      model,
    }
  }

  const taskId = String(submitJson?.id || submitJson?.task_id || '').trim()
  if (!taskId) {
    throw new Error(`火山方舟未返回任务 ID 或音频链接: ${submitText.slice(0, 240)}`)
  }

  const pollUrl = joinProviderUrl(config.baseUrl || 'https://ark.cn-beijing.volces.com', '/api/v3', `/contents/generations/tasks/${taskId}`)
  const deadline = Date.now() + (params.timeoutMs || 150_000)
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 2500))
    const pollResp = await fetch(pollUrl, {
      method: 'GET',
      headers: { Authorization: `Bearer ${config.apiKey}` },
      signal: AbortSignal.timeout(20_000),
    })
    const pollText = await pollResp.text()
    let pollJson: any = null
    try { pollJson = JSON.parse(pollText) } catch {}
    if (!pollResp.ok) {
      logTaskWarn('VolcengineAudio', 'poll-non-ok', { taskId, status: pollResp.status })
      continue
    }

    const status = String(pollJson?.status || '').toLowerCase()
    if (status === 'failed' || status === 'cancelled' || status === 'canceled' || status === 'expired') {
      const reason = pollJson?.error?.message || pollJson?.message || status
      throw new Error(`火山方舟音频任务失败 (${taskId}): ${reason}`)
    }
    if (status === 'succeeded' || status === 'completed' || status === 'done') {
      const b64Buf = extractBase64AudioFromPayload(pollJson)
      if (b64Buf && b64Buf.length > 1024) {
        return { buffer: b64Buf, ext: outputFormat, upstreamTaskId: taskId, model }
      }
      const audioUrl = extractAudioUrlFromPayload(pollJson, params.preferStem)
      if (!audioUrl) {
        throw new Error(`火山方舟音频任务已完成但缺少音频 URL (${taskId})`)
      }
      const dl = await fetch(audioUrl, { signal: AbortSignal.timeout(45_000) })
      if (!dl.ok) throw new Error(`下载火山方舟音频产物失败 (${dl.status})`)
      const buf = Buffer.from(await dl.arrayBuffer())
      if (buf.length <= 1024) throw new Error('火山方舟返回的音频文件为空或过小')
      return {
        buffer: buf,
        ext: guessAudioExt(audioUrl, dl.headers.get('content-type') || '', outputFormat),
        upstreamTaskId: taskId,
        model,
      }
    }
  }

  throw new Error(`火山方舟音频任务轮询超时 (${taskId})`)
}
