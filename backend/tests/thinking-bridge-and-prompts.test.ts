import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'huobao-thinking-bridge-'))
process.env.SQLITE_PATH = path.join(root, 'test.sqlite3')
process.env.HUOBAO_DATA_DIR = root
process.env.STORAGE_PATH = path.join(root, 'static')
process.env.WORKSPACE_PATH = path.join(root, 'workspace')
process.env.MYSQL_AUTO_IMPORT = 'false'
await fs.cp(new URL('../workspace/', import.meta.url), process.env.WORKSPACE_PATH, { recursive: true })

const { db, schema } = await import('../src/db/index.ts')
const { buildAgentRequestContext, getReasoningTraceFromRC } = await import('../src/agents/context.ts')
const { agentRegistry } = await import('../src/agents/index.ts')
const {
  createSmartModelFetch,
  isDeepThinkingEnabled,
  resolveThinkingPatch,
  resetThinkingBridgeCachesForTest,
  DEFAULT_THINKING_MAX_TOKENS,
} = await import('../src/services/thinking-bridge.ts')

const ts = '2026-12-09T00:00:00.000Z'

test('deep thinking is enabled by default and dispatches model-family-specific parameters', () => {
  assert.equal(isDeepThinkingEnabled(), true)

  assert.deepEqual(
    resolveThinkingPatch({ providerName: 'openai', baseURL: 'https://tokensatu.cn/v1', modelName: 'deepseek-v4-pro' }).openaiPatch,
    { thinking: { type: 'enabled' } },
  )
  assert.deepEqual(
    resolveThinkingPatch({ providerName: 'openai', baseURL: 'https://tokensatu.cn/v1', modelName: 'deepseek-v4.1-flash-1017' }).openaiPatch,
    { thinking: { type: 'enabled' } },
  )
  assert.deepEqual(
    resolveThinkingPatch({ providerName: 'openai', baseURL: 'https://tokensatu.cn/v1', modelName: 'qwen4-max' }).openaiPatch,
    { enable_thinking: true },
  )
  assert.deepEqual(
    resolveThinkingPatch({ providerName: 'openai', baseURL: 'https://tokensatu.cn/v1', modelName: 'qwen3.8-omni-flash' }).openaiPatch,
    { enable_thinking: true },
  )
  assert.deepEqual(
    resolveThinkingPatch({ providerName: 'openai', baseURL: 'https://tokensatu.cn/v1', modelName: 'glm-5.4' }).openaiPatch,
    { thinking: { type: 'enabled' } },
  )
  assert.deepEqual(
    resolveThinkingPatch({ providerName: 'openai', baseURL: 'https://tokensatu.cn/v1', modelName: 'gpt-6-sol' }).openaiPatch,
    { reasoning_effort: 'high' },
  )
  assert.deepEqual(
    resolveThinkingPatch({ providerName: 'gemini', baseURL: 'https://tokensatu.cn/v1beta', modelName: 'gemini-4-carbon' }).geminiThinkingConfig,
    { thinkingLevel: 'high' },
  )
  assert.deepEqual(
    resolveThinkingPatch({ providerName: 'anthropic', baseURL: 'https://api.anthropic.com/v1', modelName: 'claude-sonnet-5-5' }).anthropicThinking,
    { type: 'enabled', budget_tokens: 8192 },
  )
  assert.deepEqual(
    resolveThinkingPatch({ providerName: 'openai', baseURL: 'https://tokensatu.cn/v1', modelName: 'deepseek-v4-pro', deepThinking: false }).openaiPatch,
    { thinking: { type: 'disabled' } },
  )
})

test('multi-turn SSE streaming captures reasoning_content and replays it on the follow-up tool turn', async () => {
  resetThinkingBridgeCachesForTest()
  const progressEvents: Array<{ stepReasoningChars: number; totalReasoningChars: number }> = []
  const rc = buildAgentRequestContext({
    dramaId: 1,
    episodeId: 1,
    language: 'zh',
    onReasoningProgress: (info) => progressEvents.push(info),
  })

  const sentBodies: any[] = []
  const mockFetch: typeof fetch = async (_input, init) => {
    const parsed = JSON.parse(String(init?.body || '{}'))
    sentBodies.push(parsed)

    if (sentBodies.length === 1) {
      const sse = [
        'data: {"id":"cmpl-1","choices":[{"index":0,"delta":{"role":"assistant","reasoning_content":"先梳理三幕钩子与"}}]}\n\n',
        'data: {"id":"cmpl-1","choices":[{"index":0,"delta":{"reasoning_content":"180度轴线站位。"}}]}\n\n',
        'data: {"id":"cmpl-1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_sb_001","type":"function","function":{"name":"read_storyboard_context","arguments":""}}]}}]}\n\n',
        'data: {"id":"cmpl-1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{}"}}]}}]}\n\n',
        'data: {"id":"cmpl-1","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n',
        'data: [DONE]\n\n',
      ]
      const encoder = new TextEncoder()
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const frame of sse) controller.enqueue(encoder.encode(frame))
          controller.close()
        },
      })
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })
    }

    return new Response(JSON.stringify({
      id: 'cmpl-2',
      choices: [{
        index: 0,
        message: { role: 'assistant', reasoning_content: '第二轮收尾核验。', content: '已完成保存。' },
        finish_reason: 'stop',
      }],
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }

  const smartFetch = createSmartModelFetch({
    providerName: 'openai',
    baseURL: 'https://tokensatu.cn/v1',
    modelName: 'deepseek-v4-pro',
    temperature: 0.7,
    requestContext: rc,
    baseFetch: mockFetch,
  })

  // Turn 1: SSE stream
  const resp1 = await smartFetch('https://tokensatu.cn/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({
      model: 'deepseek-v4-pro',
      stream: true,
      messages: [{ role: 'user', content: '拆解本集分镜' }],
    }),
  })
  const rawSse = await resp1.text()
  assert.match(rawSse, /call_sb_001/)
  assert.deepEqual(sentBodies[0].thinking, { type: 'enabled' })
  assert.equal(sentBodies[0].max_tokens, DEFAULT_THINKING_MAX_TOKENS)
  assert.ok(progressEvents.length >= 2)

  // Turn 2: AI SDK sends assistant tool_calls WITHOUT reasoning_content -> bridge MUST replay exact captured reasoning_content
  const resp2 = await smartFetch('https://tokensatu.cn/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({
      model: 'deepseek-v4-pro',
      messages: [
        { role: 'user', content: '拆解本集分镜' },
        {
          role: 'assistant',
          content: '',
          tool_calls: [{ id: 'call_sb_001', type: 'function', function: { name: 'read_storyboard_context', arguments: '{}' } }],
        },
        { role: 'tool', tool_call_id: 'call_sb_001', content: '{"ok":true}' },
      ],
    }),
  })
  assert.equal(resp2.status, 200)
  await resp2.json()

  assert.equal(sentBodies[1].messages[1].reasoning_content, '先梳理三幕钩子与180度轴线站位。')
  const trace = getReasoningTraceFromRC(rc)
  assert.equal(trace.stepsWithReasoning, 2)
  assert.equal(trace.totalReasoningChars, '先梳理三幕钩子与180度轴线站位。'.length + '第二轮收尾核验。'.length)
})

test('HTTP 400 max_tokens or thinking parameter rejection triggers transparent single-retry fallback', async () => {
  resetThinkingBridgeCachesForTest()
  const seen: any[] = []
  const mockFetch: typeof fetch = async (_input, init) => {
    const parsed = JSON.parse(String(init?.body || '{}'))
    seen.push(parsed)
    if (seen.length === 1) {
      return new Response(JSON.stringify({
        error: { message: 'Invalid max_tokens: range of max_tokens should be [1, 16384] and unknown parameter enable_thinking' },
      }), { status: 400, headers: { 'content-type': 'application/json' } })
    }
    return new Response(JSON.stringify({
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }

  const smartFetch = createSmartModelFetch({
    providerName: 'openai',
    baseURL: 'https://tokensatu.cn/v1',
    modelName: 'qwen-legacy-test',
    temperature: null,
    baseFetch: mockFetch,
  })

  const resp = await smartFetch('https://tokensatu.cn/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({ model: 'qwen-legacy-test', messages: [{ role: 'user', content: 'hi' }] }),
  })
  assert.equal(resp.status, 200)
  assert.equal(seen.length, 2)
  assert.equal(seen[0].enable_thinking, true)
  assert.equal(seen[1].enable_thinking, undefined)
  assert.equal(seen[1].max_tokens, 16384)
})

test('assembled agent instructions across zh/en/ja/ko have zero legacy 3s or single-frame conflicts and include upgraded director/dramaturgy rules', async () => {
  const drama = db.insert(schema.dramas).values({
    title: 'Prompt Consistency Check',
    aspectRatio: '9:16',
    language: 'zh',
    createdAt: ts,
    updatedAt: ts,
  }).returning().get()

  const legacyForbiddenPatterns = [
    /按\s*3\s*秒为一段/,
    /duration\s*÷\s*3/,
    /Split into 3-second segments/,
    /3秒を1区間/,
    /3초를 한 구간/,
    /0-3秒：/,
    /0-3s:/,
    /突出单帧构图/,
    /single-frame composition/,
    /単一フレームの構図/,
    /단일 프레임 구도/,
  ]

  for (const lang of ['zh', 'en', 'ja', 'ko'] as const) {
    const rc = buildAgentRequestContext({ dramaId: drama.id, episodeId: 1, language: lang })
    const sbInstructions = String(await agentRegistry.storyboard_breaker.getInstructions({ requestContext: rc }))
    const pgInstructions = String(await agentRegistry.prompt_generator.getInstructions({ requestContext: rc }))
    const srInstructions = String(await agentRegistry.script_rewriter.getInstructions({ requestContext: rc }))

    for (const pat of legacyForbiddenPatterns) {
      assert.doesNotMatch(sbInstructions, pat, `storyboard_breaker (${lang}) must not contain legacy pattern ${pat}`)
      assert.doesNotMatch(pgInstructions, pat, `prompt_generator (${lang}) must not contain legacy pattern ${pat}`)
    }

    // Dynamic timecodes & 180° axis present in storyboard_breaker & prompt_generator
    assert.match(sbInstructions, /\[0s-/, `storyboard_breaker (${lang}) should specify dynamic [0s-...] timecodes`)
    assert.match(sbInstructions, /180°/, `storyboard_breaker (${lang}) should include 180° axis continuity`)
    assert.match(pgInstructions, /\[0s-/, `prompt_generator (${lang}) should specify dynamic [0s-...] timecodes`)

    // Dramaturgy upgrades present in script_rewriter across ALL languages (unified Chinese base + target-market dual-track directive)
    assert.match(srInstructions, /OC 魅力/)
    assert.match(srInstructions, /晚进早出/)
    assert.match(srInstructions, /潜台词/)
    if (lang !== 'zh') {
      assert.match(srInstructions, /目标市场本土化与双轨语言规范/)
      assert.match(sbInstructions, /目标市场本土化与双轨语言规范/)
      assert.match(pgInstructions, /目标市场本土化与双轨语言规范/)
    }
  }
})

test.after(async () => {
  db.$client.close()
  await fs.rm(root, { recursive: true, force: true })
})
