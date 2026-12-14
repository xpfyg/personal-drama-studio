/**
 * 全局导演助手后台独立运行管理器（AssistantRunManager）
 *
 * 核心特性：
 * 1. 解耦 HTTP/SSE 连接生命周期：任务在后端异步运行，用户收起悬浮窗、切页甚至刷新页面重连均不中断；
 * 2. 事件环形缓冲 + 订阅推送：SSE 重连时自动回放当前活跃回合的增量文本、工具进度、卡片与状态；
 * 3. SQLite 持久化多会话：对话记录、交互卡片、待确认卡点（checkpoint）与活跃进度均落盘；
 * 4. 实时细粒度页面上下文注入 + 三工作模式契约注入。
 */
import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'
import { asc, desc, eq } from 'drizzle-orm'
import { db, getInsertId, schema } from '../db/index.js'
import { mastra } from '../mastra/index.js'
import { buildAgentRequestContext, getInvokedSkillsFromRC, getReasoningTraceFromRC, notifyReasoningProgress } from '../agents/context.js'
import { now } from '../utils/response.js'
import { logTaskError, logTaskStart, logTaskSuccess } from '../utils/task-logger.js'
import {
  markSeriesPipelineStoppedByDrama,
  pdsAdvancePipeline,
  pdsRunSeriesPipeline,
  type AssistantCard,
  type AssistantDirectorCallbacks,
  type AssistantMode,
  type CheckpointCard,
} from './pds-director.js'
import { cancelEpisodeVideoChain } from './video-chain.js'
import { getStoredDocument } from './document-reader.js'

export interface AssistantPageContext {
  pageType: 'home' | 'drama_detail' | 'episode_studio' | 'settings' | 'other'
  route: string
  label: string
  dramaId?: number
  dramaTitle?: string
  episodeId?: number
  episodeNumber?: number
  episodeTitle?: string
  stage?: string
  subTab?: string
  focusedItem?: {
    kind: 'storyboard' | 'character' | 'character_styling' | 'scene' | 'prop'
    id: number
    parentId?: number
    number?: number
    name?: string
    promptPreview?: string
    hasMedia?: boolean
  } | null
  models?: {
    textModel?: string
    textConfigId?: number
    imageModel?: string
    imageConfigId?: number
    videoModel?: string
    videoConfigId?: number
    resolution?: string
  }
  attachments?: Array<{
    docId: string
    fileName: string
    charCount?: number
    chapterCount?: number
    titleGuess?: string
  }>
}

export interface AssistantStreamEvent {
  seq: number
  event: string
  data: Record<string, any>
  ts: number
}

interface ActiveRun {
  runId: string
  sessionId: number
  mode: AssistantMode
  abortController: AbortController
  activeDramaId?: number
  activeEpisodeIds: Set<number>
  emitter: EventEmitter
  buffer: AssistantStreamEvent[]
  nextSeq: number
  currentStepLabel: string
  textAcc: string
  reasoningAcc: string
  cards: AssistantCard[]
  toolCalls: Array<{ toolName: string; stepLabel: string; done?: boolean }>
  startedAt: number
  finished: boolean
}

const activeRuns = new Map<number, ActiveRun>()
const MAX_BUFFER_EVENTS = 400

const MODE_LABELS: Record<AssistantMode, string> = {
  advisor: '精修顾问',
  co_producer: '监制共创',
  autopilot: '全自动导演',
}

const TOOL_LABELS: Record<string, string> = {
  pds_doctor: '体检 AI 服务与配乐库',
  pds_discover_models: '实时探测可用模型',
  pds_set_default_model: '切换默认模型',
  pds_inspect_workspace: '读取当前页面与剧集上下文',
  pds_create_drama: '新建短剧项目',
  pds_create_episode: '新建剧集',
  pds_rewrite_script: '改写格式化短剧剧本',
  pds_update_prompt: '保存新提示词并生成对比卡片',
  pds_extract_assets: '提取角色、场景与道具资产',
  pds_regenerate_single_asset: '单点重抽指定资产图片',
  pds_generate_assets: '生成资产定妆图',
  pds_design_voices: '设计并绑定角色参考音色',
  pds_decompose_storyboards: '拆解高密度分镜与视频提示词',
  pds_refresh_video_prompts: '刷新分镜视频提示词',
  pds_review_shot_prompt: '审查并修复下一镜衔接提示词',
  pds_generate_storyboard_visual: '生成故事板 / 站位骨架图',
  pds_generate_videos: '生成分镜视频',
  pds_qa_assets: '运行资产三层质检',
  pds_qa_videos: '运行视频三层质检与逐页视觉审片',
  pds_inspect_visual: '调用多模态视觉模型审阅画面',
  pds_manage_bgm: '管理短剧配乐库',
  pds_patch_clip: '微调精剪时间线裁切',
  pds_render_final_cut: '渲染精剪成片 MP4',
  pds_manage_skills: '读取/管理扩展技能库',
  pds_read_document: '读取本地/上传的小说与剧本文档',
  pds_present_choices: '生成交互式选项选择框',
  run_episode_pipeline: '推进整集托管流水线',
  run_series_pipeline: '串行推进多集连载托管流水线',
  activate_enabled_skill: '激活已开启扩展技能',
  read_skill_reference: '读取技能参考文档',
}

function describeTool(toolName: string | null): string {
  if (!toolName) return '执行工具'
  return TOOL_LABELS[toolName] || toolName
}

function normalizeToolName(entry: any): string | null {
  return entry?.payload?.toolName
    || entry?.toolName
    || entry?.tool?.toolName
    || entry?.tool?.id
    || entry?.name
    || null
}

function safeParseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

export function serializeSessionRow(row: typeof schema.assistantSessions.$inferSelect) {
  const active = activeRuns.get(row.id)
  return {
    id: row.id,
    title: row.title,
    drama_id: row.dramaId ?? null,
    episode_id: row.episodeId ?? null,
    mode: (row.mode || 'advisor') as AssistantMode,
    status: active && !active.finished ? 'running' : (row.status || 'idle'),
    pending_checkpoint: safeParseJson<CheckpointCard | null>(row.pendingCheckpointJson, null),
    active_run: active && !active.finished
      ? {
          run_id: active.runId,
          step_label: active.currentStepLabel,
          text: active.textAcc,
          reasoning_text: active.reasoningAcc,
          tool_calls: active.toolCalls,
          cards: active.cards,
          started_at: active.startedAt,
        }
      : safeParseJson<any>(row.activeRunJson, null),
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  }
}

export function serializeMessageRow(row: typeof schema.assistantMessages.$inferSelect) {
  return {
    id: row.id,
    session_id: row.sessionId,
    role: row.role,
    content: row.content,
    mode: row.mode || null,
    page_context: safeParseJson<AssistantPageContext | null>(row.pageContextJson, null),
    cards: safeParseJson<AssistantCard[]>(row.cardsJson, []),
    tool_calls: safeParseJson<any[]>(row.toolCallsJson, []),
    reasoning_text: row.reasoningText || null,
    cost: safeParseJson<any>(row.costJson, null),
    created_at: row.createdAt,
  }
}

/** 进程启动时清理异常中断残留的 running 会话 */
export async function recoverStaleAssistantSessions() {
  try {
    await db.update(schema.assistantSessions)
      .set({ status: 'idle', activeRunJson: null, updatedAt: now() })
      .where(eq(schema.assistantSessions.status, 'running'))
  } catch { /* ignore during cold init */ }
}

function pushRunEvent(run: ActiveRun, event: string, data: Record<string, any>) {
  const item: AssistantStreamEvent = {
    seq: run.nextSeq++,
    event,
    data,
    ts: Date.now(),
  }
  run.buffer.push(item)
  if (run.buffer.length > MAX_BUFFER_EVENTS) {
    run.buffer.splice(0, run.buffer.length - MAX_BUFFER_EVENTS)
  }
  run.emitter.emit('evt', item)
}

function persistActiveRunSnapshot(run: ActiveRun) {
  const snapshot = JSON.stringify({
    run_id: run.runId,
    step_label: run.currentStepLabel,
    tool_calls: run.toolCalls.slice(-12),
    started_at: run.startedAt,
  })
  void db.update(schema.assistantSessions)
    .set({ activeRunJson: snapshot, updatedAt: now() })
    .where(eq(schema.assistantSessions.id, run.sessionId))
    .catch(() => {})
}

function buildPageContextPromptBlock(ctx: AssistantPageContext | undefined, mode: AssistantMode): string {
  const lines: string[] = [
    `[当前工作模式] ${MODE_LABELS[mode]} (${mode})`,
  ]
  if (mode === 'advisor') {
    lines.push('模式约束：仅执行用户当次明确指令（如改提示词、查状态、单镜重抽），严禁调用 run_episode_pipeline 或 run_series_pipeline 自动推进未授权的批量流水线。')
  } else if (mode === 'co_producer') {
    lines.push('模式约束：单集托管请调用 run_episode_pipeline；多集串行连载目标（如定目标做 N 集、做第 X~Y 集或继续做完剩余集数）请调用 run_series_pipeline，两者均会在「资产定妆与音色」及「分镜开拍前摘要」两处卡点自动暂停等待用户确认。')
  } else {
    lines.push('模式约束：全自动导演模式，单集托管请调用 run_episode_pipeline（phase="to_final" 或 "auto"）；若用户定下多集制作目标（如「做 10 集」「把第 2~5 集做完」「继续做完剩下的集数」），务必直接调用 run_series_pipeline 在单会话内由后端确定性循环一集接一集全链路串行出片。')
  }

  if (ctx) {
    lines.push(`[当前页面上下文] 页面=${ctx.label} (${ctx.pageType}) | 路由=${ctx.route}`)
    if (ctx.dramaId) lines.push(`当前剧目：ID=${ctx.dramaId}${ctx.dramaTitle ? `《${ctx.dramaTitle}》` : ''}`)
    if (ctx.episodeId) lines.push(`当前剧集：ID=${ctx.episodeId}${ctx.episodeNumber ? ` 第${ctx.episodeNumber}集` : ''}${ctx.episodeTitle ? `「${ctx.episodeTitle}」` : ''}`)
    if (ctx.stage) lines.push(`当前工作台阶段：${ctx.stage}${ctx.subTab ? ` / ${ctx.subTab}` : ''}`)
    if (ctx.focusedItem) {
      const f = ctx.focusedItem
      lines.push(
        `当前聚焦对象：kind=${f.kind}, id=${f.id}${f.parentId ? `, parent_id=${f.parentId}` : ''}${f.number ? `, 镜号=#${f.number}` : ''}${f.name ? `, 名称=「${f.name}」` : ''}${f.promptPreview ? `, 当前提示词摘要="${f.promptPreview.slice(0, 160)}"` : ''}`,
      )
    }
    if (Array.isArray(ctx.attachments) && ctx.attachments.length > 0) {
      lines.push('[本轮用户附带小说/剧本文档]')
      for (const att of ctx.attachments) {
        try {
          const { meta, text } = getStoredDocument(att.docId)
          const chPreview = meta.chapters.slice(0, 10).map(c => `${c.index}.${c.title}(${c.charCount}字)`).join(' | ')
          lines.push(`- 文档 doc_id=${meta.docId} | 文件名=《${meta.fileName}》 | 推测书名=《${meta.titleGuess}》 | 总字数=${meta.charCount}字 | 章节/段落数=${meta.chapterCount}`)
          if (chPreview) lines.push(`  目录摘要：${chPreview}`)
          lines.push(`  开篇正文节选：\n${text.slice(0, 1200)}`)
        } catch {
          lines.push(`- 文档 doc_id=${att.docId} | 文件名=《${att.fileName}》`)
        }
      }
      lines.push('文档使用指引：如需查看指定章节或按集切分预览，可调用 pds_read_document({ doc_id })；若用户在「全自动导演 / 监制共创」模式下要求拿该文档自动做 N 集（如「做 3 集看看」），直接调用 run_series_pipeline({ source_doc_id, target_total_episodes: N, drama_title }) 即可自动建剧、按原著切分各集剧本并严格逐集串行出成片！')
    }
  }
  return lines.join('\n')
}

export function getActiveRun(sessionId: number): ActiveRun | undefined {
  const run = activeRuns.get(sessionId)
  return run && !run.finished ? run : undefined
}

export function abortSessionRun(sessionId: number): boolean {
  const run = activeRuns.get(sessionId)
  const hadActiveRun = Boolean(run && !run.finished)
  if (run && !run.finished) {
    run.abortController.abort()
    for (const epId of run.activeEpisodeIds) {
      if (epId > 0) {
        try { cancelEpisodeVideoChain(epId) } catch { /* ignore */ }
      }
    }
    if (run.activeDramaId && run.activeDramaId > 0) {
      try { markSeriesPipelineStoppedByDrama(run.activeDramaId) } catch { /* ignore */ }
    }
    pushRunEvent(run, 'step', { label: '正在中止当前任务…' })
    pushRunEvent(run, 'ui-refresh', {
      ...(run.activeDramaId ? { dramaId: run.activeDramaId } : {}),
    })
  } else {
    // 无活跃内存任务但库里可能滞留 running（例如刚重启服务），强制复位为 idle
    void db.update(schema.assistantSessions)
      .set({ status: 'idle', updatedAt: now() })
      .where(eq(schema.assistantSessions.id, sessionId))
      .catch(() => {})
  }
  // 兜底联动：即使当前 run 尚未记录到具体 episodeId，也按会话归属的 episodeId/dramaId 取消在途视频链与多集连载标记
  void db.select({
    dramaId: schema.assistantSessions.dramaId,
    episodeId: schema.assistantSessions.episodeId,
  }).from(schema.assistantSessions)
    .where(eq(schema.assistantSessions.id, sessionId))
    .then(([sess]) => {
      if (sess?.episodeId && sess.episodeId > 0) {
        try { cancelEpisodeVideoChain(sess.episodeId) } catch { /* ignore */ }
      }
      if (sess?.dramaId && sess.dramaId > 0) {
        try { markSeriesPipelineStoppedByDrama(sess.dramaId) } catch { /* ignore */ }
      }
    })
    .catch(() => {})
  return hadActiveRun
}

export function subscribeSessionEvents(
  sessionId: number,
  listener: (evt: AssistantStreamEvent) => void,
): { replay: AssistantStreamEvent[]; unsubscribe: () => void } {
  const run = activeRuns.get(sessionId)
  if (!run) {
    return { replay: [], unsubscribe: () => {} }
  }
  const replay = [...run.buffer]
  run.emitter.on('evt', listener)
  return {
    replay,
    unsubscribe: () => {
      run.emitter.off('evt', listener)
    },
  }
}

export async function startAssistantMessageRun(params: {
  sessionId: number
  userContent: string
  pageContext?: AssistantPageContext
  modeOverride?: AssistantMode
  modelOverride?: string
  textConfigId?: number
}) {
  const [session] = await db.select().from(schema.assistantSessions)
    .where(eq(schema.assistantSessions.id, params.sessionId))
  if (!session) throw new Error('会话不存在')

  if (getActiveRun(params.sessionId)) {
    throw new Error('当前会话正在执行任务，请等待完成或先中止当前任务')
  }

  const mode: AssistantMode = params.modeOverride || (session.mode as AssistantMode) || 'advisor'
  // 页面上下文优先且按页面类型严格收敛，避免退回剧集列表页或首页时串用旧会话残留的 episodeId/dramaId
  const dramaId = params.pageContext
    ? ((params.pageContext.pageType === 'drama_detail' || params.pageContext.pageType === 'episode_studio')
        ? (params.pageContext.dramaId ?? 0)
        : 0)
    : (session.dramaId ?? 0)
  const episodeId = params.pageContext
    ? (params.pageContext.pageType === 'episode_studio' ? (params.pageContext.episodeId ?? 0) : 0)
    : (session.episodeId ?? 0)
  const ts = now()

  // 1. 写入用户消息
  const insertRes = await db.insert(schema.assistantMessages).values({
    sessionId: params.sessionId,
    role: 'user',
    content: params.userContent,
    mode,
    pageContextJson: params.pageContext ? JSON.stringify(params.pageContext) : null,
    createdAt: ts,
  })
  const userMessageId = getInsertId(insertRes)
  const [userMsgRow] = await db.select().from(schema.assistantMessages).where(eq(schema.assistantMessages.id, userMessageId))

  // 若会话仍是默认标题，首条用户消息自动命名
  const nextTitle = session.title === '新对话'
    ? params.userContent.replace(/\s+/g, ' ').trim().slice(0, 24) || '新对话'
    : session.title

  await db.update(schema.assistantSessions)
    .set({
      title: nextTitle,
      mode,
      status: 'running',
      dramaId: dramaId > 0 ? dramaId : session.dramaId,
      episodeId: episodeId > 0 ? episodeId : session.episodeId,
      pendingCheckpointJson: null,
      updatedAt: ts,
    })
    .where(eq(schema.assistantSessions.id, params.sessionId))

  // 2. 创建后台独立运行实例
  const runId = crypto.randomUUID()
  const run: ActiveRun = {
    runId,
    sessionId: params.sessionId,
    mode,
    abortController: new AbortController(),
    activeDramaId: (dramaId > 0 ? dramaId : (session.dramaId ?? 0)) || undefined,
    activeEpisodeIds: new Set(
      [episodeId, session.episodeId ?? 0].filter((n): n is number => Number.isInteger(n) && n > 0),
    ),
    emitter: new EventEmitter(),
    buffer: [],
    nextSeq: 1,
    currentStepLabel: '正在理解当前页面上下文…',
    textAcc: '',
    reasoningAcc: '',
    cards: [],
    toolCalls: [],
    startedAt: Date.now(),
    finished: false,
  }
  run.emitter.setMaxListeners(50)
  activeRuns.set(params.sessionId, run)

  pushRunEvent(run, 'run-start', {
    run_id: runId,
    session_id: params.sessionId,
    mode,
    step_label: run.currentStepLabel,
  })
  persistActiveRunSnapshot(run)

  // 3. 后台异步执行 Agent（与当前 HTTP 请求完全解耦）
  void executeAgentRunInBackground(run, {
    dramaId,
    episodeId,
    pageContext: params.pageContext,
    modelOverride: params.modelOverride || params.pageContext?.models?.textModel,
    textConfigId: params.textConfigId || params.pageContext?.models?.textConfigId,
  })

  const [updatedSession] = await db.select().from(schema.assistantSessions)
    .where(eq(schema.assistantSessions.id, params.sessionId))

  return {
    run_id: runId,
    session: serializeSessionRow(updatedSession),
    user_message: serializeMessageRow(userMsgRow),
  }
}

async function executeAgentRunInBackground(
  run: ActiveRun,
  opts: {
    dramaId: number
    episodeId: number
    pageContext?: AssistantPageContext
    modelOverride?: string
    textConfigId?: number
  },
) {
  const startTime = performance.now()
  logTaskStart('GlobalAssistant', `session#${run.sessionId}`, {
    mode: run.mode,
    dramaId: opts.dramaId || undefined,
    episodeId: opts.episodeId || undefined,
    pageType: opts.pageContext?.pageType,
  })

  const callbacks: AssistantDirectorCallbacks = {
    abortSignal: run.abortController.signal,
    onProgress: (label, detail) => {
      if (run.abortController.signal.aborted) return
      if (detail?.episodeId && Number(detail.episodeId) > 0) run.activeEpisodeIds.add(Number(detail.episodeId))
      if (detail?.dramaId && Number(detail.dramaId) > 0) run.activeDramaId = Number(detail.dramaId)
      run.currentStepLabel = label
      pushRunEvent(run, 'step-progress', { label, ...(detail || {}) })
      persistActiveRunSnapshot(run)
    },
    onCard: (card) => {
      if (run.abortController.signal.aborted) return
      run.cards.push(card)
      pushRunEvent(run, card.type === 'checkpoint' ? 'checkpoint' : 'card', { card })
    },
    onRefresh: (scope) => {
      if (run.abortController.signal.aborted) return
      if (scope?.episodeId && Number(scope.episodeId) > 0) run.activeEpisodeIds.add(Number(scope.episodeId))
      if (scope?.dramaId && Number(scope.dramaId) > 0) run.activeDramaId = Number(scope.dramaId)
      pushRunEvent(run, 'ui-refresh', scope)
    },
  }

  try {
    const agent = mastra.getAgent('studio_director')
    if (!agent) throw new Error('全局导演助手 Agent (studio_director) 未注册')

    const historyRows = await db.select().from(schema.assistantMessages)
      .where(eq(schema.assistantMessages.sessionId, run.sessionId))
      .orderBy(desc(schema.assistantMessages.id))
      .limit(16)
    const orderedHistory = historyRows.reverse()
    const contextPrefix = buildPageContextPromptBlock(opts.pageContext, run.mode)

    const messages = orderedHistory.map((m, idx) => {
      const role = m.role === 'assistant' ? 'assistant' : 'user'
      const isLastUser = idx === orderedHistory.length - 1 && role === 'user'
      return {
        role: role as 'user' | 'assistant',
        content: isLastUser ? `${contextPrefix}\n\n[用户指令]\n${m.content}` : m.content,
      }
    })

    let lastThinkingEmitAt = 0
    const requestContext = buildAgentRequestContext({
      dramaId: opts.dramaId,
      episodeId: opts.episodeId,
      modelOverride: opts.modelOverride,
      textConfigId: opts.textConfigId,
      videoModel: opts.pageContext?.models?.videoModel || undefined,
      videoConfigId: opts.pageContext?.models?.videoConfigId || undefined,
      assistantMode: run.mode,
      pageContext: opts.pageContext,
      assistantCallbacks: callbacks,
      onReasoningProgress: ({ stepReasoningChars, totalReasoningChars, fullText }) => {
        if (run.abortController.signal.aborted) return
        if (typeof fullText === 'string' && fullText.length > 0) {
          run.reasoningAcc = fullText
        }
        const nowMs = Date.now()
        if (lastThinkingEmitAt > 0 && nowMs - lastThinkingEmitAt < 250) return
        lastThinkingEmitAt = nowMs
        pushRunEvent(run, 'thinking', {
          stepReasoningChars,
          totalReasoningChars,
          text: run.reasoningAcc,
        })
      },
    })

    const agentStream = await agent.stream(messages as any, {
      maxSteps: 30,
      requestContext,
      abortSignal: run.abortController.signal,
    } as any)

    let needParagraphBreak = false
    for await (const chunk of agentStream.fullStream as AsyncIterable<any>) {
      if (run.abortController.signal.aborted) break
      const chunkType = chunk?.type || ''

      if (chunkType === 'text-delta') {
        const delta = chunk?.payload?.text ?? chunk?.textDelta ?? ''
        if (delta) {
          if (needParagraphBreak && run.textAcc.length > 0 && !run.textAcc.endsWith('\n')) {
            const sep = delta.startsWith('\n') ? '\n' : '\n\n'
            run.textAcc += sep
            pushRunEvent(run, 'text-delta', { delta: sep })
          }
          needParagraphBreak = false
          run.textAcc += delta
          pushRunEvent(run, 'text-delta', { delta })
        }
      } else if (chunkType === 'reasoning' || chunkType === 'reasoning-delta') {
        const rDelta = chunk?.payload?.text ?? chunk?.textDelta ?? chunk?.delta ?? ''
        const trace = getReasoningTraceFromRC(requestContext)
        if (typeof rDelta === 'string' && rDelta.length > 0 && !trace.tappedInFetch) {
          notifyReasoningProgress(requestContext, trace.totalReasoningChars + rDelta.length, rDelta.length, rDelta, false)
        }
      } else if (chunkType === 'tool-call') {
        if (run.textAcc.length > 0) needParagraphBreak = true
        const toolName = normalizeToolName(chunk) || 'tool'
        const stepLabel = describeTool(toolName)
        run.currentStepLabel = stepLabel
        run.toolCalls.push({ toolName, stepLabel, done: false })
        pushRunEvent(run, 'tool-call', { toolName, stepLabel })
        persistActiveRunSnapshot(run)
      } else if (chunkType === 'tool-result') {
        const toolName = normalizeToolName(chunk) || 'tool'
        const stepLabel = describeTool(toolName)
        const pendingItem = [...run.toolCalls].reverse().find(t => t.toolName === toolName && !t.done)
        if (pendingItem) pendingItem.done = true
        pushRunEvent(run, 'tool-result', { toolName, stepLabel })
      }
    }

    const pendingCheckpoint = [...run.cards].reverse().find(c => c.type === 'checkpoint') as CheckpointCard | undefined
    // 兜底提取部分模型混在正文中的 <think>...</think> 块，归入可折叠深度思考区
    let cleanedText = run.textAcc
    const inlineThinkParts: string[] = []
    cleanedText = cleanedText.replace(/<think>([\s\S]*?)<\/think>/gi, (_m, inner) => {
      const t = String(inner || '').trim()
      if (t) inlineThinkParts.push(t)
      return ''
    }).trim()

    const traceAfter = getReasoningTraceFromRC(requestContext)
    const combinedReasoning = [traceAfter.text || run.reasoningAcc, ...inlineThinkParts]
      .map(s => String(s || '').trim())
      .filter(Boolean)
      .join('\n\n')

    const finalContent = cleanedText || (
      pendingCheckpoint
        ? `已推进至【${pendingCheckpoint.title}】，请审阅下方卡片后确认是否继续。`
        : '已完成本次操作。'
    )

    const invokedSkills = getInvokedSkillsFromRC(requestContext)
    const finalStatus = run.abortController.signal.aborted
      ? 'idle'
      : (pendingCheckpoint ? 'awaiting_confirmation' : 'idle')

    const ts = now()
    const msgInsert = await db.insert(schema.assistantMessages).values({
      sessionId: run.sessionId,
      role: 'assistant',
      content: run.abortController.signal.aborted ? `${finalContent}\n\n（已手动中止）` : finalContent,
      mode: run.mode,
      cardsJson: run.cards.length ? JSON.stringify(run.cards) : null,
      toolCallsJson: run.toolCalls.length ? JSON.stringify(run.toolCalls) : null,
      reasoningText: combinedReasoning || null,
      costJson: invokedSkills.length ? JSON.stringify({ invokedSkills }) : null,
      createdAt: ts,
    })
    const msgId = getInsertId(msgInsert)
    const [assistantMsg] = await db.select().from(schema.assistantMessages).where(eq(schema.assistantMessages.id, msgId))

    await db.update(schema.assistantSessions)
      .set({
        status: finalStatus,
        pendingCheckpointJson: pendingCheckpoint ? JSON.stringify(pendingCheckpoint) : null,
        activeRunJson: null,
        updatedAt: ts,
      })
      .where(eq(schema.assistantSessions.id, run.sessionId))

    const elapsed = ((performance.now() - startTime) / 1000).toFixed(1)
    logTaskSuccess('GlobalAssistant', `session#${run.sessionId}`, { elapsedSeconds: elapsed, status: finalStatus })

    run.finished = true
    pushRunEvent(run, 'run-done', {
      run_id: run.runId,
      status: finalStatus,
      message: serializeMessageRow(assistantMsg),
      pending_checkpoint: pendingCheckpoint || null,
    })
  } catch (err: any) {
    const aborted = run.abortController.signal.aborted
    const errMsg = aborted ? '任务已手动中止。' : (err?.message || '全局导演助手执行失败')
    const ts = now()

    const msgInsert = await db.insert(schema.assistantMessages).values({
      sessionId: run.sessionId,
      role: 'assistant',
      content: aborted ? (run.textAcc ? `${run.textAcc}\n\n（已手动中止）` : '任务已手动中止。') : `执行中断：${errMsg}`,
      mode: run.mode,
      cardsJson: run.cards.length ? JSON.stringify(run.cards) : null,
      toolCallsJson: run.toolCalls.length ? JSON.stringify(run.toolCalls) : null,
      createdAt: ts,
    })
    const msgId = getInsertId(msgInsert)
    const [assistantMsg] = await db.select().from(schema.assistantMessages).where(eq(schema.assistantMessages.id, msgId))

    const nextStatus = aborted ? 'idle' : 'error'
    await db.update(schema.assistantSessions)
      .set({ status: nextStatus, activeRunJson: null, updatedAt: ts })
      .where(eq(schema.assistantSessions.id, run.sessionId))

    logTaskError('GlobalAssistant', `session#${run.sessionId}`, { error: errMsg })
    run.finished = true
    pushRunEvent(run, 'run-error', {
      run_id: run.runId,
      aborted,
      message: errMsg,
      assistant_message: serializeMessageRow(assistantMsg),
    })
  } finally {
    setTimeout(() => {
      if (activeRuns.get(run.sessionId)?.runId === run.runId) {
        activeRuns.delete(run.sessionId)
      }
    }, 30_000)
  }
}

/** 处理「监制共创」卡点确认按钮：一键批准继续推进下一阶段，或带修改意见交给 Agent 调整 */
export async function handleCheckpointAction(params: {
  sessionId: number
  action: 'approve' | 'feedback'
  feedback?: string
  pageContext?: AssistantPageContext
  modelOverride?: string
  textConfigId?: number
}) {
  const [session] = await db.select().from(schema.assistantSessions)
    .where(eq(schema.assistantSessions.id, params.sessionId))
  if (!session) throw new Error('会话不存在')

  const pending = safeParseJson<CheckpointCard | null>(session.pendingCheckpointJson, null)
  if (params.action === 'feedback') {
    const text = (params.feedback || '').trim()
    if (!text) throw new Error('请填写需要调整的意见')
    return startAssistantMessageRun({
      sessionId: params.sessionId,
      userContent: `针对【${pending?.title || '当前卡点'}】的调整意见：${text}`,
      pageContext: params.pageContext,
      modelOverride: params.modelOverride,
      textConfigId: params.textConfigId,
    })
  }

  if (!pending) {
    return startAssistantMessageRun({
      sessionId: params.sessionId,
      userContent: '确认无误，请继续推进下一步流水线。',
      pageContext: params.pageContext,
      modelOverride: params.modelOverride,
      textConfigId: params.textConfigId,
    })
  }

  if (getActiveRun(params.sessionId)) {
    throw new Error('当前会话正在执行任务，请稍候')
  }

  const ts = now()
  const mode: AssistantMode = (session.mode as AssistantMode) || 'co_producer'
  const userInsert = await db.insert(schema.assistantMessages).values({
    sessionId: params.sessionId,
    role: 'user',
    content: `✅ 已确认【${pending.title}】，继续推进下一阶段。`,
    mode,
    pageContextJson: params.pageContext ? JSON.stringify(params.pageContext) : null,
    createdAt: ts,
  })
  const userMsgId = getInsertId(userInsert)
  const [userMsgRow] = await db.select().from(schema.assistantMessages).where(eq(schema.assistantMessages.id, userMsgId))

  await db.update(schema.assistantSessions)
    .set({ status: 'running', pendingCheckpointJson: null, updatedAt: ts })
    .where(eq(schema.assistantSessions.id, params.sessionId))

  const runId = crypto.randomUUID()
  const run: ActiveRun = {
    runId,
    sessionId: params.sessionId,
    mode,
    abortController: new AbortController(),
    activeDramaId: pending.dramaId || session.dramaId || undefined,
    activeEpisodeIds: new Set(
      [pending.episodeId, session.episodeId ?? 0].filter((n): n is number => Number.isInteger(n) && n > 0),
    ),
    emitter: new EventEmitter(),
    buffer: [],
    nextSeq: 1,
    currentStepLabel: `已确认，正在继续推进（${pending.resumePhase || 'to_final'}）…`,
    textAcc: '',
    reasoningAcc: '',
    cards: [],
    toolCalls: [{ toolName: 'run_episode_pipeline', stepLabel: '继续推进托管流水线', done: false }],
    startedAt: Date.now(),
    finished: false,
  }
  run.emitter.setMaxListeners(50)
  activeRuns.set(params.sessionId, run)
  pushRunEvent(run, 'run-start', { run_id: runId, session_id: params.sessionId, mode, step_label: run.currentStepLabel })
  persistActiveRunSnapshot(run)

  void (async () => {
    const callbacks: AssistantDirectorCallbacks = {
      abortSignal: run.abortController.signal,
      onProgress: (label, detail) => {
        if (detail?.episodeId && Number(detail.episodeId) > 0) run.activeEpisodeIds.add(Number(detail.episodeId))
        if (detail?.dramaId && Number(detail.dramaId) > 0) run.activeDramaId = Number(detail.dramaId)
        run.currentStepLabel = label
        pushRunEvent(run, 'step-progress', { label, ...(detail || {}) })
        persistActiveRunSnapshot(run)
      },
      onCard: (card) => {
        if (card.type === 'checkpoint' && pending.seriesContext && !card.seriesContext) {
          card.seriesContext = pending.seriesContext
        }
        run.cards.push(card)
        pushRunEvent(run, card.type === 'checkpoint' ? 'checkpoint' : 'card', { card })
      },
      onRefresh: (scope) => {
        if (scope?.episodeId && Number(scope.episodeId) > 0) run.activeEpisodeIds.add(Number(scope.episodeId))
        if (scope?.dramaId && Number(scope.dramaId) > 0) run.activeDramaId = Number(scope.dramaId)
        pushRunEvent(run, 'ui-refresh', scope)
      },
    }
    try {
      const effectiveMode = mode === 'advisor' ? 'co_producer' : mode
      const nextPhase = pending.resumePhase === 'to_storyboard_ready' ? 'to_storyboard_ready' : 'to_final'
      let res: any = await pdsAdvancePipeline({
        episodeId: pending.episodeId,
        mode: effectiveMode,
        phase: nextPhase,
      }, callbacks)

      // 若本卡点隶属于多集连载目标，当前集完成后自动无缝接续剩余集数
      if (res?.status === 'completed' && pending.seriesContext) {
        res = await pdsRunSeriesPipeline({
          dramaId: pending.seriesContext.dramaId,
          mode: effectiveMode,
          targetTotalEpisodes: pending.seriesContext.targetTotalEpisodes,
          startEpisodeNumber: pending.seriesContext.startEpisodeNumber,
          endEpisodeNumber: pending.seriesContext.endEpisodeNumber,
          episodeIds: pending.seriesContext.episodeIds,
          storyPremise: pending.seriesContext.storyPremise,
          sourceDocId: pending.seriesContext.sourceDocId,
          episodePlans: pending.seriesContext.episodePlans,
        }, callbacks)
      }
      run.toolCalls[0].done = true

      const nextCp = [...run.cards].reverse().find(c => c.type === 'checkpoint') as CheckpointCard | undefined
      const content = nextCp
        ? `已推进至【${nextCp.title}】，请查看下方卡片确认后再继续。`
        : (res?.status === 'completed'
          ? (pending.seriesContext && res?.target_total_episodes > 1
            ? `🎉 多集连载目标（共 ${res.target_total_episodes} 集）已全部串行制作并渲染完成！`
            : '🎉 本集视频生成、质检、剪辑抢救与精剪成片渲染已全部完成，请在下方直接预览成片！')
          : '当前阶段已推进完成。')

      const doneTs = now()
      const finalStatus = nextCp ? 'awaiting_confirmation' : 'idle'
      const msgInsert = await db.insert(schema.assistantMessages).values({
        sessionId: run.sessionId,
        role: 'assistant',
        content,
        mode,
        cardsJson: run.cards.length ? JSON.stringify(run.cards) : null,
        toolCallsJson: JSON.stringify(run.toolCalls),
        createdAt: doneTs,
      })
      const [assistantMsg] = await db.select().from(schema.assistantMessages).where(eq(schema.assistantMessages.id, getInsertId(msgInsert)))
      await db.update(schema.assistantSessions)
        .set({
          status: finalStatus,
          pendingCheckpointJson: nextCp ? JSON.stringify(nextCp) : null,
          activeRunJson: null,
          updatedAt: doneTs,
        })
        .where(eq(schema.assistantSessions.id, run.sessionId))

      run.finished = true
      pushRunEvent(run, 'run-done', {
        run_id: runId,
        status: finalStatus,
        message: serializeMessageRow(assistantMsg),
        pending_checkpoint: nextCp || null,
      })
    } catch (err: any) {
      const errMsg = err?.message || '继续推进失败'
      const doneTs = now()
      const msgInsert = await db.insert(schema.assistantMessages).values({
        sessionId: run.sessionId,
        role: 'assistant',
        content: `继续推进中断：${errMsg}`,
        mode,
        cardsJson: run.cards.length ? JSON.stringify(run.cards) : null,
        toolCallsJson: JSON.stringify(run.toolCalls),
        createdAt: doneTs,
      })
      const [assistantMsg] = await db.select().from(schema.assistantMessages).where(eq(schema.assistantMessages.id, getInsertId(msgInsert)))
      await db.update(schema.assistantSessions)
        .set({ status: 'error', activeRunJson: null, updatedAt: doneTs })
        .where(eq(schema.assistantSessions.id, run.sessionId))
      run.finished = true
      pushRunEvent(run, 'run-error', {
        run_id: runId,
        message: errMsg,
        assistant_message: serializeMessageRow(assistantMsg),
      })
    } finally {
      setTimeout(() => {
        if (activeRuns.get(run.sessionId)?.runId === run.runId) activeRuns.delete(run.sessionId)
      }, 30_000)
    }
  })()

  const [updatedSession] = await db.select().from(schema.assistantSessions)
    .where(eq(schema.assistantSessions.id, params.sessionId))

  return {
    run_id: runId,
    session: serializeSessionRow(updatedSession),
    user_message: serializeMessageRow(userMsgRow),
  }
}

export async function listSessionMessages(sessionId: number) {
  const rows = await db.select().from(schema.assistantMessages)
    .where(eq(schema.assistantMessages.sessionId, sessionId))
    .orderBy(asc(schema.assistantMessages.id))
  return rows.map(serializeMessageRow)
}
