/**
 * Agent 请求上下文 — 通过 Mastra RequestContext 按请求注入
 * 路由层 build → generate({ requestContext }) → 工具 execute 内读取
 */
import { RequestContext } from '@mastra/core/request-context'
import { eq } from 'drizzle-orm'
import { db, schema } from '../db/index.js'
import { getContentLanguage, isContentLanguage, type ContentLanguage } from '../services/app-settings.js'
import type { AssistantCard, AssistantDirectorCallbacks, AssistantMode } from '../services/pds-director.js'

export interface InvokedSkillTrace {
  id: string
  name?: string
  reference?: string
}

export interface ReasoningTrace {
  totalReasoningChars: number
  stepsWithReasoning: number
  text?: string
  tappedInFetch?: boolean
  pendingStepBreak?: boolean
}

export interface AgentRequestContextValues {
  episodeId: number
  dramaId: number
  modelOverride?: string
  textConfigId?: number
  videoModel?: string
  videoConfigId?: number
  /** AI 内容语言；缺省时优先读剧目 dramas.language，再回退全局 app_settings.content_language（默认 en） */
  language?: ContentLanguage
  /** 本次 Agent 执行期间主动激活/查阅的已开启扩展技能轨迹 */
  invokedSkills?: InvokedSkillTrace[]
  /** 本次 Agent 执行期间深度思考统计（reasoning_content 字符数与思考步数） */
  reasoningTrace?: ReasoningTrace
  /** 可选实时思考进度回调（供 SSE /stream 向前端推送深度思考状态与正文） */
  onReasoningProgress?: (info: { stepReasoningChars: number; totalReasoningChars: number; deltaText?: string; fullText?: string }) => void
  /** 全局导演助手工作模式：advisor | co_producer | autopilot */
  assistantMode?: AssistantMode
  /** 全局导演助手实时页面上下文快照 */
  pageContext?: Record<string, any>
  /** 全局导演助手运行时回调（进度、交互卡片、前端热刷新、中止信号） */
  assistantCallbacks?: AssistantDirectorCallbacks
}

function resolveDramaLanguage(dramaId: number): ContentLanguage | null {
  try {
    const row = db.select({ language: schema.dramas.language })
      .from(schema.dramas)
      .where(eq(schema.dramas.id, dramaId))
      .get()
    return isContentLanguage(row?.language) ? row.language : null
  } catch {
    return null
  }
}

export function buildAgentRequestContext(values: AgentRequestContextValues): RequestContext<AgentRequestContextValues> {
  const rc = new RequestContext<AgentRequestContextValues>()
  rc.set('episodeId', values.episodeId)
  rc.set('dramaId', values.dramaId)
  if (values.modelOverride) rc.set('modelOverride', values.modelOverride)
  if (values.textConfigId) rc.set('textConfigId', values.textConfigId)
  if (values.videoModel) rc.set('videoModel', values.videoModel)
  if (values.videoConfigId) rc.set('videoConfigId', values.videoConfigId)
  // 语言解析优先级：显式请求覆盖 > 剧目专属 language > 全局 content_language（默认 en 海外短剧）
  rc.set('language', values.language ?? (values.dramaId > 0 ? resolveDramaLanguage(values.dramaId) : null) ?? getContentLanguage())
  rc.set('invokedSkills', [])
  rc.set('reasoningTrace', { totalReasoningChars: 0, stepsWithReasoning: 0 })
  if (values.onReasoningProgress) rc.set('onReasoningProgress', values.onReasoningProgress)
  if (values.assistantMode) rc.set('assistantMode', values.assistantMode)
  if (values.pageContext) rc.set('pageContext', values.pageContext)
  if (values.assistantCallbacks) rc.set('assistantCallbacks', values.assistantCallbacks)
  return rc
}

export function getAssistantModeFromRC(requestContext: RequestContext | undefined): AssistantMode {
  const v = requestContext?.get('assistantMode' as never)
  if (v === 'co_producer' || v === 'autopilot') return v
  return 'advisor'
}

export function getAssistantCallbacksFromRC(requestContext: RequestContext | undefined): AssistantDirectorCallbacks | undefined {
  return requestContext?.get('assistantCallbacks' as never) as AssistantDirectorCallbacks | undefined
}

export function emitAssistantCardFromRC(requestContext: RequestContext | undefined, card: AssistantCard): void {
  getAssistantCallbacksFromRC(requestContext)?.onCard?.(card)
}

export function getEpisodeId(requestContext: RequestContext | undefined): number | null {
  const v = requestContext?.get('episodeId' as never)
  return typeof v === 'number' ? v : null
}

export function getDramaId(requestContext: RequestContext | undefined): number | null {
  const v = requestContext?.get('dramaId' as never)
  return typeof v === 'number' ? v : null
}

/** 读取请求上下文中的内容语言；未设置返回 null（调用方按 zh 处理） */
export function getContentLanguageFromRC(requestContext: RequestContext | undefined): ContentLanguage | null {
  const v = requestContext?.get('language' as never)
  return typeof v === 'string' && v ? (v as ContentLanguage) : null
}

export function getVideoModelFromRC(requestContext: RequestContext | undefined): string | null {
  const v = requestContext?.get('videoModel' as never)
  return typeof v === 'string' && v.trim() ? v.trim() : null
}

export function getVideoConfigIdFromRC(requestContext: RequestContext | undefined): number | null {
  const v = requestContext?.get('videoConfigId' as never)
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}

/** 记录本次 Agent 调用期间实际激活的已开启技能（按 id+reference 去重） */
export function recordInvokedSkill(
  requestContext: RequestContext<any> | undefined,
  entry: InvokedSkillTrace,
): void {
  if (!requestContext) return
  let list = requestContext.get('invokedSkills' as never) as InvokedSkillTrace[] | undefined
  if (!Array.isArray(list)) {
    list = []
    requestContext.set('invokedSkills' as never, list as never)
  }
  const exists = list.some(item => item.id === entry.id && (item.reference || '') === (entry.reference || ''))
  if (!exists) {
    list.push({
      id: entry.id,
      ...(entry.name ? { name: entry.name } : {}),
      ...(entry.reference ? { reference: entry.reference } : {}),
    })
  }
}

export function getInvokedSkillsFromRC(requestContext: RequestContext<any> | undefined): InvokedSkillTrace[] {
  const v = requestContext?.get('invokedSkills' as never)
  return Array.isArray(v) ? v : []
}

function ensureReasoningTrace(requestContext: RequestContext<any>): ReasoningTrace {
  let trace = requestContext.get('reasoningTrace' as never) as ReasoningTrace | undefined
  if (!trace || typeof trace !== 'object') {
    trace = { totalReasoningChars: 0, stepsWithReasoning: 0, text: '', tappedInFetch: false, pendingStepBreak: false }
    requestContext.set('reasoningTrace' as never, trace as never)
  }
  return trace
}

/** 增量记录本步深度思考字符数与正文，并触发 SSE 实时回调 */
export function notifyReasoningProgress(
  requestContext: RequestContext<any> | undefined,
  stepReasoningChars: number,
  deltaChars: number,
  deltaText?: string,
  fromFetchTap = false,
): void {
  if (!requestContext || deltaChars <= 0) return
  const trace = ensureReasoningTrace(requestContext)
  if (fromFetchTap) trace.tappedInFetch = true
  trace.totalReasoningChars += deltaChars
  let effectiveDelta = deltaText
  if (typeof deltaText === 'string' && deltaText.length > 0) {
    if (trace.pendingStepBreak && trace.text && !trace.text.endsWith('\n')) {
      const sep = '\n\n'
      trace.text += sep
      effectiveDelta = sep + deltaText
    }
    trace.pendingStepBreak = false
    trace.text = (trace.text || '') + deltaText
  }
  const cb = requestContext.get('onReasoningProgress' as never) as
    | ((info: { stepReasoningChars: number; totalReasoningChars: number; deltaText?: string; fullText?: string }) => void)
    | undefined
  if (typeof cb === 'function') {
    try {
      cb({
        stepReasoningChars,
        totalReasoningChars: trace.totalReasoningChars,
        ...(effectiveDelta ? { deltaText: effectiveDelta } : {}),
        ...(trace.text ? { fullText: trace.text } : {}),
      })
    } catch { /* ignore listener errors */ }
  }
}

/** 标记本步深度思考完成（仅统计实际产生思考内容的步骤） */
export function markReasoningStepCompleted(
  requestContext: RequestContext<any> | undefined,
  stepReasoningChars: number,
): void {
  if (!requestContext || stepReasoningChars <= 0) return
  const trace = ensureReasoningTrace(requestContext)
  trace.stepsWithReasoning += 1
  trace.tappedInFetch = false
  if (trace.text && trace.text.length > 0) {
    trace.pendingStepBreak = true
  }
}

export function getReasoningTraceFromRC(requestContext: RequestContext<any> | undefined): ReasoningTrace {
  const v = requestContext?.get('reasoningTrace' as never) as ReasoningTrace | undefined
  if (v && typeof v === 'object') {
    return {
      totalReasoningChars: Number(v.totalReasoningChars) || 0,
      stepsWithReasoning: Number(v.stepsWithReasoning) || 0,
      text: typeof v.text === 'string' ? v.text : '',
      tappedInFetch: Boolean(v.tappedInFetch),
    }
  }
  return { totalReasoningChars: 0, stepsWithReasoning: 0, text: '', tappedInFetch: false }
}
