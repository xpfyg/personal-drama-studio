/**
 * 工作台全功能对齐服务层（Single Source of Truth）
 * 同时服务于：
 * 1. 全局导演助手（studio_director -> pds-director-tools.ts）
 * 2. 外部 Agent / 终端 CLI（./pds -> backend/src/cli/pds.ts）
 *
 * 覆盖所有此前仅在前端 UI 可操作的能力：
 * - 音色库选绑/解绑/导入/编辑/删除
 * - 音效库 & 配乐库完整管理
 * - 分镜增删改、资产绑定、尾帧衔接、同场次站位同步、看图重写视频词、故事板质检、3D灰模删除
 * - 角色/场景/道具 CRUD & 角色多造型变体卡（Stylings）全量管理
 * - 剧目/剧集编辑与删除、剧集快照创建与回滚、剪映草稿包与字幕导出
 * - 画风预设、内容语言、违禁词表、Agent System Prompt、自定义 Skill 增删改、AI 渠道配置 CRUD、存储清理/中转、任务恢复/删除
 */
import fs from 'node:fs'
import path from 'node:path'
import { createInternalStudioClient } from './pds-client.js'
import type { AssistantDirectorCallbacks } from './pds-director.js'

function q(params: Record<string, string | number | boolean | undefined | null>): string {
  const sp = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') sp.set(k, String(v))
  }
  const str = sp.toString()
  return str ? `?${str}` : ''
}

// ============================================================================
// 1. 音色库完整管理（查 / 选绑 / 解绑 / 本地导入 / 编辑 / 删除）
// ============================================================================

export async function pdsManageVoices(params: {
  action: 'list' | 'bind' | 'unbind' | 'import_local' | 'update' | 'delete'
  voiceId?: number
  characterId?: number
  filePath?: string
  title?: string
  gender?: string
  language?: string
  tags?: string
}, callbacks?: AssistantDirectorCallbacks) {
  const client = createInternalStudioClient()
  switch (params.action) {
    case 'list': {
      const tracks = await client.request<any[]>('GET', '/voice-library', undefined, null, callbacks?.abortSignal)
      return { count: (tracks || []).length, voices: tracks || [] }
    }
    case 'bind': {
      if (!params.voiceId || !params.characterId) {
        throw new Error('bind 需要提供 voice_id 和 character_id')
      }
      const res = await client.request<any>(
        'POST',
        `/voice-library/${params.voiceId}/bind`,
        { character_id: params.characterId },
        null,
        callbacks?.abortSignal,
      )
      callbacks?.onRefresh?.({ stage: 'assets' })
      return res
    }
    case 'unbind': {
      if (!params.characterId) throw new Error('unbind 需要提供 character_id')
      const res = await client.request<any>(
        'DELETE',
        `/characters/${params.characterId}/voice`,
        undefined,
        null,
        callbacks?.abortSignal,
      )
      callbacks?.onRefresh?.({ stage: 'assets' })
      return res
    }
    case 'import_local': {
      if (!params.filePath) throw new Error('import_local 需要提供 file_path')
      return client.request<any>('POST', '/voice-library/import-local', {
        file_path: params.filePath,
        title: params.title,
        gender: params.gender,
        language: params.language,
        tags: params.tags,
      }, null, callbacks?.abortSignal)
    }
    case 'update': {
      if (!params.voiceId) throw new Error('update 需要提供 voice_id')
      return client.request<any>('PATCH', `/voice-library/${params.voiceId}`, {
        title: params.title,
        gender: params.gender,
        language: params.language,
        tags: params.tags,
      }, null, callbacks?.abortSignal)
    }
    case 'delete': {
      if (!params.voiceId) throw new Error('delete 需要提供 voice_id')
      return client.request<any>('DELETE', `/voice-library/${params.voiceId}`, undefined, null, callbacks?.abortSignal)
    }
  }
}

// ============================================================================
// 2. 音效库 & 配乐库扩展管理
// ============================================================================

export async function pdsManageSfx(params: {
  action: 'list' | 'import_local' | 'update' | 'delete'
  sfxId?: number
  category?: string
  filePath?: string
  title?: string
  tags?: string
}, callbacks?: AssistantDirectorCallbacks) {
  const client = createInternalStudioClient()
  switch (params.action) {
    case 'list': {
      const tracks = await client.request<any[]>('GET', '/timeline/sfx', undefined, null, callbacks?.abortSignal)
      const filtered = params.category
        ? (tracks || []).filter((t: any) => String(t.category || '').toLowerCase() === params.category!.toLowerCase())
        : (tracks || [])
      return { count: filtered.length, tracks: filtered }
    }
    case 'import_local': {
      if (!params.filePath) throw new Error('import_local 需要提供 file_path')
      return client.request<any>('POST', '/timeline/sfx/import-local', {
        file_path: params.filePath,
        title: params.title,
        category: params.category,
        tags: params.tags,
      }, null, callbacks?.abortSignal)
    }
    case 'update': {
      if (!params.sfxId) throw new Error('update 需要提供 sfx_id')
      return client.request<any>('PATCH', `/timeline/sfx/${params.sfxId}`, {
        title: params.title,
        category: params.category,
        tags: params.tags,
      }, null, callbacks?.abortSignal)
    }
    case 'delete': {
      if (!params.sfxId) throw new Error('delete 需要提供 sfx_id')
      return client.request<any>('DELETE', `/timeline/sfx/${params.sfxId}`, undefined, null, callbacks?.abortSignal)
    }
  }
}

export async function pdsManageBgmExtra(params: {
  action: 'import_local' | 'update' | 'delete'
  bgmId?: number
  filePath?: string
  title?: string
  mood?: string
  tags?: string
  bpm?: number
}, callbacks?: AssistantDirectorCallbacks) {
  const client = createInternalStudioClient()
  switch (params.action) {
    case 'import_local': {
      if (!params.filePath) throw new Error('import_local 需要提供 file_path')
      return client.request<any>('POST', '/timeline/bgm/import-local', {
        file_path: params.filePath,
        title: params.title,
        mood: params.mood,
        tags: params.tags,
        bpm: params.bpm,
      }, null, callbacks?.abortSignal)
    }
    case 'update': {
      if (!params.bgmId) throw new Error('update 需要提供 bgm_id')
      return client.request<any>('PATCH', `/timeline/bgm/${params.bgmId}`, {
        title: params.title,
        mood: params.mood,
        tags: params.tags,
        bpm: params.bpm,
      }, null, callbacks?.abortSignal)
    }
    case 'delete': {
      if (!params.bgmId) throw new Error('delete 需要提供 bgm_id')
      return client.request<any>('DELETE', `/timeline/bgm/${params.bgmId}`, undefined, null, callbacks?.abortSignal)
    }
  }
}

// ============================================================================
// 3. 分镜精细操控（增删改、资产绑定、尾帧衔接、同场次站位同步、看图重写、灰模删除、故事板质检）
// ============================================================================

export async function pdsManageStoryboard(params: {
  action:
    | 'create'
    | 'update'
    | 'delete'
    | 'reorder'
    | 'sync_prev_tail'
    | 'sync_sequence_staging'
    | 'rewrite_video_prompt'
    | 'delete_clay_render'
  episodeId?: number
  storyboardId?: number
  orderedStoryboardIds?: number[]
  fields?: Record<string, any>
  visionModel?: string
}, callbacks?: AssistantDirectorCallbacks) {
  const client = createInternalStudioClient()
  switch (params.action) {
    case 'create': {
      const epId = params.episodeId ?? params.fields?.episode_id
      if (!epId) throw new Error('create 需要提供 episode_id')
      const res = await client.request<any>('POST', '/storyboards', {
        episode_id: epId,
        ...(params.fields || {}),
      }, null, callbacks?.abortSignal)
      callbacks?.onRefresh?.({ episodeId: epId, stage: 'storyboard' })
      return res
    }
    case 'update': {
      if (!params.storyboardId) throw new Error('update 需要提供 storyboard_id')
      const res = await client.request<any>('PUT', `/storyboards/${params.storyboardId}`, params.fields || {}, null, callbacks?.abortSignal)
      callbacks?.onRefresh?.({ episodeId: params.episodeId, stage: 'storyboard' })
      return res
    }
    case 'delete': {
      if (!params.storyboardId) throw new Error('delete 需要提供 storyboard_id')
      const res = await client.request<any>('DELETE', `/storyboards/${params.storyboardId}`, undefined, null, callbacks?.abortSignal)
      callbacks?.onRefresh?.({ episodeId: params.episodeId, stage: 'storyboard' })
      return res
    }
    case 'reorder': {
      const epId = params.episodeId ?? params.fields?.episode_id
      if (!epId) throw new Error('reorder 需要提供 episode_id')
      const orderedIds = params.orderedStoryboardIds ?? params.fields?.ordered_storyboard_ids
      const res = await client.request<any>('POST', '/storyboards/reorder', {
        episode_id: epId,
        ...(Array.isArray(orderedIds) ? { ordered_storyboard_ids: orderedIds } : {}),
      }, null, callbacks?.abortSignal)
      callbacks?.onRefresh?.({ episodeId: epId, stage: 'storyboard' })
      return res
    }
    case 'sync_prev_tail': {
      if (!params.storyboardId) throw new Error('sync_prev_tail 需要提供 storyboard_id')
      const res = await client.request<any>('POST', `/storyboards/${params.storyboardId}/sync-prev-tail`, {}, null, callbacks?.abortSignal)
      callbacks?.onRefresh?.({ episodeId: params.episodeId, stage: 'video' })
      return res
    }
    case 'sync_sequence_staging': {
      if (!params.storyboardId) throw new Error('sync_sequence_staging 需要提供 storyboard_id')
      const res = await client.request<any>('POST', `/storyboards/${params.storyboardId}/sync-sequence-staging`, params.fields || {}, null, callbacks?.abortSignal)
      callbacks?.onRefresh?.({ episodeId: params.episodeId, stage: 'storyboard' })
      return res
    }
    case 'rewrite_video_prompt': {
      if (!params.storyboardId) throw new Error('rewrite_video_prompt 需要提供 storyboard_id')
      const res = await client.request<any>('POST', `/storyboards/${params.storyboardId}/rewrite-video-prompt`, {
        ...(params.visionModel ? { vision_model: params.visionModel } : {}),
        ...(params.fields || {}),
      }, null, callbacks?.abortSignal)
      callbacks?.onRefresh?.({ episodeId: params.episodeId, stage: 'video' })
      return res
    }
    case 'delete_clay_render': {
      if (!params.storyboardId) throw new Error('delete_clay_render 需要提供 storyboard_id')
      const res = await client.request<any>('DELETE', `/storyboards/${params.storyboardId}/clay-render`, undefined, null, callbacks?.abortSignal)
      callbacks?.onRefresh?.({ episodeId: params.episodeId, stage: 'storyboard' })
      return res
    }
  }
}

export async function pdsQaStoryboards(params: {
  episodeId: number
  shotNumbers?: number[]
}, callbacks?: AssistantDirectorCallbacks) {
  const client = createInternalStudioClient()
  callbacks?.onProgress?.('正在生成多格故事板对比联排图并执行硬指标体检…')
  const res = await client.request<any>('POST', `/qa/episodes/${params.episodeId}/storyboards`, {
    ...(params.shotNumbers?.length ? { shot_numbers: params.shotNumbers } : {}),
  }, null, callbacks?.abortSignal)
  return res
}

// ============================================================================
// 4. 资产 CRUD & 角色多造型变体卡（Character / Scene / Prop / Styling）
// ============================================================================

export async function pdsManageAsset(params: {
  targetType: 'character' | 'scene' | 'prop' | 'styling'
  action: 'list' | 'create' | 'update' | 'delete' | 'generate_prompt' | 'generate_image'
  id?: number
  characterId?: number
  stylingId?: number
  dramaId?: number
  episodeId?: number
  fields?: Record<string, any>
}, callbacks?: AssistantDirectorCallbacks) {
  const client = createInternalStudioClient()

  if (params.targetType === 'styling') {
    const charId = params.characterId ?? params.id
    if (!charId) throw new Error('styling 操作需要提供 character_id')
    switch (params.action) {
      case 'list':
        return client.request<any>('GET', `/characters/${charId}/stylings`, undefined, null, callbacks?.abortSignal)
      case 'create': {
        const res = await client.request<any>('POST', `/characters/${charId}/stylings`, params.fields || {}, null, callbacks?.abortSignal)
        callbacks?.onRefresh?.({ dramaId: params.dramaId, episodeId: params.episodeId, stage: 'assets' })
        return res
      }
      case 'update': {
        if (!params.stylingId) throw new Error('update styling 需要提供 styling_id')
        const res = await client.request<any>('PUT', `/characters/${charId}/stylings/${params.stylingId}`, params.fields || {}, null, callbacks?.abortSignal)
        callbacks?.onRefresh?.({ dramaId: params.dramaId, episodeId: params.episodeId, stage: 'assets' })
        return res
      }
      case 'delete': {
        if (!params.stylingId) throw new Error('delete styling 需要提供 styling_id')
        const res = await client.request<any>('DELETE', `/characters/${charId}/stylings/${params.stylingId}`, undefined, null, callbacks?.abortSignal)
        callbacks?.onRefresh?.({ dramaId: params.dramaId, episodeId: params.episodeId, stage: 'assets' })
        return res
      }
      case 'generate_prompt': {
        if (!params.stylingId) throw new Error('generate_prompt styling 需要提供 styling_id')
        const res = await client.request<any>('POST', `/characters/${charId}/stylings/${params.stylingId}/generate-prompt`, params.fields || {}, null, callbacks?.abortSignal)
        callbacks?.onRefresh?.({ dramaId: params.dramaId, episodeId: params.episodeId, stage: 'assets' })
        return res
      }
      case 'generate_image': {
        if (!params.stylingId) throw new Error('generate_image styling 需要提供 styling_id')
        const res = await client.request<any>('POST', `/characters/${charId}/stylings/${params.stylingId}/generate-image`, params.fields || {}, null, callbacks?.abortSignal)
        callbacks?.onRefresh?.({ dramaId: params.dramaId, episodeId: params.episodeId, stage: 'assets' })
        return res
      }
    }
  }

  const base = params.targetType === 'character'
    ? '/characters'
    : params.targetType === 'scene'
      ? '/scenes'
      : '/props'

  switch (params.action) {
    case 'list': {
      if (!params.episodeId) throw new Error(`list ${params.targetType} 需要提供 episode_id`)
      const epPath = params.targetType === 'character' ? 'characters' : params.targetType === 'scene' ? 'scenes' : 'props'
      return client.request<any>('GET', `/episodes/${params.episodeId}/${epPath}`, undefined, null, callbacks?.abortSignal)
    }
    case 'create': {
      const payload = {
        ...(params.dramaId ? { drama_id: params.dramaId } : {}),
        ...(params.episodeId ? { episode_id: params.episodeId } : {}),
        ...(params.fields || {}),
      }
      const res = await client.request<any>('POST', base, payload, null, callbacks?.abortSignal)
      callbacks?.onRefresh?.({ dramaId: params.dramaId, episodeId: params.episodeId, stage: 'assets' })
      return res
    }
    case 'update': {
      if (!params.id) throw new Error(`update ${params.targetType} 需要提供 id`)
      const res = await client.request<any>('PUT', `${base}/${params.id}`, params.fields || {}, null, callbacks?.abortSignal)
      callbacks?.onRefresh?.({ dramaId: params.dramaId, episodeId: params.episodeId, stage: 'assets' })
      return res
    }
    case 'delete': {
      if (!params.id) throw new Error(`delete ${params.targetType} 需要提供 id`)
      const res = await client.request<any>('DELETE', `${base}/${params.id}`, undefined, null, callbacks?.abortSignal)
      callbacks?.onRefresh?.({ dramaId: params.dramaId, episodeId: params.episodeId, stage: 'assets' })
      return res
    }
    case 'generate_prompt': {
      if (!params.id) throw new Error(`generate_prompt ${params.targetType} 需要提供 id`)
      const res = await client.request<any>('POST', `${base}/${params.id}/generate-prompt`, params.fields || {}, null, callbacks?.abortSignal)
      callbacks?.onRefresh?.({ dramaId: params.dramaId, episodeId: params.episodeId, stage: 'assets' })
      return res
    }
    case 'generate_image': {
      if (!params.id) throw new Error(`generate_image ${params.targetType} 需要提供 id`)
      const res = await client.request<any>('POST', `${base}/${params.id}/generate-image`, params.fields || {}, null, callbacks?.abortSignal)
      callbacks?.onRefresh?.({ dramaId: params.dramaId, episodeId: params.episodeId, stage: 'assets' })
      return res
    }
  }
}

// ============================================================================
// 5. 剧目 / 剧集编辑删除 + 版本快照回滚 + 剪映草稿与字幕导出
// ============================================================================

export async function pdsManageProject(params: {
  action:
    | 'update_drama'
    | 'delete_drama'
    | 'update_episode'
    | 'delete_episode'
    | 'list_snapshots'
    | 'create_snapshot'
    | 'restore_snapshot'
    | 'export_subtitles'
    | 'export_jianying_draft'
  dramaId?: number
  episodeId?: number
  snapshotId?: number
  note?: string
  format?: 'srt' | 'ass'
  outPath?: string
  fields?: Record<string, any>
}, callbacks?: AssistantDirectorCallbacks) {
  const client = createInternalStudioClient()
  switch (params.action) {
    case 'update_drama': {
      if (!params.dramaId) throw new Error('update_drama 需要提供 drama_id')
      const res = await client.request<any>('PUT', `/dramas/${params.dramaId}`, params.fields || {}, null, callbacks?.abortSignal)
      callbacks?.onRefresh?.({ dramaId: params.dramaId })
      return res
    }
    case 'delete_drama': {
      if (!params.dramaId) throw new Error('delete_drama 需要提供 drama_id')
      return client.request<any>('DELETE', `/dramas/${params.dramaId}`, undefined, null, callbacks?.abortSignal)
    }
    case 'update_episode': {
      if (!params.episodeId) throw new Error('update_episode 需要提供 episode_id')
      const res = await client.request<any>('PUT', `/episodes/${params.episodeId}`, params.fields || {}, null, callbacks?.abortSignal)
      callbacks?.onRefresh?.({ dramaId: params.dramaId, episodeId: params.episodeId })
      return res
    }
    case 'delete_episode': {
      if (!params.episodeId) throw new Error('delete_episode 需要提供 episode_id')
      return client.request<any>('DELETE', `/episodes/${params.episodeId}`, undefined, null, callbacks?.abortSignal)
    }
    case 'list_snapshots': {
      if (!params.episodeId) throw new Error('list_snapshots 需要提供 episode_id')
      return client.request<any>('GET', `/episodes/${params.episodeId}/snapshots`, undefined, null, callbacks?.abortSignal)
    }
    case 'create_snapshot': {
      if (!params.episodeId) throw new Error('create_snapshot 需要提供 episode_id')
      return client.request<any>('POST', `/episodes/${params.episodeId}/snapshots`, {
        note: params.note || 'Agent 自动备份快照',
      }, null, callbacks?.abortSignal)
    }
    case 'restore_snapshot': {
      if (!params.episodeId || !params.snapshotId) throw new Error('restore_snapshot 需要提供 episode_id 和 snapshot_id')
      const res = await client.request<any>(
        'POST',
        `/episodes/${params.episodeId}/snapshots/${params.snapshotId}/restore`,
        {},
        null,
        callbacks?.abortSignal,
      )
      callbacks?.onRefresh?.({ dramaId: params.dramaId, episodeId: params.episodeId })
      return res
    }
    case 'export_subtitles': {
      if (!params.episodeId) throw new Error('export_subtitles 需要提供 episode_id')
      const fmt = params.format === 'ass' ? 'ass' : 'srt'
      const url = `/api/v1/merge/episodes/${params.episodeId}/subtitles?format=${fmt}`
      const resp = await client.requestRaw('GET', `/merge/episodes/${params.episodeId}/subtitles?format=${fmt}`, undefined, null, callbacks?.abortSignal)
      const content = await resp.text()
      if (params.outPath) {
        const abs = path.resolve(params.outPath)
        fs.mkdirSync(path.dirname(abs), { recursive: true })
        fs.writeFileSync(abs, content, 'utf8')
        return { ok: true, format: fmt, saved_path: abs, bytes: Buffer.byteLength(content, 'utf8'), download_url: url }
      }
      return { ok: true, format: fmt, download_url: url, preview: content.slice(0, 2000), total_chars: content.length }
    }
    case 'export_jianying_draft': {
      if (!params.episodeId) throw new Error('export_jianying_draft 需要提供 episode_id')
      const downloadUrl = `/api/v1/merge/episodes/${params.episodeId}/jianying-draft`
      if (params.outPath) {
        const resp = await client.requestRaw('GET', `/merge/episodes/${params.episodeId}/jianying-draft`, undefined, null, callbacks?.abortSignal)
        if (!resp.ok) throw new Error(`导出剪映草稿失败 (HTTP ${resp.status})`)
        const buf = Buffer.from(await resp.arrayBuffer())
        const abs = path.resolve(params.outPath)
        fs.mkdirSync(path.dirname(abs), { recursive: true })
        fs.writeFileSync(abs, buf)
        return { ok: true, saved_path: abs, bytes: buf.length, download_url: downloadUrl }
      }
      return {
        ok: true,
        episode_id: params.episodeId,
        download_url: downloadUrl,
        hint: '可传入 out_path 将剪映草稿 .zip 直接保存到本地磁盘，或直接访问 download_url 下载。',
      }
    }
  }
}

// ============================================================================
// 6. 工作台全局设置与运维（风格预设 / 语言 / 违禁词 / Prompt / 自定义 Skill / AI配置 / 存储清理与中转 / 任务恢复）
// ============================================================================

export async function pdsManageStudio(params: {
  action:
    | 'list_styles'
    | 'create_style'
    | 'update_style'
    | 'delete_style'
    | 'get_settings'
    | 'set_content_language'
    | 'set_banned_words'
    | 'list_prompts'
    | 'get_prompt'
    | 'update_prompt'
    | 'reset_prompt'
    | 'create_skill'
    | 'update_skill'
    | 'delete_skill'
    | 'list_ai_configs'
    | 'create_ai_config'
    | 'update_ai_config'
    | 'delete_ai_config'
    | 'test_ai_config'
    | 'get_storage'
    | 'scan_orphans'
    | 'run_gc'
    | 'get_relay'
    | 'save_relay'
    | 'test_relay'
    | 'list_tasks'
    | 'recover_task'
    | 'delete_task'
  id?: number | string
  agentType?: string
  lang?: string
  fields?: Record<string, any>
}, callbacks?: AssistantDirectorCallbacks) {
  const client = createInternalStudioClient()
  switch (params.action) {
    // 风格预设
    case 'list_styles':
      return client.request<any>('GET', '/style-presets', undefined, null, callbacks?.abortSignal)
    case 'create_style':
      return client.request<any>('POST', '/style-presets', params.fields || {}, null, callbacks?.abortSignal)
    case 'update_style':
      if (!params.id) throw new Error('update_style 需要提供 id')
      return client.request<any>('PUT', `/style-presets/${params.id}`, params.fields || {}, null, callbacks?.abortSignal)
    case 'delete_style':
      if (!params.id) throw new Error('delete_style 需要提供 id')
      return client.request<any>('DELETE', `/style-presets/${params.id}`, undefined, null, callbacks?.abortSignal)

    // 全局设置（内容语言 + 违禁词）
    case 'get_settings': {
      const [contentLang, bannedWords] = await Promise.all([
        client.request<any>('GET', '/settings/content-language', undefined, null, callbacks?.abortSignal),
        client.request<any>('GET', '/settings/banned-words', undefined, null, callbacks?.abortSignal),
      ])
      return { content_language: contentLang, banned_words: bannedWords }
    }
    case 'set_content_language':
      return client.request<any>('PUT', '/settings/content-language', {
        language: params.lang || params.fields?.language,
      }, null, callbacks?.abortSignal)
    case 'set_banned_words':
      return client.request<any>('PUT', '/settings/banned-words', {
        words: params.fields?.words || [],
      }, null, callbacks?.abortSignal)

    // Agent System Prompts
    case 'list_prompts':
      return client.request<any>('GET', `/prompts${q({ lang: params.lang })}`, undefined, null, callbacks?.abortSignal)
    case 'get_prompt':
      if (!params.agentType) throw new Error('get_prompt 需要提供 agent_type')
      return client.request<any>('GET', `/prompts/${params.agentType}${q({ lang: params.lang })}`, undefined, null, callbacks?.abortSignal)
    case 'update_prompt':
      if (!params.agentType) throw new Error('update_prompt 需要提供 agent_type')
      return client.request<any>('PUT', `/prompts/${params.agentType}${q({ lang: params.lang })}`, params.fields || {}, null, callbacks?.abortSignal)
    case 'reset_prompt':
      if (!params.agentType) throw new Error('reset_prompt 需要提供 agent_type')
      return client.request<any>('POST', `/prompts/${params.agentType}/reset${q({ lang: params.lang })}`, {}, null, callbacks?.abortSignal)

    // 自定义 Skill 增删改
    case 'create_skill':
      return client.request<any>('POST', '/skills', params.fields || {}, null, callbacks?.abortSignal)
    case 'update_skill':
      if (!params.id) throw new Error('update_skill 需要提供 skill id（如 library/my-skill）')
      return client.request<any>('PUT', `/skills/${String(params.id).replace(/^\/+/, '')}${q({ lang: params.lang })}`, params.fields || {}, null, callbacks?.abortSignal)
    case 'delete_skill':
      if (!params.id) throw new Error('delete_skill 需要提供 skill id')
      return client.request<any>('DELETE', `/skills/${String(params.id).replace(/^\/+/, '')}`, undefined, null, callbacks?.abortSignal)

    // AI 服务商配置 CRUD
    case 'list_ai_configs':
      return client.request<any>('GET', `/ai-configs${q({ service_type: params.fields?.service_type })}`, undefined, null, callbacks?.abortSignal)
    case 'create_ai_config':
      return client.request<any>('POST', '/ai-configs', params.fields || {}, null, callbacks?.abortSignal)
    case 'update_ai_config':
      if (!params.id) throw new Error('update_ai_config 需要提供 id')
      return client.request<any>('PUT', `/ai-configs/${params.id}`, params.fields || {}, null, callbacks?.abortSignal)
    case 'delete_ai_config':
      if (!params.id) throw new Error('delete_ai_config 需要提供 id')
      return client.request<any>('DELETE', `/ai-configs/${params.id}`, undefined, null, callbacks?.abortSignal)
    case 'test_ai_config':
      return client.request<any>('POST', '/ai-configs/test', params.fields || { id: params.id }, null, callbacks?.abortSignal)

    // 存储、孤立媒体清理、云存储中转
    case 'get_storage':
      return client.request<any>('GET', '/storage', undefined, null, callbacks?.abortSignal)
    case 'scan_orphans':
      return client.request<any>('GET', `/storage/orphans${q({ min_age_hours: params.fields?.min_age_hours })}`, undefined, null, callbacks?.abortSignal)
    case 'run_gc':
      return client.request<any>('POST', '/storage/gc', params.fields || {}, null, callbacks?.abortSignal)
    case 'get_relay':
      return client.request<any>('GET', '/storage/relay', undefined, null, callbacks?.abortSignal)
    case 'save_relay':
      return client.request<any>('PUT', '/storage/relay', params.fields || {}, null, callbacks?.abortSignal)
    case 'test_relay':
      return client.request<any>('POST', '/storage/relay/test', params.fields || {}, null, callbacks?.abortSignal)

    // 后台任务查看/恢复/删除
    case 'list_tasks':
      return client.request<any>('GET', `/tasks${q({ episode_id: params.fields?.episode_id, status: params.fields?.status })}`, undefined, null, callbacks?.abortSignal)
    case 'recover_task':
      if (!params.id) throw new Error('recover_task 需要提供 task id')
      return client.request<any>('POST', `/tasks/${params.id}/recover`, {}, null, callbacks?.abortSignal)
    case 'delete_task':
      if (!params.id) throw new Error('delete_task 需要提供 task id')
      return client.request<any>('DELETE', `/tasks/${params.id}`, undefined, null, callbacks?.abortSignal)
  }
}
