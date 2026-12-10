import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'
import sharp from 'sharp'
import { Hono } from 'hono'
import { eq } from 'drizzle-orm'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'huobao-global-assistant-'))
const tmpWorkspace = path.join(tmpRoot, 'workspace')
fs.cpSync(path.resolve(__dirname, '../workspace'), tmpWorkspace, { recursive: true })
process.env.SQLITE_PATH = path.join(tmpRoot, 'test.sqlite3')
process.env.WORKSPACE_PATH = tmpWorkspace
process.env.HUOBAO_DATA_DIR = tmpRoot

const { db, getInsertId, schema } = await import('../src/db/index.js')
const { validAgentTypes, agentRegistry } = await import('../src/agents/index.js')
const { AGENT_SKILL_MAP, loadAgentSkills, loadVideoModelPromptSkill, setSkillEnabled } = await import('../src/agents/skills.js')
const { buildAgentRequestContext, getInvokedSkillsFromRC } = await import('../src/agents/context.js')
const { resolveVideoModelCapabilityBySpec } = await import('../src/services/video-model-capabilities.js')
const { buildLanguageDirective } = await import('../src/agents/language.js')
const { pdsDirectorTools } = await import('../src/agents/tools/pds-director-tools.js')
const {
  auditAndRepairNextShotPrompt,
  clearReviewedShotPromptsForTest,
  getSeriesPipelineState,
  pdsAdvancePipeline,
  pdsGenerateAssets,
  pdsGenerateVideos,
  pdsInspectVisual,
  pdsQaVideos,
  pdsRenderFinalCut,
  pdsRunSeriesPipeline,
  pdsUpdatePromptWithDiff,
} = await import('../src/services/pds-director.js')
const { createInternalStudioClient, registerInternalAppFetch } = await import('../src/services/pds-client.js')
const { getEpisodeVideoChainStatus, startEpisodeVideoChain } = await import('../src/services/video-chain.js')
const { evaluatePrevTailContinuityGate, parseStagingJson, resolveVisionModelCandidates } = await import('../src/services/storyboard-pipeline.js')
const { inspectEpisodeVideos } = await import('../src/services/multimodal-qa.js')
const { extractTextFromBuffer, ingestDocumentFromBuffer, sliceNovelForEpisodes } = await import('../src/services/document-reader.js')
const { default: assistantRoute } = await import('../src/routes/assistant.js')

const app = new Hono()
app.route('/api/v1/assistant', assistantRoute)

test.after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true })
})

test('studio_director agent is registered with personal-drama-studio skill', async () => {
  assert.ok(validAgentTypes.includes('studio_director'))
  assert.ok(agentRegistry.studio_director)
  assert.deepEqual(AGENT_SKILL_MAP.studio_director, ['studio-director'])
  const skillText = await loadAgentSkills('studio_director', 'zh')
  assert.match(skillText, /拓途短剧工作台全链路导演 SOP/)
  assert.match(skillText, /压轴结尾钩子/)
})

test('assistant sessions CRUD, mode switch, and drama_id recommendation', async () => {
  const createRes = await app.request('/api/v1/assistant/sessions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ drama_id: 42, episode_id: 7, mode: 'co_producer', title: '豪门复仇 EP01' }),
  })
  assert.equal(createRes.status, 200)
  const created = ((await createRes.json()) as any).data
  assert.equal(created.drama_id, 42)
  assert.equal(created.mode, 'co_producer')
  assert.equal(created.status, 'idle')

  const patchRes = await app.request(`/api/v1/assistant/sessions/${created.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'autopilot' }),
  })
  assert.equal(patchRes.status, 200)
  const patched = ((await patchRes.json()) as any).data
  assert.equal(patched.mode, 'autopilot')

  const listRes = await app.request('/api/v1/assistant/sessions?drama_id=42')
  assert.equal(listRes.status, 200)
  const listData = ((await listRes.json()) as any).data
  assert.equal(listData.recommended_session_id, created.id)

  const delRes = await app.request(`/api/v1/assistant/sessions/${created.id}`, { method: 'DELETE' })
  assert.equal(delRes.status, 200)
})

test('advisor mode hard-blocks run_episode_pipeline tool', async () => {
  const rc = buildAgentRequestContext({
    dramaId: 1,
    episodeId: 1,
    assistantMode: 'advisor',
  })
  const result = await pdsDirectorTools.run_episode_pipeline.execute!(
    { episode_id: 1, phase: 'auto' },
    { requestContext: rc } as any,
  ) as any
  assert.equal(result.blocked, true)
  assert.match(result.reason, /精修顾问/)
})

test('pdsUpdatePromptWithDiff emits prompt_diff card and /prompt-diff/revert restores old prompt', async () => {
  const ts = new Date().toISOString()
  const dramaRes = await db.insert(schema.dramas).values({
    title: '测试短剧',
    style: 'live-urban',
    createdAt: ts,
    updatedAt: ts,
  })
  const dramaId = getInsertId(dramaRes)
  const epRes = await db.insert(schema.episodes).values({
    dramaId,
    episodeNumber: 1,
    title: '第一集',
    createdAt: ts,
    updatedAt: ts,
  })
  const episodeId = getInsertId(epRes)
  const sbRes = await db.insert(schema.storyboards).values({
    episodeId,
    storyboardNumber: 3,
    videoPrompt: '旧的视频提示词内容',
    duration: 8,
    createdAt: ts,
    updatedAt: ts,
  })
  const sbId = getInsertId(sbRes)

  const emittedCards: any[] = []
  const res = await pdsUpdatePromptWithDiff({
    targetKind: 'storyboard_video',
    targetId: sbId,
    newPrompt: '雨夜冷光特写，镜头缓推，增强压迫感的新提示词',
  }, {
    onCard: card => emittedCards.push(card),
  })

  assert.equal(res.saved, true)
  assert.equal(emittedCards.length, 1)
  assert.equal(emittedCards[0].type, 'prompt_diff')
  assert.equal(emittedCards[0].beforePrompt, '旧的视频提示词内容')
  assert.equal(emittedCards[0].afterPrompt, '雨夜冷光特写，镜头缓推，增强压迫感的新提示词')

  const [afterUpdate] = await db.select().from(schema.storyboards).where(eq(schema.storyboards.id, sbId))
  assert.equal(afterUpdate.videoPrompt, '雨夜冷光特写，镜头缓推，增强压迫感的新提示词')

  const revertRes = await app.request('/api/v1/assistant/prompt-diff/revert', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      target_kind: 'storyboard_video',
      target_id: sbId,
      before_prompt: '旧的视频提示词内容',
    }),
  })
  assert.equal(revertRes.status, 200)
  const [afterRevert] = await db.select().from(schema.storyboards).where(eq(schema.storyboards.id, sbId))
  assert.equal(afterRevert.videoPrompt, '旧的视频提示词内容')
})

test('GET /assistant/sessions/:id/events streams session-state with pending checkpoint', async () => {
  const ts = new Date().toISOString()
  const cp = {
    type: 'checkpoint',
    checkpointId: 'cp-test-1',
    checkpointType: 'asset_lock',
    status: 'pending',
    episodeId: 10,
    dramaId: 2,
    title: '卡点 1/2 · 资产定妆与音色确认',
    summary: '请确认定妆图与音色',
    contactSheetUrl: '/static/qa/episode_10_assets_sheet.jpg',
    resumePhase: 'to_storyboard_ready',
  }
  const ins = await db.insert(schema.assistantSessions).values({
    title: '卡点测试会话',
    dramaId: 2,
    episodeId: 10,
    mode: 'co_producer',
    status: 'awaiting_confirmation',
    pendingCheckpointJson: JSON.stringify(cp),
    createdAt: ts,
    updatedAt: ts,
  })
  const sessionId = getInsertId(ins)

  const sseRes = await app.request(`/api/v1/assistant/sessions/${sessionId}/events`)
  assert.equal(sseRes.status, 200)
  const body = await sseRes.text()
  assert.match(body, /event:\s*session-state/)
  assert.match(body, /awaiting_confirmation/)
  assert.match(body, /episode_10_assets_sheet\.jpg/)
})

test('pds_present_choices tool emits structured choice_prompt card with full detail', async () => {
  const emitted: any[] = []
  const rc = buildAgentRequestContext({
    dramaId: 7,
    episodeId: 22,
    assistantMode: 'advisor',
    assistantCallbacks: {
      onCard: card => emitted.push(card),
    },
  })
  const res = await pdsDirectorTools.pds_present_choices.execute!(
    {
      question: '请选择第 3 集下一步操作',
      options: [
        { id: 'opt_1', label: '直接验收', summary: '展示完整剧本', detail: '我把第 3 集四场完整剧本正文贴出来逐场审阅。', needs_input: false },
        { id: 'opt_2', label: '调整再改', summary: '按意见局部重写', detail: '指出要调整的场次或人物戏份，我调用 pds_rewrite_script 局部改写。', needs_input: true },
      ],
    },
    { requestContext: rc } as any,
  ) as any
  assert.equal(res.presented, true)
  assert.equal(res.choice_count, 2)
  assert.equal(emitted.length, 1)
  assert.equal(emitted[0].type, 'choice_prompt')
  assert.equal(emitted[0].options[1].needsInput, true)
})

test('pdsGenerateAssets with propIds + null other IDs + force=true ONLY regenerates that prop (zero collateral)', async () => {
  const ts = new Date().toISOString()
  const dramaId = getInsertId(await db.insert(schema.dramas).values({
    title: '边界测试短剧',
    style: 'live-urban',
    createdAt: ts,
    updatedAt: ts,
  }))
  const episodeId = getInsertId(await db.insert(schema.episodes).values({
    dramaId,
    episodeNumber: 1,
    title: 'EP1',
    createdAt: ts,
    updatedAt: ts,
  }))

  const calledPostPaths: string[] = []
  registerInternalAppFetch(async (req: Request) => {
    const u = new URL(req.url)
    if (req.method === 'POST') {
      calledPostPaths.push(u.pathname)
      return new Response(JSON.stringify({ data: { task_id: 0 } }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    if (u.pathname.endsWith('/characters')) {
      return new Response(JSON.stringify({ data: [{ id: 1, name: '小舟', image_url: '/static/a.png', stylings: [{ id: 11, name: '西装', image_url: '/static/st.png' }] }] }), { status: 200 })
    }
    if (u.pathname.endsWith('/scenes')) {
      return new Response(JSON.stringify({ data: [{ id: 2, location: '礼堂', image_url: '/static/s.png' }] }), { status: 200 })
    }
    if (u.pathname.endsWith('/props')) {
      return new Response(JSON.stringify({ data: [{ id: 15, name: '简历', image_url: '/static/p15.png' }, { id: 16, name: '工牌', image_url: '/static/p16.png' }] }), { status: 200 })
    }
    if (u.pathname.endsWith('/generation-tasks')) {
      return new Response(JSON.stringify({ data: { tasks: [] } }), { status: 200 })
    }
    return new Response(JSON.stringify({ data: {} }), { status: 200 })
  })

  const res = await pdsGenerateAssets({
    episodeId,
    propIds: [15],
    characterIds: null,
    sceneIds: null,
    onlyMissing: false,
    force: true,
    wait: false,
  })
  assert.equal(res.explicit_scope, true)
  assert.deepEqual(calledPostPaths, ['/api/v1/props/15/generate-image'])

  // 不传任何 ID 且 force=true 必须被硬拦截
  await assert.rejects(
    () => pdsGenerateAssets({ episodeId, force: true, onlyMissing: false, wait: false }),
    /安全拦截/,
  )

  // 精修顾问模式下不传镜号整集批量生视频必须被硬拦截
  await assert.rejects(
    () => pdsGenerateVideos({ episodeId, assistantMode: 'advisor', wait: false }),
    /精修顾问/,
  )
})

test('assistant_messages persists and returns reasoning_text for collapsible thinking UI', async () => {
  const ts = new Date().toISOString()
  const sessionId = getInsertId(await db.insert(schema.assistantSessions).values({
    title: '思考记录测试',
    mode: 'advisor',
    status: 'idle',
    createdAt: ts,
    updatedAt: ts,
  }))
  await db.insert(schema.assistantMessages).values({
    sessionId,
    role: 'assistant',
    content: '已为你完成道具 15 的提示词优化。',
    reasoningText: '第一步：核查道具 15 当前归属与提示词。\n\n第二步：保持证件照脸型一致并加强获奖栏加粗。',
    createdAt: ts,
  })

  const res = await app.request(`/api/v1/assistant/sessions/${sessionId}`)
  assert.equal(res.status, 200)
  const payload = ((await res.json()) as any).data
  assert.equal(payload.messages.length, 1)
  assert.match(payload.messages[0].reasoning_text, /第一步：核查道具 15/)
})

test('pdsRenderFinalCut blocks rendering while episode video chain or video sys_task is still processing', async () => {
  const ts = new Date().toISOString()
  const dramaId = getInsertId(await db.insert(schema.dramas).values({
    title: '成片门禁测试剧',
    style: 'live-urban',
    createdAt: ts,
    updatedAt: ts,
  }))
  const episodeId = getInsertId(await db.insert(schema.episodes).values({
    dramaId,
    episodeNumber: 1,
    title: 'EP1',
    createdAt: ts,
    updatedAt: ts,
  }))

  let renderCalled = false
  registerInternalAppFetch(async (req: Request) => {
    const u = new URL(req.url)
    if (u.pathname.endsWith('/video-chain-status')) {
      return new Response(JSON.stringify({ data: { status: 'running', completed: 1, total: 5 } }), { status: 200 })
    }
    if (u.pathname.endsWith('/generation-tasks')) {
      return new Response(JSON.stringify({ data: { tasks: [{ id: 99, type: 'video', status: 'processing' }], merges: [] } }), { status: 200 })
    }
    if (u.pathname.endsWith('/storyboards')) {
      return new Response(JSON.stringify({ data: [{ id: 1, storyboard_number: 1, video_url: 'static/videos/1.mp4' }] }), { status: 200 })
    }
    if (u.pathname.endsWith('/render')) {
      renderCalled = true
      return new Response(JSON.stringify({ data: { merge_id: 1 } }), { status: 200 })
    }
    return new Response(JSON.stringify({ data: {} }), { status: 200 })
  })

  await assert.rejects(
    () => pdsRenderFinalCut({ episodeId, wait: false }),
    /仍有分镜视频正在后台生成中/,
  )
  assert.equal(renderCalled, false)
})

test('pdsAdvancePipeline autopilot pauses with circuit_breaker instead of rendering partial cut when shots lack videos', async () => {
  const ts = new Date().toISOString()
  const dramaId = getInsertId(await db.insert(schema.dramas).values({
    title: '全自动完整度门禁测试剧',
    style: 'live-urban',
    createdAt: ts,
    updatedAt: ts,
  }))
  const episodeId = getInsertId(await db.insert(schema.episodes).values({
    dramaId,
    episodeNumber: 1,
    title: 'EP1',
    scriptContent: '第一场 办公室',
    createdAt: ts,
    updatedAt: ts,
  }))

  let analyzeOrRenderCalled = false
  registerInternalAppFetch(async (req: Request) => {
    const u = new URL(req.url)
    if (u.pathname.endsWith('/characters')) {
      return new Response(JSON.stringify({ data: [{ id: 1, name: '小舟', image_url: '/static/c1.png', voice_audio_url: '/static/v1.wav', stylings: [] }] }), { status: 200 })
    }
    if (u.pathname.endsWith('/scenes')) {
      return new Response(JSON.stringify({ data: [{ id: 2, location: '办公室', image_url: '/static/s1.png' }] }), { status: 200 })
    }
    if (u.pathname.endsWith('/props')) {
      return new Response(JSON.stringify({ data: [] }), { status: 200 })
    }
    if (u.pathname.endsWith('/storyboards')) {
      return new Response(JSON.stringify({
        data: [
          { id: 101, storyboard_number: 1, duration: 5, video_prompt: 'p1', video_url: 'static/videos/101.mp4' },
          { id: 102, storyboard_number: 2, duration: 5, video_prompt: 'p2', video_url: null },
        ],
      }), { status: 200 })
    }
    if (u.pathname.endsWith('/generation-tasks')) {
      // Shot 102 已达到 3 次失败上限（不再自动补抽），验证全自动导演必须拦截而不是合成 1 镜残缺成片
      return new Response(JSON.stringify({
        data: {
          tasks: [
            { id: 1, type: 'video', storyboard_id: 102, status: 'failed' },
            { id: 2, type: 'video', storyboard_id: 102, status: 'failed' },
            { id: 3, type: 'video', storyboard_id: 102, status: 'failed' },
          ],
          merges: [],
        },
      }), { status: 200 })
    }
    if (u.pathname.endsWith('/video-chain-status')) {
      return new Response(JSON.stringify({ data: { status: 'done', completed: 1, failed: 1, total: 2 } }), { status: 200 })
    }
    if (u.pathname.endsWith('/qa/episodes/' + episodeId + '/assets')) {
      return new Response(JSON.stringify({ data: { all_passed: true, issues: [] } }), { status: 200 })
    }
    if (u.pathname.includes('/timeline/')) {
      analyzeOrRenderCalled = true
      return new Response(JSON.stringify({ data: {} }), { status: 200 })
    }
    return new Response(JSON.stringify({ data: {} }), { status: 200 })
  })

  const emittedCards: any[] = []
  const res: any = await pdsAdvancePipeline(
    { episodeId, mode: 'autopilot', phase: 'to_final' },
    { onCard: c => emittedCards.push(c) },
  )
  assert.equal(res.status, 'awaiting_confirmation')
  assert.equal(res.checkpoint?.checkpointType, 'circuit_breaker')
  assert.match(res.checkpoint?.title || '', /暂停合成残缺成片/)
  assert.deepEqual(res.checkpoint?.stats?.missing_shot_numbers, [2])
  assert.equal(analyzeOrRenderCalled, false)
})

test('InternalStudioClient has no default hardcoded timeout and respects caller abortSignal', async () => {
  const ac = new AbortController()
  let seenSignalAborted = false
  registerInternalAppFetch(async (req: Request) => {
    seenSignalAborted = req.signal.aborted
    return new Response(JSON.stringify({ data: { ok: true } }), { status: 200 })
  })

  const client = createInternalStudioClient()
  const ok = await client.request('GET', '/health', undefined, null, ac.signal)
  assert.deepEqual(ok, { ok: true })
  assert.equal(seenSignalAborted, false)

  ac.abort()
  await client.request('GET', '/health', undefined, null, ac.signal)
  assert.equal(seenSignalAborted, true)
})

test('aborting pdsGenerateVideos immediately cancels active episode video chain and removes snapshot', async () => {
  const ts = new Date().toISOString()
  const dramaId = getInsertId(await db.insert(schema.dramas).values({
    title: '一键中止联动测试剧',
    style: 'live-urban',
    createdAt: ts,
    updatedAt: ts,
  }))
  const episodeId = getInsertId(await db.insert(schema.episodes).values({
    dramaId,
    episodeNumber: 1,
    title: 'EP1',
    createdAt: ts,
    updatedAt: ts,
  }))
  const sb1 = getInsertId(await db.insert(schema.storyboards).values({
    episodeId,
    storyboardNumber: 1,
    videoPrompt: 'shot 1',
    createdAt: ts,
    updatedAt: ts,
  }))
  const sb2 = getInsertId(await db.insert(schema.storyboards).values({
    episodeId,
    storyboardNumber: 2,
    videoPrompt: 'shot 2',
    createdAt: ts,
    updatedAt: ts,
  }))

  // 触发一条真实的串行视频链（内部会因无模型配置进入异步状态，我们立即验证 abort 联动取消与快照清理）
  const ac = new AbortController()
  registerInternalAppFetch(async (req: Request) => {
    const u = new URL(req.url)
    if (u.pathname.endsWith('/storyboards')) {
      return new Response(JSON.stringify({
        data: [
          { id: sb1, storyboard_number: 1, video_url: null },
          { id: sb2, storyboard_number: 2, video_url: null },
        ],
      }), { status: 200 })
    }
    if (u.pathname.endsWith('/generation-tasks')) {
      return new Response(JSON.stringify({ data: { tasks: [{ id: 1, type: 'video', status: 'processing' }], merges: [] } }), { status: 200 })
    }
    if (u.pathname.endsWith('/generate-videos')) {
      await startEpisodeVideoChain(episodeId, { mode: 'sequential', chainPrevTail: true, storyboardIds: [sb1, sb2] })
      // 模拟用户在链启动后立即点「中止」
      setTimeout(() => ac.abort(), 30)
      return new Response(JSON.stringify({ data: { started: true, status: getEpisodeVideoChainStatus(episodeId) } }), { status: 200 })
    }
    if (u.pathname.endsWith('/video-chain-status')) {
      return new Response(JSON.stringify({ data: { status: 'running', completed: 0, total: 2 } }), { status: 200 })
    }
    return new Response(JSON.stringify({ data: {} }), { status: 200 })
  })

  await assert.rejects(
    () => pdsGenerateVideos({ episodeId, mode: 'sequential', wait: true }, { abortSignal: ac.signal }),
    /任务已中止/,
  )
  // 快照文件应已被立即移除，确保重启不会续跑已中止的链
  assert.equal(fs.existsSync(path.join(tmpRoot, '.active-video-chains.json')), false)
})

test('pdsRunSeriesPipeline runs 3-episode target strictly serially (skips completed EP1, completes EP2, auto-creates & completes EP3)', async () => {
  const ts = new Date().toISOString()
  const dramaId = getInsertId(await db.insert(schema.dramas).values({
    title: '单会话十集连载测试剧',
    style: 'live-urban',
    createdAt: ts,
    updatedAt: ts,
  }))
  const ep1Id = getInsertId(await db.insert(schema.episodes).values({
    dramaId,
    episodeNumber: 1,
    title: '第一集',
    scriptContent: '第一集剧本',
    videoUrl: 'static/videos/ep1_final.mp4',
    createdAt: ts,
    updatedAt: ts,
  }))
  const ep2Id = getInsertId(await db.insert(schema.episodes).values({
    dramaId,
    episodeNumber: 2,
    title: '第二集',
    scriptContent: '第二集格式化剧本',
    createdAt: ts,
    updatedAt: ts,
  }))

  const trace: string[] = []
  const epVideoDone = new Set<number>([ep1Id])
  const epFinalUrl = new Map<number, string>([[ep1Id, 'static/videos/ep1_final.mp4']])
  let ep3Id = 0

  registerInternalAppFetch(async (req: Request) => {
    const u = new URL(req.url)
    if (req.method === 'GET' && u.pathname === `/api/v1/dramas/${dramaId}`) {
      const eps = await db.select().from(schema.episodes).where(eq(schema.episodes.dramaId, dramaId))
      return new Response(JSON.stringify({
        data: {
          id: dramaId,
          title: '单会话十集连载测试剧',
          style: 'live-urban',
          characters: [{ id: 1, name: '林小舟', image_url: '/static/c1.png', voice_audio_url: '/static/v1.wav' }],
          episodes: eps.map(e => ({
            id: e.id,
            episode_number: e.episodeNumber,
            title: e.title,
            video_url: epFinalUrl.get(e.id) || e.videoUrl || null,
          })),
        },
      }), { status: 200 })
    }
    if (req.method === 'POST' && u.pathname === '/api/v1/episodes') {
      const body: any = await req.json()
      ep3Id = getInsertId(await db.insert(schema.episodes).values({
        dramaId,
        episodeNumber: body.episode_number || 3,
        title: body.title || '第三集',
        content: body.content || '',
        scriptContent: body.script_content || '',
        createdAt: ts,
        updatedAt: ts,
      }))
      trace.push(`create-ep3:${ep3Id}`)
      return new Response(JSON.stringify({ data: { id: ep3Id, episode_number: 3, title: body.title } }), { status: 200 })
    }
    if (req.method === 'PUT' && u.pathname.startsWith('/api/v1/episodes/')) {
      const id = Number(u.pathname.split('/').pop())
      const body: any = await req.json()
      await db.update(schema.episodes).set({
        ...(body.content !== undefined ? { content: body.content } : {}),
        ...(body.script_content !== undefined ? { scriptContent: body.script_content } : {}),
      }).where(eq(schema.episodes.id, id))
      return new Response(JSON.stringify({ data: { ok: true } }), { status: 200 })
    }
    const epMatch = u.pathname.match(/^\/api\/v1\/(?:episodes|qa\/episodes|timeline\/episodes)\/(\d+)\/(.+)$/)
    if (epMatch) {
      const epId = Number(epMatch[1])
      const action = epMatch[2]
      if (action === 'characters') {
        return new Response(JSON.stringify({ data: [{ id: 1, name: '林小舟', image_url: '/static/c1.png', voice_audio_url: '/static/v1.wav', stylings: [] }] }), { status: 200 })
      }
      if (action === 'scenes') {
        return new Response(JSON.stringify({ data: [{ id: 2, location: '会展中心', image_url: '/static/s1.png' }] }), { status: 200 })
      }
      if (action === 'props') {
        return new Response(JSON.stringify({ data: [] }), { status: 200 })
      }
      if (action === 'storyboards') {
        const hasVid = epVideoDone.has(epId)
        return new Response(JSON.stringify({
          data: [{ id: epId * 10 + 1, storyboard_number: 1, duration: 6, video_prompt: 'vp', video_url: hasVid ? `static/videos/ep${epId}_1.mp4` : null }],
        }), { status: 200 })
      }
      if (action === 'generate-videos') {
        trace.push(`gen-vid:${epId}`)
        epVideoDone.add(epId)
        return new Response(JSON.stringify({ data: { started: true, status: { status: 'done', completed: 1, total: 1 } } }), { status: 200 })
      }
      if (action === 'video-chain-status') {
        return new Response(JSON.stringify({ data: { status: 'done', completed: 1, total: 1 } }), { status: 200 })
      }
      if (action === 'generation-tasks') {
        return new Response(JSON.stringify({
          data: {
            tasks: [],
            merges: [{ id: epId * 100, status: 'completed', merged_url: `static/videos/ep${epId}_final.mp4`, duration: 6 }],
          },
        }), { status: 200 })
      }
      if (action === 'assets') {
        return new Response(JSON.stringify({ data: { all_passed: true, issues: [] } }), { status: 200 })
      }
      if (action === 'videos') {
        return new Response(JSON.stringify({ data: { summary: { ok: true }, shots: [{ storyboard_number: 1, verdict: 'pass' }], contact_sheets: [] } }), { status: 200 })
      }
      if (action === 'analyze') {
        return new Response(JSON.stringify({ data: { timeline: { videoClips: [] } } }), { status: 200 })
      }
      if (action === 'render') {
        trace.push(`render:${epId}`)
        epFinalUrl.set(epId, `static/videos/ep${epId}_final.mp4`)
        return new Response(JSON.stringify({ data: { merge_id: epId * 100 } }), { status: 200 })
      }
    }
    return new Response(JSON.stringify({ data: {} }), { status: 200 })
  })

  const res: any = await pdsRunSeriesPipeline({
    dramaId,
    mode: 'autopilot',
    targetTotalEpisodes: 3,
    episodePlans: [
      { episodeNumber: 3, title: '第三集反转', scriptContent: '第三集格式化剧本' },
    ],
  })

  assert.equal(res.status, 'completed')
  assert.deepEqual(res.completed_episode_numbers, [1, 2, 3])
  assert.equal(ep3Id > 0, true)
  // 严格串行验证：EP1 跳过，EP2 渲染成片完成后才创建并执行 EP3
  assert.deepEqual(trace, [
    `gen-vid:${ep2Id}`,
    `render:${ep2Id}`,
    `create-ep3:${ep3Id}`,
    `gen-vid:${ep3Id}`,
    `render:${ep3Id}`,
  ])
  assert.equal(getSeriesPipelineState(dramaId)?.status, 'completed')
})

test('pdsRunSeriesPipeline records stopped state when aborted mid-series so user can resume later', async () => {
  const ts = new Date().toISOString()
  const dramaId = getInsertId(await db.insert(schema.dramas).values({
    title: '中途停止断点续跑测试剧',
    style: 'live-urban',
    createdAt: ts,
    updatedAt: ts,
  }))
  getInsertId(await db.insert(schema.episodes).values({
    dramaId,
    episodeNumber: 1,
    title: '第一集',
    scriptContent: '第一集剧本',
    videoUrl: 'static/videos/done1.mp4',
    createdAt: ts,
    updatedAt: ts,
  }))

  const ac = new AbortController()
  registerInternalAppFetch(async (req: Request) => {
    const u = new URL(req.url)
    if (u.pathname === `/api/v1/dramas/${dramaId}`) {
      return new Response(JSON.stringify({
        data: {
          id: dramaId,
          title: '中途停止断点续跑测试剧',
          episodes: [{ id: 999, episode_number: 1, title: '第一集', video_url: 'static/videos/done1.mp4' }],
        },
      }), { status: 200 })
    }
    return new Response(JSON.stringify({ data: {} }), { status: 200 })
  })

  await assert.rejects(
    () => pdsRunSeriesPipeline(
      { dramaId, mode: 'autopilot', targetTotalEpisodes: 10 },
      {
        abortSignal: ac.signal,
        onProgress: (label) => {
          if (label.includes('已有成片')) ac.abort()
        },
      },
    ),
    /任务已中止/,
  )
  const saved = getSeriesPipelineState(dramaId)
  assert.equal(saved?.status, 'stopped')
  assert.equal(saved?.targetTotalEpisodes, 10)
  assert.deepEqual(saved?.completedEpisodeNumbers, [1])
})

function buildMinimalDocxZip(xmlContent: string): Buffer {
  const nameBuf = Buffer.from('word/document.xml', 'utf-8')
  const rawBuf = Buffer.from(xmlContent, 'utf-8')
  const compBuf = zlib.deflateRawSync(rawBuf)

  const localHeader = Buffer.alloc(30 + nameBuf.length)
  localHeader.writeUInt32LE(0x04034b50, 0)
  localHeader.writeUInt16LE(20, 4)
  localHeader.writeUInt16LE(0, 6)
  localHeader.writeUInt16LE(8, 8)
  localHeader.writeUInt32LE(compBuf.length, 18)
  localHeader.writeUInt32LE(rawBuf.length, 22)
  localHeader.writeUInt16LE(nameBuf.length, 26)
  localHeader.writeUInt16LE(0, 28)
  nameBuf.copy(localHeader, 30)

  const cdOffset = localHeader.length + compBuf.length
  const cdHeader = Buffer.alloc(46 + nameBuf.length)
  cdHeader.writeUInt32LE(0x02014b50, 0)
  cdHeader.writeUInt16LE(20, 4)
  cdHeader.writeUInt16LE(20, 6)
  cdHeader.writeUInt16LE(0, 8)
  cdHeader.writeUInt16LE(8, 10)
  cdHeader.writeUInt32LE(compBuf.length, 20)
  cdHeader.writeUInt32LE(rawBuf.length, 24)
  cdHeader.writeUInt16LE(nameBuf.length, 28)
  cdHeader.writeUInt32LE(0, 42)
  nameBuf.copy(cdHeader, 46)

  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(1, 8)
  eocd.writeUInt16LE(1, 10)
  eocd.writeUInt32LE(cdHeader.length, 12)
  eocd.writeUInt32LE(cdOffset, 16)

  return Buffer.concat([localHeader, compBuf, cdHeader, eocd])
}

test('document-reader decodes GBK .txt and pure-Node .docx ZIP/XML and slices novel for 3 episodes', async () => {
  // GBK 编码字节序列：「小说测试」
  const gbkBuf = Buffer.from([0xd0, 0xa1, 0xcb, 0xb5, 0xb2, 0xe2, 0xca, 0xd4])
  assert.equal(extractTextFromBuffer(gbkBuf, 'test.txt'), '小说测试')

  const docxXml = `<?xml version="1.0" encoding="UTF-8"?>
  <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
    <w:body>
      <w:p><w:r><w:t>第一章 暴雨求职</w:t></w:r></w:p>
      <w:p><w:r><w:t>林小舟夹着卷边简历冲进会展中心，保安拦住去路。</w:t></w:r></w:p>
      <w:p><w:r><w:t>第二章 零号面试官</w:t></w:r></w:p>
      <w:p><w:r><w:t>黑屏里的数字人面试官突然叫出了他的中学绰号。</w:t></w:r></w:p>
      <w:p><w:r><w:t>第三章 纸飞机合约</w:t></w:r></w:p>
      <w:p><w:r><w:t>赵铭把简历折成纸飞机扔进垃圾桶，屏幕却亮起录取红灯。</w:t></w:r></w:p>
    </w:body>
  </w:document>`
  const docxBuf = buildMinimalDocxZip(docxXml)
  const meta = ingestDocumentFromBuffer(docxBuf, '《未来求职指南》完结版.docx')
  assert.equal(meta.titleGuess, '未来求职指南')
  assert.equal(meta.chapterCount, 3)

  const slices = sliceNovelForEpisodes(meta, extractTextFromBuffer(docxBuf, 'a.docx'), 3)
  assert.equal(slices.length, 3)
  assert.match(slices[0].sourceExcerpt, /暴雨求职/)
  assert.match(slices[1].sourceExcerpt, /零号面试官/)
  assert.match(slices[2].sourceExcerpt, /纸飞机合约/)
})

test('POST /assistant/documents/upload + pds_read_document + pdsRunSeriesPipeline auto-creates drama and adapts 3 episodes serially', async () => {
  const novelText = [
    '第一章 雨夜重逢',
    '林小舟在地铁口撞见失踪三年的许念，她手里攥着一枚带编号的芯片。'.repeat(12),
    '',
    '第二章 秘密档案',
    '大鹏破解了芯片里的加密日志，发现招聘会背后藏着人类样本计划。'.repeat(12),
    '',
    '第三章 终极反击',
    '林小舟带着备份硬盘闯入礼堂主控室，当众切掉了全场的数字人屏幕。'.repeat(12),
  ].join('\n')

  const form = new FormData()
  form.append('file', new File([novelText], '《霓虹样本》.txt', { type: 'text/plain' }))
  const uploadRes = await app.request('/api/v1/assistant/documents/upload', {
    method: 'POST',
    body: form,
  })
  assert.equal(uploadRes.status, 200)
  const uploaded = ((await uploadRes.json()) as any).data
  assert.ok(uploaded.doc_id)
  assert.equal(uploaded.title_guess, '霓虹样本')
  assert.equal(uploaded.chapter_count, 3)

  // 通过 pds_read_document 工具按 3 集切片读取
  const readOut = await pdsDirectorTools.pds_read_document.execute!(
    { doc_id: uploaded.doc_id, slice_for_episodes: 3 },
    {} as any,
  ) as any
  assert.equal(readOut.episode_slices.length, 3)

  // 从首页无 dramaId 直接传入 sourceDocId + targetTotalEpisodes: 3，验证自动建剧并严格串行跑完 3 集
  const ts = new Date().toISOString()
  let createdDramaId = 0
  const epContents = new Map<number, string>()
  const epVideoDone = new Set<number>()
  const epFinalUrl = new Map<number, string>()
  const trace: string[] = []

  registerInternalAppFetch(async (req: Request) => {
    const u = new URL(req.url)
    if (req.method === 'POST' && u.pathname === '/api/v1/dramas') {
      const body: any = await req.json()
      createdDramaId = getInsertId(await db.insert(schema.dramas).values({
        title: body.title,
        style: body.style || 'live-urban',
        createdAt: ts,
        updatedAt: ts,
      }))
      trace.push(`create-drama:${body.title}`)
      return new Response(JSON.stringify({ data: { id: createdDramaId, title: body.title } }), { status: 200 })
    }
    if (req.method === 'GET' && u.pathname === `/api/v1/dramas/${createdDramaId}`) {
      const eps = await db.select().from(schema.episodes).where(eq(schema.episodes.dramaId, createdDramaId))
      return new Response(JSON.stringify({
        data: {
          id: createdDramaId,
          title: '霓虹样本',
          style: 'live-urban',
          characters: [{ id: 1, name: '林小舟', image_url: '/static/c1.png', voice_audio_url: '/static/v1.wav' }],
          episodes: eps.map(e => ({
            id: e.id,
            episode_number: e.episodeNumber,
            title: e.title,
            video_url: epFinalUrl.get(e.id) || e.videoUrl || null,
          })),
        },
      }), { status: 200 })
    }
    if (req.method === 'POST' && u.pathname === '/api/v1/episodes') {
      const body: any = await req.json()
      const epId = getInsertId(await db.insert(schema.episodes).values({
        dramaId: createdDramaId,
        episodeNumber: body.episode_number,
        title: body.title,
        createdAt: ts,
        updatedAt: ts,
      }))
      trace.push(`create-ep:${body.episode_number}`)
      return new Response(JSON.stringify({ data: { id: epId, episode_number: body.episode_number, title: body.title } }), { status: 200 })
    }
    if (req.method === 'PUT' && u.pathname.startsWith('/api/v1/episodes/')) {
      const epId = Number(u.pathname.split('/').pop())
      const body: any = await req.json()
      if (body.content) epContents.set(epId, body.content)
      await db.update(schema.episodes).set({
        ...(body.content !== undefined ? { content: body.content } : {}),
        ...(body.script_content !== undefined ? { scriptContent: body.script_content } : {}),
      }).where(eq(schema.episodes.id, epId))
      return new Response(JSON.stringify({ data: { ok: true } }), { status: 200 })
    }
    if (req.method === 'POST' && u.pathname === '/api/v1/agent/script_rewriter/stream') {
      const body: any = await req.json()
      await db.update(schema.episodes).set({ scriptContent: `格式化剧本 EP#${body.episode_id}` }).where(eq(schema.episodes.id, body.episode_id))
      trace.push(`rewrite:${body.episode_id}`)
      return new Response(`event: done\ndata: ${JSON.stringify({ type: 'done', text: 'ok' })}\n\n`, { status: 200 })
    }
    const epMatch = u.pathname.match(/^\/api\/v1\/(?:episodes|qa\/episodes|timeline\/episodes)\/(\d+)\/(.+)$/)
    if (epMatch) {
      const epId = Number(epMatch[1])
      const action = epMatch[2]
      if (action === 'characters') return new Response(JSON.stringify({ data: [{ id: 1, name: '林小舟', image_url: '/static/c1.png', voice_audio_url: '/static/v1.wav', stylings: [] }] }), { status: 200 })
      if (action === 'scenes') return new Response(JSON.stringify({ data: [{ id: 2, location: '地铁口', image_url: '/static/s1.png' }] }), { status: 200 })
      if (action === 'props') return new Response(JSON.stringify({ data: [] }), { status: 200 })
      if (action === 'storyboards') {
        return new Response(JSON.stringify({
          data: [{ id: epId * 10 + 1, storyboard_number: 1, duration: 6, video_prompt: 'vp', video_url: epVideoDone.has(epId) ? `static/videos/${epId}.mp4` : null }],
        }), { status: 200 })
      }
      if (action === 'generate-videos') {
        epVideoDone.add(epId)
        return new Response(JSON.stringify({ data: { started: true, status: { status: 'done', completed: 1, total: 1 } } }), { status: 200 })
      }
      if (action === 'video-chain-status') return new Response(JSON.stringify({ data: { status: 'done', completed: 1, total: 1 } }), { status: 200 })
      if (action === 'generation-tasks') {
        return new Response(JSON.stringify({ data: { tasks: [], merges: [{ id: epId * 100, status: 'completed', merged_url: `static/videos/final_${epId}.mp4`, duration: 6 }] } }), { status: 200 })
      }
      if (action === 'assets') return new Response(JSON.stringify({ data: { all_passed: true, issues: [] } }), { status: 200 })
      if (action === 'videos') return new Response(JSON.stringify({ data: { summary: { ok: true }, shots: [{ storyboard_number: 1, verdict: 'pass' }], contact_sheets: [] } }), { status: 200 })
      if (action === 'analyze') return new Response(JSON.stringify({ data: { timeline: { videoClips: [] } } }), { status: 200 })
      if (action === 'render') {
        epFinalUrl.set(epId, `static/videos/final_${epId}.mp4`)
        trace.push(`render-ep:${epId}`)
        return new Response(JSON.stringify({ data: { merge_id: epId * 100 } }), { status: 200 })
      }
    }
    return new Response(JSON.stringify({ data: {} }), { status: 200 })
  })

  const seriesRes: any = await pdsRunSeriesPipeline({
    mode: 'autopilot',
    sourceDocId: uploaded.doc_id,
    targetTotalEpisodes: 3,
  })
  assert.equal(seriesRes.status, 'completed')
  assert.equal(createdDramaId > 0, true)
  assert.deepEqual(seriesRes.completed_episode_numbers, [1, 2, 3])
  assert.equal(trace[0], 'create-drama:霓虹样本')
  const contentsArr = [...epContents.values()]
  assert.equal(contentsArr.length, 3)
  assert.match(contentsArr[0], /雨夜重逢/)
  assert.match(contentsArr[1], /秘密档案/)
  assert.match(contentsArr[2], /终极反击/)
})

test('resolveVisionModelCandidates skips text-only DeepSeek model[0] and prioritizes native omni-flash vision model', async () => {
  const ts = new Date().toISOString()
  const cfgId = getInsertId(await db.insert(schema.aiServiceConfigs).values({
    serviceType: 'text',
    provider: 'openai',
    name: '拓途办公 · 文本与多模态测试',
    baseUrl: 'https://tokensatu.mock',
    apiKey: 'sk-test-vision',
    model: JSON.stringify([
      'deepseek-v4.1-flash',
      'deepseek-v4-pro',
      'qwen4-max',
      'qwen3.5-omni-plus',
      'qwen3.8-omni-flash',
    ]),
    isActive: true,
    priority: 500,
    createdAt: ts,
    updatedAt: ts,
  }))

  const candidates = await resolveVisionModelCandidates()
  const models = candidates.filter(c => c.config.id === cfgId).map(c => c.model)
  assert.equal(models.includes('deepseek-v4.1-flash'), false)
  assert.equal(models.includes('deepseek-v4-pro'), false)
  assert.deepEqual(models, ['qwen3.8-omni-flash', 'qwen3.5-omni-plus', 'qwen4-max'])
})

test('pdsQaVideos visually inspects ALL contact sheet pages and pds_inspect_visual compares assets under text-only primary model', async () => {
  const ts = new Date().toISOString()
  const dramaId = getInsertId(await db.insert(schema.dramas).values({
    title: '视觉审片测试剧',
    style: 'live-urban',
    createdAt: ts,
    updatedAt: ts,
  }))
  const episodeId = getInsertId(await db.insert(schema.episodes).values({
    dramaId,
    episodeNumber: 1,
    title: 'EP1',
    createdAt: ts,
    updatedAt: ts,
  }))

  // 准备真实测试图片（2 页联排图 + 1 张角色图 + 1 张道具图）
  const qaDir = path.join(tmpRoot, 'static', 'qa')
  const imgDir = path.join(tmpRoot, 'static', 'images')
  fs.mkdirSync(qaDir, { recursive: true })
  fs.mkdirSync(imgDir, { recursive: true })
  const sheet1Path = path.join(qaDir, 'ep_test_p1.jpg')
  const sheet2Path = path.join(qaDir, 'ep_test_p2.jpg')
  const charImgPath = path.join(imgDir, 'char_test.jpg')
  const propImgPath = path.join(imgDir, 'prop_test.jpg')
  const dummyJpg = await sharp({ create: { width: 64, height: 64, channels: 3, background: { r: 80, g: 120, b: 200 } } }).jpeg().toBuffer()
  fs.writeFileSync(sheet1Path, dummyJpg)
  fs.writeFileSync(sheet2Path, dummyJpg)
  fs.writeFileSync(charImgPath, dummyJpg)
  fs.writeFileSync(propImgPath, dummyJpg)

  const charId = getInsertId(await db.insert(schema.characters).values({
    dramaId,
    name: '林小舟',
    imageUrl: 'static/images/char_test.jpg',
    createdAt: ts,
    updatedAt: ts,
  }))
  const propId = getInsertId(await db.insert(schema.props).values({
    dramaId,
    name: '简历',
    imageUrl: 'static/images/prop_test.jpg',
    createdAt: ts,
    updatedAt: ts,
  }))

  registerInternalAppFetch(async (req: Request) => {
    const u = new URL(req.url)
    if (u.pathname === `/api/v1/qa/episodes/${episodeId}/videos`) {
      return new Response(JSON.stringify({
        data: {
          summary: { total: 6, ok: 6 },
          shots: [
            { storyboard_number: 1, duration_sec: 6, description: '开场入馆' },
            { storyboard_number: 6, duration_sec: 8, description: '压轴结尾钩子' },
          ],
          contact_sheets: [
            { page: 1, path: sheet1Path, url: '/static/qa/ep_test_p1.jpg', shot_numbers: [1, 2, 3, 4, 5] },
            { page: 2, path: sheet2Path, url: '/static/qa/ep_test_p2.jpg', shot_numbers: [6] },
          ],
        },
      }), { status: 200 })
    }
    return new Response(JSON.stringify({ data: {} }), { status: 200 })
  })

  const origFetch = globalThis.fetch
  const visionCalls: Array<{ model: string; imageCount: number; prompt: string }> = []
  globalThis.fetch = (async (input: any, init?: any) => {
    const urlStr = typeof input === 'string' ? input : String(input?.url || '')
    if (urlStr.includes('tokensatu.mock/v1/chat/completions')) {
      const body = JSON.parse(String(init?.body || '{}'))
      const parts: any[] = body?.messages?.[0]?.content || []
      const textPart = parts.find(p => p.type === 'text')?.text || ''
      const imageParts = parts.filter(p => p.type === 'image_url')
      visionCalls.push({ model: body.model, imageCount: imageParts.length, prompt: textPart })
      return new Response(JSON.stringify({
        choices: [{ message: { content: `- **审片结论**：画面清晰，人物五官一致无换脸，无乱码字幕。` } }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    return origFetch(input, init)
  }) as any

  try {
    const qaRes: any = await pdsQaVideos({ episodeId, useVision: true })
    assert.equal(qaRes.vision_available, true)
    assert.equal(qaRes.vision_model_used, 'qwen3.8-omni-flash')
    assert.equal(qaRes.vision_page_reviews.length, 2)
    assert.match(qaRes.vision_notes, /第 1 页/)
    assert.match(qaRes.vision_notes, /第 2 页/)

    const visRes: any = await pdsInspectVisual({
      question: '对比角色林小舟定妆照与简历道具上的证件照五官是否一致',
      characterIds: [charId],
      propIds: [propId],
    })
    assert.equal(visRes.vision_available, true)
    assert.equal(visRes.vision_model_used, 'qwen3.8-omni-flash')
    assert.equal(visRes.inspected_items.length, 2)
    assert.match(visRes.visual_analysis, /五官一致/)

    // 验证 2 页联排图各 1 图 + 对比工具 2 图共 3 次视觉调用，且全部自动走了 qwen3.8-omni-flash
    assert.equal(visionCalls.length, 3)
    assert.equal(visionCalls.every(c => c.model === 'qwen3.8-omni-flash'), true)
    assert.equal(visionCalls[2].imageCount, 2)
  } finally {
    globalThis.fetch = origFetch
  }
})

test('pdsRenderFinalCut auto-rebuilds stale 1-clip timeline when more shots are ready and normalizes /static URLs', async () => {
  const ts = new Date().toISOString()
  const dramaId = getInsertId(await db.insert(schema.dramas).values({
    title: '过期时间线自动重建测试剧',
    style: 'live-urban',
    createdAt: ts,
    updatedAt: ts,
  }))
  const episodeId = getInsertId(await db.insert(schema.episodes).values({
    dramaId,
    episodeNumber: 1,
    title: 'EP1',
    createdAt: ts,
    updatedAt: ts,
  }))

  const trace: string[] = []
  registerInternalAppFetch(async (req: Request) => {
    const u = new URL(req.url)
    if (u.pathname.endsWith('/video-chain-status')) {
      return new Response(JSON.stringify({ data: { status: 'idle' } }), { status: 200 })
    }
    if (u.pathname.endsWith('/generation-tasks')) {
      return new Response(JSON.stringify({
        data: {
          tasks: [],
          merges: [{ id: 88, status: 'completed', merged_url: 'static/merged/ep_full.mp4', duration: 24 }],
        },
      }), { status: 200 })
    }
    if (u.pathname.endsWith('/storyboards')) {
      return new Response(JSON.stringify({
        data: [
          { id: 1, storyboard_number: 1, video_url: 'static/videos/1.mp4' },
          { id: 2, storyboard_number: 2, video_url: 'static/videos/2.mp4' },
          { id: 3, storyboard_number: 3, video_url: 'static/videos/3.mp4' },
        ],
      }), { status: 200 })
    }
    if (req.method === 'GET' && u.pathname === `/api/v1/timeline/episodes/${episodeId}`) {
      // 旧时间线里只有 1 个镜头，而 storyboards 已经有 3 个镜头就绪
      return new Response(JSON.stringify({
        data: {
          timeline: {
            episodeId,
            videoClips: [{ id: 'clip-sb-1', storyboardId: 1, videoUrl: 'static/videos/1.mp4' }],
          },
        },
      }), { status: 200 })
    }
    if (req.method === 'POST' && u.pathname === `/api/v1/timeline/episodes/${episodeId}/analyze`) {
      trace.push('analyze')
      return new Response(JSON.stringify({ data: { timeline: { episodeId, videoClips: [{}, {}, {}] } } }), { status: 200 })
    }
    if (req.method === 'POST' && u.pathname === `/api/v1/timeline/episodes/${episodeId}/render`) {
      trace.push('render')
      return new Response(JSON.stringify({ data: { merge_id: 88, status: 'processing' } }), { status: 200 })
    }
    if (u.pathname === `/api/v1/qa/episodes/${episodeId}/videos`) {
      return new Response(JSON.stringify({
        data: {
          summary: { total: 3 },
          shots: [],
          contact_sheets: [{ page: 1, url: 'static/qa/ep_1.jpg', shot_numbers: [1, 2, 3] }],
        },
      }), { status: 200 })
    }
    return new Response(JSON.stringify({ data: {} }), { status: 200 })
  })

  const emittedCards: any[] = []
  const res: any = await pdsRenderFinalCut(
    { episodeId, wait: true },
    { onCard: c => emittedCards.push(c) },
  )
  // 必须先自动 analyze 重建全集时间线，再调用 render
  assert.deepEqual(trace, ['analyze', 'render'])
  assert.equal(res.clip_count, 3)
  assert.equal(res.merged_url, '/static/merged/ep_full.mp4')
  assert.equal(emittedCards.find(c => c.type === 'final_cut')?.mergedUrl, '/static/merged/ep_full.mp4')

  // 验证 pdsQaVideos 也把无前导斜杠的 static/qa/... 规范为 /static/qa/...
  const qaCards: any[] = []
  const qaRes: any = await pdsQaVideos({ episodeId, useVision: false }, { onCard: c => qaCards.push(c) })
  assert.deepEqual(qaRes.contact_sheet_urls, ['/static/qa/ep_1.jpg'])
  assert.deepEqual(qaCards[0]?.contactSheetUrls, ['/static/qa/ep_1.jpg'])
})

test('inspectEpisodeVideos composites multi-character portraits and pdsQaVideos injects full cast/prop/timecode context', async () => {
  const ts = new Date().toISOString()
  const dramaId = getInsertId(await db.insert(schema.dramas).values({
    title: '多角色上下文审片测试剧',
    style: 'live-urban',
    createdAt: ts,
    updatedAt: ts,
  }))
  const episodeId = getInsertId(await db.insert(schema.episodes).values({
    dramaId,
    episodeNumber: 1,
    title: 'EP1',
    createdAt: ts,
    updatedAt: ts,
  }))

  // 准备两张 16:9 角色三视图占位图（模拟真实角色定妆卡）与 1 张道具图
  const imgDir = path.join(tmpRoot, 'static', 'images')
  fs.mkdirSync(imgDir, { recursive: true })
  const char1Path = path.join(imgDir, 'multi_char1.jpg')
  const char2Path = path.join(imgDir, 'multi_char2.jpg')
  const propPath = path.join(imgDir, 'multi_prop.jpg')
  fs.writeFileSync(char1Path, await sharp({ create: { width: 320, height: 180, channels: 3, background: { r: 70, g: 130, b: 220 } } }).jpeg().toBuffer())
  fs.writeFileSync(char2Path, await sharp({ create: { width: 320, height: 180, channels: 3, background: { r: 40, g: 55, b: 80 } } }).jpeg().toBuffer())
  fs.writeFileSync(propPath, await sharp({ create: { width: 120, height: 120, channels: 3, background: { r: 235, g: 235, b: 230 } } }).jpeg().toBuffer())

  const char1Id = getInsertId(await db.insert(schema.characters).values({
    dramaId,
    name: '林小舟',
    appearance: '22岁清俊青年，黑短发',
    styling: '浅蓝薄棉衬衫配深灰西裤',
    imageUrl: 'static/images/multi_char1.jpg',
    createdAt: ts,
    updatedAt: ts,
  }))
  const char2Id = getInsertId(await db.insert(schema.characters).values({
    dramaId,
    name: '赵铭',
    appearance: '43岁精瘦中年总监，眉骨锐利',
    styling: '深藏青三件套西装+胸前工牌',
    imageUrl: 'static/images/multi_char2.jpg',
    createdAt: ts,
    updatedAt: ts,
  }))
  const propId = getInsertId(await db.insert(schema.props).values({
    dramaId,
    name: '简历',
    description: '米白卷边A4单页纸，右上角证件照与四栏细密灰字排版',
    imageUrl: 'static/images/multi_prop.jpg',
    createdAt: ts,
    updatedAt: ts,
  }))

  const sbId = getInsertId(await db.insert(schema.storyboards).values({
    episodeId,
    storyboardNumber: 14,
    location: '会展中心B馆终面桌',
    duration: 10,
    description: '【镜头1】赵铭合上简历。【镜头2】切林小舟近景。【镜头3】推近赵铭逼问。',
    videoPrompt: '[0s-3s] @赵铭 俯视合上 @简历；[3s-6.4s] 切至 @林小舟 近景；[6.4s-10s] 同轴向 @赵铭 推近，#赵铭：「比赛评委是人，还是模型？」',
    createdAt: ts,
    updatedAt: ts,
  }))
  await db.insert(schema.storyboardCharacters).values([
    { storyboardId: sbId, characterId: char1Id },
    { storyboardId: sbId, characterId: char2Id },
  ])
  await db.insert(schema.storyboardProps).values([
    { storyboardId: sbId, propId },
  ])

  // 1) 验证 inspectEpisodeVideos 输出双人拼图基准与完整角色/道具/时间轴上下文
  const qaReport = await inspectEpisodeVideos(episodeId)
  assert.equal(qaReport.contact_sheets.length, 1)
  assert.equal(fs.existsSync(qaReport.contact_sheets[0].path), true)
  const shot14 = qaReport.shots[0]
  assert.equal(shot14.ref_label, '基准:林小舟+赵铭')
  assert.deepEqual(shot14.characters, ['林小舟', '赵铭'])
  assert.equal(shot14.characters_detail.length, 2)
  assert.match(shot14.characters_detail[0].look, /浅蓝薄棉衬衫/)
  assert.match(shot14.characters_detail[1].look, /深藏青三件套西装/)
  assert.deepEqual(shot14.props, ['简历'])
  assert.match(shot14.props_detail[0].look, /细密灰字排版/)
  assert.match(shot14.video_prompt, /\[6\.4s-10s\]/)

  // 2) 验证 pdsQaVideos 把完整角色外观表、道具设定表、时间轴剧本与防误报规则全部喂给视觉模型
  registerInternalAppFetch(async (req: Request) => {
    const u = new URL(req.url)
    if (u.pathname === `/api/v1/qa/episodes/${episodeId}/videos`) {
      return new Response(JSON.stringify({ data: qaReport }), { status: 200 })
    }
    return new Response(JSON.stringify({ data: {} }), { status: 200 })
  })

  const origFetch = globalThis.fetch
  const capturedPrompts: string[] = []
  globalThis.fetch = (async (input: any, init?: any) => {
    const urlStr = typeof input === 'string' ? input : String(input?.url || '')
    if (urlStr.includes('tokensatu.mock/v1/chat/completions')) {
      const body = JSON.parse(String(init?.body || '{}'))
      const textPart = (body?.messages?.[0]?.content || []).find((p: any) => p.type === 'text')?.text || ''
      capturedPrompts.push(textPart)
      return new Response(JSON.stringify({
        choices: [{ message: { content: '- **#14**：通过 — 0%-20%与80%-100%为赵铭，40%-60%为林小舟，正反打切换符合剧本时间轴。' } }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    return origFetch(input, init)
  }) as any

  try {
    const res: any = await pdsQaVideos({ episodeId, useVision: true })
    assert.equal(res.vision_available, true)
    assert.equal(capturedPrompts.length, 1)
    const prompt = capturedPrompts[0]
    assert.match(prompt, /本页登场角色外观与服装设定表/)
    assert.match(prompt, /林小舟.*浅蓝薄棉衬衫/)
    assert.match(prompt, /赵铭.*深藏青三件套西装/)
    assert.match(prompt, /本页登场关键道具设定表/)
    assert.match(prompt, /简历.*细密灰字排版/)
    assert.match(prompt, /\[6\.4s-10s\].*比赛评委是人/)
    assert.match(prompt, /严禁把「多角色正常正反打切镜」误判为换脸/)
  } finally {
    globalThis.fetch = origFetch
  }
})

test('sequential production reviews & repairs Shot #2 prompt after Shot #1 completes (co_producer pauses to remind user, autopilot auto-fixes and continues)', async () => {
  clearReviewedShotPromptsForTest()
  const ts = new Date().toISOString()

  // 1) 验证同场景微移 sub_zone 兼容性（终面桌不同描述不再误断尾帧）
  const sameTableGate = evaluatePrevTailContinuityGate({
    prevStoryboard: { sceneId: 25, location: '会展中心B馆终面桌' },
    currStoryboard: { sceneId: 25, location: '会展中心B馆终面桌' },
    prevPlan: parseStagingJson(JSON.stringify({ sub_zone: '终面桌桌前面试位', camera_axis: 'side_right', scene_layout: '', elements: [], cameras: [] })),
    currPlan: parseStagingJson(JSON.stringify({ sub_zone: '终面桌桌沿与垃圾桶落点区', camera_axis: 'side_right', scene_layout: '', elements: [], cameras: [] })),
    prevCharacterIds: [1, 2],
    currCharacterIds: [1, 2],
  })
  assert.equal(sameTableGate.allowed, true)

  const dramaId = getInsertId(await db.insert(schema.dramas).values({
    title: '前镜完审下镜测试剧',
    style: 'live-urban',
    createdAt: ts,
    updatedAt: ts,
  }))
  const episodeId = getInsertId(await db.insert(schema.episodes).values({
    dramaId,
    episodeNumber: 1,
    title: 'EP1',
    createdAt: ts,
    updatedAt: ts,
  }))

  const imgDir = path.join(tmpRoot, 'static', 'images')
  const vidDir = path.join(tmpRoot, 'static', 'videos')
  fs.mkdirSync(imgDir, { recursive: true })
  fs.mkdirSync(vidDir, { recursive: true })
  const dummyJpg = await sharp({ create: { width: 120, height: 120, channels: 3, background: { r: 90, g: 110, b: 140 } } }).jpeg().toBuffer()
  fs.writeFileSync(path.join(imgDir, 'review_scene.jpg'), dummyJpg)
  fs.writeFileSync(path.join(imgDir, 'review_char.jpg'), dummyJpg)
  fs.writeFileSync(path.join(imgDir, 'review_prop.jpg'), dummyJpg)
  fs.writeFileSync(path.join(vidDir, 'shot1_tail.jpg'), dummyJpg)
  fs.writeFileSync(path.join(vidDir, 'shot1.mp4'), Buffer.from('fake-mp4'))

  const sceneId = getInsertId(await db.insert(schema.scenes).values({
    dramaId,
    location: '会展中心B馆终面桌',
    time: '日/内',
    prompt: '终面桌空镜',
    imageUrl: 'static/images/review_scene.jpg',
    createdAt: ts,
    updatedAt: ts,
  }))
  const charId = getInsertId(await db.insert(schema.characters).values({
    dramaId,
    name: '赵铭',
    appearance: '43岁精瘦中年总监',
    styling: '深藏青三件套西装',
    imageUrl: 'static/images/review_char.jpg',
    voiceAudioUrl: 'static/uploads/zhaoming.mp3',
    createdAt: ts,
    updatedAt: ts,
  }))
  const propId = getInsertId(await db.insert(schema.props).values({
    dramaId,
    name: '简历',
    description: '米白A4单页简历',
    imageUrl: 'static/images/review_prop.jpg',
    createdAt: ts,
    updatedAt: ts,
  }))

  // Shot #1 已完成视频并提取尾帧
  const sb1Id = getInsertId(await db.insert(schema.storyboards).values({
    episodeId,
    sceneId,
    storyboardNumber: 1,
    location: '会展中心B馆终面桌',
    duration: 7,
    description: '【镜头1】赵铭合上简历。',
    videoPrompt: '9:16 竖屏；@会展中心B馆终面桌 @赵铭 合上 @简历。\n[0s-7s] @赵铭 手掌压平简历。',
    videoUrl: 'static/videos/shot1.mp4',
    lastFrameImage: 'static/videos/shot1_tail.jpg',
    createdAt: ts,
    updatedAt: ts,
  }))

  // Shot #2 存在 3 处典型不合理问题：1) 设定 7s 但只写到 5s；2) 漏标 #赵铭；3) 声明严禁再出现简历却仍写了 @简历
  const brokenShot2Prompt = '9:16 竖屏；@会展中心B馆终面桌 @赵铭 坐姿不动，桌面已空出、严禁再出现第二份简历（此前由 @简历 折成）。\n[0s-5s] 近景 @赵铭 抬眼，语气轻描淡写的男声：“诚实。加分 0.3。”'
  const sb2Id = getInsertId(await db.insert(schema.storyboards).values({
    episodeId,
    sceneId,
    storyboardNumber: 2,
    location: '会展中心B馆终面桌',
    duration: 7,
    description: '【镜头1】赵铭点了下头。赵铭说：「诚实。加分 0.3。」',
    videoPrompt: brokenShot2Prompt,
    createdAt: ts,
    updatedAt: ts,
  }))
  await db.insert(schema.storyboardCharacters).values([
    { storyboardId: sb1Id, characterId: charId },
    { storyboardId: sb2Id, characterId: charId },
  ])
  await db.insert(schema.storyboardProps).values([
    { storyboardId: sb1Id, propId },
    { storyboardId: sb2Id, propId },
  ])

  // 把内部 HTTP 路由接到真实 startEpisodeVideoChain（跳过实际外网生视频，但真实跑完链式钩子）
  registerInternalAppFetch(async (req: Request) => {
    const u = new URL(req.url)
    if (req.method === 'GET' && u.pathname === `/api/v1/episodes/${episodeId}/storyboards`) {
      const rows = await db.select().from(schema.storyboards).where(eq(schema.storyboards.episodeId, episodeId))
      return new Response(JSON.stringify({
        data: rows.map(r => ({
          id: r.id,
          storyboard_number: r.storyboardNumber,
          duration: r.duration,
          video_prompt: r.videoPrompt,
          video_url: r.videoUrl,
        })),
      }), { status: 200 })
    }
    if (req.method === 'GET' && u.pathname === `/api/v1/episodes/${episodeId}/generation-tasks`) {
      return new Response(JSON.stringify({ data: { tasks: [], merges: [] } }), { status: 200 })
    }
    if (req.method === 'GET' && u.pathname === `/api/v1/episodes/${episodeId}/video-chain-status`) {
      return new Response(JSON.stringify({ data: getEpisodeVideoChainStatus(episodeId) }), { status: 200 })
    }
    if (req.method === 'POST' && u.pathname === `/api/v1/episodes/${episodeId}/generate-videos`) {
      const body: any = await req.json()
      const started = await startEpisodeVideoChain(episodeId, {
        mode: body.mode || 'sequential',
        chainPrevTail: body.chain_prev_tail !== false,
        storyboardIds: body.storyboard_ids,
        forceNew: body.force_new === true,
      })
      return new Response(JSON.stringify({ data: started }), { status: 200 })
    }
    return new Response(JSON.stringify({ data: {} }), { status: 200 })
  })

  // 2) 监制共创模式（co_producer）：#1 完成后审查 #2 发现问题 -> 写库修复并发 PromptDiffCard -> 弹出 prompt_review 卡点暂停提醒用户！
  const coProducerCards: any[] = []
  const coRes: any = await pdsAdvancePipeline({
    episodeId,
    mode: 'co_producer',
    phase: 'to_final',
  }, {
    onCard: c => coProducerCards.push(c),
  })
  assert.equal(coRes.status, 'awaiting_confirmation')
  assert.equal(coRes.checkpoint?.checkpointType, 'prompt_review')
  assert.match(coRes.checkpoint?.title || '', /分镜 #2 提示词衔接审查提醒/)
  assert.equal(coRes.checkpoint?.contactSheetUrl, '/static/videos/shot1_tail.jpg')

  const diffCard = coProducerCards.find(c => c.type === 'prompt_diff')
  assert.ok(diffCard, '应生成带问题清单的 PromptDiffCard')
  assert.ok(Array.isArray(diffCard.issues) && diffCard.issues.length >= 3)
  assert.match(diffCard.issues.join('\n'), /时间轴未闭合/)
  assert.match(diffCard.issues.join('\n'), /漏标角色音色标签/)
  assert.match(diffCard.issues.join('\n'), /参考图 @引用 污染/)

  // 验证落库后的 #2 新提示词已自动修复闭合 7s、补齐 #赵铭 且解除 @简历 污染
  const [sb2AfterCo] = await db.select().from(schema.storyboards).where(eq(schema.storyboards.id, sb2Id))
  assert.match(sb2AfterCo.videoPrompt || '', /\[0s-7s\]/)
  assert.match(sb2AfterCo.videoPrompt || '', /#赵铭/)
  assert.equal((sb2AfterCo.videoPrompt || '').includes('@简历'), false)

  // 3) 全自动导演模式（autopilot）：重置 #2 为有缺陷旧词并清缓存 -> 自动指出并修复发 PromptDiffCard，但绝不暂停等待确认！
  clearReviewedShotPromptsForTest()
  await db.update(schema.storyboards).set({ videoPrompt: brokenShot2Prompt }).where(eq(schema.storyboards.id, sb2Id))
  const autoCards: any[] = []
  const autoRes: any = await pdsGenerateVideos({
    episodeId,
    assistantMode: 'autopilot',
    mode: 'sequential',
    chainPrevTail: true,
    onlyMissing: true,
    wait: true,
  }, {
    onCard: c => autoCards.push(c),
  })
  assert.equal(Boolean(autoRes.paused_for_prompt_review), false)
  assert.equal(autoCards.some(c => c.type === 'checkpoint'), false)
  const autoDiff = autoCards.find(c => c.type === 'prompt_diff')
  assert.ok(autoDiff && Array.isArray(autoDiff.issues) && autoDiff.issues.length >= 3)
  assert.equal(autoRes.prompt_reviews?.length, 1)
  assert.equal(autoRes.prompt_reviews[0].shot_number, 2)
  assert.equal(autoRes.prompt_reviews[0].applied, true)
})

test('video model prompt skills auto-route per model family (happywan / wan3 / minimax-h3 / seedance-2-0 / seedance-2-5) and respect toggle', async () => {
  const cases = [
    { provider: 'aliyun', model: 'happywan-prime', family: 'happywan', skillId: 'library/happywan-video-prompt', maxDur: 45, maxRefs: 50, expectedMarker: /概要 \+ 参考素材绑定/ },
    { provider: 'aliyun', model: 'wan3.0-video', family: 'wan3', skillId: 'library/wan3-video-prompt', maxDur: 30, maxRefs: 10, expectedMarker: /实体 \(Entity\)/ },
    { provider: 'minimax', model: 'MiniMax-H3', family: 'minimax-h3', skillId: 'library/minimax-h3-video-prompt', maxDur: 15, maxRefs: 9, expectedMarker: /电影运镜关键词清晰前置/ },
    { provider: 'volcengine', model: 'doubao-seedance-2-0-260128', family: 'seedance-2-0', skillId: 'library/seedance-2-0-video-prompt', maxDur: 15, maxRefs: 9, expectedMarker: /Seedance 2\.0 视频提示词指南/ },
    { provider: 'volcengine', model: 'doubao-seedance-2-5-260628', family: 'seedance-2-5', skillId: 'library/seedance-2-5-video-prompt', maxDur: 30, maxRefs: 9, expectedMarker: /Seedance 2\.5 视频提示词指南/ },
  ] as const

  for (const tc of cases) {
    const cap = resolveVideoModelCapabilityBySpec(tc.provider, tc.model)
    assert.equal(cap.family, tc.family)
    assert.equal(cap.promptSkillId, tc.skillId)
    assert.equal(cap.maxDurationSec, tc.maxDur)
    assert.equal(cap.maxReferenceImages, tc.maxRefs)

    const loaded = loadVideoModelPromptSkill(cap, 'zh')
    assert.ok(loaded, `应成功加载 ${tc.skillId}`)
    assert.equal(loaded!.skillId, tc.skillId)
    assert.match(loaded!.formattedPrompt, tc.expectedMarker)
  }

  // 验证 prompt_generator Agent 按 RequestContext.videoModel 动态注入对应模型 Skill 并记录 invokedSkills
  const rcHappy = buildAgentRequestContext({ episodeId: 0, dramaId: 0, videoModel: 'happywan-prime', language: 'zh' })
  const happyInst = await agentRegistry.prompt_generator.getInstructions({ requestContext: rcHappy as any })
  const happyStr = typeof happyInst === 'string' ? happyInst : JSON.stringify(happyInst)
  assert.match(happyStr, /HappyWan 视频提示词官方指南/)
  assert.match(happyStr, /概要 \+ 参考素材绑定/)
  assert.doesNotMatch(happyStr, /MiniMax H3 核心写作法则/)
  assert.equal(getInvokedSkillsFromRC(rcHappy).some(s => s.id === 'library/happywan-video-prompt'), true)

  const rcH3 = buildAgentRequestContext({ episodeId: 0, dramaId: 0, videoModel: 'MiniMax-H3', language: 'zh' })
  const h3Inst = await agentRegistry.storyboard_breaker.getInstructions({ requestContext: rcH3 as any })
  const h3Str = typeof h3Inst === 'string' ? h3Inst : JSON.stringify(h3Inst)
  assert.match(h3Str, /MiniMax H3（海螺）视频提示词指南/)
  assert.doesNotMatch(h3Str, /HappyWan 视频提示词官方指南/)
  assert.equal(getInvokedSkillsFromRC(rcH3).some(s => s.id === 'library/minimax-h3-video-prompt'), true)

  // 验证用户关闭该 Skill 时严格尊重开关
  const happyCap = resolveVideoModelCapabilityBySpec('aliyun', 'happywan-prime')
  setSkillEnabled('library/happywan-video-prompt', false)
  try {
    assert.equal(loadVideoModelPromptSkill(happyCap, 'zh'), null)
  } finally {
    setSkillEnabled('library/happywan-video-prompt', true)
  }
  assert.ok(loadVideoModelPromptSkill(happyCap, 'zh'))
})

test('buildLanguageDirective enforces Chinese directorial prompts + localized dialogue/cast/scene/in-frame text for overseas markets', () => {
  assert.equal(buildLanguageDirective('zh'), '')
  const enDir = buildLanguageDirective('en')
  assert.match(enDir, /中文导演提示词 \+ 目标市场本土化呈现/)
  assert.match(enDir, /全部用简体中文编写/)
  assert.match(enDir, /English/)
  assert.match(enDir, /严禁出现中文汉字/)

  const jaDir = buildLanguageDirective('ja')
  assert.match(jaDir, /日本語/)
  assert.match(jaDir, /日本本土人物面孔/)
})
