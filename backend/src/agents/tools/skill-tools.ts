/**
 * 可插拔全局扩展技能工具 — 供所有 Agent 在命中场景时按需激活已开启的技能并深读其 references/*.md
 * 关闭状态的技能会被底层 readSkillBody / readSkillReferenceFile 直接拒绝。
 */
import { createTool } from '@mastra/core/tools'
import { z } from 'zod'
import { logTaskProgress } from '../../utils/task-logger.js'
import { getContentLanguageFromRC, recordInvokedSkill } from '../context.js'
import { readSkillBody, readSkillReferenceFile } from '../skills.js'

const activateEnabledSkill = createTool({
  id: 'activate_enabled_skill',
  description: 'Activate an ENABLED pluggable skill from the Enabled Pluggable Skills Catalog when the current task matches its specialty. Returns its full SKILL.md instructions and available reference_files list. Disabled skills are rejected.',
  inputSchema: z.object({
    skill_id: z.string().describe('Skill ID from the catalog, e.g. "library/micro-expression-video-generator"'),
    reason: z.string().optional().describe('Brief reason why this skill fits the current task'),
  }),
  execute: async ({ skill_id, reason }, context) => {
    try {
      const lang = getContentLanguageFromRC(context?.requestContext)
      const { meta, instructions } = readSkillBody(skill_id, { lang })
      recordInvokedSkill(context?.requestContext, { id: meta.id, name: meta.name })
      logTaskProgress('AgentSkill', 'activate', {
        skillId: meta.id,
        name: meta.name,
        ...(reason ? { reason } : {}),
      })
      return {
        skill_id: meta.id,
        name: meta.name,
        instructions,
        reference_files: meta.reference_files,
      }
    } catch (err: any) {
      return { error: err?.message || '无法激活该技能' }
    }
  },
})

const readSkillReference = createTool({
  id: 'read_skill_reference',
  description: 'Read a specific reference markdown/text document inside an ENABLED skill directory (from the reference_files list returned by activate_enabled_skill).',
  inputSchema: z.object({
    skill_id: z.string().describe('Enabled skill ID, e.g. "library/micro-expression-video-generator"'),
    reference_path: z.string().describe('Relative path inside the skill folder, e.g. "references/video-prompt-guardrails.md"'),
  }),
  execute: async ({ skill_id, reference_path }, context) => {
    try {
      const res = readSkillReferenceFile(skill_id, reference_path)
      recordInvokedSkill(context?.requestContext, {
        id: res.skill_id,
        reference: res.reference_path,
      })
      logTaskProgress('AgentSkill', 'read-reference', {
        skillId: res.skill_id,
        referencePath: res.reference_path,
        truncated: res.truncated,
      })
      return res
    } catch (err: any) {
      return { error: err?.message || '无法读取参考文档' }
    }
  },
})

export const skillTools = {
  activate_enabled_skill: activateEnabledSkill,
  read_skill_reference: readSkillReference,
}
