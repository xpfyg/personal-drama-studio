/**
 * 风格预设服务 — 将项目绑定的视觉风格解析为英文提示词片段与真人剧模式判定
 * dramas.style 存 style_presets.value；查不到/已停用时返回空串（调用方走兜底）
 */
import { and, eq } from 'drizzle-orm'
import { db, schema } from '../db/index.js'

export type LiveActionVariant = 'urban' | 'western' | 'generic'

export interface DramaStyleInfo {
  style: string
  prompt: string
  isLiveAction: boolean
  liveVariant: LiveActionVariant | null
}

/** 判断风格 value 是否属于真人剧预设（live-urban / live-western / live） */
export function isLiveActionStyle(style?: string | null): boolean {
  return /^live(?:-|$)/i.test(String(style || '').trim())
}

/** 解析真人剧子类型（现代都市 / 海外欧美 / 通用真人） */
export function getLiveActionVariant(style?: string | null): LiveActionVariant | null {
  const normalized = String(style || '').trim().toLowerCase()
  if (!isLiveActionStyle(normalized)) return null
  if (normalized === 'live-urban') return 'urban'
  if (normalized === 'live-western') return 'western'
  return 'generic'
}

/** 查询项目绑定的完整视觉风格信息（style value、提示词片段、是否真人剧及子类型） */
export async function getDramaStyleInfo(dramaId: number | null | undefined): Promise<DramaStyleInfo> {
  if (!dramaId) {
    return { style: '', prompt: '', isLiveAction: false, liveVariant: null }
  }
  const [drama] = await db.select().from(schema.dramas).where(eq(schema.dramas.id, dramaId))
  const style = String(drama?.style || '').trim()
  if (!style) {
    return { style: '', prompt: '', isLiveAction: false, liveVariant: null }
  }
  const [preset] = await db.select().from(schema.stylePresets)
    .where(and(eq(schema.stylePresets.value, style), eq(schema.stylePresets.isActive, true)))
  return {
    style,
    prompt: preset?.prompt || '',
    isLiveAction: isLiveActionStyle(style),
    liveVariant: getLiveActionVariant(style),
  }
}

/** 查询项目绑定的风格预设英文提示词片段；查不到返回 '' */
export async function getDramaStylePrompt(dramaId: number | null | undefined): Promise<string> {
  const info = await getDramaStyleInfo(dramaId)
  return info.prompt
}
