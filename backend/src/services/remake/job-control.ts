/**
 * 复刻工作室项目级后台任务状态追踪与取消令牌
 */
import { eq } from 'drizzle-orm'
import { db, schema } from '../../db/index.js'
import { now } from '../../utils/response.js'
import type { RemakeJobState } from './types.js'

const activeTokens = new Map<number, number>()

export function startRemakeJobToken(projectId: number): number {
  const token = (activeTokens.get(projectId) || 0) + 1
  activeTokens.set(projectId, token)
  return token
}

export function cancelRemakeProjectJob(projectId: number): void {
  const token = (activeTokens.get(projectId) || 0) + 1
  activeTokens.set(projectId, token)
}

export function isRemakeJobActive(projectId: number, token: number): boolean {
  return activeTokens.get(projectId) === token
}

export async function updateRemakeProjectJob(
  projectId: number,
  job: RemakeJobState | null,
  token?: number,
): Promise<void> {
  if (token !== undefined && !isRemakeJobActive(projectId, token)) return
  await db.update(schema.remakeProjects)
    .set({
      jobJson: job ? JSON.stringify(job) : null,
      updatedAt: now(),
    })
    .where(eq(schema.remakeProjects.id, projectId))
}
