/**
 * Agent 请求上下文 — 通过 Mastra RequestContext 按请求注入
 * 路由层 build → generate({ requestContext }) → 工具 execute 内读取
 */
import { RequestContext } from '@mastra/core/request-context'
import { eq } from 'drizzle-orm'
import { db, schema } from '../db/index.js'
import { getContentLanguage, isContentLanguage, type ContentLanguage } from '../services/app-settings.js'

export interface InvokedSkillTrace {
  id: string
  name?: string
  reference?: string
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
  rc.set('language', values.language ?? resolveDramaLanguage(values.dramaId) ?? getContentLanguage())
  rc.set('invokedSkills', [])
  return rc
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
  requestContext: RequestContext | undefined,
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

export function getInvokedSkillsFromRC(requestContext: RequestContext | undefined): InvokedSkillTrace[] {
  const v = requestContext?.get('invokedSkills' as never)
  return Array.isArray(v) ? v : []
}
