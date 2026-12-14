/**
 * 提示词生成 Agent 工具
 * 模块级单例 — dramaId 通过 RequestContext 按请求注入
 *
 * Agent 负责创作最终提示词：
 * 1. 角色 → 三视图（character turnaround：正面/侧面/背面）
 * 2. 场景 → 固定视角 + 前景/中景/后景分层构图
 * 3. 道具 → 白底单品静物（single product shot on pure white background）
 * 工具负责读取资产信息与保存 Agent 产出的最终提示词（保存时注入项目视觉风格）
 */
import { createTool } from '@mastra/core/tools'
import { z } from 'zod'
import { db, schema } from '../../db/index.js'
import { and, eq, isNull } from 'drizzle-orm'
import { now } from '../../utils/response.js'
import { getDramaStyleInfo, getDramaStylePrompt } from '../../services/style-preset.js'
import { getStylingsByCharacterIds } from '../../services/character-stylings.js'
import { validateChineseDirectorialText } from '../../services/prompt-language-guard.js'
import { getDramaId } from '../context.js'

// ─── 角色提示词 ───────────────────────────────────────

const readCharacters = createTool({
  id: 'read_characters',
  description: '读取当前剧集中的所有角色及角色造型卡信息，用于生成角色或特定造型卡的三视图最终提示词。',
  inputSchema: z.object({}),
  execute: async (_input, context) => {
    const dramaId = getDramaId(context?.requestContext)
    if (!dramaId) return { error: 'Missing dramaId in request context' }
    const chars = (await db.select().from(schema.characters)
      .where(eq(schema.characters.dramaId, dramaId)))
      .filter(c => !c.deletedAt)
    const styleInfo = await getDramaStyleInfo(dramaId)
    const visualMode = styleInfo.isLiveAction ? 'live_action' : 'stylized'
    const castingGuidance = styleInfo.liveVariant === 'western'
      ? '欧美真人短剧选角规范（用简体中文撰写）：必须刻画原创非明星欧美真人演员，显式写清欧美立体面部骨相、自然人类皮肤毛孔与肌理、真实发质、考究服饰面料织纹垂坠感，以及自然放松的直立棚拍站姿（非僵硬动漫 A-pose）。'
      : styleInfo.liveVariant === 'urban'
        ? '现代都市真人剧选角规范（用简体中文撰写）：必须刻画原创非明星东亚真人影视演员，显式写清自然面部骨相、真实皮肤毛孔、真实发丝、剪裁考究的当代服饰面料垂坠感，以及自然放松的直立棚拍站姿（非僵硬动漫 A-pose）。'
        : styleInfo.isLiveAction
          ? '真人实拍短剧选角规范（用简体中文撰写）：必须刻画原创非明星真人演员，显式写清真实人类肤质骨相、真实面料垂坠感与自然直立棚拍站姿。'
          : ''
    const stylingsMap = await getStylingsByCharacterIds(chars.map(c => c.id))
    return {
      drama_style: styleInfo.style,
      visual_mode: visualMode,
      ...(castingGuidance ? { casting_guidance: castingGuidance } : {}),
      characters: chars.map(c => ({
        id: c.id,
        name: c.name,
        role: c.role || '',
        description: c.description || '',
        appearance: c.appearance || '',
        styling: c.styling || '',
        final_prompt: c.finalPrompt || '',
        stylings: (stylingsMap.get(c.id) || []).map(s => ({
          id: s.id,
          name: s.name,
          styling: s.styling || '',
          final_prompt: s.finalPrompt || '',
        })),
      })),
    }
  },
})

const saveCharacterFinalPrompt = createTool({
  id: 'save_character_final_prompt',
  description: '保存为角色默认主造型创作的三视图最终提示词。项目视觉风格会由工具自动拼接，prompt 参数中不要包含风格词。',
  inputSchema: z.object({
    character_id: z.number(),
    prompt: z.string().describe('角色三视图最终提示词（使用会话语言指令指定的目标语言，不含风格词）'),
  }),
  execute: async ({ character_id, prompt }, context) => {
    const dramaId = getDramaId(context?.requestContext)
    if (!dramaId) return { error: 'Missing dramaId in request context' }
    const [c] = await db.select().from(schema.characters)
      .where(eq(schema.characters.id, character_id))
    if (!c) return { error: 'Character not found' }

    const langErr = validateChineseDirectorialText(prompt, `角色「${c.name}」的 final_prompt`, [c.name])
    if (langErr) return { error: langErr }

    const stylePrompt = await getDramaStylePrompt(dramaId)
    const finalPrompt = stylePrompt ? `${stylePrompt}, ${prompt}` : prompt
    await db.update(schema.characters)
      .set({ finalPrompt, updatedAt: now() })
      .where(eq(schema.characters.id, character_id))

    return {
      character_id: c.id,
      character_name: c.name,
      saved: true,
      final_prompt: finalPrompt,
    }
  },
})

const saveCharacterStylingFinalPrompt = createTool({
  id: 'save_character_styling_final_prompt',
  description: '保存为角色特定造型卡（styling_id）创作的三视图最终提示词。项目视觉风格会由工具自动拼接，prompt 参数中不要包含风格词。',
  inputSchema: z.object({
    styling_id: z.number(),
    prompt: z.string().describe('该造型卡的三视图最终提示词（保持角色固定五官体态，应用该造型卡妆造，不含风格词）'),
  }),
  execute: async ({ styling_id, prompt }, context) => {
    const dramaId = getDramaId(context?.requestContext)
    if (!dramaId) return { error: 'Missing dramaId in request context' }
    const [card] = await db.select().from(schema.characterStylings)
      .where(and(eq(schema.characterStylings.id, styling_id), isNull(schema.characterStylings.deletedAt)))
    if (!card || card.dramaId !== dramaId) return { error: 'Character styling card not found' }

    const langErr = validateChineseDirectorialText(prompt, `造型卡「${card.name}」的 final_prompt`, [card.name])
    if (langErr) return { error: langErr }

    const stylePrompt = await getDramaStylePrompt(dramaId)
    const finalPrompt = stylePrompt ? `${stylePrompt}, ${prompt}` : prompt
    await db.update(schema.characterStylings)
      .set({ finalPrompt, updatedAt: now() })
      .where(eq(schema.characterStylings.id, styling_id))

    return {
      styling_id: card.id,
      character_id: card.characterId,
      styling_name: card.name,
      saved: true,
      final_prompt: finalPrompt,
    }
  },
})

// ─── 场景提示词 ───────────────────────────────────────

const readScenes = createTool({
  id: 'read_scenes',
  description: '读取当前剧集中的所有场景信息，用于生成场景固定视角最终提示词。',
  inputSchema: z.object({}),
  execute: async (_input, context) => {
    const dramaId = getDramaId(context?.requestContext)
    if (!dramaId) return { error: 'Missing dramaId in request context' }
    const scenes = (await db.select().from(schema.scenes)
      .where(eq(schema.scenes.dramaId, dramaId)))
      .filter(s => !s.deletedAt)
    return {
      scenes: scenes.map(s => ({
        id: s.id,
        location: s.location,
        time: s.time || '',
        prompt: s.prompt || '',
        lighting: s.lighting || '',
        final_prompt: s.finalPrompt || '',
      })),
    }
  },
})

const saveSceneFinalPrompt = createTool({
  id: 'save_scene_final_prompt',
  description: '保存为场景创作的固定视角（前景/中景/后景）最终提示词。项目视觉风格会由工具自动拼接，prompt 参数中不要包含风格词。',
  inputSchema: z.object({
    scene_id: z.number(),
    prompt: z.string().describe('场景固定视角最终提示词（使用会话语言指令指定的目标语言，不含风格词）'),
  }),
  execute: async ({ scene_id, prompt }, context) => {
    const dramaId = getDramaId(context?.requestContext)
    if (!dramaId) return { error: 'Missing dramaId in request context' }
    const [s] = await db.select().from(schema.scenes)
      .where(eq(schema.scenes.id, scene_id))
    if (!s) return { error: 'Scene not found' }

    const langErr = validateChineseDirectorialText(prompt, `场景「${s.location}」的 final_prompt`, [s.location])
    if (langErr) return { error: langErr }

    const stylePrompt = await getDramaStylePrompt(dramaId)
    const finalPrompt = stylePrompt ? `${stylePrompt}, ${prompt}` : prompt
    await db.update(schema.scenes)
      .set({ finalPrompt, updatedAt: now() })
      .where(eq(schema.scenes.id, scene_id))

    return {
      scene_id: s.id,
      location: s.location,
      saved: true,
      final_prompt: finalPrompt,
    }
  },
})

// ─── 道具提示词 ───────────────────────────────────────

const readProps = createTool({
  id: 'read_props',
  description: '读取当前剧集项目中的所有道具信息，用于生成道具白底单品最终提示词。',
  inputSchema: z.object({}),
  execute: async (_input, context) => {
    const dramaId = getDramaId(context?.requestContext)
    if (!dramaId) return { error: 'Missing dramaId in request context' }
    const props = (await db.select().from(schema.props)
      .where(eq(schema.props.dramaId, dramaId)))
      .filter(p => !p.deletedAt)
    return {
      props: props.map(p => ({
        id: p.id,
        name: p.name,
        type: p.type || '',
        description: p.description || '',
        final_prompt: p.finalPrompt || '',
      })),
    }
  },
})

const savePropFinalPrompt = createTool({
  id: 'save_prop_final_prompt',
  description: '保存为道具创作的白底单品最终提示词。项目视觉风格会由工具自动拼接，prompt 参数中不要包含风格词。',
  inputSchema: z.object({
    prop_id: z.number(),
    prompt: z.string().describe('道具白底单品最终提示词（使用会话语言指令指定的目标语言，不含风格词）'),
  }),
  execute: async ({ prop_id, prompt }, context) => {
    const dramaId = getDramaId(context?.requestContext)
    if (!dramaId) return { error: 'Missing dramaId in request context' }
    const [p] = await db.select().from(schema.props)
      .where(eq(schema.props.id, prop_id))
    if (!p) return { error: 'Prop not found' }

    const langErr = validateChineseDirectorialText(prompt, `道具「${p.name}」的 final_prompt`, [p.name])
    if (langErr) return { error: langErr }

    const stylePrompt = await getDramaStylePrompt(dramaId)
    const finalPrompt = stylePrompt ? `${stylePrompt}, ${prompt}` : prompt
    await db.update(schema.props)
      .set({ finalPrompt, updatedAt: now() })
      .where(eq(schema.props.id, prop_id))

    return {
      prop_id: p.id,
      prop_name: p.name,
      saved: true,
      final_prompt: finalPrompt,
    }
  },
})

export const imagePromptTools = {
  readCharacters,
  saveCharacterFinalPrompt,
  saveCharacterStylingFinalPrompt,
  readScenes,
  saveSceneFinalPrompt,
  readProps,
  savePropFinalPrompt,
}
