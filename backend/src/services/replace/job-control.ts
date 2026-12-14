/**
 * 替换工作室项目级后台作业令牌控制器（analyze / detect / export）
 *
 * - 为每个运行中的项目级内存协程签发唯一 token
 * - 取消或重启新作业后，旧协程的 isCancelled() 立即返回 true，且 setProjectJobIfActive 不再覆写 DB
 */
import { eq } from 'drizzle-orm'
import { db, schema } from '../../db/index.js'
import { now } from '../../utils/response.js'
import type { ReplaceJobState } from './types.js'

const activeJobTokens = new Map<number, string>()

export interface ProjectJobToken {
  token: string
  isCancelled: () => boolean
}

export function startProjectJobToken(projectId: number): ProjectJobToken {
  const token = `${Date.now()}_${Math.random().toString(36).slice(2)}`
  activeJobTokens.set(projectId, token)
  return {
    token,
    isCancelled: () => activeJobTokens.get(projectId) !== token,
  }
}

export async function setProjectJobIfActive(
  projectId: number,
  token: string,
  job: ReplaceJobState | null,
): Promise<boolean> {
  if (activeJobTokens.get(projectId) !== token) return false
  await db.update(schema.replaceProjects)
    .set({ jobJson: job ? JSON.stringify(job) : null, updatedAt: now() })
    .where(eq(schema.replaceProjects.id, projectId))
  if (!job || job.status === 'completed' || job.status === 'failed') {
    if (activeJobTokens.get(projectId) === token) {
      activeJobTokens.delete(projectId)
    }
  }
  return true
}

export async function cancelProjectJob(projectId: number): Promise<void> {
  activeJobTokens.delete(projectId)
  await db.update(schema.replaceProjects)
    .set({ jobJson: null, updatedAt: now() })
    .where(eq(schema.replaceProjects.id, projectId))
}
