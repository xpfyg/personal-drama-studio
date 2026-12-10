/**
 * 全局 PDS 导演助手（studio_director）原生 Mastra 工具集
 *
 * 严格遵循三模式行为边界：
 * - advisor（精修顾问）：仅执行点对点查询、改提示词、单镜/单资产微调与诊断，硬拦截 run_episode_pipeline 自动托管
 * - co_producer（监制共创）：支持按卡点推进流水线（资产定妆卡点 → 分镜开拍前摘要卡点 → 终审出片）
 * - autopilot（全自动导演）：支持全链路无人值守推进直至精剪成片交付
 */
import crypto from 'node:crypto'
import { createTool } from '@mastra/core/tools'
import { z } from 'zod'
import {
  emitAssistantCardFromRC,
  getAssistantCallbacksFromRC,
  getAssistantModeFromRC,
  getDramaId,
  getEpisodeId,
} from '../context.js'
import {
  auditAndRepairNextShotPrompt,
  pdsAdvancePipeline,
  pdsCreateDrama,
  pdsCreateEpisode,
  pdsDecomposeStoryboards,
  pdsDesignVoices,
  pdsDiscoverModels,
  pdsDoctor,
  pdsExtractAssets,
  pdsGenerateAssets,
  pdsGenerateStoryboardsOrBlocking,
  pdsGenerateVideos,
  pdsInspectVisual,
  pdsInspectWorkspace,
  pdsManageBgm,
  pdsManageSkills,
  pdsPatchClip,
  pdsQaAssets,
  pdsQaVideos,
  pdsReadDocument,
  pdsRefreshVideoPrompts,
  pdsRegenerateSingleAsset,
  pdsRenderFinalCut,
  pdsRewriteScript,
  pdsRunSeriesPipeline,
  pdsSetDefaultModel,
  pdsUpdatePromptWithDiff,
} from '../../services/pds-director.js'

function resolveEpId(inputId: number | null | undefined, context: any): number {
  const id = (inputId ?? undefined) || getEpisodeId(context?.requestContext) || 0
  if (!id) throw new Error('未指定剧集 ID（episode_id），请先进入某集工作台或指定 episode_id')
  return id
}

function resolveDramaId(inputId: number | null | undefined, context: any): number | undefined {
  const id = (inputId ?? undefined) || getDramaId(context?.requestContext) || 0
  return id > 0 ? id : undefined
}

const pdsDoctorTool = createTool({
  id: 'pds_doctor',
  description: '体检本地后端与 5 类 AI 服务（text/image/video/tts/music）当前默认模型渠道连通性及配乐库状态。接管任何新集或排查报错前优先调用。',
  inputSchema: z.object({}),
  execute: async (_input, context) => pdsDoctor(getAssistantCallbacksFromRC(context?.requestContext)),
})

const pdsDiscoverModelsTool = createTool({
  id: 'pds_discover_models',
  description: '实时从网关拉取当前可用模型列表并可做零计费探测（--verify / --deep）。严禁猜测或写死模型名，遇到 503 或切换模型前必须调用。',
  inputSchema: z.object({
    service_type: z.enum(['text', 'image', 'video', 'tts', 'music']).optional(),
    config_id: z.number().optional(),
    verify: z.boolean().optional(),
    deep: z.boolean().optional(),
    only_available: z.boolean().optional(),
  }),
  execute: async (input) => pdsDiscoverModels({
    serviceType: input.service_type,
    configId: input.config_id,
    verify: input.verify,
    deep: input.deep,
    onlyAvailable: input.only_available,
  }),
})

const pdsSetDefaultModelTool = createTool({
  id: 'pds_set_default_model',
  description: '将探测到的可用模型设为指定服务类型的全局首选默认模型。',
  inputSchema: z.object({
    service_type: z.enum(['text', 'image', 'video', 'tts', 'music']),
    model: z.string(),
    config_id: z.number().optional(),
  }),
  execute: async (input, context) => pdsSetDefaultModel(
    { serviceType: input.service_type, model: input.model, configId: input.config_id },
    getAssistantCallbacksFromRC(context?.requestContext),
  ),
})

const pdsInspectWorkspaceTool = createTool({
  id: 'pds_inspect_workspace',
  description: '读取当前页面对应的短剧项目、剧集剧本、角色（含造型卡与音色状态）、场景、道具、分镜列表及当前聚焦镜头/资产的完整提示词。',
  inputSchema: z.object({
    drama_id: z.number().optional(),
    episode_id: z.number().optional(),
    storyboard_id: z.number().optional(),
  }),
  execute: async (input, context) => pdsInspectWorkspace({
    dramaId: resolveDramaId(input.drama_id, context),
    episodeId: input.episode_id || getEpisodeId(context?.requestContext) || undefined,
    storyboardId: input.storyboard_id,
  }),
})

const pdsCreateDramaTool = createTool({
  id: 'pds_create_drama',
  description: '新建一部短剧项目。',
  inputSchema: z.object({
    title: z.string(),
    style: z.string().optional().describe('视觉风格预设 value，如 live-urban / live-western / 3d / anime / guofeng'),
    aspect_ratio: z.string().optional().describe('画幅比例，如 9:16 或 16:9'),
    language: z.string().optional().describe('剧目内容语言，如 zh / en / ja / ko'),
    description: z.string().optional(),
  }),
  execute: async (input, context) => pdsCreateDrama({
    title: input.title,
    style: input.style,
    aspectRatio: input.aspect_ratio,
    language: input.language,
    description: input.description,
  }, getAssistantCallbacksFromRC(context?.requestContext)),
})

const pdsCreateEpisodeTool = createTool({
  id: 'pds_create_episode',
  description: '在指定短剧下新建一集，可附带原始小说/大纲或已格式化的剧本内容。',
  inputSchema: z.object({
    drama_id: z.number().optional(),
    title: z.string(),
    raw_content: z.string().optional(),
    script_content: z.string().optional(),
  }),
  execute: async (input, context) => {
    const dramaId = resolveDramaId(input.drama_id, context)
    if (!dramaId) throw new Error('请指定 drama_id')
    return pdsCreateEpisode({
      dramaId,
      title: input.title,
      rawContent: input.raw_content,
      scriptContent: input.script_content,
    }, getAssistantCallbacksFromRC(context?.requestContext))
  },
})

const pdsRewriteScriptTool = createTool({
  id: 'pds_rewrite_script',
  description: '调用剧本编剧 Agent 将当前剧集原始内容改写为强钩子、高张力的格式化短剧剧本并自动备份旧快照。',
  inputSchema: z.object({
    episode_id: z.number().optional(),
    instruction: z.string().optional(),
  }),
  execute: async (input, context) => pdsRewriteScript({
    episodeId: resolveEpId(input.episode_id, context),
    instruction: input.instruction,
  }, getAssistantCallbacksFromRC(context?.requestContext)),
})

const pdsUpdatePromptTool = createTool({
  id: 'pds_update_prompt',
  description: '直接修改并保存分镜视频词/故事板词/站位词或角色/造型卡/场景/道具的生图提示词。保存后自动刷新页面并在对话中生成带「一键撤销恢复旧词」和「用新词重抽」按钮的对比卡片。',
  inputSchema: z.object({
    target_kind: z.enum([
      'storyboard_video',
      'storyboard_image',
      'storyboard_blocking',
      'character',
      'character_styling',
      'scene',
      'prop',
    ]),
    target_id: z.number().describe('对应分镜 ID、角色 ID、造型卡 ID、场景 ID 或道具 ID'),
    new_prompt: z.string().describe('修改后的完整新提示词'),
    parent_id: z.number().nullish().describe('仅 character_styling 时可选传入所属 character_id'),
    episode_id: z.number().nullish(),
    duration: z.number().nullish().describe('仅 storyboard_video 时可选顺带调整分镜时长（秒）'),
    description: z.string().nullish().describe('仅 storyboard_video 时可选顺带更新画面描述'),
    prepend_style: z.boolean().nullish().describe('角色/场景/道具生图词是否自动在开头拼接剧目视觉风格词'),
  }),
  execute: async (input, context) => pdsUpdatePromptWithDiff({
    targetKind: input.target_kind,
    targetId: input.target_id,
    newPrompt: input.new_prompt,
    parentId: input.parent_id ?? undefined,
    episodeId: (input.episode_id ?? undefined) || getEpisodeId(context?.requestContext) || undefined,
    expectedDramaId: getDramaId(context?.requestContext) || undefined,
    duration: input.duration ?? undefined,
    description: input.description ?? undefined,
    prependStyle: input.prepend_style ?? undefined,
  }, getAssistantCallbacksFromRC(context?.requestContext)),
})

const pdsExtractAssetsTool = createTool({
  id: 'pds_extract_assets',
  description: '从当前集剧本提取并去重角色、无人物场景空镜与关键道具资产。',
  inputSchema: z.object({
    episode_id: z.number().optional(),
    targets: z.array(z.enum(['characters', 'scenes', 'props'])).optional(),
  }),
  execute: async (input, context) => pdsExtractAssets({
    episodeId: resolveEpId(input.episode_id, context),
    targets: input.targets,
    wait: true,
  }, getAssistantCallbacksFromRC(context?.requestContext)),
})

const pdsRegenerateSingleAssetTool = createTool({
  id: 'pds_regenerate_single_asset',
  description: '【单点重抽专用】仅重画指定的 1 张角色主图、1 张角色造型卡、1 张场景空镜或 1 张道具图，物理上绝不会波及同集/同剧其他任何资产。用户要求重画单个资产时必须优先调用本工具！',
  inputSchema: z.object({
    target_kind: z.enum(['character', 'character_styling', 'scene', 'prop']),
    target_id: z.number().describe('要重抽的单个资产 ID'),
    parent_id: z.number().nullish().describe('仅 character_styling 时可选传入所属 character_id'),
    episode_id: z.number().nullish(),
  }),
  execute: async (input, context) => pdsRegenerateSingleAsset({
    targetKind: input.target_kind,
    targetId: input.target_id,
    parentId: input.parent_id ?? undefined,
    episodeId: (input.episode_id ?? undefined) || getEpisodeId(context?.requestContext) || undefined,
    expectedDramaId: getDramaId(context?.requestContext) || undefined,
    wait: true,
  }, getAssistantCallbacksFromRC(context?.requestContext)),
})

const pdsGenerateAssetsTool = createTool({
  id: 'pds_generate_assets',
  description: '为本集补齐缺失资产图，或按显式传入的精确 ID 列表生成指定资产图。注意：不传任何 ID 时严禁 force/only_missing=false 覆盖已有图；重抽单张资产请优先用 pds_regenerate_single_asset。',
  inputSchema: z.object({
    episode_id: z.number().nullish(),
    only_missing: z.boolean().nullish(),
    character_ids: z.array(z.number()).nullish(),
    styling_ids: z.array(z.number()).nullish(),
    scene_ids: z.array(z.number()).nullish(),
    prop_ids: z.array(z.number()).nullish(),
    force: z.boolean().nullish(),
  }),
  execute: async (input, context) => pdsGenerateAssets({
    episodeId: resolveEpId(input.episode_id, context),
    onlyMissing: input.only_missing ?? undefined,
    characterIds: input.character_ids,
    stylingIds: input.styling_ids,
    sceneIds: input.scene_ids,
    propIds: input.prop_ids,
    force: input.force ?? undefined,
    wait: true,
  }, getAssistantCallbacksFromRC(context?.requestContext)),
})

const pdsDesignVoicesTool = createTool({
  id: 'pds_design_voices',
  description: '为单角色、单集或整剧缺失音色的角色设计并自动绑定参考音色（严守先绑音色再拆分镜铁律）。',
  inputSchema: z.object({
    drama_id: z.number().optional(),
    episode_id: z.number().optional(),
    character_id: z.number().optional(),
    only_missing: z.boolean().optional(),
    voice_prompt: z.string().optional(),
    sample_text: z.string().optional(),
  }),
  execute: async (input, context) => pdsDesignVoices({
    dramaId: resolveDramaId(input.drama_id, context),
    episodeId: input.episode_id || getEpisodeId(context?.requestContext) || undefined,
    characterId: input.character_id,
    onlyMissing: input.only_missing,
    voicePrompt: input.voice_prompt,
    sampleText: input.sample_text,
  }, getAssistantCallbacksFromRC(context?.requestContext)),
})

const pdsDecomposeStoryboardsTool = createTool({
  id: 'pds_decompose_storyboards',
  description: '拆解整集分镜（动态时长 + 资产绑定 + 高密度 video_prompt，默认不生成故事板图提示词以节省额度）。若本集已有已生成视频，未传 force_replace: true 时会被安全拦截。',
  inputSchema: z.object({
    episode_id: z.number().nullish(),
    instruction: z.string().nullish(),
    video_model: z.string().nullish(),
    force_replace: z.boolean().nullish(),
  }),
  execute: async (input, context) => pdsDecomposeStoryboards({
    episodeId: resolveEpId(input.episode_id, context),
    instruction: input.instruction ?? undefined,
    videoModel: input.video_model ?? undefined,
    forceReplace: input.force_replace ?? undefined,
  }, getAssistantCallbacksFromRC(context?.requestContext)),
})

const pdsRefreshVideoPromptsTool = createTool({
  id: 'pds_refresh_video_prompts',
  description: '为缺失或指定的分镜批量刷新高密度 video_prompt（补绑角色音色后必调用以注入 #角色名 标签）。',
  inputSchema: z.object({
    episode_id: z.number().optional(),
    storyboard_ids: z.array(z.number()).optional(),
  }),
  execute: async (input, context) => pdsRefreshVideoPrompts({
    episodeId: resolveEpId(input.episode_id, context),
    storyboardIds: input.storyboard_ids,
    wait: true,
  }, getAssistantCallbacksFromRC(context?.requestContext)),
})

const pdsGenerateStoryboardVisualTool = createTool({
  id: 'pds_generate_storyboard_visual',
  description: '按需为指定分镜生成图1电影多格叙事故事板或图2《场景与走位设计》站位骨架图（自动携带上一镜尾帧+全量多参）。',
  inputSchema: z.object({
    episode_id: z.number().optional(),
    storyboard_ids: z.array(z.number()),
    kind: z.enum(['storyboard', 'blocking']).default('storyboard'),
    rewrite_prompt: z.boolean().optional(),
  }),
  execute: async (input, context) => pdsGenerateStoryboardsOrBlocking({
    episodeId: resolveEpId(input.episode_id, context),
    storyboardIds: input.storyboard_ids,
    kind: input.kind || 'storyboard',
    rewritePrompt: input.rewrite_prompt,
    wait: true,
  }, getAssistantCallbacksFromRC(context?.requestContext)),
})

const pdsGenerateVideosTool = createTool({
  id: 'pds_generate_videos',
  description: '为指定镜号或缺失的分镜生成视频（默认顺序链式生成，自动衔接上一镜尾帧，受 2 次重试上限熔断保护；精修顾问模式下必须指定 storyboard_ids 或 shot_numbers）。',
  inputSchema: z.object({
    episode_id: z.number().nullish(),
    storyboard_ids: z.array(z.number()).nullish(),
    shot_numbers: z.array(z.number()).nullish(),
    mode: z.enum(['sequential', 'concurrent']).nullish(),
    chain_prev_tail: z.boolean().nullish(),
    only_missing: z.boolean().nullish(),
    force: z.boolean().nullish(),
    model: z.string().nullish(),
  }),
  execute: async (input, context) => pdsGenerateVideos({
    episodeId: resolveEpId(input.episode_id, context),
    storyboardIds: input.storyboard_ids,
    shotNumbers: input.shot_numbers,
    assistantMode: getAssistantModeFromRC(context?.requestContext),
    mode: input.mode ?? undefined,
    chainPrevTail: input.chain_prev_tail ?? undefined,
    onlyMissing: input.only_missing ?? undefined,
    force: input.force ?? undefined,
    model: input.model ?? undefined,
    wait: true,
  }, getAssistantCallbacksFromRC(context?.requestContext)),
})

const pdsQaAssetsTool = createTool({
  id: 'pds_qa_assets',
  description: '运行资产三层质检（硬指标 + 高清定妆联排图 Contact Sheet + 自动视觉审片），并在对话中展示联排图卡片。',
  inputSchema: z.object({
    episode_id: z.number().optional(),
    use_vision: z.boolean().optional(),
  }),
  execute: async (input, context) => pdsQaAssets({
    episodeId: resolveEpId(input.episode_id, context),
    useVision: input.use_vision,
  }, getAssistantCallbacksFromRC(context?.requestContext)),
})

const pdsQaVideosTool = createTool({
  id: 'pds_qa_videos',
  description: '运行分镜视频三层质检（音画探针 + 对比联排图 Contact Sheet + 自动调用多模态视觉模型逐页审阅全部联排图画面与结尾钩子），即使主对话模型为纯文本也可正常看像素，并输出 salvageable_by_trim 零成本抢救建议。注意：返回 verdict="signal_ok_needs_visual_review" 仅代表音画硬指标通过、提示可审阅画面，无需任何页面人工解锁即可直接调用 pds_render_final_cut 渲染全部镜头成片。',
  inputSchema: z.object({
    episode_id: z.number().nullish(),
    storyboard_ids: z.array(z.number().nullable()).nullish(),
    pages: z.array(z.number().nullable()).nullish().describe('可选：仅视觉审阅指定页码的联排图；不传则默认逐页审阅整集全部联排图'),
    use_vision: z.boolean().nullish(),
  }),
  execute: async (input, context) => {
    const cleanSbIds = Array.isArray(input.storyboard_ids)
      ? input.storyboard_ids.map(Number).filter(n => Number.isInteger(n) && n > 0)
      : undefined
    const cleanPages = Array.isArray(input.pages)
      ? input.pages.map(Number).filter(n => Number.isInteger(n) && n > 0)
      : undefined
    return pdsQaVideos({
      episodeId: resolveEpId(input.episode_id, context),
      storyboardIds: cleanSbIds?.length ? cleanSbIds : undefined,
      pages: cleanPages?.length ? cleanPages : undefined,
      useVision: input.use_vision ?? undefined,
    }, getAssistantCallbacksFromRC(context?.requestContext))
  },
})

const pdsInspectVisualTool = createTool({
  id: 'pds_inspect_visual',
  description: '直接调用后台多模态视觉模型查看并对比真实画面像素（即使当前主对话模型是 DeepSeek 等纯文本模型也可正常看图）：支持查看/对比任意角色定妆图、造型卡、场景空镜、道具图（如核对简历证件照与主角正脸是否一致）、指定分镜视频（自动抽取 6 帧网格看画面动作/脸部/伪字幕）或指定联排图路径。',
  inputSchema: z.object({
    question: z.string().describe('明确说明需要视觉核查或对比的具体问题，如「对比角色林小舟定妆照与简历道具上的证件照五官是否一致」或「检查分镜 03 画面有无换脸、手指畸形或乱码字幕」'),
    episode_id: z.number().nullish(),
    storyboard_ids: z.array(z.number().nullable()).nullish(),
    shot_numbers: z.array(z.number().nullable()).nullish(),
    character_ids: z.array(z.number().nullable()).nullish(),
    styling_ids: z.array(z.number().nullable()).nullish(),
    scene_ids: z.array(z.number().nullable()).nullish(),
    prop_ids: z.array(z.number().nullable()).nullish(),
    image_paths: z.array(z.string().nullable()).nullish().describe('可选：直接指定本地/静态图片路径（如 static/qa/episode_22_videos_sheet_1.jpg）'),
  }),
  execute: async (input, context) => pdsInspectVisual({
    question: input.question,
    episodeId: (input.episode_id ?? undefined) || getEpisodeId(context?.requestContext) || undefined,
    storyboardIds: input.storyboard_ids,
    shotNumbers: input.shot_numbers,
    characterIds: input.character_ids,
    stylingIds: input.styling_ids,
    sceneIds: input.scene_ids,
    propIds: input.prop_ids,
    imagePaths: input.image_paths,
  }, getAssistantCallbacksFromRC(context?.requestContext)),
})

const pdsManageBgmTool = createTool({
  id: 'pds_manage_bgm',
  description: '查看配乐库、同步 60 首短剧精选纯音乐，或调用真实 AI 配乐服务生成情绪 BGM。',
  inputSchema: z.object({
    action: z.enum(['list', 'sync_curated', 'generate']),
    mood: z.string().optional(),
    prompt: z.string().optional(),
    title: z.string().optional(),
    duration_sec: z.number().optional(),
  }),
  execute: async (input) => pdsManageBgm({
    action: input.action,
    mood: input.mood,
    prompt: input.prompt,
    title: input.title,
    durationSec: input.duration_sec,
  }),
})

const pdsPatchClipTool = createTool({
  id: 'pds_patch_clip',
  description: '微调精剪时间线中指定分镜的入点/出点/倍速（用于零成本剪辑抢救中间镜头；严禁对最后一镜压轴结尾钩子盲目裁尾或加速）。',
  inputSchema: z.object({
    episode_id: z.number().nullish(),
    shot_number: z.number(),
    trim_in: z.number().nullish(),
    trim_out: z.number().nullish(),
    speed: z.number().nullish(),
    allow_trim_ending_hook: z.boolean().nullish(),
  }),
  execute: async (input, context) => pdsPatchClip({
    episodeId: resolveEpId(input.episode_id, context),
    shotNumber: input.shot_number,
    trimIn: input.trim_in ?? undefined,
    trimOut: input.trim_out ?? undefined,
    speed: input.speed ?? undefined,
    allowTrimEndingHook: input.allow_trim_ending_hook ?? undefined,
  }, getAssistantCallbacksFromRC(context?.requestContext)),
})

const pdsRenderFinalCutTool = createTool({
  id: 'pds_render_final_cut',
  description: '渲染并输出本集最终精剪成片 MP4，并在对话中返回可直接预览的成片卡片。无需用户在页面手工确认分镜——当已有时间线片段数与当前已生成分镜不一致或有分镜重抽时，本工具会自动先同步重建全集精剪时间线再渲染全部镜头。',
  inputSchema: z.object({
    episode_id: z.number().nullish(),
    rebuild_timeline: z.boolean().nullish().describe('可选：是否强制重新分析并重建整集时间线后再渲染（默认当时间线过期时已自动重建）'),
  }),
  execute: async (input, context) => pdsRenderFinalCut({
    episodeId: resolveEpId(input.episode_id, context),
    rebuildTimeline: input.rebuild_timeline ?? undefined,
    wait: true,
  }, getAssistantCallbacksFromRC(context?.requestContext)),
})

const pdsManageSkillsTool = createTool({
  id: 'pds_manage_skills',
  description: '查看、读取、开启或关闭工作台扩展技能库（skills/library/*）。',
  inputSchema: z.object({
    action: z.enum(['list', 'read', 'enable', 'disable']),
    skill_id: z.string().optional(),
    ref_path: z.string().optional(),
    only_enabled: z.boolean().optional(),
  }),
  execute: async (input) => pdsManageSkills({
    action: input.action,
    skillId: input.skill_id,
    refPath: input.ref_path,
    onlyEnabled: input.only_enabled,
  }),
})

const runEpisodePipelineTool = createTool({
  id: 'run_episode_pipeline',
  description: '按当前会话工作模式托管推进整集短剧流水线：在「监制共创」模式下自动停在资产定妆卡点或分镜开拍前摘要卡点等待确认；在「全自动导演」模式下无人值守跑完全流程并渲染成片；「精修顾问」模式禁止调用。',
  inputSchema: z.object({
    episode_id: z.number().optional(),
    phase: z.enum(['auto', 'to_asset_lock', 'to_storyboard_ready', 'to_final']).optional(),
  }),
  execute: async (input, context) => {
    const mode = getAssistantModeFromRC(context?.requestContext)
    if (mode === 'advisor') {
      return {
        blocked: true,
        reason: '当前处于「精修顾问」模式，不允许自动推进整集托管流水线。请引导用户在顶部模式切换栏切到「监制共创」或「全自动导演」模式后再执行托管。',
      }
    }
    return pdsAdvancePipeline({
      episodeId: resolveEpId(input.episode_id, context),
      mode,
      phase: input.phase,
    }, getAssistantCallbacksFromRC(context?.requestContext))
  },
})

const pdsReadDocumentTool = createTool({
  id: 'pds_read_document',
  description: '读取用户上传的文档（doc_id）或电脑本地路径下的小说/剧本/策划文档（file_path），支持 .txt（自动识别 UTF-8/GBK 中文编码）、.md、.docx、.pdf、.rtf、.html，返回章节目录、正文片段，并可按目标集数智能切分前 N 集原著内容。',
  inputSchema: z.object({
    doc_id: z.string().nullish().describe('用户通过界面上传后得到的文档 ID（如 doc_xxxx）'),
    file_path: z.string().nullish().describe('本地文件路径（支持 ~/... 或绝对路径，如 /Users/.../小说.docx）'),
    chapter_index: z.number().nullish().describe('可选：读取指定第 N 章（从 1 开始）'),
    start_char: z.number().nullish().describe('可选：按字符偏移量分页读取起始位置'),
    max_chars: z.number().nullish().describe('可选：本次最多返回字符数（默认 8000，上限 30000）'),
    slice_for_episodes: z.number().nullish().describe('可选：若传入目标集数（如 3），自动返回适合改编成前 N 集短剧的原著切片'),
  }),
  execute: async (input) => pdsReadDocument({
    docId: input.doc_id ?? undefined,
    filePath: input.file_path ?? undefined,
    chapterIndex: input.chapter_index ?? undefined,
    startChar: input.start_char ?? undefined,
    maxChars: input.max_chars ?? undefined,
    sliceForEpisodes: input.slice_for_episodes ?? undefined,
  }),
})

const runSeriesPipelineTool = createTool({
  id: 'run_series_pipeline',
  description: '单会话内串行推进多集短剧连载托管流水线（如定目标做 10 集、拿一篇本地/上传小说自动做 3 集看看、或中止后继续做完剩余集数）：由后端确定性循环严格按「第1集全流程出片 → 第2集复用角色与音色出片 → … → 第N集」逐集完成，支持传入 source_doc_id 或 source_file_path 自动建剧并按原著切分各集剧本，已完成集自动跳过；支持随时点击中止按钮停下并在后续继续；「精修顾问」模式禁止调用。',
  inputSchema: z.object({
    drama_id: z.number().nullish().describe('目标短剧 ID（在剧目页或单集页可省略；若传入了 source_doc_id/source_file_path 且未指定 drama_id，会自动新建短剧项目）'),
    target_total_episodes: z.number().nullish().describe('整部剧目标做到的总集数，例如用户说「做 3 集看看」或「定目标做 10 集」时传 3 或 10'),
    start_episode_number: z.number().nullish().describe('起始集号，默认从第 1 集开始（已有成片的集会自动跳过）'),
    end_episode_number: z.number().nullish().describe('结束集号，如「把第 3 到第 6 集做完」时 start=3, end=6'),
    episode_ids: z.array(z.number().nullable()).nullish().describe('可选：显式指定要串行做完的既有剧集 ID 列表'),
    story_premise: z.string().nullish().describe('多集整体故事主线、核心爽点或用户交代的剧情走向要求（新建后续剧集剧本时遵循）'),
    source_doc_id: z.string().nullish().describe('可选：用户上传或已读取的小说/剧本文档 doc_id；传入后自动按原著切片逐集改编并全流程制作'),
    source_file_path: z.string().nullish().describe('可选：本地小说/剧本文档路径（如 ~/Desktop/小说.docx），直接读取并按原著全流程连做 N 集'),
    drama_title: z.string().nullish().describe('可选：根据小说自动新建短剧项目时的剧名'),
    drama_style: z.string().nullish().describe('可选：根据小说自动新建短剧时的视觉风格预设，如 live-urban / guofeng / anime / 3d'),
    episode_plans: z.array(z.object({
      episode_number: z.number().nullish(),
      title: z.string(),
      synopsis: z.string().nullish(),
    })).nullish().describe('可选：预先规划好的分集标题与剧情梗概列表；若未传，引擎会按原著切片或上集结尾钩子自动逐集续写'),
  }),
  execute: async (input, context) => {
    const mode = getAssistantModeFromRC(context?.requestContext)
    if (mode === 'advisor') {
      return {
        blocked: true,
        reason: '当前处于「精修顾问」模式，不允许自动推进多集连载流水线。请引导用户在输入框上方模式选择器切换至「全自动导演」或「监制共创」模式后再执行多集托管。',
      }
    }
    const cleanEpIds = Array.isArray(input.episode_ids)
      ? input.episode_ids.map(Number).filter(n => Number.isInteger(n) && n > 0)
      : undefined
    const cleanPlans = Array.isArray(input.episode_plans)
      ? input.episode_plans.map(p => ({
          ...(p.episode_number != null && Number.isInteger(Number(p.episode_number)) ? { episodeNumber: Number(p.episode_number) } : {}),
          title: p.title,
          ...(p.synopsis ? { synopsis: p.synopsis } : {}),
        }))
      : undefined
    return pdsRunSeriesPipeline({
      dramaId: resolveDramaId(input.drama_id, context),
      episodeId: getEpisodeId(context?.requestContext) || undefined,
      mode,
      targetTotalEpisodes: input.target_total_episodes ?? undefined,
      startEpisodeNumber: input.start_episode_number ?? undefined,
      endEpisodeNumber: input.end_episode_number ?? undefined,
      episodeIds: cleanEpIds?.length ? cleanEpIds : undefined,
      storyPremise: input.story_premise ?? undefined,
      sourceDocId: input.source_doc_id ?? undefined,
      sourceFilePath: input.source_file_path ?? undefined,
      dramaTitle: input.drama_title ?? undefined,
      dramaStyle: input.drama_style ?? undefined,
      episodePlans: cleanPlans?.length ? cleanPlans : undefined,
    }, getAssistantCallbacksFromRC(context?.requestContext))
  },
})

const pdsPresentChoicesTool = createTool({
  id: 'pds_present_choices',
  description: '当需要向用户提供 2 个及以上下一步操作、剧情方向、提示词方案或分支选项时调用，前端会自动弹出结构化选择框，且鼠标悬浮任意选项可查看完整详细信息。',
  inputSchema: z.object({
    question: z.string().describe('选择框标题/引导问题，如「请选择第 3 集下一步操作」'),
    options: z.array(z.object({
      id: z.string().describe('选项唯一标识，如 opt_1'),
      label: z.string().describe('简短明确的选项标题（4–16字）'),
      summary: z.string().optional().describe('一句话精炼摘要（展示在选择框列表中）'),
      detail: z.string().describe('该选项的完整详细说明（鼠标悬浮选项框时完整展示，支持 Markdown）'),
      reply_text: z.string().optional().describe('用户点击该选项后发送给助手的完整指令文案'),
      needs_input: z.boolean().optional().describe('选择该项后是否需要用户在输入框继续补充具体修改点/素材（true 时填入输入框聚焦，false 时直接发送）'),
    })).min(2).max(6),
  }),
  execute: async (input, context) => {
    const card = {
      type: 'choice_prompt' as const,
      id: crypto.randomUUID(),
      question: input.question.trim(),
      options: input.options.map((opt, idx) => ({
        id: opt.id || `opt_${idx + 1}`,
        label: opt.label.trim(),
        summary: (opt.summary || opt.detail).trim(),
        detail: opt.detail.trim(),
        ...(opt.reply_text ? { replyText: opt.reply_text.trim() } : {}),
        ...(opt.needs_input !== undefined ? { needsInput: opt.needs_input } : {}),
      })),
    }
    emitAssistantCardFromRC(context?.requestContext, card)
    return { presented: true, choice_count: card.options.length }
  },
})

const pdsReviewShotPromptTool = createTool({
  id: 'pds_review_shot_prompt',
  description: '结合上一镜已成片画面（真实结尾帧）与前后分镜剧本、角色音色、道具状态和设定时长，审查指定分镜（下一镜）的 video_prompt，指出所有不合理之处并自动修复写库（同时生成带问题清单的修改对比卡片）。',
  inputSchema: z.object({
    episode_id: z.number().nullish(),
    storyboard_id: z.number().describe('待审查的分镜 ID（通常是上一镜已成片后的下一镜）'),
    auto_apply: z.boolean().nullish().describe('是否直接将修复版写库并生成对比卡片（默认 true）'),
  }),
  execute: async (input, context) => auditAndRepairNextShotPrompt({
    episodeId: resolveEpId(input.episode_id, context),
    nextStoryboardId: input.storyboard_id,
    autoApply: input.auto_apply !== false,
  }, getAssistantCallbacksFromRC(context?.requestContext)),
})

export const pdsDirectorTools = {
  pds_doctor: pdsDoctorTool,
  pds_discover_models: pdsDiscoverModelsTool,
  pds_set_default_model: pdsSetDefaultModelTool,
  pds_inspect_workspace: pdsInspectWorkspaceTool,
  pds_create_drama: pdsCreateDramaTool,
  pds_create_episode: pdsCreateEpisodeTool,
  pds_rewrite_script: pdsRewriteScriptTool,
  pds_update_prompt: pdsUpdatePromptTool,
  pds_extract_assets: pdsExtractAssetsTool,
  pds_regenerate_single_asset: pdsRegenerateSingleAssetTool,
  pds_generate_assets: pdsGenerateAssetsTool,
  pds_design_voices: pdsDesignVoicesTool,
  pds_decompose_storyboards: pdsDecomposeStoryboardsTool,
  pds_refresh_video_prompts: pdsRefreshVideoPromptsTool,
  pds_review_shot_prompt: pdsReviewShotPromptTool,
  pds_generate_storyboard_visual: pdsGenerateStoryboardVisualTool,
  pds_generate_videos: pdsGenerateVideosTool,
  pds_qa_assets: pdsQaAssetsTool,
  pds_qa_videos: pdsQaVideosTool,
  pds_inspect_visual: pdsInspectVisualTool,
  pds_manage_bgm: pdsManageBgmTool,
  pds_patch_clip: pdsPatchClipTool,
  pds_render_final_cut: pdsRenderFinalCutTool,
  pds_manage_skills: pdsManageSkillsTool,
  pds_read_document: pdsReadDocumentTool,
  pds_present_choices: pdsPresentChoicesTool,
  run_episode_pipeline: runEpisodePipelineTool,
  run_series_pipeline: runSeriesPipelineTool,
}
