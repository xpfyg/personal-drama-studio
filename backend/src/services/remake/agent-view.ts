/**
 * 复刻工作室 · 外部 Agent CLI 脱敏视图与渲染进度摘要
 *
 * 设计约束：
 * 1. 渲染质检结果（visual_qa / audio_qa / retryHint 等）仅供 Web 工作台人工审阅，绝不透传给外部 Agent，
 *    避免外部 Agent 根据质检分数越权点评或自行发起重抽。
 * 2. 为外部 Agent 提供确定性的 `render_summary`（已完成段数、仍在渲染段、缺失/失败段编号与 segment_id、
 *    是否全部就绪、工作台链接、以及明确的下一步人工确认指令）：
 *    - 有缺失/失败片段 → 汇报缺失段号并向用户确认是否补抽，严禁自行补抽；
 *    - 全部片段渲染完成 → 先引导用户前往工作台审片并自主决定是否重抽，再向用户确认是否最终合成成片（export）。
 */

const AGENT_HIDDEN_QA_KEYS = new Set([
  'visual_qa',
  'audio_qa',
  'visualQa',
  'audioQa',
  'visualQaJson',
  'audioQaJson',
  'visual_qa_json',
  'audio_qa_json',
  'visual_qa_score',
  'audio_qa_score',
  'visualQaScore',
  'audioQaScore',
  'visual_qa_pass',
  'audio_qa_pass',
  'retry_hint',
  'retryHint',
])

export interface RemakeAgentMissingSegment {
  segment_index: number
  segment_id: number
}

export interface RemakeAgentFailedSegment {
  segment_index: number
  segment_id: number
  latest_take_id: number
  error_msg: string | null
}

export interface RemakeAgentRenderSummary {
  project_id: number
  episode_id: number | null
  episode_no: number | null
  studio_url: string
  total_segments: number
  completed_segments: number
  ready_segment_indices: number[]
  rendering_segment_indices: number[]
  missing_segment_indices: number[]
  missing_segment_ids: number[]
  missing_segments: RemakeAgentMissingSegment[]
  failed_segments: RemakeAgentFailedSegment[]
  all_segments_ready: boolean
  export_ready: boolean
  exported: boolean
  export_path: string | null
  qa_hidden_from_agent: true
  requires_user_confirmation: true
  next_step_for_agent: string
}

/**
 * 剔除单个 Take 对象上的全部视觉/语音质检字段，保留渲染状态、路径、模型与技术报错信息。
 */
export function sanitizeRemakeTakeForAgent<T>(take: T): T {
  if (!take || typeof take !== 'object' || Array.isArray(take)) return take
  const out: Record<string, any> = {}
  for (const [key, value] of Object.entries(take as Record<string, any>)) {
    if (AGENT_HIDDEN_QA_KEYS.has(key)) continue
    out[key] = value
  }
  return out as T
}

/**
 * 汇总本集复刻片段的渲染就绪情况，并输出下一步强制人工确认指引。
 */
export function buildRemakeEpisodeRenderSummary(projectId: number, detail: any): RemakeAgentRenderSummary {
  const activeEpisode = detail?.active_episode || null
  const segments: any[] = Array.isArray(detail?.segments)
    ? [...detail.segments].sort((a, b) => Number(a?.segment_index || 0) - Number(b?.segment_index || 0))
    : []
  const takes: any[] = Array.isArray(detail?.takes) ? detail.takes : []

  const takeById = new Map<number, any>()
  const takesBySegmentId = new Map<number, any[]>()
  for (const tk of takes) {
    const tid = Number(tk?.id || 0)
    const sid = Number(tk?.segment_id || 0)
    if (tid > 0) takeById.set(tid, tk)
    if (sid > 0) {
      const list = takesBySegmentId.get(sid) || []
      list.push(tk)
      takesBySegmentId.set(sid, list)
    }
  }
  for (const list of takesBySegmentId.values()) {
    list.sort((a, b) => Number(b?.id || 0) - Number(a?.id || 0))
  }

  const ready_segment_indices: number[] = []
  const rendering_segment_indices: number[] = []
  const missing_segment_indices: number[] = []
  const missing_segment_ids: number[] = []
  const missing_segments: RemakeAgentMissingSegment[] = []
  const failed_segments: RemakeAgentFailedSegment[] = []

  for (const seg of segments) {
    const segId = Number(seg?.id || 0)
    const segIdx = Number(seg?.segment_index || 0)
    const segTakes = takesBySegmentId.get(segId) || []
    const hasActiveTake = segTakes.some(t => t?.status === 'queued' || t?.status === 'processing')
    if (hasActiveTake) {
      rendering_segment_indices.push(segIdx)
    }

    const adoptedId = Number(seg?.adopted_take_id || 0)
    const adoptedTake = adoptedId > 0 ? takeById.get(adoptedId) : null
    const isAdoptedReady = Boolean(
      adoptedTake
      && adoptedTake.status === 'completed'
      && (adoptedTake.norm_video_path || adoptedTake.raw_video_path),
    )

    if (isAdoptedReady) {
      ready_segment_indices.push(segIdx)
    } else if (!hasActiveTake) {
      missing_segment_indices.push(segIdx)
      missing_segment_ids.push(segId)
      missing_segments.push({ segment_index: segIdx, segment_id: segId })
      const latestTake = segTakes[0]
      if (latestTake && latestTake.status === 'failed') {
        failed_segments.push({
          segment_index: segIdx,
          segment_id: segId,
          latest_take_id: Number(latestTake.id || 0),
          error_msg: typeof latestTake.error_msg === 'string' && latestTake.error_msg.trim()
            ? latestTake.error_msg.trim()
            : null,
        })
      }
    }
  }

  const total_segments = segments.length
  const completed_segments = ready_segment_indices.length
  const all_segments_ready = total_segments > 0
    && missing_segment_indices.length === 0
    && rendering_segment_indices.length === 0
  const exportPath = typeof activeEpisode?.export_path === 'string' && activeEpisode.export_path.trim()
    ? activeEpisode.export_path.trim()
    : null
  const exported = Boolean(exportPath)
  const studio_url = `/remake/${projectId}`

  let next_step_for_agent: string
  if (total_segments === 0) {
    next_step_for_agent = '本集尚未完成拉片拆段，请先按顺序执行 analyze → auto-cast → prepare-assets，再向用户汇报并等待确认。'
  } else if (rendering_segment_indices.length > 0) {
    next_step_for_agent = `仍有分段正在排队或渲染中（第 ${rendering_segment_indices.join('、')} 段），请等待当前批次完成后再向用户汇报，严禁重复提交。`
  } else if (missing_segment_indices.length > 0) {
    next_step_for_agent =
      `本集已完成 ${completed_segments}/${total_segments} 段，仍有缺失/未完成片段（第 ${missing_segment_indices.join('、')} 段；segment_id: ${missing_segment_ids.join(',')}）。`
      + `严禁 Agent 自行补抽或重抽！请如实列出缺失段号与失败原因，引导用户前往工作台 ${studio_url} 查看，并向用户确认是否补渲染这些缺失片段。`
  } else if (!exported) {
    next_step_for_agent =
      `本集全部 ${completed_segments}/${total_segments} 个片段均已渲染完成！严禁未经确认自动执行 export！`
      + `请先引导用户打开工作台 ${studio_url} 亲自审看各片段画面与声音（如有不满意片段，可直接在工作台重抽，或点名段号让我代为重抽），`
      + `并明确向用户确认「是否现在为您合成导出最终成片（以及是否需要硬压字幕）」，仅在用户确认后再执行 pds remake export。`
  } else {
    next_step_for_agent =
      `本集全部 ${completed_segments}/${total_segments} 个片段已完成且已合成成片（${exportPath}）。`
      + `如用户在工作台 ${studio_url} 审片后重抽了某些片段，请在用户确认后再次执行 pds remake export 重新合成最新成片。`
  }

  return {
    project_id: projectId,
    episode_id: activeEpisode?.id ? Number(activeEpisode.id) : null,
    episode_no: activeEpisode?.episode_no ? Number(activeEpisode.episode_no) : null,
    studio_url,
    total_segments,
    completed_segments,
    ready_segment_indices,
    rendering_segment_indices,
    missing_segment_indices,
    missing_segment_ids,
    missing_segments,
    failed_segments,
    all_segments_ready,
    export_ready: all_segments_ready,
    exported,
    export_path: exportPath,
    qa_hidden_from_agent: true,
    requires_user_confirmation: true,
    next_step_for_agent,
  }
}

/**
 * 脱敏 `GET /api/v1/remake/:id` 详情响应供外部 Agent CLI 使用：
 * - 所有 takes 移除视觉/语音质检字段；
 * - 附加确定性的 `render_summary` 供外部 Agent 汇报缺失片段或发起合成前人工确认。
 */
export function sanitizeRemakeDetailForAgent(projectId: number, detail: any): any {
  if (!detail || typeof detail !== 'object') return detail
  const sanitizedTakes = Array.isArray(detail.takes)
    ? detail.takes.map(sanitizeRemakeTakeForAgent)
    : []
  return {
    ...detail,
    takes: sanitizedTakes,
    render_summary: buildRemakeEpisodeRenderSummary(projectId, detail),
  }
}
