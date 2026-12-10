/**
 * 全局导演助手页面上下文与双向联动总线
 *
 * 1. 自动识别当前路由（首页 / 剧目详情 / 单集工作台 / 设置页）；
 * 2. 接受各页面组件注册细粒度实时状态（当前阶段、当前选中的分镜或角色/造型卡/场景/道具、顶部模型选择）；
 * 3. 提供数据无感热刷新（triggerPageRefresh）与步骤/镜头定位（navigatePageStage）。
 */
import { computed, onUnmounted, ref } from 'vue'
import { useRoute, navigateTo } from '#imports'

export interface AssistantFocusedItem {
  kind: 'storyboard' | 'character' | 'character_styling' | 'scene' | 'prop'
  id: number
  parentId?: number
  number?: number
  name?: string
  promptPreview?: string
  hasMedia?: boolean
}

export interface AssistantPageSnapshot {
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
  focusedItem?: AssistantFocusedItem | null
  models?: {
    textModel?: string
    textConfigId?: number
    imageModel?: string
    imageConfigId?: number
    videoModel?: string
    videoConfigId?: number
    resolution?: string
  }
}

export interface AssistantPageRegistration {
  id: string
  getState: () => Partial<AssistantPageSnapshot>
  refresh?: () => void | Promise<void>
  navigateStage?: (target: { stage?: string; storyboardId?: number; assetType?: string; assetId?: number }) => void
}

const activeRegistration = ref<AssistantPageRegistration | null>(null)
const tick = ref(0)

export function bumpAssistantContext() {
  tick.value++
}

export function registerAssistantPageState(reg: AssistantPageRegistration) {
  activeRegistration.value = reg
  tick.value++
  onUnmounted(() => {
    if (activeRegistration.value?.id === reg.id) {
      activeRegistration.value = null
      tick.value++
    }
  })
}

export async function triggerActivePageRefresh() {
  try {
    await activeRegistration.value?.refresh?.()
  } catch { /* ignore refresh errors */ }
}

export async function navigateToAssistantTarget(target: {
  route?: string
  stage?: string
  storyboardId?: number
  assetType?: string
  assetId?: number
}) {
  const route = useRoute()
  if (target.route && target.route !== route.path) {
    await navigateTo(target.route)
    setTimeout(() => {
      activeRegistration.value?.navigateStage?.(target)
    }, 350)
    return
  }
  activeRegistration.value?.navigateStage?.(target)
}

const STAGE_ZH: Record<string, string> = {
  script: '剧本',
  assets: '角色·场景·道具',
  videos: '分镜与视频',
  export: '精剪导出',
  episodes: '剧集列表',
}

export function useAssistantContext() {
  const route = useRoute()

  const pageContext = computed<AssistantPageSnapshot>(() => {
    // 订阅手动/响应式触发信号
    void tick.value
    const path = route.path || '/'
    const custom = activeRegistration.value?.getState?.() || {}

    let pageType: AssistantPageSnapshot['pageType'] = 'other'
    if (path === '/') pageType = 'home'
    else if (path === '/settings') pageType = 'settings'
    else if (/^\/drama\/\d+\/episode\/\d+/.test(path)) pageType = 'episode_studio'
    else if (/^\/drama\/\d+/.test(path)) pageType = 'drama_detail'

    const routeDramaId = route.params?.id ? Number(route.params.id) : undefined
    const routeEpNum = route.params?.episodeNumber ? Number(route.params.episodeNumber) : undefined

    const dramaId = custom.dramaId ?? (Number.isFinite(routeDramaId) ? routeDramaId : undefined)
    const episodeNumber = custom.episodeNumber ?? (Number.isFinite(routeEpNum) ? routeEpNum : undefined)
    const stage = custom.stage
    const subTab = custom.subTab
    const focusedItem = custom.focusedItem ?? null

    let label = custom.label || ''
    if (!label) {
      if (pageType === 'home') {
        label = '项目首页'
      } else if (pageType === 'settings') {
        label = subTab ? `设置 · ${subTab}` : '系统与 Agent 设置'
      } else if (pageType === 'drama_detail') {
        const title = custom.dramaTitle ? `《${custom.dramaTitle}》` : `剧目 #${dramaId ?? ''}`
        const tabLabel = subTab ? (STAGE_ZH[subTab] || subTab) : ''
        label = tabLabel ? `${title} · ${tabLabel}` : title
      } else if (pageType === 'episode_studio') {
        const title = custom.dramaTitle ? `《${custom.dramaTitle}》` : `剧目 #${dramaId ?? ''}`
        const epTag = episodeNumber ? `EP${String(episodeNumber).padStart(2, '0')}` : ''
        const stageTag = stage ? (STAGE_ZH[stage] || stage) : ''
        const parts = [title, epTag, stageTag].filter(Boolean)
        if (focusedItem) {
          if (focusedItem.kind === 'storyboard') {
            parts.push(`第 ${focusedItem.number ?? focusedItem.id} 镜`)
          } else if (focusedItem.name) {
            parts.push(focusedItem.name)
          }
        }
        label = parts.join(' · ')
      } else {
        label = path
      }
    }

    return {
      pageType,
      route: path,
      label,
      dramaId,
      dramaTitle: custom.dramaTitle,
      episodeId: custom.episodeId,
      episodeNumber,
      episodeTitle: custom.episodeTitle,
      stage,
      subTab,
      focusedItem,
      models: custom.models,
    }
  })

  const quickChips = computed<Array<{ label: string; prompt: string; suggestMode?: 'advisor' | 'co_producer' | 'autopilot' }>>(() => {
    const ctx = pageContext.value
    if (ctx.pageType === 'home') {
      return [
        { label: '🩺 服务与模型体检', prompt: '请运行 PDS 服务体检（pds_doctor），检查 5 类 AI 服务与配乐库状态。' },
        { label: '✨ 新建一部短剧', prompt: '我想新建一部现代都市反转短剧，请先帮我创建项目并引导我开始第 1 集。' },
        { label: '🧩 查看扩展技能库', prompt: '请列出当前已开启和关闭的扩展技能库。' },
      ]
    }
    if (ctx.pageType === 'settings') {
      return [
        { label: '🩺 全面体检 5 类服务', prompt: '请运行 PDS 服务体检，帮我检查当前配置是否全部连通可用。' },
        { label: '🔎 探测最新可用视频模型', prompt: '请实时探测当前网关可用的视频模型（verify + only_available），并推荐最稳的默认模型。' },
        { label: '🎵 同步 60 首精选 BGM', prompt: '请帮我同步 60 首短剧精选纯音乐到配乐库。' },
      ]
    }
    if (ctx.pageType === 'drama_detail') {
      return [
        { label: '🎙️ 补全整剧角色音色', prompt: '请检查这部剧所有角色的参考音色绑定状态，并为缺少音色的角色设计并绑定音色。' },
        { label: '📋 盘点整剧资产与进度', prompt: '请盘点当前这部剧的剧集进度、角色/场景/道具资产完整度，并告诉我下一步最该做什么。' },
        { label: '➕ 新建下一集', prompt: '请帮我为这部剧新建下一集。' },
      ]
    }
    if (ctx.pageType === 'episode_studio') {
      const f = ctx.focusedItem
      if (f && f.kind === 'storyboard') {
        return [
          { label: `✏️ 精修第 ${f.number ?? ''} 镜视频词`, prompt: `请读取第 ${f.number ?? f.id} 镜（ID:${f.id}）的完整信息，强化镜头语言、光影氛围与微表情细节，直接更新 video_prompt 并保存。`, suggestMode: 'advisor' },
          { label: `🎞️ 生成第 ${f.number ?? ''} 镜故事板`, prompt: `请为第 ${f.number ?? f.id} 镜（ID:${f.id}）按需生成多格叙事故事板图，帮我锁定构图。`, suggestMode: 'advisor' },
          { label: '🎬 监制托管本集', prompt: '请以「监制共创」模式接管本集后续制作，在关键卡点停下来找我确认。', suggestMode: 'co_producer' },
          { label: '🚀 全自动直出成片', prompt: '请以「全自动导演」模式全程托管本集直至精剪成片渲染完成，务必保护压轴结尾钩子完整。', suggestMode: 'autopilot' },
        ]
      }
      if (f && (f.kind === 'character' || f.kind === 'character_styling' || f.kind === 'scene' || f.kind === 'prop')) {
        return [
          { label: `✏️ 优化「${f.name || '当前资产'}」生图词`, prompt: `请读取当前聚焦的${f.kind}「${f.name || f.id}」（ID:${f.id}），帮我把它的生图最终提示词改得更具电影质感与辨识度，并直接保存。`, suggestMode: 'advisor' },
          { label: '🖼️ 运行本集资产质检', prompt: '请对本集所有角色、场景空镜、道具和音色运行三层质检并生成定妆联排图。', suggestMode: 'advisor' },
          { label: '🎬 监制托管本集', prompt: '请以「监制共创」模式接管本集制作，在资产定妆与分镜开拍前停下来找我确认。', suggestMode: 'co_producer' },
        ]
      }
      if (ctx.stage === 'assets') {
        return [
          { label: '🎙️ 补全本集角色音色', prompt: '请检查本集所有角色音色，为缺失音色的角色自动设计并绑定。', suggestMode: 'advisor' },
          { label: '🖼️ 资产三层质检拼图', prompt: '请运行本集资产质检并生成定妆联排图，排查场景空镜是否混入人物。', suggestMode: 'advisor' },
          { label: '🎬 监制模式推进本集', prompt: '请以「监制共创」模式推进本集，在关键卡点停下来向我展示确认。', suggestMode: 'co_producer' },
        ]
      }
      if (ctx.stage === 'export') {
        return [
          { label: '🔍 视频质检 & 核查结尾钩子', prompt: '请运行本集视频三层质检，重点核查最后 1~2 个压轴结尾钩子镜是否完整无崩坏。', suggestMode: 'advisor' },
          { label: '✂️ 智能精剪并渲染成片', prompt: '请分析本集时间线，对中间有瑕疵镜头做零成本裁切抢救（严禁裁掉结尾钩子），然后渲染最终成片 MP4。', suggestMode: 'advisor' },
        ]
      }
      return [
        { label: '🎬 监制共创托管本集', prompt: '请以「监制共创」模式接管本集制作，在资产定妆卡点和分镜开拍前摘要卡点停下来向我确认。', suggestMode: 'co_producer' },
        { label: '🚀 全自动托管直出成片', prompt: '请以「全自动导演」模式全程托管本集，从当前进度一路推进到最终精剪成片 MP4 交付。', suggestMode: 'autopilot' },
        { label: '📝 润色优化当前剧本', prompt: '请检查当前集剧本的开场前 15 秒钩子和集末悬念断章，帮我强化戏剧张力并保存。', suggestMode: 'advisor' },
      ]
    }
    return [
      { label: '🩺 运行 PDS 体检', prompt: '请运行 PDS 服务体检检查当前 AI 服务状态。' },
    ]
  })

  return {
    pageContext,
    quickChips,
  }
}
