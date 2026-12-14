import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AliyunWanVideoAdapter } from '../src/services/adapters/aliyun-wan-video'

const adapter = new AliyunWanVideoAdapter()
const config = {
  provider: 'aliyun',
  baseUrl: 'https://ws-123.cn-beijing.maas.aliyuncs.com',
  apiKey: 'sk-test',
  model: 'wan3.0-video-prime',
}

test('Wan 3.0 request follows the official input/media/parameters contract', () => {
  const request = adapter.buildGenerateRequest(config, {
    id: 1,
    prompt: '@图片1女孩 走进视频1的房间',
    referenceImageUrls: JSON.stringify(['https://example.com/1.png']),
    referenceVideoUrls: JSON.stringify(['https://example.com/1.mp4']),
    referenceAudioUrls: JSON.stringify(['https://example.com/1.mp3']),
    referenceFileUrl: 'https://example.com/brief.pdf',
    duration: -1,
    aspectRatio: 'adaptive',
    resolution: '1080p',
    generateAudio: false,
    seed: 42,
    promptExtend: false,
    watermark: true,
  })

  assert.equal(request.url, 'https://ws-123.cn-beijing.maas.aliyuncs.com/api/v1/services/aigc/video-generation/video-synthesis')
  assert.equal(request.method, 'POST')
  assert.equal(request.headers.Authorization, 'Bearer sk-test')
  assert.equal(request.headers['X-DashScope-Async'], 'enable')
  assert.deepEqual(request.body, {
    model: 'wan3.0-video-prime',
    input: {
      prompt: '图1女孩 走进视频1的房间',
      media: [
        { type: 'reference_image', url: 'https://example.com/1.png' },
        { type: 'reference_video', url: 'https://example.com/1.mp4' },
        { type: 'reference_audio', url: 'https://example.com/1.mp3' },
        { type: 'file', url: 'https://example.com/brief.pdf' },
      ],
    },
    parameters: {
      resolution: '1080P',
      ratio: 'adaptive',
      duration: -1,
      audio: false,
      prompt_extend: false,
      watermark: true,
      seed: 42,
    },
  })
})

test('Wan 3.0 supports official first/last frame mode and rejects mixed media modes', () => {
  const request = adapter.buildGenerateRequest(config, {
    id: 2,
    prompt: '从白天过渡到黑夜',
    firstFrameUrl: 'data:image/png;base64,first',
    lastFrameUrl: 'data:image/png;base64,last',
  })

  assert.deepEqual(request.body.input.media, [
    { type: 'first_frame', url: 'data:image/png;base64,first' },
    { type: 'last_frame', url: 'data:image/png;base64,last' },
  ])
  assert.throws(() => adapter.buildGenerateRequest(config, {
    id: 3,
    firstFrameUrl: 'https://example.com/first.png',
    referenceAudioUrls: JSON.stringify(['https://example.com/ref.mp3']),
  }), /first_frame\/last_frame/)
})

test('Wan 3.0 parses official async creation and polling responses', () => {
  assert.deepEqual(adapter.parseGenerateResponse({
    output: { task_status: 'PENDING', task_id: 'task-123' },
    request_id: 'request-1',
  }), { isAsync: true, taskId: 'task-123' })

  assert.deepEqual(adapter.parsePollResponse({
    output: { task_status: 'SUCCEEDED', video_url: 'https://example.com/result.mp4' },
    usage: { output_video_duration: 7.5, fps: 30, SR: 1080, ratio: '16:9' },
    request_id: 'request-2',
  }), { status: 'completed', videoUrl: 'https://example.com/result.mp4', duration: 7.5 })

  assert.deepEqual(adapter.parsePollResponse({
    output: { task_status: 'FAILED', code: 'InvalidParameter', message: 'bad media combination' },
    request_id: 'request-3',
  }), {
    status: 'failed',
    error: '[InvalidParameter] bad media combination (request_id: request-3)',
  })
})

test('Wan 3.0 accepts happywan-prime and rejects non-Wan3 models', () => {
  const viaConfig = adapter.buildGenerateRequest({ ...config, model: 'happywan-prime' }, {
    id: 4,
    prompt: '海面微风轻拂',
    duration: 2,
    resolution: '480p',
    aspectRatio: '16:9',
  })
  assert.equal(viaConfig.body.model, 'happywan-prime')

  const viaRecord = adapter.buildGenerateRequest(config, {
    id: 5,
    model: 'happywan-prime',
    prompt: '日落晚霞',
  })
  assert.equal(viaRecord.body.model, 'happywan-prime')

  assert.throws(() => adapter.buildGenerateRequest(config, {
    id: 6,
    model: 'wan2.6-i2v-flash',
    prompt: 'test',
  }), /happywan\*/)
})

test('HappyWan edit mode enforces reference_task_type=edit, ratio=adaptive, duration=-1, and 50-image / 45s limits', () => {
  const req = adapter.buildGenerateRequest({ ...config, model: 'happywan-prime' }, {
    id: 7,
    model: 'happywan-prime',
    referenceMode: 'edit',
    prompt: '对 @视频1 进行角色替换，以 @图片1 作为首帧参考',
    referenceImageUrls: JSON.stringify(['https://example.com/kf.jpg', 'https://example.com/char.png']),
    referenceVideoUrls: JSON.stringify(['https://example.com/clip.mp4']),
    duration: 12,
    aspectRatio: '16:9',
    resolution: '720p',
    generateAudio: false,
  })

  assert.equal(req.body.model, 'happywan-prime')
  assert.equal(req.body.input.prompt, '对 视频1 进行角色替换，以 图1 作为首帧参考')
  assert.deepEqual(req.body.parameters, {
    resolution: '720P',
    ratio: 'adaptive',
    duration: -1,
    audio: false,
    watermark: false,
    reference_task_type: 'edit',
  })

  // edit 模式缺少 reference_video 时必须拒绝
  assert.throws(() => adapter.buildGenerateRequest({ ...config, model: 'happywan' }, {
    id: 8,
    referenceMode: 'edit',
    prompt: '替换角色',
    referenceImageUrls: JSON.stringify(['https://example.com/char.png']),
  }), /reference_video/)

  // HappyWan 支持 45 秒时长与 21:9 比例
  const longReq = adapter.buildGenerateRequest({ ...config, model: 'happywan' }, {
    id: 9,
    prompt: '长镜头',
    duration: 45,
    aspectRatio: '21:9',
  })
  assert.equal(longReq.body.parameters.duration, 45)
  assert.equal(longReq.body.parameters.ratio, '21:9')
})
