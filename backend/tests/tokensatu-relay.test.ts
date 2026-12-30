import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'huobao-tokensatu-test-'))
process.env.SQLITE_PATH = path.join(tmpDataDir, 'test.sqlite3')
process.env.HUOBAO_DATA_DIR = tmpDataDir
process.env.STORAGE_PATH = path.join(tmpDataDir, 'static')
process.env.MYSQL_AUTO_IMPORT = 'false'

const { OpenAIVideoAdapter } = await import('../src/services/adapters/openai-video.js')
const { OpenAIImageAdapter } = await import('../src/services/adapters/openai-image.js')
const { getVideoAdapter } = await import('../src/services/adapters/registry.js')
const { isOfficialProvider } = await import('../src/services/ai.js')
const { resolveVideoModelCapabilityBySpec } = await import('../src/services/video-model-capabilities.js')
const { resolveSameOriginAuthHeaders } = await import('../src/services/video-download.js')
const { prepareReferenceAudio } = await import('../src/services/reference-audio.js')
const {
  isFiremuxBaseUrl,
  isTokensatuBaseUrl,
  calculateFiremuxTextCost,
  calculateFiremuxImageCost,
  calculateFiremuxVideoCost,
} = await import('../src/services/firemux-pricing.js')
const {
  inferDiscoveredModelType,
  evaluateOpenAIModelProbe,
} = await import('../src/routes/aiConfigs.js')

test.after(() => {
  fs.rmSync(tmpDataDir, { recursive: true, force: true })
})

const tokensatuCfg = (model: string) => ({
  id: 8,
  provider: 'openai',
  baseUrl: 'https://tokensatu.cn',
  apiKey: 'sk-test-tokensatu-1234',
  model,
})

test('OpenAIVideoAdapter is registered for openai video configs and builds /v1/videos requests', () => {
  assert.equal(isOfficialProvider('video', 'openai'), true)
  const adapter = getVideoAdapter('openai')
  assert.ok(adapter instanceof OpenAIVideoAdapter)

  // Seedance 2.5 supports up to 30s & 1080p, sends top-level prompt + metadata.content
  const req25 = adapter.buildGenerateRequest(tokensatuCfg('seedance-2-5-260628'), {
    id: 1,
    model: 'seedance-2-5-260628',
    prompt: '主角推开雨夜木门走进客栈',
    duration: 28,
    resolution: '1080p',
    aspectRatio: '9:16',
    referenceImageUrls: JSON.stringify(['data:image/jpeg;base64,AAA', 'data:image/jpeg;base64,BBB']),
    referenceVideoUrls: JSON.stringify(['https://cdn.example.com/clip.mp4']),
    referenceAudioUrls: JSON.stringify(['data:audio/wav;base64,CCC']),
    generateAudio: 1,
  })

  assert.equal(req25.url, 'https://tokensatu.cn/v1/videos')
  assert.equal(req25.method, 'POST')
  assert.equal(req25.headers.Authorization, 'Bearer sk-test-tokensatu-1234')
  assert.equal(req25.body.model, 'seedance-2-5-260628')
  assert.equal(req25.body.prompt, '主角推开雨夜木门走进客栈')
  assert.equal(req25.body.duration, 28)
  assert.equal(req25.body.resolution, '1080p')
  assert.equal(req25.body.aspect_ratio, '9:16')
  assert.equal(req25.body.metadata.generate_audio, true)
  assert.equal(req25.body.metadata.watermark, false)
  assert.equal(req25.body.metadata.content.length, 5)
  assert.deepEqual(
    req25.body.metadata.content.map((item: any) => item.role || item.type),
    ['text', 'reference_image', 'reference_image', 'reference_video', 'reference_audio'],
  )

  // Seedance 2.6 Flash & 2.6 Standard support up to 30s & 480p/720p/1080p
  const req26Flash = adapter.buildGenerateRequest(tokensatuCfg('seedance-2-6-flash-261215'), {
    id: 4,
    model: 'seedance-2-6-flash-261215',
    prompt: '深海追逐',
    duration: 28,
    resolution: '480p',
    aspectRatio: '9:16',
  })
  assert.equal(req26Flash.body.model, 'seedance-2-6-flash-261215')
  assert.equal(req26Flash.body.duration, 28)
  assert.equal(req26Flash.body.resolution, '480p')

  const req26Std = adapter.buildGenerateRequest(tokensatuCfg('seedance-2-6-261215'), {
    id: 5,
    model: 'seedance-2-6-261215',
    prompt: '高燃结局',
    duration: 35,
    resolution: '1080p',
    aspectRatio: '16:9',
  })
  assert.equal(req26Std.body.model, 'seedance-2-6-261215')
  assert.equal(req26Std.body.duration, 30)
  assert.equal(req26Std.body.resolution, '1080p')

  // Seedance 2.0-fast / mini clamp to 15s & 720p; 2.0-260128 keeps 1080p
  const reqFast = adapter.buildGenerateRequest(tokensatuCfg('seedance-2-0-fast-260128'), {
    id: 2,
    model: 'seedance-2-0-fast-260128',
    prompt: '快切镜头',
    duration: 25,
    resolution: '1080p',
  })
  assert.equal(reqFast.body.duration, 15)
  assert.equal(reqFast.body.resolution, '720p')

  const reqStd = adapter.buildGenerateRequest(tokensatuCfg('seedance-2-0-260128'), {
    id: 3,
    model: 'seedance-2-0-260128',
    prompt: '高清镜头',
    duration: 25,
    resolution: '1080p',
    firstFrameUrl: 'data:image/png;base64,FIRST',
    lastFrameUrl: 'data:image/png;base64,LAST',
  })
  assert.equal(reqStd.body.duration, 15)
  assert.equal(reqStd.body.resolution, '1080p')
  assert.deepEqual(
    reqStd.body.metadata.content.map((item: any) => item.role || item.type),
    ['text', 'first_frame', 'last_frame'],
  )
})

test('OpenAIVideoAdapter resolves /v1/videos/{taskId}/content when completed without video_url', () => {
  const adapter = new OpenAIVideoAdapter()
  const cfg = tokensatuCfg('seedance-2-5-260628')

  const submitted = adapter.parseGenerateResponse({
    id: 'task_abc123',
    object: 'video',
    model: 'seedance-2-5-260628',
    status: 'queued',
    progress: 0,
  })
  assert.deepEqual(submitted, { isAsync: true, taskId: 'task_abc123' })

  const pollReq = adapter.buildPollRequest(cfg, 'task_abc123')
  assert.equal(pollReq.url, 'https://tokensatu.cn/v1/videos/task_abc123')
  assert.equal(pollReq.method, 'GET')

  const inProgress = adapter.parsePollResponse({ id: 'task_abc123', status: 'in_progress', progress: 50 }, cfg, 'task_abc123')
  assert.equal(inProgress.status, 'processing')

  const completed = adapter.parsePollResponse({ id: 'task_abc123', status: 'completed', progress: 100 }, cfg, 'task_abc123')
  assert.equal(completed.status, 'completed')
  assert.equal(completed.videoUrl, 'https://tokensatu.cn/v1/videos/task_abc123/content')

  const failed = adapter.parsePollResponse({ id: 'task_abc123', status: 'failed', error: { code: 'Safety', message: 'blocked' } }, cfg, 'task_abc123')
  assert.equal(failed.status, 'failed')
  assert.equal(failed.error, '[Safety] blocked')
})

test('OpenAIImageAdapter routes Seedream models to JSON /v1/images/generations with body.image', () => {
  const adapter = new OpenAIImageAdapter()
  const cfg = tokensatuCfg('seedream-5-0-pro-260628')

  const singleRef = adapter.buildGenerateRequest(cfg, {
    id: 1,
    model: 'seedream-5-0-pro-260628',
    prompt: '角色转身特写',
    size: '512x512',
    referenceImages: JSON.stringify(['data:image/jpeg;base64,ONE']),
  })
  assert.equal(singleRef.url, 'https://tokensatu.cn/v1/images/generations')
  assert.equal(singleRef.headers['Content-Type'], 'application/json')
  assert.equal(singleRef.body.image, 'data:image/jpeg;base64,ONE')
  assert.equal(singleRef.body.watermark, false)
  assert.equal(singleRef.body.response_format, undefined)
  const [w, h] = String(singleRef.body.size).split('x').map(Number)
  assert.ok(w * h >= 921600, `expected Seedream pixel floor >= 921600, got ${singleRef.body.size}`)

  const multiRef = adapter.buildGenerateRequest(cfg, {
    id: 2,
    model: 'seedream-5-0-flash-260915',
    prompt: '双人合照',
    size: '1080x1920',
    referenceImages: JSON.stringify(['data:image/jpeg;base64,ONE', 'data:image/jpeg;base64,TWO']),
  })
  assert.deepEqual(multiRef.body.image, ['data:image/jpeg;base64,ONE', 'data:image/jpeg;base64,TWO'])
  assert.equal(multiRef.body.size, '1080x1920')

  // Regression guard: gpt-image-* with reference images still uses multipart /v1/images/edits
  const gptEdit = adapter.buildGenerateRequest(cfg, {
    id: 3,
    model: 'gpt-image-2.5-flare',
    prompt: 'edit',
    size: '1024x1024',
    referenceImages: JSON.stringify(['data:image/png;base64,iVBORw0KGgo=']),
  })
  assert.equal(gptEdit.url, 'https://tokensatu.cn/v1/images/edits')
  assert.ok(gptEdit.body instanceof FormData)
})

test('resolveSameOriginAuthHeaders attaches Bearer only for same-origin gateway downloads', () => {
  const sameOrigin = resolveSameOriginAuthHeaders(
    'https://tokensatu.cn/v1/videos/task_123/content',
    'https://tokensatu.cn',
    'sk-secret-key',
  )
  assert.deepEqual(sameOrigin, { Authorization: 'Bearer sk-secret-key' })

  const externalTos = resolveSameOriginAuthHeaders(
    'https://ark-acg-cn-beijing.tos-cn-beijing.volces.com/video.mp4?X-Tos-Signature=abc',
    'https://tokensatu.cn',
    'sk-secret-key',
  )
  assert.equal(externalTos, undefined)
})

test('TokenSatu relay recognition and RMB pricing calculations work for text, image, and video', async () => {
  assert.equal(isTokensatuBaseUrl('https://tokensatu.cn'), true)
  assert.equal(isTokensatuBaseUrl('https://api.firemux.com'), false)
  assert.equal(isFiremuxBaseUrl('https://tokensatu.cn'), true)

  const textCost = await calculateFiremuxTextCost({
    baseUrl: 'https://tokensatu.cn',
    model: 'qwen4-max',
    inputTokens: 100_000,
    outputTokens: 10_000,
  })
  assert.ok(textCost && textCost.cost_cny > 0)
  assert.equal(textCost.exchange_rate, 6.8)

  const imageCost = await calculateFiremuxImageCost({
    baseUrl: 'https://tokensatu.cn',
    model: 'seedream-5-0-pro-260628',
    count: 1,
  })
  assert.ok(imageCost && imageCost.cost_cny > 0.2 && imageCost.cost_cny < 0.35)

  const videoCost = await calculateFiremuxVideoCost({
    baseUrl: 'https://tokensatu.cn',
    model: 'seedance-2-5-260628',
    duration: 5,
    resolution: '720p',
    aspectRatio: '16:9',
  })
  assert.ok(videoCost && videoCost.billing_mode === 'video_token' && videoCost.cost_cny > 0)

  const happywanCost = await calculateFiremuxVideoCost({
    baseUrl: 'https://tokensatu.cn',
    model: 'happywan',
    duration: 10,
    resolution: '720p',
    aspectRatio: '9:16',
  })
  assert.ok(happywanCost && happywanCost.billing_mode === 'second' && happywanCost.cost_cny > 0)
  assert.equal(happywanCost.exchange_rate, 6.8)

  const happywanPrimeCost = await calculateFiremuxVideoCost({
    baseUrl: 'https://tokensatu.cn',
    model: 'happywan-prime',
    duration: 10,
    resolution: '720p',
    aspectRatio: '9:16',
  })
  assert.ok(happywanPrimeCost && happywanPrimeCost.billing_mode === 'second' && happywanPrimeCost.cost_cny > happywanCost.cost_cny)
})

test('OpenAIVideoAdapter builds HappyWan omni-reference requests with 45s and 50-image limits', () => {
  const adapter = new OpenAIVideoAdapter()
  const cfg = tokensatuCfg('happywan')
  const req = adapter.buildGenerateRequest(cfg, {
    id: 12,
    model: 'happywan',
    prompt: '参考 @Video1，人物1参考 @Image1',
    referenceImageUrls: JSON.stringify(['https://cdn.example.com/c1.png']),
    referenceVideoUrls: JSON.stringify(['https://cdn.example.com/clay.mp4']),
    duration: 45,
    resolution: '720p',
    aspectRatio: '9:16',
    generateAudio: 1,
  })
  assert.equal(req.url, 'https://tokensatu.cn/v1/videos')
  assert.equal(req.body.model, 'happywan')
  assert.equal(req.body.duration, 45)
  assert.equal(req.body.metadata.parameters.duration, 45)
  assert.equal(req.body.metadata.input.prompt, '参考 视频1，人物1参考 图1')
  assert.deepEqual(req.body.metadata.input.media, [
    { type: 'reference_image', url: 'https://cdn.example.com/c1.png' },
    { type: 'reference_video', url: 'https://cdn.example.com/clay.mp4' },
  ])
})

test('OpenAIVideoAdapter routes Wan 3.0 to omni-reference metadata.input.media without body.images', () => {
  const adapter = new OpenAIVideoAdapter()
  const cfg = tokensatuCfg('wan3.0-video-prime')

  const req = adapter.buildGenerateRequest(cfg, {
    id: 10,
    model: 'wan3.0-video-prime',
    prompt: '@图片1场景中，@图片2主角用主角（音色参考音频1）说话',
    referenceMode: 'reference',
    referenceImageUrls: JSON.stringify([
      'data:image/jpeg;base64,SCENE',
      'data:image/jpeg;base64,CHAR1',
      'data:image/jpeg;base64,CHAR2',
    ]),
    referenceVideoUrls: JSON.stringify(['https://cdn.example.com/ref.mp4']),
    referenceAudioUrls: JSON.stringify(['https://cdn.example.com/voice.wav']),
    imageUrl: 'data:image/jpeg;base64,EXTRA',
    duration: 8,
    resolution: '1080p',
    aspectRatio: '9:16',
    generateAudio: 1,
  })

  assert.equal(req.url, 'https://tokensatu.cn/v1/videos')
  assert.equal(req.body.model, 'wan3.0-video-prime')
  assert.equal(req.body.images, undefined, 'must not send top-level images so alibaba plugin never falls back to first/last frame')
  assert.equal(req.body.prompt, '图1场景中，图2主角用主角（音频1）说话')
  assert.equal(req.body.resolution, '1080P')
  assert.equal(req.body.duration, 8)
  assert.equal(req.body.aspect_ratio, '9:16')
  assert.equal(req.body.metadata.input.prompt, '图1场景中，图2主角用主角（音频1）说话')
  assert.deepEqual(req.body.metadata.input.media, [
    { type: 'reference_image', url: 'data:image/jpeg;base64,SCENE' },
    { type: 'reference_image', url: 'data:image/jpeg;base64,CHAR1' },
    { type: 'reference_image', url: 'data:image/jpeg;base64,CHAR2' },
    { type: 'reference_image', url: 'data:image/jpeg;base64,EXTRA' },
    { type: 'reference_video', url: 'https://cdn.example.com/ref.mp4' },
    { type: 'reference_audio', url: 'https://cdn.example.com/voice.wav' },
  ])
  assert.deepEqual(req.body.metadata.parameters, {
    resolution: '1080P',
    ratio: '9:16',
    duration: 8,
    audio: true,
    prompt_extend: true,
    watermark: false,
  })

  // Supports up to 10 reference images for Wan 3.0
  const tenImages = Array.from({ length: 10 }, (_, i) => `https://cdn.example.com/img${i + 1}.jpg`)
  const req10 = adapter.buildGenerateRequest(cfg, {
    id: 11,
    model: 'wan3.0-video',
    prompt: '群像镜头',
    referenceImageUrls: JSON.stringify(tenImages),
  })
  assert.equal(req10.body.metadata.input.media.length, 10)
  assert.ok(req10.body.metadata.input.media.every((m: any) => m.type === 'reference_image'))
})

test('Wan 3.0 under openai provider requires public/relay audio instead of inline data URL', async () => {
  const prevPublic = process.env.PUBLIC_BASE_URL
  delete process.env.PUBLIC_BASE_URL
  try {
    await assert.rejects(
      () => prepareReferenceAudio(['static/uploads/nonexistent.wav'], 'openai', 'wan3.0-video'),
      /需要公网音色地址/,
    )
    // Seedance under openai still allows inline audio (fails on missing file, not public URL requirement)
    await assert.rejects(
      () => prepareReferenceAudio(['static/uploads/nonexistent.wav'], 'openai', 'seedance-2-5-260628'),
      /角色音色文件不存在/,
    )
  } finally {
    if (prevPublic !== undefined) process.env.PUBLIC_BASE_URL = prevPublic
  }
})

test('inferDiscoveredModelType and evaluateOpenAIModelProbe classify models and detect unavailable channels', () => {
  assert.equal(inferDiscoveredModelType('happywan-prime', { tags: '视频生成' }), 'video')
  assert.equal(inferDiscoveredModelType('happywan-prime'), 'video')
  assert.equal(inferDiscoveredModelType('seedance-2-5-260628', { billing_usage_schema: { resolution: {}, video_input: {} } }), 'video')
  assert.equal(inferDiscoveredModelType('seedream-5-0-pro-260628', { billing_usage_schema: { images_above_1_5k: {} } }), 'image')
  assert.equal(inferDiscoveredModelType('qwen-image-3.0', { supported_endpoint_types: ['image-generation', 'openai'] }), 'image')
  assert.equal(inferDiscoveredModelType('doubao-seed-audio-1-5-261128', { tags: '音频' }), 'audio')
  assert.equal(inferDiscoveredModelType('doubao-seed-audio-1-5-261128'), 'audio')
  assert.equal(inferDiscoveredModelType('dramadub', { description: '视频配音译制接口', tags: 'TTS/语音合成、视频、配音、译制、音视频' }), 'audio')
  assert.equal(inferDiscoveredModelType('dramadub'), 'audio')
  assert.equal(inferDiscoveredModelType('deepseek-v4-pro'), 'text')
  assert.equal(isOfficialProvider('audio', 'openai'), true)
  assert.equal(isOfficialProvider('audio', 'volcengine'), true)

  const ok400 = evaluateOpenAIModelProbe(400, '{"error":{"message":"prompt is required"}}', false)
  assert.equal(ok400.available, true)

  const okSeedAudioPlugin500 = evaluateOpenAIModelProbe(
    500,
    '{"error":{"message":"plugin doubao-seed-audio@1.0.0 hook convertRequest failed: Error: input is required","code":"convert_request_failed"}}',
    false,
  )
  assert.equal(okSeedAudioPlugin500.available, true)

  const noChannel503 = evaluateOpenAIModelProbe(
    503,
    '{"error":{"code":"model_not_found","message":"No available channel for model happywan-prime under group default"}}',
    false,
  )
  assert.equal(noChannel503.available, false)
  assert.equal(noChannel503.code, 'ChannelUnavailable')

  const arrears400 = evaluateOpenAIModelProbe(
    400,
    '{"error":{"code":"Arrearage","message":"Access denied, overdue-payment"}}',
    false,
  )
  assert.equal(arrears400.available, false)
  assert.equal(arrears400.code, 'UpstreamUnavailable')
})

test('OpenAIVideoAdapter supports self-hosted minimaxh3 (t2v / fl2v / ref2v, <Picture N>, 576p/720p, usage & metadata outputs)', async () => {
  const adapter = new OpenAIVideoAdapter()
  const cfg = tokensatuCfg('minimaxh3')

  // Capability resolution maps minimaxh3 to minimax-h3 family (4-15s, max 9 refs, minimax-h3 prompt skill)
  const cap = resolveVideoModelCapabilityBySpec('openai', 'minimaxh3')
  assert.equal(cap.family, 'minimax-h3')
  assert.equal(cap.promptSkillId, 'library/minimax-h3-video-prompt')
  assert.equal(cap.maxDurationSec, 15)
  assert.equal(cap.maxReferenceImages, 9)

  // Discovery classifies minimaxh3 as video even without relay metadata or when tags include "原生配音"
  assert.equal(inferDiscoveredModelType('minimaxh3'), 'video')
  assert.equal(inferDiscoveredModelType('minimaxh3', { tags: '视频生成、文生视频、图生视频、原生配音' }), 'video')

  // ref2v with @图片N / 参考视频1 / 音色参考音频1 conversion -> <Picture N> / <Video 1> / <Audio 1>
  const reqRef = adapter.buildGenerateRequest(cfg, {
    id: 21,
    model: 'minimaxh3',
    prompt: '在@图片1（咖啡馆）中，@图片2（女主）参照参考视频1走位，女主（音色参考音频1）低声开口。',
    referenceImageUrls: JSON.stringify(['data:image/png;base64,SCENE', 'data:image/png;base64,CHAR']),
    referenceVideoUrls: JSON.stringify(['https://cdn.example.com/guide.mp4']),
    referenceAudioUrls: JSON.stringify(['data:audio/wav;base64,VOICE1']),
    duration: 20, // clamps to 15
    resolution: '480p', // maps to native 576p
    aspectRatio: '9:16',
    generateAudio: 1,
    seed: 42,
  })
  assert.equal(reqRef.url, 'https://tokensatu.cn/v1/videos')
  assert.equal(reqRef.body.model, 'minimaxh3')
  assert.equal(reqRef.body.mode, 'ref2v')
  assert.equal(reqRef.body.seconds, 15)
  assert.equal(reqRef.body.duration, 15)
  assert.equal(reqRef.body.resolution, '576p')
  assert.equal(reqRef.body.upscale_720p, false)
  assert.equal(reqRef.body.aspect_ratio, '9:16')
  assert.equal(reqRef.body.audio_mode, 'native')
  assert.equal(reqRef.body.generate_audio, true)
  assert.equal(reqRef.body.seed, 42)
  assert.equal(reqRef.body.prompt, '在<Picture 1>（咖啡馆）中，<Picture 2>（女主）参照<Video 1>走位，女主（<Audio 1>）低声开口。')
  assert.deepEqual(reqRef.body.reference_images, ['data:image/png;base64,SCENE', 'data:image/png;base64,CHAR'])
  assert.equal(reqRef.body.reference_video_url, 'https://cdn.example.com/guide.mp4')
  assert.deepEqual(reqRef.body.ref_audio_urls, ['data:audio/wav;base64,VOICE1'])
  assert.equal(reqRef.body.images, undefined)
  assert.equal(reqRef.body.metadata.mode, 'ref2v')
  assert.deepEqual(reqRef.body.metadata.reference_images, ['data:image/png;base64,SCENE', 'data:image/png;base64,CHAR'])
  assert.equal(reqRef.body.metadata.resolution, '576p')

  // fl2v (first/last frame lock) routed through ref2v INT8 pipeline with 720p default & silent audio
  const reqFl2v = adapter.buildGenerateRequest(cfg, {
    id: 22,
    model: 'minimaxh3',
    prompt: 'She slowly lifts her gaze.',
    firstFrameUrl: 'data:image/png;base64,FIRST',
    lastFrameUrl: 'data:image/png;base64,LAST',
    duration: 5,
    resolution: '720p',
    aspectRatio: '16:9',
    generateAudio: 0,
  })
  assert.equal(reqFl2v.body.mode, 'ref2v')
  assert.equal(reqFl2v.body.resolution, '720p')
  assert.equal(reqFl2v.body.upscale_720p, true)
  assert.equal(reqFl2v.body.audio_mode, 'silent')
  assert.equal(reqFl2v.body.first_frame_url, 'data:image/png;base64,FIRST')
  assert.equal(reqFl2v.body.last_frame_url, 'data:image/png;base64,LAST')

  // prompt-only t2v also routes through ref2v INT8 pipeline
  const reqT2v = adapter.buildGenerateRequest(cfg, {
    id: 23,
    model: 'minimaxh3',
    prompt: 'Static medium close-up in sunlit cafe.',
    duration: 6,
    resolution: '1080p',
    aspectRatio: '9:16',
  })
  assert.equal(reqT2v.body.mode, 'ref2v')
  assert.equal(reqT2v.body.resolution, '720p')
  assert.equal(reqT2v.body.audio_mode, 'native')

  // Poll response parses string seconds ("5.167") and metadata.outputs.video_mp4_url
  const completedFromMeta = adapter.parsePollResponse({
    id: 'vid_20261229_abc',
    status: 'completed',
    seconds: '5.167',
    metadata: {
      duration_sec: 5.167,
      outputs: { video_mp4_url: 'http://183.134.96.173:8090/files/vid_20261229_abc/minimaxh3_720p_native.mp4?token=xyz' },
    },
  }, cfg, 'vid_20261229_abc')
  assert.equal(completedFromMeta.status, 'completed')
  assert.equal(completedFromMeta.duration, 5.167)
  assert.equal(completedFromMeta.videoUrl, 'http://183.134.96.173:8090/files/vid_20261229_abc/minimaxh3_720p_native.mp4?token=xyz')

  // Pricing calculates both 576p and 720p tiers on TokenSatu
  const cost576 = await calculateFiremuxVideoCost({
    baseUrl: 'https://tokensatu.cn',
    model: 'minimaxh3',
    duration: 5,
    resolution: '480p',
  })
  const cost720 = await calculateFiremuxVideoCost({
    baseUrl: 'https://tokensatu.cn',
    model: 'minimaxh3',
    duration: 5,
    resolution: '720p',
  })
  assert.ok(cost576 && cost576.billing_mode === 'second' && cost576.usage?.resolution === '576p')
  assert.ok(cost720 && cost720.billing_mode === 'second' && cost720.usage?.resolution === '720p')
  assert.ok(cost720.cost_cny > cost576.cost_cny, `expected 720p cost (${cost720.cost_cny}) > 576p cost (${cost576.cost_cny})`)

  // Inline audio data URI is allowed for self-hosted minimaxh3 under openai provider
  const prevPublic = process.env.PUBLIC_BASE_URL
  delete process.env.PUBLIC_BASE_URL
  try {
    await assert.rejects(
      () => prepareReferenceAudio(['static/uploads/nonexistent.wav'], 'openai', 'minimaxh3'),
      /角色音色文件不存在/,
    )
  } finally {
    if (prevPublic !== undefined) process.env.PUBLIC_BASE_URL = prevPublic
  }
})
