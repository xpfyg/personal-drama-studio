/**
 * 全局 PDS 导演助手路由（/api/v1/assistant/*）
 *
 * 提供：
 * - 多会话持久化 CRUD（按剧目自动关联 + 全局会话）
 * - 后台独立消息运行与「监制共创」卡点一键确认/调整
 * - 断线可重连的 SSE 实时事件流（前端断开不会中止后台托管任务）
 * - 提示词对比卡片的一键撤销回退 & 一键重抽接口
 */
import { Hono } from 'hono'
import { streamSSE } from 'hono/streaming'
import { desc, eq, inArray } from 'drizzle-orm'
import { db, getInsertId, schema } from '../db/index.js'
import { badRequest, notFound, now, success } from '../utils/response.js'
import {
  abortSessionRun,
  getActiveRun,
  handleCheckpointAction,
  listSessionMessages,
  serializeSessionRow,
  startAssistantMessageRun,
  subscribeSessionEvents,
  type AssistantPageContext,
  type AssistantStreamEvent,
} from '../services/assistant-runner.js'
import {
  regenerateFromPromptDiff,
  revertPromptDiff,
  type AssistantMode,
  type PromptDiffTargetKind,
} from '../services/pds-director.js'
import { ingestDocumentFromBuffer } from '../services/document-reader.js'

const app = new Hono()

const VALID_MODES = new Set<AssistantMode>(['advisor', 'co_producer', 'autopilot'])

// GET /assistant/sessions?drama_id=...
app.get('/sessions', async (c) => {
  const dramaIdParam = c.req.query('drama_id')
  const dramaId = dramaIdParam ? Number(dramaIdParam) : null

  const all = await db.select().from(schema.assistantSessions)
    .orderBy(desc(schema.assistantSessions.updatedAt), desc(schema.assistantSessions.id))
    .limit(50)

  const serialized = all.map(serializeSessionRow)
  const dramaSessions = dramaId && Number.isFinite(dramaId)
    ? serialized.filter(s => Number(s.drama_id) === dramaId)
    : []

  return success(c, {
    sessions: serialized,
    recommended_session_id: dramaSessions[0]?.id ?? serialized[0]?.id ?? null,
  })
})

// POST /assistant/sessions
app.post('/sessions', async (c) => {
  const body = await c.req.json().catch(() => ({}))
  const mode: AssistantMode = VALID_MODES.has(body.mode) ? body.mode : 'advisor'
  const dramaId = Number(body.drama_id) > 0 ? Number(body.drama_id) : null
  const episodeId = Number(body.episode_id) > 0 ? Number(body.episode_id) : null
  const title = typeof body.title === 'string' && body.title.trim() ? body.title.trim().slice(0, 60) : '新对话'
  const ts = now()

  const res = await db.insert(schema.assistantSessions).values({
    title,
    dramaId,
    episodeId,
    mode,
    status: 'idle',
    createdAt: ts,
    updatedAt: ts,
  })
  const id = getInsertId(res)
  const [row] = await db.select().from(schema.assistantSessions).where(eq(schema.assistantSessions.id, id))
  return success(c, serializeSessionRow(row))
})

// GET /assistant/sessions/:id
app.get('/sessions/:id', async (c) => {
  const id = Number(c.req.param('id'))
  if (!Number.isInteger(id) || id <= 0) return badRequest(c, '无效的会话 ID')

  const [row] = await db.select().from(schema.assistantSessions).where(eq(schema.assistantSessions.id, id))
  if (!row) return notFound(c, '会话不存在')

  const messages = await listSessionMessages(id)
  return success(c, {
    session: serializeSessionRow(row),
    messages,
  })
})

// PATCH /assistant/sessions/:id
app.patch('/sessions/:id', async (c) => {
  const id = Number(c.req.param('id'))
  if (!Number.isInteger(id) || id <= 0) return badRequest(c, '无效的会话 ID')

  const [existing] = await db.select().from(schema.assistantSessions).where(eq(schema.assistantSessions.id, id))
  if (!existing) return notFound(c, '会话不存在')

  const body = await c.req.json().catch(() => ({}))
  const patch: Record<string, any> = { updatedAt: now() }
  if (typeof body.title === 'string' && body.title.trim()) patch.title = body.title.trim().slice(0, 60)
  if (VALID_MODES.has(body.mode)) patch.mode = body.mode
  if (body.drama_id !== undefined) patch.dramaId = Number(body.drama_id) > 0 ? Number(body.drama_id) : null
  if (body.episode_id !== undefined) patch.episodeId = Number(body.episode_id) > 0 ? Number(body.episode_id) : null

  await db.update(schema.assistantSessions).set(patch).where(eq(schema.assistantSessions.id, id))
  const [updated] = await db.select().from(schema.assistantSessions).where(eq(schema.assistantSessions.id, id))
  return success(c, serializeSessionRow(updated))
})

// DELETE /assistant/sessions/:id
app.delete('/sessions/:id', async (c) => {
  const id = Number(c.req.param('id'))
  if (!Number.isInteger(id) || id <= 0) return badRequest(c, '无效的会话 ID')

  abortSessionRun(id)
  await db.delete(schema.assistantMessages).where(eq(schema.assistantMessages.sessionId, id))
  await db.delete(schema.assistantSessions).where(eq(schema.assistantSessions.id, id))
  return success(c, { deleted_id: id })
})

// DELETE /assistant/sessions?drama_id=...&keep_id=... — 批量清空历史会话
app.delete('/sessions', async (c) => {
  const dramaIdParam = c.req.query('drama_id')
  const keepIdParam = c.req.query('keep_id')
  const dramaId = dramaIdParam ? Number(dramaIdParam) : null
  const keepId = keepIdParam ? Number(keepIdParam) : null

  const rows = dramaId && Number.isFinite(dramaId) && dramaId > 0
    ? await db.select({ id: schema.assistantSessions.id }).from(schema.assistantSessions).where(eq(schema.assistantSessions.dramaId, dramaId))
    : await db.select({ id: schema.assistantSessions.id }).from(schema.assistantSessions)

  const targetIds = rows
    .map(r => r.id)
    .filter(id => !(keepId && Number.isFinite(keepId) && id === keepId))

  if (targetIds.length > 0) {
    for (const id of targetIds) {
      abortSessionRun(id)
    }
    await db.delete(schema.assistantMessages).where(inArray(schema.assistantMessages.sessionId, targetIds))
    await db.delete(schema.assistantSessions).where(inArray(schema.assistantSessions.id, targetIds))
  }

  return success(c, {
    deleted_count: targetIds.length,
    deleted_ids: targetIds,
  })
})

// POST /assistant/documents/upload — 上传并解析本地小说/剧本文档（.txt/.md/.docx/.pdf/.rtf/.html）
app.post('/documents/upload', async (c) => {
  try {
    const form = await c.req.formData()
    const fileEntry = form.get('file')
    if (!fileEntry || typeof fileEntry === 'string' || typeof (fileEntry as any).arrayBuffer !== 'function') {
      return badRequest(c, '请上传有效的文档文件（form 字段名需为 file）')
    }
    const file = fileEntry as File
    const buf = Buffer.from(await file.arrayBuffer())
    const meta = ingestDocumentFromBuffer(buf, file.name || 'document.txt')
    return success(c, {
      doc_id: meta.docId,
      file_name: meta.fileName,
      ext: meta.ext,
      size_bytes: meta.sizeBytes,
      char_count: meta.charCount,
      chapter_count: meta.chapterCount,
      title_guess: meta.titleGuess,
      chapters: meta.chapters.slice(0, 30).map(ch => ({
        index: ch.index,
        title: ch.title,
        char_count: ch.charCount,
      })),
      preview: meta.preview,
    })
  } catch (err: any) {
    return badRequest(c, err?.message || '文档解析失败')
  }
})

// POST /assistant/sessions/:id/messages
app.post('/sessions/:id/messages', async (c) => {
  const id = Number(c.req.param('id'))
  if (!Number.isInteger(id) || id <= 0) return badRequest(c, '无效的会话 ID')

  const body = await c.req.json().catch(() => ({}))
  const rawAttachments = Array.isArray(body.attachments)
    ? body.attachments
      .filter((a: any) => a && typeof (a.docId || a.doc_id) === 'string')
      .map((a: any) => ({
        docId: String(a.docId || a.doc_id).trim(),
        fileName: String(a.fileName || a.file_name || '未命名文档').trim(),
        charCount: Number(a.charCount ?? a.char_count ?? 0) || undefined,
        chapterCount: Number(a.chapterCount ?? a.chapter_count ?? 0) || undefined,
        titleGuess: typeof (a.titleGuess || a.title_guess) === 'string' ? String(a.titleGuess || a.title_guess) : undefined,
      }))
    : []
  const rawContent = String(body.content || body.message || '').trim()
  const content = rawContent || (rawAttachments.length > 0 ? `请读取我上传的文档《${rawAttachments[0].fileName}》，按内容规划并推进制作。` : '')
  if (!content) return badRequest(c, '消息内容不能为空')

  const modeOverride = VALID_MODES.has(body.mode) ? (body.mode as AssistantMode) : undefined
  const basePageContext = (body.page_context && typeof body.page_context === 'object')
    ? (body.page_context as AssistantPageContext)
    : undefined
  const pageContext: AssistantPageContext | undefined = rawAttachments.length > 0
    ? {
        ...(basePageContext || { pageType: 'other', route: '/', label: '工作台' }),
        attachments: rawAttachments,
      }
    : basePageContext

  try {
    const result = await startAssistantMessageRun({
      sessionId: id,
      userContent: content,
      pageContext,
      modeOverride,
      modelOverride: typeof body.model === 'string' ? body.model : undefined,
      textConfigId: Number(body.config_id) > 0 ? Number(body.config_id) : undefined,
    })
    return success(c, result)
  } catch (err: any) {
    return badRequest(c, err?.message || '启动助手对话失败')
  }
})

// POST /assistant/sessions/:id/checkpoint-action
app.post('/sessions/:id/checkpoint-action', async (c) => {
  const id = Number(c.req.param('id'))
  if (!Number.isInteger(id) || id <= 0) return badRequest(c, '无效的会话 ID')

  const body = await c.req.json().catch(() => ({}))
  const action = body.action === 'feedback' ? 'feedback' : 'approve'
  const feedback = typeof body.feedback === 'string' ? body.feedback : undefined
  const pageContext = (body.page_context && typeof body.page_context === 'object')
    ? (body.page_context as AssistantPageContext)
    : undefined

  try {
    const result = await handleCheckpointAction({
      sessionId: id,
      action,
      feedback,
      pageContext,
      modelOverride: typeof body.model === 'string' ? body.model : undefined,
      textConfigId: Number(body.config_id) > 0 ? Number(body.config_id) : undefined,
    })
    return success(c, result)
  } catch (err: any) {
    return badRequest(c, err?.message || '处理卡点操作失败')
  }
})

// POST /assistant/sessions/:id/abort
app.post('/sessions/:id/abort', async (c) => {
  const id = Number(c.req.param('id'))
  if (!Number.isInteger(id) || id <= 0) return badRequest(c, '无效的会话 ID')
  const aborted = abortSessionRun(id)
  return success(c, { session_id: id, aborted })
})

// GET /assistant/sessions/:id/events — 断线可重连 SSE 实时事件流
app.get('/sessions/:id/events', async (c) => {
  const id = Number(c.req.param('id'))
  if (!Number.isInteger(id) || id <= 0) return badRequest(c, '无效的会话 ID')

  const [row] = await db.select().from(schema.assistantSessions).where(eq(schema.assistantSessions.id, id))
  if (!row) return notFound(c, '会话不存在')

  const afterSeq = Number(c.req.query('after_seq') || 0)

  return streamSSE(c, async (stream) => {
    let closed = false
    let resolveDone: (() => void) | null = null

    stream.onAbort(() => {
      closed = true
      resolveDone?.()
    })

    const heartbeat = setInterval(() => {
      if (closed) return
      void stream.writeSSE({ event: 'ping', data: JSON.stringify({ ts: Date.now() }) }).catch(() => {})
    }, 15_000)

    try {
      await stream.writeSSE({
        event: 'session-state',
        data: JSON.stringify({ session: serializeSessionRow(row) }),
      })

      const writeEvent = async (evt: AssistantStreamEvent) => {
        if (closed || evt.seq <= afterSeq) return
        await stream.writeSSE({
          id: String(evt.seq),
          event: evt.event,
          data: JSON.stringify(evt.data),
        })
      }

      let doneSeen = false
      const { replay, unsubscribe } = subscribeSessionEvents(id, (evt) => {
        void writeEvent(evt).then(() => {
          if (evt.event === 'run-done' || evt.event === 'run-error') {
            doneSeen = true
            resolveDone?.()
          }
        }).catch(() => {
          closed = true
          resolveDone?.()
        })
      })

      try {
        for (const evt of replay) {
          await writeEvent(evt)
          if (evt.event === 'run-done' || evt.event === 'run-error') {
            doneSeen = true
          }
        }
        if (!doneSeen && !closed && getActiveRun(id)) {
          await new Promise<void>((resolve) => {
            resolveDone = resolve
          })
        }
      } finally {
        unsubscribe()
      }
    } finally {
      clearInterval(heartbeat)
    }
  })
})

// POST /assistant/prompt-diff/revert — 一键撤销恢复旧提示词
app.post('/prompt-diff/revert', async (c) => {
  const body = await c.req.json().catch(() => ({}))
  const targetKind = body.target_kind as PromptDiffTargetKind
  const targetId = Number(body.target_id)
  const beforePrompt = typeof body.before_prompt === 'string' ? body.before_prompt : ''
  if (!targetKind || !Number.isInteger(targetId) || targetId <= 0) {
    return badRequest(c, '缺少有效的 target_kind 或 target_id')
  }
  try {
    const res = await revertPromptDiff({ targetKind, targetId, beforePrompt })
    return success(c, res)
  } catch (err: any) {
    return badRequest(c, err?.message || '撤销恢复提示词失败')
  }
})

// POST /assistant/prompt-diff/regenerate — 用新提示词一键重抽本图/本镜
app.post('/prompt-diff/regenerate', async (c) => {
  const body = await c.req.json().catch(() => ({}))
  const targetKind = body.target_kind as PromptDiffTargetKind
  const targetId = Number(body.target_id)
  const parentId = Number(body.parent_id) > 0 ? Number(body.parent_id) : undefined
  const episodeId = Number(body.episode_id) > 0 ? Number(body.episode_id) : undefined
  if (!targetKind || !Number.isInteger(targetId) || targetId <= 0) {
    return badRequest(c, '缺少有效的 target_kind 或 target_id')
  }
  try {
    const res = await regenerateFromPromptDiff({ targetKind, targetId, parentId, episodeId })
    return success(c, res)
  } catch (err: any) {
    return badRequest(c, err?.message || '触发重抽任务失败')
  }
})

export default app
