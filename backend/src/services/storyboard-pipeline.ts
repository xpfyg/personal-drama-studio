/**
 * 分镜故事板（Multi-Panel Storyboard Sheet）生成 + 多模态视觉（VLM）看图精写视频提示词服务
 *
 * 完整流水线：
 * 1. 基于分镜 description / image_prompt + 绑定的场景/角色(含造型卡)/道具原图，生成 2~4 格连续视觉故事板单图（写入 storyboards.composed_image）
 * 2. 故事板落盘后，自动（或按需）调用多模态视觉模型（如 qwen3.8-omni-flash / qwen3.5-omni-plus）同时读取
 *    「分镜故事板图 + 角色/场景/道具参考图 + 原台词/动态时长/目标视频模型」，重写高信息密度 video_prompt
 * 3. 严格清洗 # 标记，确保仅保留已绑定且含音色角色的 #角色名，杜绝误触发音色校验报错
 */
import fs from 'node:fs'
import { and, eq, isNull } from 'drizzle-orm'
import { db, schema } from '../db/index.js'
import { now } from '../utils/response.js'
import { getAbsolutePath, readImageAsCompressedDataUrl } from '../utils/storage.js'
import { fetchWithConnectRetry } from '../utils/http-client.js'
import { logTaskError, logTaskProgress, logTaskStart, logTaskSuccess, logTaskWarn } from '../utils/task-logger.js'
import { getActiveConfig, getConfigById, getTextProviderBaseUrl, isOfficialProvider, parseConfigMaxConcurrency, parseConfigTemperature, type AIConfig } from './ai.js'
import { getDramaStylePrompt } from './style-preset.js'
import { getStylingsByCharacterIds } from './character-stylings.js'
import { resolveVoiceMentions } from './character-voice-references.js'
import { resolveEpisodeVideoCapability, type VideoModelCapability } from './video-model-capabilities.js'
import { generateImage } from './generation.js'
import { listEnabledLibrarySkills, readSkillBody, readSkillReferenceFile } from '../agents/skills.js'

const VISION_MODEL_RE = /(omni|vl\b|-vl-|vision|gpt-4o|gpt-4\.1|gpt-5|gpt-6|gemini|claude-3|claude-4|pixtral|minimax-m3)/i
const PURE_TEXT_MODEL_RE = /^deepseek-(?:chat|reasoner|v3|v4|flash)/i
const VOICE_TOKEN_RE = /#[^\s#@，。！？；、：,.!?;:「」“”"'（）()[\]{}<>]{1,100}/gu

export interface StoryboardBoundRef {
  kind: 'scene' | 'character' | 'prop'
  id: number
  name: string
  imageUrl: string | null
  description: string
  hasVoice?: boolean
  voiceAudioUrl?: string | null
}

export interface StoryboardAssetContext {
  storyboard: typeof schema.storyboards.$inferSelect
  episode: typeof schema.episodes.$inferSelect
  drama: typeof schema.dramas.$inferSelect
  scene: typeof schema.scenes.$inferSelect | null
  refs: StoryboardBoundRef[]
  readyRefs: StoryboardBoundRef[]
  validVoiceCharacters: Array<{ name: string; voiceAudioUrl: string | null; bound: boolean }>
  validVoiceNames: Set<string>
  panelCount: number
  aspectRatio: string
  language: string
}

/** 正在自动执行 VLM 看图重写提示词的分镜集合（episodeId -> Set<storyboardId>） */
const activeRewritesByEpisode = new Map<number, Set<number>>()
const activeRewritePromises = new Map<number, Promise<void>>()

function markRewriteActive(episodeId: number, storyboardId: number, active: boolean) {
  let set = activeRewritesByEpisode.get(episodeId)
  if (active) {
    if (!set) {
      set = new Set<number>()
      activeRewritesByEpisode.set(episodeId, set)
    }
    set.add(storyboardId)
  } else if (set) {
    set.delete(storyboardId)
    if (!set.size) activeRewritesByEpisode.delete(episodeId)
  }
}

export function getRewritingStoryboardIdsForEpisode(episodeId: number): number[] {
  return [...(activeRewritesByEpisode.get(episodeId) || [])]
}

export function isStoryboardRewriting(storyboardId: number): boolean {
  for (const set of activeRewritesByEpisode.values()) {
    if (set.has(storyboardId)) return true
  }
  return false
}

/** 根据子镜头描述推算多格故事板格数（2~4 格，保证每镜画出连续动态演进） */
export function countStoryboardPanels(description?: string | null): number {
  const text = String(description || '').trim()
  if (!text) return 2
  const matches = text.match(/【(?:镜头|分镜|画面)\s*\d+】|\[(?:Shot|Panel|镜头)\s*\d+\]|(?:^|\n)\s*(?:Panel|Shot)\s*\d+\s*[:：]/gim)
  if (matches?.length) {
    return Math.min(4, Math.max(2, matches.length))
  }
  const lines = text.split(/\n+/).map(l => l.trim()).filter(Boolean)
  if (lines.length >= 4) return 4
  if (lines.length === 3) return 3
  return 2
}

/**
 * 为多格连续故事板选择最匹配的画布尺寸（保证每个子格自身接近目标画幅，且满足 Seedream 2K 像素下限）：
 * - 9:16 竖屏：2~3 格 → 1920x1080（1×2 / 1×3 横排竖格）；4 格 → 1080x1920（2×2 竖格）
 * - 16:9 横屏：2 格 → 1080x1920（2×1 竖排横格）；3~4 格 → 1920x1080（2×2 横格）
 */
export function resolveStoryboardSheetSize(aspectRatio?: string | null, panelCount = 3): string {
  const isPortrait = String(aspectRatio || '9:16').trim() === '9:16'
  if (isPortrait) {
    return panelCount >= 4 ? '1080x1920' : '1920x1080'
  }
  return panelCount <= 2 ? '1080x1920' : '1920x1080'
}

export function describeStoryboardLayout(aspectRatio: string, panelCount: number, isZh: boolean): string {
  const isPortrait = aspectRatio === '9:16'
  if (isZh) {
    if (isPortrait) {
      return panelCount >= 4
        ? '2×2 四宫格连续竖屏（9:16）分镜故事板，从左上→右上→左下→右下依次呈现 4 个镜头画面'
        : `1×${panelCount} 横向并排的 ${panelCount} 格连续竖屏（9:16）分镜故事板，从左到右依次呈现 ${panelCount} 个镜头画面`
    }
    return panelCount <= 2
      ? '2×1 上下两格连续横屏（16:9）分镜故事板，从上到下依次呈现 2 个镜头画面'
      : `2×2 四格连续横屏（16:9）分镜故事板，按顺序呈现 ${panelCount} 个镜头画面`
  }
  if (isPortrait) {
    return panelCount >= 4
      ? '2x2 four-panel sequential vertical (9:16) storyboard sheet reading top-left → top-right → bottom-left → bottom-right'
      : `1x${panelCount} horizontal strip of ${panelCount} tall vertical (9:16) sequential storyboard panels reading strictly left-to-right`
  }
  return panelCount <= 2
    ? '2x1 vertical stack of 2 widescreen (16:9) sequential storyboard panels reading top-to-bottom'
    : `2x2 grid of ${panelCount} widescreen (16:9) sequential storyboard panels reading top-left to bottom-right`
}

export async function collectStoryboardAssetContext(storyboardId: number): Promise<StoryboardAssetContext> {
  const [sb] = await db.select().from(schema.storyboards).where(eq(schema.storyboards.id, storyboardId))
  if (!sb || sb.deletedAt) throw new Error(`分镜 #${storyboardId} 不存在`)
  const [ep] = await db.select().from(schema.episodes).where(eq(schema.episodes.id, sb.episodeId))
  if (!ep) throw new Error(`剧集 #${sb.episodeId} 不存在`)
  const [drama] = await db.select().from(schema.dramas).where(eq(schema.dramas.id, ep.dramaId))
  if (!drama) throw new Error(`项目 #${ep.dramaId} 不存在`)

  const scene = sb.sceneId
    ? (await db.select().from(schema.scenes).where(and(eq(schema.scenes.id, sb.sceneId), isNull(schema.scenes.deletedAt))))[0] ?? null
    : null

  const charLinks = await db.select().from(schema.storyboardCharacters)
    .where(eq(schema.storyboardCharacters.storyboardId, sb.id))
  const propLinks = await db.select().from(schema.storyboardProps)
    .where(eq(schema.storyboardProps.storyboardId, sb.id))

  const allChars = await db.select().from(schema.characters)
    .where(and(eq(schema.characters.dramaId, drama.id), isNull(schema.characters.deletedAt)))
  const allProps = await db.select().from(schema.props)
    .where(and(eq(schema.props.dramaId, drama.id), isNull(schema.props.deletedAt)))

  const stylingsMap = await getStylingsByCharacterIds(charLinks.map(l => l.characterId))
  const charById = new Map(allChars.map(c => [c.id, c]))
  const propById = new Map(allProps.map(p => [p.id, p]))

  const refs: StoryboardBoundRef[] = []
  if (scene) {
    refs.push({
      kind: 'scene',
      id: scene.id,
      name: scene.location,
      imageUrl: scene.imageUrl || null,
      description: [scene.location, scene.time, scene.prompt, scene.lighting].filter(Boolean).join(' · '),
    })
  }

  const validVoiceNames = new Set<string>()
  const boundCharIds = new Set(charLinks.map(l => l.characterId))

  for (const link of charLinks) {
    const ch = charById.get(link.characterId)
    if (!ch) continue
    const styling = link.stylingId
      ? (stylingsMap.get(ch.id) || []).find(s => s.id === link.stylingId)
      : null
    const effectiveImg = styling?.imageUrl || ch.imageUrl || null
    const hasVoice = Boolean(ch.voiceAudioUrl?.trim())
    if (hasVoice) validVoiceNames.add(ch.name)
    refs.push({
      kind: 'character',
      id: ch.id,
      name: ch.name,
      imageUrl: effectiveImg,
      description: [ch.name, ch.appearance, styling?.styling || ch.styling, ch.description].filter(Boolean).join(' · '),
      hasVoice,
      voiceAudioUrl: ch.voiceAudioUrl || null,
    })
  }

  for (const link of propLinks) {
    const pr = propById.get(link.propId)
    if (!pr) continue
    refs.push({
      kind: 'prop',
      id: pr.id,
      name: pr.name,
      imageUrl: pr.imageUrl || null,
      description: [pr.name, pr.type, pr.description].filter(Boolean).join(' · '),
    })
  }

  const validVoiceCharacters = allChars.map(c => ({
    name: c.name,
    voiceAudioUrl: c.voiceAudioUrl || null,
    bound: boundCharIds.has(c.id),
  }))

  const seenImg = new Set<string>()
  const readyRefs = refs.filter(r => {
    const u = String(r.imageUrl || '').trim()
    if (!u || seenImg.has(u)) return false
    seenImg.add(u)
    return true
  })

  return {
    storyboard: sb,
    episode: ep,
    drama,
    scene,
    refs,
    readyRefs,
    validVoiceCharacters,
    validVoiceNames,
    panelCount: countStoryboardPanels(sb.description),
    aspectRatio: drama.aspectRatio || '9:16',
    language: drama.language || 'en',
  }
}

/** 构建带风格锁、多格布局与角色/场景/道具参考锚点的故事板生图提示词 */
export async function buildAnchoredStoryboardSheetPrompt(ctx: StoryboardAssetContext): Promise<{
  prompt: string
  referenceImages: string[]
  size: string
  panelCount: number
}> {
  const isZh = ctx.language.startsWith('zh')
  const stylePrompt = await getDramaStylePrompt(ctx.drama.id)
  const layoutDesc = describeStoryboardLayout(ctx.aspectRatio, ctx.panelCount, isZh)
  const size = resolveStoryboardSheetSize(ctx.aspectRatio, ctx.panelCount)
  const duration = ctx.storyboard.duration || 8

  const refMappingLines = ctx.readyRefs.map((ref, idx) => {
    const kindLabel = isZh
      ? (ref.kind === 'scene' ? '场景环境' : ref.kind === 'character' ? '角色外貌与服装' : '关键道具')
      : (ref.kind === 'scene' ? 'Environment/Scene' : ref.kind === 'character' ? 'Character identity & outfit' : 'Key Prop')
    return isZh
      ? `参考图${idx + 1}（${kindLabel}：${ref.name}）— 严格保持其造型、服饰、色彩与空间一致性`
      : `Reference Image ${idx + 1} (${kindLabel}: ${ref.name}) — strictly preserve face, hair, costume, colors, and architecture`
  })

  let corePanelPrompt = String(ctx.storyboard.imagePrompt || '').trim()
  if (!corePanelPrompt) {
    corePanelPrompt = isZh
      ? [
          `${layoutDesc}，完整可视化呈现这 ${duration} 秒的连续镜头演进与动作变化。`,
          ctx.storyboard.description ? `镜头画面内容：${ctx.storyboard.description}` : '',
          ctx.storyboard.atmosphere ? `光影氛围：${ctx.storyboard.atmosphere}` : '',
        ].filter(Boolean).join('\n')
      : [
          `${layoutDesc}, visually blueprinting this ${duration}-second continuous shot progression and camera cuts.`,
          ctx.storyboard.description ? `Shot visual beats: ${ctx.storyboard.description}` : '',
          ctx.storyboard.atmosphere ? `Lighting & atmosphere: ${ctx.storyboard.atmosphere}` : '',
        ].filter(Boolean).join('\n')

    await db.update(schema.storyboards)
      .set({ imagePrompt: corePanelPrompt, updatedAt: now() })
      .where(eq(schema.storyboards.id, ctx.storyboard.id))
  }

  const promptParts = [
    stylePrompt || '',
    isZh
      ? `专业电影级多格连续分镜故事板单图：${layoutDesc}，格间用干净细暗色边框分隔，呈现 ${duration} 秒连续画面演进。`
      : `Professional cinematic multi-panel sequential storyboard sheet: ${layoutDesc}, separated by clean thin dark panel borders, illustrating ${duration} seconds of continuous visual action.`,
    refMappingLines.length ? refMappingLines.join('；') : '',
    corePanelPrompt,
    ctx.storyboard.atmosphere ? (isZh ? `整体光影与色调：${ctx.storyboard.atmosphere}` : `Lighting & color palette: ${ctx.storyboard.atmosphere}`) : '',
    isZh
      ? '硬性约束：纯视觉分镜画面，严禁出现任何文字气泡、对白字幕、水印、英文/中文标签或编号字母。'
      : 'STRICT CONSTRAINT: pure visual storyboard artwork only — strictly NO speech bubbles, NO dialogue text, NO captions, NO subtitles, NO panel numbers/letters, NO watermarks.',
  ].filter(Boolean)

  return {
    prompt: promptParts.join('\n'),
    referenceImages: ctx.readyRefs.map(r => r.imageUrl!).slice(0, 6),
    size,
    panelCount: ctx.panelCount,
  }
}

/** 扫描已启用的文本/多模态配置，找出支持视觉读图的模型候选（优先用户显式指定，其次如 qwen3.8-omni-flash / qwen3.5-omni-plus） */
export async function resolveVisionModelCandidates(preferred?: {
  model?: string | null
  configId?: number | null
}): Promise<Array<{ config: AIConfig; model: string }>> {
  const rows = (await db.select().from(schema.aiServiceConfigs)
    .where(eq(schema.aiServiceConfigs.serviceType, 'text')))
    .filter(r => r.isActive && isOfficialProvider('text', r.provider))
    .sort((a, b) => {
      const aPref = preferred?.configId && a.id === preferred.configId ? 1 : 0
      const bPref = preferred?.configId && b.id === preferred.configId ? 1 : 0
      if (aPref !== bPref) return bPref - aPref
      return (b.priority || 0) - (a.priority || 0)
    })

  const candidates: Array<{ config: AIConfig; model: string }> = []
  const seen = new Set<string>()
  const push = (row: typeof schema.aiServiceConfigs.$inferSelect, model: string) => {
    const clean = String(model || '').trim()
    if (!clean) return
    const key = `${row.id}:${clean}`
    if (seen.has(key)) return
    seen.add(key)
    candidates.push({
      config: {
        id: row.id,
        provider: row.provider || 'openai',
        baseUrl: row.baseUrl,
        apiKey: row.apiKey,
        model: clean,
        temperature: parseConfigTemperature(row.settings),
        maxConcurrency: parseConfigMaxConcurrency(row.settings),
      },
      model: clean,
    })
  }

  const isVisionModel = (m: string) => VISION_MODEL_RE.test(m) && !PURE_TEXT_MODEL_RE.test(m)

  // 1. 若调用方显式指定了视觉模型，优先放在最前
  if (preferred?.model && isVisionModel(preferred.model)) {
    const targetRow = rows.find(r => preferred.configId && r.id === preferred.configId) || rows[0]
    if (targetRow) push(targetRow, preferred.model)
  }

  // 2. 自动发现各配置中已有的视觉/全模态模型（优先 fast/flash 再 plus/max）
  for (const row of rows) {
    if (row.provider !== 'openai' && row.provider !== 'volcengine') continue
    let models: string[] = []
    try {
      const parsed = row.model ? JSON.parse(row.model) : []
      models = Array.isArray(parsed) ? parsed.map(String) : []
    } catch {}
    const visionModels = models.filter(isVisionModel).sort((a, b) => {
      const aOmni = /omni/i.test(a) ? 1 : 0
      const bOmni = /omni/i.test(b) ? 1 : 0
      if (aOmni !== bOmni) return bOmni - aOmni
      const aFlash = /flash|mini|lite/i.test(a) ? 1 : 0
      const bFlash = /flash|mini|lite/i.test(b) ? 1 : 0
      if (aFlash !== bFlash) return bFlash - aFlash
      return b.localeCompare(a)
    })
    for (const m of visionModels) push(row, m)
  }

  return candidates
}

/**
 * 清洗 VLM / 文本重写产出的 video_prompt：
 * - 去掉 markdown 代码块围栏与多余前缀
 * - 清除所有非合法已绑定音色角色的 #token（如 #Panel1 / #Shot1 / ### 标题），杜绝 resolveVoiceMentions 报错
 * - 若有分镜故事板图，确保首行或正文中带有 @故事板（中文）或 @Storyboard（英文）锚定参考图 1
 */
export function sanitizeRewrittenVideoPrompt(
  rawPrompt: string,
  opts: {
    validVoiceNames: Set<string>
    hasStoryboardImage: boolean
    language: string
  },
): string {
  let text = String(rawPrompt || '').trim()
  text = text.replace(/^```(?:[a-zA-Z0-9_-]+)?\s*\n?/i, '').replace(/\n?```\s*$/i, '').trim()
  text = text.replace(/^(?:video_prompt|视频提示词)\s*[:：]\s*/i, '').trim()
  // 清理 Markdown 标题前缀（### / ## / # 开头行）
  text = text.replace(/^[ \t]*#{1,6}[ \t]+/gm, '')

  const validNames = [...opts.validVoiceNames].sort((a, b) => b.length - a.length)
  text = text.replace(VOICE_TOKEN_RE, (match) => {
    if (/^#\d+$/.test(match)) return match
    const body = match.slice(1)
    for (const name of validNames) {
      if (body === name || body === `${name}音色`) return match
    }
    return body
  })

  // 自动回填漏写 # 的已绑定音色角色（如「小舟低声说：」/「小舟（哭腔）说：」/「Elena says:」→ 自动补成 #小舟 / #Elena）
  if (validNames.length > 0) {
    const escapeReg = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    for (const name of validNames) {
      const escaped = escapeReg(name)
      // 中文对白：前无 #/@ 时，匹配「角色名（可选情绪/动作）说/道/喊/问/低语/回答：」
      const zhSpeakRe = new RegExp(
        `(^|[\\s，。；、：！？\\]\\）】])(?:@)?${escaped}((?:[（(][^）)\\n]{1,18}[）)])?[^\\n，。；！？#]{0,8}(?:说|道|喊|吼|问|低语|轻声道|冷笑道|开口道|回答|喃喃道|嘶声道)\\s*[:：])`,
        'g',
      )
      text = text.replace(zhSpeakRe, `$1#${name}$2`)

      // 英文对白：前无 #/@ 时，匹配「Name (optional cue) says/whispers/shouts/asks:」
      const enSpeakRe = new RegExp(
        `(^|[\\s,.;:!?\\])\\]])(?:@)?${escaped}((?:\\s*\\([^)\\n]{1,24}\\))?\\s+(?:says|whispers|shouts|asks|replies|mutters|yells)\\s*:)`,
        'gi',
      )
      text = text.replace(enSpeakRe, `$1#${name}$2`)
    }
  }

  if (opts.hasStoryboardImage) {
    const hasAnchor = /@(?:图片1)?(?:故事板|Storyboard)/i.test(text)
    if (!hasAnchor) {
      const anchor = opts.language.startsWith('zh')
        ? '参考 @故事板 的多格连续构图、景别切镜与人物走位，'
        : 'Following the sequential multi-panel framing, cuts, and blocking in @Storyboard, '
      text = `${anchor}${text}`
    }
  }

  return text.trim()
}

async function callOpenAICompatibleChat(
  config: AIConfig,
  model: string,
  messages: any[],
): Promise<string> {
  const baseUrl = getTextProviderBaseUrl(config).replace(/\/+$/, '')
  const url = `${baseUrl}/chat/completions`
  const resp = await fetchWithConnectRetry(
    url,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages,
        temperature: 0.45,
        max_tokens: 4096,
        stream: true,
      }),
      signal: AbortSignal.timeout(60_000),
    },
    { maxRetries: 1, backoffMs: [1000], allowFiremuxFailover: true },
  )
  if (!resp.ok) {
    const errText = await resp.text().catch(() => '')
    throw new Error(`VLM API error ${resp.status}: ${errText.slice(0, 300)}`)
  }
  const contentType = String(resp.headers.get('content-type') || '').toLowerCase()
  if (contentType.includes('text/event-stream') && resp.body) {
    const reader = resp.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let fullText = ''
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split(/\r?\n/)
      buffer = lines.pop() || ''
      for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed.startsWith('data:')) continue
        const dataStr = trimmed.slice(5).trim()
        if (!dataStr || dataStr === '[DONE]') continue
        try {
          const chunk = JSON.parse(dataStr)
          const delta = chunk?.choices?.[0]?.delta?.content
          if (typeof delta === 'string') fullText += delta
          else if (Array.isArray(delta)) {
            for (const part of delta) {
              if (typeof part === 'string') fullText += part
              else if (typeof part?.text === 'string') fullText += part.text
            }
          }
        } catch { /* ignore partial/comment SSE frames */ }
      }
    }
    if (fullText.trim()) return fullText.trim()
    throw new Error('VLM 流式返回内容为空')
  }

  const data = await resp.json() as any
  const content = data?.choices?.[0]?.message?.content
  if (typeof content === 'string' && content.trim()) return content.trim()
  if (Array.isArray(content)) {
    const joined = content.map((p: any) => (typeof p === 'string' ? p : p?.text || '')).join('').trim()
    if (joined) return joined
  }
  throw new Error('VLM 返回内容为空')
}

export interface MatchedLibrarySkill {
  id: string
  name: string
  references: string[]
}

function safeReadRefExcerpt(skillId: string, refPath: string, maxChars: number): string | null {
  try {
    const res = readSkillReferenceFile(skillId, refPath, { maxChars })
    return res.content.trim() || null
  } catch {
    return null
  }
}

/**
 * 为单镜 VLM 视频提示词重写动态匹配当前【已开启】的全局扩展技能（skills/library/*）。
 * 关闭状态的技能不会被扫描或注入。
 */
export async function matchEnabledLibrarySkillsForShot(
  ctx: StoryboardAssetContext,
  videoCap: VideoModelCapability,
): Promise<{ matched: MatchedLibrarySkill[]; guidancePrompt: string }> {
  const enabled = await listEnabledLibrarySkills(ctx.language)
  if (!enabled.length) return { matched: [], guidancePrompt: '' }

  const shotText = [
    ctx.storyboard.description || '',
    ctx.storyboard.atmosphere || '',
    ctx.storyboard.imagePrompt || '',
    ctx.drama.title || '',
    ctx.drama.description || '',
  ].join('\n')
  const shotLower = shotText.toLowerCase()
  const hasCharacters = ctx.refs.some(r => r.kind === 'character')
  const matched: MatchedLibrarySkill[] = []
  const sections: string[] = []

  for (const skill of enabled) {
    if (skill.slug === 'micro-expression-video-generator') {
      const emotionCue = /特写|近景|眼神|微表情|表情|嘴角|眉毛|泪|忍|顿|僵|愣|颤|咬牙|笑|怒|悲|慌|对白|说：|说:|close-up|close up|micro-expression|eyes|tears|smile|trembl|jaw|lip|gaze|says:/i.test(shotText)
      if (hasCharacters || emotionCue) {
        const loadedRefs: string[] = []
        const chunks: string[] = []
        const guardrails = safeReadRefExcerpt(skill.id, 'references/video-prompt-guardrails.md', 2600)
        if (guardrails) {
          loadedRefs.push('references/video-prompt-guardrails.md')
          chunks.push(guardrails)
        }
        const muscle = safeReadRefExcerpt(skill.id, 'references/muscle-dispatch-library.md', 1400)
        if (muscle) {
          loadedRefs.push('references/muscle-dispatch-library.md')
          chunks.push(muscle)
        }
        if (!chunks.length) {
          try {
            chunks.push(readSkillBody(skill.id, { lang: ctx.language }).instructions.slice(0, 2000))
          } catch { /* ignore */ }
        }
        if (chunks.length) {
          matched.push({ id: skill.id, name: skill.name, references: loadedRefs })
          sections.push(`### [${skill.name}] (${skill.id})\n请遵守微表情极性锁（防假笑/嘴角安全规则）与四拍节律（Baseline→Leakage→Recovery→After-state）：\n${chunks.join('\n\n')}`)
        }
      }
      continue
    }

    if (skill.slug === 'novel-to-drama-production') {
      const loadedRefs: string[] = []
      const chunks: string[] = []
      const isSeedance = /seedance|doubao/i.test(`${videoCap.model} ${videoCap.label}`)
      const isH3 = /hailuo|minimax|h3/i.test(`${videoCap.model} ${videoCap.label}`)
      const modelRef = isH3
        ? 'references/upstream/skills/novel-storyboard/references/h3-prompt.md'
        : isSeedance
          ? 'references/upstream/skills/novel-storyboard/references/seedance-prompt.md'
          : 'references/upstream/skills/novel-storyboard/references/seedance-prompt.md'
      const modelExcerpt = safeReadRefExcerpt(skill.id, modelRef, 2200)
      if (modelExcerpt) {
        loadedRefs.push(modelRef)
        chunks.push(modelExcerpt)
      }
      const shotWritingRef = 'references/upstream/skills/novel-storyboard/references/shot-writing.md'
      const shotWriting = safeReadRefExcerpt(skill.id, shotWritingRef, 1600)
      if (shotWriting) {
        loadedRefs.push(shotWritingRef)
        chunks.push(shotWriting)
      }
      if (!chunks.length) {
        try {
          chunks.push(readSkillBody(skill.id, { lang: ctx.language }).instructions.slice(0, 1800))
        } catch { /* ignore */ }
      }
      if (chunks.length) {
        matched.push({ id: skill.id, name: skill.name, references: loadedRefs })
        sections.push(`### [${skill.name}] (${skill.id})\n请结合短剧投产提示词规范（单镜单一清晰运镜、无台词段避免幻觉台词、严禁把UI/文字画到人脸）：\n${chunks.join('\n\n')}`)
      }
      continue
    }

    if (skill.slug === 'film-reference-prompt-writer') {
      const filmCue = /电影|胶片|质感|光影|逆光|侧光|霓虹|赛博|暗黑|冷暖|景深|广角|长焦|镜头|推镜|摇镜|移镜|跟拍|雨|烟|雾|film|cinematic|noir|anamorphic|35mm|50mm|85mm|lighting|neon|silhouette|lens|dolly|tracking/i.test(shotText)
      if (filmCue) {
        const loadedRefs: string[] = []
        const chunks: string[] = []
        const refPath = 'references/prompt-and-output.md'
        const excerpt = safeReadRefExcerpt(skill.id, refPath, 2000)
        if (excerpt) {
          loadedRefs.push(refPath)
          chunks.push(excerpt)
        } else {
          try {
            chunks.push(readSkillBody(skill.id, { lang: ctx.language }).instructions.slice(0, 1800))
          } catch { /* ignore */ }
        }
        if (chunks.length) {
          matched.push({ id: skill.id, name: skill.name, references: loadedRefs })
          sections.push(`### [${skill.name}] (${skill.id})\n请运用电影摄影与光影语言转译（焦段/景深/布光层次/材质颗粒），避免空泛形容词：\n${chunks.join('\n\n')}`)
        }
      }
      continue
    }

    // 兜底匹配：用户未来通过 .zip 导入的其他任意已开启扩展技能，按 trigger_words 关键词命中
    const hitTriggers = skill.trigger_words.filter(tw => tw.trim().length >= 2 && shotLower.includes(tw.trim().toLowerCase()))
    if (hitTriggers.length > 0) {
      try {
        const body = readSkillBody(skill.id, { lang: ctx.language }).instructions.slice(0, 1600)
        if (body) {
          matched.push({ id: skill.id, name: skill.name, references: [] })
          sections.push(`### [${skill.name}] (${skill.id})\n${body}`)
        }
      } catch { /* ignore */ }
    }
  }

  if (!sections.length) return { matched: [], guidancePrompt: '' }

  const header = ctx.language.startsWith('zh')
    ? '## 已匹配并激活的专业技能指导（仅从用户已开启技能库动态挑选）\n请在不违背上述硬性格式与 @/# 约束的前提下，将以下专业技能的关键法则自然融入视频提示词：'
    : '## Dynamically Matched Enabled Skills Guidance\nIncorporate the following enabled skill rules naturally into the video_prompt without violating the hard @/# and timecode rules above:'

  return {
    matched,
    guidancePrompt: `${header}\n\n${sections.join('\n\n')}`,
  }
}

function buildRewritePrompts(
  ctx: StoryboardAssetContext,
  videoCap: VideoModelCapability,
  hasVisualImages: boolean,
  imageLabels: string[],
  skillGuidancePrompt = '',
): { system: string; user: string } {
  const isZh = ctx.language.startsWith('zh')
  const duration = ctx.storyboard.duration || 8
  const sbAnchor = isZh ? '@故事板' : '@Storyboard'
  const boundSceneMention = ctx.scene ? `@${ctx.scene.location}` : (isZh ? '（无场景）' : '(none)')
  const boundCharMentions = ctx.refs.filter(r => r.kind === 'character').map(r => `@${r.name}`).join(', ') || (isZh ? '（无角色）' : '(none)')
  const boundPropMentions = ctx.refs.filter(r => r.kind === 'prop').map(r => `@${r.name}`).join(', ') || (isZh ? '（无道具）' : '(none)')
  const voiceList = [...ctx.validVoiceNames].map(n => `#${n}`).join(', ')

  if (isZh) {
    const system = [
      '你是顶级电影摄影指导与 AI 视频提示词导演。你的核心任务是：先仔细观察输入的多格「分镜故事板图」以及对应的场景/角色/道具参考图，将故事板每一格实际画出的构图景别、空间层次、人物站位朝向、微表情、手部与道具物理交互、光影流动，转译为高信息密度、可直接用于视频生成的 video_prompt。',
      '',
      '硬性写作规范：',
      `1. 第 1 行写参考与视觉总控锚点：包含 ${ctx.storyboard.composedImage ? `${sbAnchor}（参考多格分镜演进与构图）` : ''}、精确的场景/角色/道具 @引用（${boundSceneMention} / ${boundCharMentions} / ${boundPropMentions}），并写清主光方向、色温反差、镜头质感与空气介质（雨丝/烟尘/霓虹反光/粒子）。`,
      `2. 后续行按子镜头真实节奏分配精确动态时间轴（例如 [0s-1.8s]、[1.8s-5s]、[5s-${duration}s]），首尾相连、总时长严格等于 ${duration} 秒。严禁机械地按每 3 秒切分！`,
      '3. 每个时间段必须写满 4 层画面信息：',
      '   - 景别、机位角度与运镜轨迹（推/拉/摇/移/跟拍/甩镜/焦点切换，严格贴合故事板对应格画面）；',
      '   - 前景/中景/背景的空间构图与人物左右站位朝向；',
      '   - 精细人物微表情、眼神焦点、肢体动作与道具/环境物理交互（衣角翻飞、雨滴溅射、火花、灰尘、光斑变化）；',
      '   - 若该段有台词或旁白，完整保留原分镜 description 中的台词，不得篡改或遗漏。',
      voiceList
        ? `4. 音色引用规则：仅在以下角色开口说台词时使用对应音色标签：${voiceList}。除此之外，全文严禁出现任何 # 符号（禁止 #镜头1、#Panel1 或 Markdown # 标题）。`
        : '4. 全文严禁出现任何 # 符号（当前分镜无绑定音色角色，禁止 #镜头1、#Panel1 或 Markdown # 标题）。',
      '5. 只输出最终可直接落库的 video_prompt 正文，不要输出解释、前言、标题或代码块围栏。',
      ...(skillGuidancePrompt ? ['', skillGuidancePrompt] : []),
    ].join('\n')

    const user = [
      hasVisualImages ? `附图说明（按顺序）：${imageLabels.join(' | ')}` : '（当前无附图，请基于以下分镜结构写出极高画面信息密度的视频提示词）',
      `目标视频模型：${videoCap.label}（支持 ${videoCap.minDurationSec}-${videoCap.maxDurationSec}s），画幅：${ctx.aspectRatio}，本镜时长：${duration}s`,
      `绑定场景：${boundSceneMention}`,
      `绑定角色：${boundCharMentions}`,
      `绑定道具：${boundPropMentions}`,
      `原分镜画面与台词描述（description）：\n${ctx.storyboard.description || '（空）'}`,
      `原氛围描述（atmosphere）：${ctx.storyboard.atmosphere || '（空）'}`,
      ctx.storyboard.imagePrompt ? `故事板分格设计稿（image_prompt）：\n${ctx.storyboard.imagePrompt}` : '',
      '请结合故事板中实际画出的各格画面与参考图细节，重写高密度 video_prompt：',
    ].filter(Boolean).join('\n\n')

    return { system, user }
  }

  const system = [
    'You are an elite film cinematographer and AI video prompt director. Inspect the provided multi-panel Storyboard Sheet image alongside the Scene / Character / Prop reference images, and translate the EXACT framing, spatial depth, screen-left/right blocking, posture, micro-expressions, prop/body physics, and lighting shifts drawn in each panel into a rich, high-information-density video_prompt.',
    '',
    'Hard rules:',
    `1. Line 1 is the Visual & Reference Anchor: cite ${ctx.storyboard.composedImage ? `${sbAnchor} (visual blueprint for sequential framing & cuts), ` : ''}exact @references (${boundSceneMention}, ${boundCharMentions}, ${boundPropMentions}), plus lighting direction, color contrast, lens texture, and atmospheric medium (rain, haze, dust, reflections).`,
    `2. Subsequent lines use exact dynamic timecode spans aligned to the storyboard panels (e.g. [0s-1.8s], [1.8s-5s], [5s-${duration}s]) summing strictly to ${duration}s. NEVER use mechanical 3-second chunks!`,
    '3. Every timecoded line must pack 4 dense visual layers:',
    '   - Shot size, camera angle, and camera motion (push-in, whip-pan, rack focus, dutch tilt, handheld track) matching the panel;',
    '   - Foreground/midground/background depth and exact character screen positioning & facing direction seen in the panel;',
    '   - Fine facial micro-expressions, eye-line shifts, hand/prop interaction, and physical environment reaction (cloth motion, rain streaks, sparks, shadow sweep);',
    '   - Verbatim spoken dialogue or narration from the shot description (never alter or drop lines).',
    voiceList
      ? `4. Voice reference rule: ONLY use these exact voice tags when the corresponding character speaks: ${voiceList}. NEVER use '#' for anything else (NO #Shot1, NO #Panel1, NO Markdown headings).`
      : '4. NEVER use any "#" character anywhere in the output (no bound voices on this shot; NO #Shot1, NO #Panel1, NO Markdown headings).',
    '5. Output ONLY the final video_prompt text — no preamble, no explanation, no markdown code fences.',
    ...(skillGuidancePrompt ? ['', skillGuidancePrompt] : []),
  ].join('\n')

  const user = [
    hasVisualImages ? `Attached images (in order): ${imageLabels.join(' | ')}` : '(No image attached; write a cinematically dense video_prompt from the structured storyboard data below.)',
    `Target video model: ${videoCap.label} (supports ${videoCap.minDurationSec}-${videoCap.maxDurationSec}s), Aspect Ratio: ${ctx.aspectRatio}, Shot Duration: ${duration}s`,
    `Bound Scene: ${boundSceneMention}`,
    `Bound Characters: ${boundCharMentions}`,
    `Bound Props: ${boundPropMentions}`,
    `Original Shot Description & Dialogue:\n${ctx.storyboard.description || '(empty)'}`,
    `Atmosphere: ${ctx.storyboard.atmosphere || '(empty)'}`,
    ctx.storyboard.imagePrompt ? `Storyboard Sheet Panel Blueprint (image_prompt):\n${ctx.storyboard.imagePrompt}` : '',
    'Now inspect the storyboard panels and reference sheets above and write the upgraded high-density video_prompt:',
  ].filter(Boolean).join('\n\n')

  return { system, user }
}

export interface RewriteVideoPromptResult {
  storyboard_id: number
  video_prompt: string
  vision_model: string
  used_vision: boolean
  image_count: number
  matched_skills: MatchedLibrarySkill[]
}

/**
 * 看「多格分镜故事板图 + 绑定角色/场景/道具参考图」，由多模态视觉模型重写高信息密度 video_prompt
 */
export async function rewriteVideoPromptFromStoryboard(
  storyboardId: number,
  opts: {
    model?: string | null
    configId?: number | null
    videoModel?: string | null
    videoConfigId?: number | null
  } = {},
): Promise<RewriteVideoPromptResult> {
  const ctx = await collectStoryboardAssetContext(storyboardId)
  const videoCap = await resolveEpisodeVideoCapability(ctx.episode.id, {
    videoModel: opts.videoModel,
    videoConfigId: opts.videoConfigId,
  })

  // 收集可读本地图（故事板图优先放第 1 张，其次绑定场景/角色/道具参考图，最多 4 张且压至 896px 保视觉速度与细节平衡）
  const imageEntries: Array<{ label: string; dataUrl: string }> = []
  const tryLoadImage = async (relUrl: string | null | undefined, label: string, maxDim = 768) => {
    if (!relUrl || imageEntries.length >= 4) return
    const abs = getAbsolutePath(relUrl)
    if (!abs || !fs.existsSync(abs)) return
    try {
      const dataUrl = await readImageAsCompressedDataUrl(relUrl, { maxWidth: maxDim, maxHeight: maxDim, quality: 78 })
      if (dataUrl) imageEntries.push({ label, dataUrl })
    } catch (err: any) {
      logTaskWarn('StoryboardVLM', 'image-read-skip', { storyboardId, label, error: err?.message })
    }
  }

  const hasStoryboardImage = Boolean(ctx.storyboard.composedImage?.trim())
  if (ctx.storyboard.composedImage) {
    await tryLoadImage(
      ctx.storyboard.composedImage,
      ctx.language.startsWith('zh') ? '图1: 多格连续分镜故事板（@故事板）' : 'Image 1: Multi-Panel Storyboard Sheet (@Storyboard)',
      960,
    )
  }
  for (const ref of ctx.readyRefs) {
    const idx = imageEntries.length + 1
    await tryLoadImage(
      ref.imageUrl,
      ctx.language.startsWith('zh') ? `图${idx}: ${ref.kind === 'scene' ? '场景' : ref.kind === 'character' ? '角色' : '道具'} @${ref.name}` : `Image ${idx}: ${ref.kind} @${ref.name}`,
      640,
    )
  }

  const visionCandidates = await resolveVisionModelCandidates({
    model: opts.model,
    configId: opts.configId,
  })
  const { matched: matchedSkills, guidancePrompt: skillGuidancePrompt } = await matchEnabledLibrarySkillsForShot(ctx, videoCap)

  logTaskStart('StoryboardVLM', 'rewrite-video-prompt', {
    storyboardId,
    episodeId: ctx.episode.id,
    imageCount: imageEntries.length,
    visionCandidates: visionCandidates.map(c => c.model),
    videoModel: videoCap.model,
    matchedSkills: matchedSkills.map(s => s.id),
  })

  let rawOutput = ''
  let usedModel = ''
  let usedVision = false

  // 1. 优先尝试真实多模态视觉读图重写
  if (imageEntries.length > 0 && visionCandidates.length > 0) {
    const { system, user } = buildRewritePrompts(ctx, videoCap, true, imageEntries.map(e => e.label), skillGuidancePrompt)
    const userContent: any[] = [
      { type: 'text', text: user },
      ...imageEntries.map(e => ({
        type: 'image_url',
        image_url: { url: e.dataUrl },
      })),
    ]
    for (const candidate of visionCandidates) {
      try {
        rawOutput = await callOpenAICompatibleChat(candidate.config, candidate.model, [
          { role: 'system', content: system },
          { role: 'user', content: userContent },
        ])
        usedModel = candidate.model
        usedVision = true
        break
      } catch (err: any) {
        logTaskWarn('StoryboardVLM', 'vision-candidate-failed', {
          storyboardId,
          model: candidate.model,
          error: err?.message,
        })
      }
    }
  }

  // 2. 若无视觉模型或所有视觉候选均不可用，平滑降级为高密度纯文本导演扩写
  if (!rawOutput) {
    const fallbackCfg = (opts.configId ? await getConfigById(opts.configId) : null) || await getActiveConfig('text')
    if (!fallbackCfg) throw new Error('未配置可用的文本或多模态模型，无法重写视频提示词')
    const fallbackModel = opts.model || fallbackCfg.model
    const { system, user } = buildRewritePrompts(ctx, videoCap, false, [], skillGuidancePrompt)
    rawOutput = await callOpenAICompatibleChat(fallbackCfg, fallbackModel, [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ])
    usedModel = fallbackModel
    usedVision = false
  }

  const cleanPrompt = sanitizeRewrittenVideoPrompt(rawOutput, {
    validVoiceNames: ctx.validVoiceNames,
    hasStoryboardImage,
    language: ctx.language,
  })

  // 二次校验音色引用，确保落库后生视频绝对不报错
  resolveVoiceMentions(cleanPrompt, ctx.validVoiceCharacters)

  await db.update(schema.storyboards)
    .set({ videoPrompt: cleanPrompt, updatedAt: now() })
    .where(eq(schema.storyboards.id, storyboardId))

  logTaskSuccess('StoryboardVLM', 'rewrite-video-prompt', {
    storyboardId,
    visionModel: usedModel,
    usedVision,
    imageCount: imageEntries.length,
    promptLength: cleanPrompt.length,
    matchedSkills: matchedSkills.map(s => s.id),
  })

  return {
    storyboard_id: storyboardId,
    video_prompt: cleanPrompt,
    vision_model: usedModel,
    used_vision: usedVision,
    image_count: imageEntries.length,
    matched_skills: matchedSkills,
  }
}

/** 发起单镜「多格分镜故事板」生图任务（默认完成后自动接力 VLM 看图重写 video_prompt） */
export async function generateStoryboardSheet(
  storyboardId: number,
  opts: {
    model?: string | null
    configId?: number | null
    autoRewritePrompt?: boolean
    visionModel?: string | null
    visionConfigId?: number | null
  } = {},
): Promise<{ task_id: number; storyboard_id: number; size: string; panel_count: number; auto_rewrite_prompt: boolean }> {
  const ctx = await collectStoryboardAssetContext(storyboardId)
  const built = await buildAnchoredStoryboardSheetPrompt(ctx)
  const autoRewritePrompt = opts.autoRewritePrompt !== false

  const taskId = await generateImage({
    storyboardId: ctx.storyboard.id,
    dramaId: ctx.drama.id,
    prompt: built.prompt,
    model: opts.model || undefined,
    size: built.size,
    referenceImages: built.referenceImages,
    frameType: 'composed',
    configId: opts.configId ?? ctx.episode.imageConfigId ?? undefined,
    autoRewritePrompt,
    visionModel: opts.visionModel || undefined,
    visionConfigId: opts.visionConfigId ?? undefined,
  })

  return {
    task_id: taskId,
    storyboard_id: ctx.storyboard.id,
    size: built.size,
    panel_count: built.panelCount,
    auto_rewrite_prompt: autoRewritePrompt,
  }
}

/** 供 generation.ts 在 composed_image 落盘后触发的异步 VLM 看图重写钩子 */
export function triggerAutoStoryboardPromptRewrite(
  storyboardId: number,
  opts: { model?: string | null; configId?: number | null } = {},
): Promise<void> {
  const existing = activeRewritePromises.get(storyboardId)
  if (existing) return existing

  const run = (async () => {
    const [sb] = await db.select({ episodeId: schema.storyboards.episodeId })
      .from(schema.storyboards)
      .where(eq(schema.storyboards.id, storyboardId))
    if (!sb) return
    markRewriteActive(sb.episodeId, storyboardId, true)
    try {
      await rewriteVideoPromptFromStoryboard(storyboardId, opts)
    } catch (err: any) {
      logTaskError('StoryboardVLM', 'auto-rewrite-failed', {
        storyboardId,
        episodeId: sb.episodeId,
        error: err?.message,
      })
    } finally {
      markRewriteActive(sb.episodeId, storyboardId, false)
      activeRewritePromises.delete(storyboardId)
    }
  })()

  activeRewritePromises.set(storyboardId, run)
  return run
}
