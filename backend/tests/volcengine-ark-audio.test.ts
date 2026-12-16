import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

// 使用隔离的临时数据目录与 SQLite，避免读取宿主机云中转配置影响本地视频/音频解析测试
const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'huobao-volc-audio-test-'))
process.env.SQLITE_PATH = path.join(tmpRoot, 'test.sqlite3')
process.env.HUOBAO_DATA_DIR = tmpRoot
process.env.STORAGE_PATH = path.join(tmpRoot, 'static')
process.env.MYSQL_AUTO_IMPORT = 'false'
delete process.env.PUBLIC_BASE_URL

const {
  buildVolcengineArkAudioContent,
  extractAudioUrlFromPayload,
  extractStemsFromArkPayload,
  resolveArkMediaInputUrl,
  runVolcengineArkAudioTask,
  VolcengineModelNotOpenError,
} = await import('../src/services/volcengine-ark-audio.js')

const { db } = await import('../src/db/index.js')

const fakeAudioPayload = Buffer.alloc(2048, 0x55)
const capturedRequests: Array<{ method: string; url: string; body: any }> = []
let nextResponseMode: 'sync_ok' | 'separation_ok' | 'dubbing_ok' | 'model_not_open' = 'sync_ok'

const server = http.createServer(async (req, res) => {
  const url = req.url || ''
  if (req.method === 'GET' && url.startsWith('/download/')) {
    const isWav = url.endsWith('.wav')
    res.writeHead(200, { 'Content-Type': isWav ? 'audio/wav' : 'audio/mpeg' })
    res.end(fakeAudioPayload)
    return
  }

  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(Buffer.from(chunk))
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
  capturedRequests.push({ method: req.method || '', url, body })

  const origin = `http://127.0.0.1:${(server.address() as any).port}`

  if (nextResponseMode === 'model_not_open') {
    res.writeHead(404, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({
      error: {
        code: 'ModelNotOpen',
        message: 'Your account has not activated the model doubao-seed-audio-1-5-261128.',
      },
    }))
    return
  }

  if (nextResponseMode === 'separation_ok') {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({
      id: 'cg-sep-001',
      model: 'doubao-seed-audio-1-5-261128',
      content: {
        audios: [
          { url: `${origin}/download/bgm.wav`, description: '背景音乐', type: 'bgm' },
          { url: `${origin}/download/speaker.wav`, description: '人声', type: 'speaker' },
          { url: `${origin}/download/sfx.wav`, description: '所有音效', type: 'sfx' },
        ],
      },
      output_format: 'wav',
      usage: { duration_ms: 90120, final_duration_ms: 90120 },
    }))
    return
  }

  if (nextResponseMode === 'dubbing_ok') {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({
      id: 'cg-dub-001',
      model: 'doubao-seed-audio-1-5-261128',
      content: {
        video_url: `${origin}/download/dubbed.mp4`,
        audios: [{ url: `${origin}/download/dubbed.wav` }],
        subtitles: [{ format: 'srt', url: `${origin}/download/sub.srt` }],
        subtitles_source: [{ format: 'srt', url: `${origin}/download/src.srt` }],
      },
      dubbing_config: { target_language: 'fr' },
      output_format: 'wav',
      usage: { duration_ms: 18080, final_duration_ms: 18080 },
    }))
    return
  }

  res.writeHead(200, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({
    id: 'cg-sync-001',
    model: 'doubao-seed-audio-1-5-261128',
    content: {
      video_url: `${origin}/download/preview.mp4`,
      audios: [{ url: `${origin}/download/generated.mp3` }],
      subtitles: [
        { format: 'srt', url: `${origin}/download/generated.srt` },
        { format: 'jsonl', url: `${origin}/download/generated.jsonl` },
      ],
    },
    output_format: 'mp3',
    audio_config: { sample_rate: 44100, speech_rate: 0, loudness_rate: 0, pitch_rate: 0 },
    usage: { duration_ms: 18000, final_duration_ms: 18000 },
  }))
})

await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
const mockBaseUrl = `http://127.0.0.1:${(server.address() as any).port}`
const mockConfig = {
  provider: 'volcengine',
  baseUrl: mockBaseUrl,
  apiKey: 'ark-mock-key',
  model: 'doubao-seed-audio-1-5-261128',
}

test('runVolcengineArkAudioTask posts synchronously to /api/v3/contents/generations without duration and parses content.audios', async () => {
  nextResponseMode = 'sync_ok'
  const res = await runVolcengineArkAudioTask(mockConfig, {
    prompt: '[0.0s:5.0s] 清亮自然的女声说道：“你好，世界。”',
    referenceVideoUrls: ['https://example.com/clay.mp4'],
    referenceAudioUrls: ['speaker://zh_female_tianmeitaozi_uranus_bigtts', 'file://file-v-12345'],
    durationSec: 5,
    outputFormat: 'mp3',
    audioConfig: { sample_rate: 44100, speech_rate: 10, loudness_rate: 0, pitch_rate: -2 },
    include: ['video_url', 'subtitles.srt', 'subtitles.jsonl'],
    watermark: false,
  })

  const req = capturedRequests.at(-1)!
  assert.equal(req.method, 'POST')
  assert.equal(req.url, '/api/v3/contents/generations')
  assert.equal('duration' in req.body, false, 'Request body must NOT contain unsupported duration field')
  assert.equal(req.body.model, 'doubao-seed-audio-1-5-261128')
  assert.equal(req.body.output_format, 'mp3')
  // 官方文档要求：include 含 video_url 输出成品视频时，严禁传入 speech_rate（避免仅音频变速导致音画不同步）
  assert.deepEqual(req.body.audio_config, { sample_rate: 44100, loudness_rate: 0, pitch_rate: -2 })
  assert.deepEqual(req.body.include, ['video_url', 'subtitles.srt', 'subtitles.jsonl'])
  assert.equal(req.body.watermark, false)
  assert.equal(req.body.content[1].role, 'reference_video')
  assert.equal(req.body.content[2].audio_url.url, 'speaker://zh_female_tianmeitaozi_uranus_bigtts')
  assert.equal(req.body.content[3].audio_url.url, 'file://file-v-12345')

  assert.equal(res.upstreamTaskId, 'cg-sync-001')
  assert.equal(res.ext, 'mp3')
  assert.equal(res.buffer.length, fakeAudioPayload.length)
  assert.equal(res.videoUrl, `${mockBaseUrl}/download/preview.mp4`)
  assert.equal(res.subtitles?.length, 2)
  assert.deepEqual(res.usage, { duration_ms: 18000, final_duration_ms: 18000 })
})

test('extractStemsFromArkPayload and extractAudioUrlFromPayload support official content.audios types and never fall back to video_url', () => {
  const sepPayload = {
    content: {
      video_url: 'https://example.com/only-video.mp4',
      audios: [
        { url: 'https://example.com/bgm.wav', description: '背景音乐', type: 'bgm' },
        { url: 'https://example.com/speaker.wav', description: '人声', type: 'speaker' },
        { url: 'https://example.com/sfx.wav', description: '所有音效', type: 'sfx' },
      ],
    },
  }
  const stems = extractStemsFromArkPayload(sepPayload)
  assert.equal(stems.length, 3)
  assert.equal(stems[1].description, '人声')
  assert.equal(extractAudioUrlFromPayload(sepPayload, 'dialogue'), 'https://example.com/speaker.wav')
  assert.equal(extractAudioUrlFromPayload(sepPayload, 'music'), 'https://example.com/bgm.wav')
  assert.equal(extractAudioUrlFromPayload(sepPayload, 'sfx'), 'https://example.com/sfx.wav')

  // video_url alone must never be returned as an audio URL
  assert.equal(extractAudioUrlFromPayload({ content: { video_url: 'https://example.com/only-video.mp4' } }), null)
})

test('audio separation mode uses role=separate_audio and strips unsupported rate fields from audio_config', async () => {
  nextResponseMode = 'separation_ok'
  const res = await runVolcengineArkAudioTask(mockConfig, {
    prompt: '请将这段音频分成三轨：人声、背景音乐、音效。',
    separateAudioUrl: 'https://example.com/mix.wav',
    preferStem: 'dialogue',
    outputFormat: 'wav',
    audioConfig: { sample_rate: 44100, speech_rate: 20, loudness_rate: 10, pitch_rate: 3 },
    include: ['subtitles.srt'],
  })

  const req = capturedRequests.at(-1)!
  assert.equal(req.url, '/api/v3/contents/generations')
  assert.equal(req.body.content.length, 2)
  assert.equal(req.body.content[1].role, 'separate_audio')
  assert.deepEqual(req.body.audio_config, { sample_rate: 44100 })
  assert.equal('include' in req.body, false)
  assert.equal(res.ext, 'wav')
  assert.equal(res.stems?.length, 3)
})

test('video dubbing mode uses role=dubbing_video without text and passes dubbing_config', async () => {
  nextResponseMode = 'dubbing_ok'
  const res = await runVolcengineArkAudioTask(mockConfig, {
    dubbingVideoUrl: 'tos://my-bucket/videos/input.mp4',
    dubbingConfig: { target_language: 'fr', dialogue_enhancement: 'medium' },
    outputFormat: 'wav',
    audioConfig: { sample_rate: 44100, speech_rate: 15 },
    include: ['video_url', 'subtitles.srt', 'subtitles_source.srt'],
  })

  const req = capturedRequests.at(-1)!
  assert.equal(req.body.content.length, 1)
  assert.equal(req.body.content[0].type, 'video_url')
  assert.equal(req.body.content[0].role, 'dubbing_video')
  assert.equal(req.body.content[0].video_url.url, 'tos://my-bucket/videos/input.mp4')
  assert.deepEqual(req.body.audio_config, { sample_rate: 44100 })
  assert.deepEqual(req.body.dubbing_config, { target_language: 'fr', dialogue_enhancement: 'medium' })
  assert.equal(res.videoUrl, `${mockBaseUrl}/download/dubbed.mp4`)
  assert.equal(res.sourceSubtitles?.length, 1)
})

test('buildVolcengineArkAudioContent enforces mutual exclusion rules across modes', () => {
  assert.throws(
    () => buildVolcengineArkAudioContent({
      prompt: 'test',
      resolvedImageUrls: ['https://example.com/a.png'],
      resolvedAudioUrls: ['https://example.com/a.wav'],
    }),
    /参考图片.*同时传入/,
  )

  assert.throws(
    () => buildVolcengineArkAudioContent({
      prompt: '不应该传文本',
      resolvedDubbingVideoUrl: 'https://example.com/a.mp4',
    }),
    /视频翻配/,
  )

  const imgOnly = buildVolcengineArkAudioContent({
    prompt: '根据画面配环境音',
    resolvedImageUrls: ['https://example.com/scene.png'],
  })
  assert.equal(imgOnly.length, 2)
  assert.equal(imgOnly[1].type, 'image_url')
  assert.equal(imgOnly[1].role, 'reference_image')
})

test('resolveArkMediaInputUrl passes speaker/file/tos URIs, rejects local video base64 without relay, and inlines local wav audio', async () => {
  assert.equal(await resolveArkMediaInputUrl('speaker://zh_female_tianmeitaozi_uranus_bigtts', 'audio'), 'speaker://zh_female_tianmeitaozi_uranus_bigtts')
  assert.equal(await resolveArkMediaInputUrl('file://file-v-2026', 'audio'), 'file://file-v-2026')
  assert.equal(await resolveArkMediaInputUrl('tos://bucket/path/clip.mp4', 'video'), 'tos://bucket/path/clip.mp4')

  await assert.rejects(
    resolveArkMediaInputUrl('speaker://zh_female_tianmeitaozi_uranus_bigtts', 'audio', { audioRole: 'separate_audio' }),
    /音频分轨.*音色 ID/,
  )
  await assert.rejects(
    resolveArkMediaInputUrl('data:video/mp4;base64,AAAA', 'video'),
    /不支持 Base64/,
  )

  const localVideo = path.join(tmpRoot, 'static/videos/clay.mp4')
  const localAudio = path.join(tmpRoot, 'static/uploads/voice.wav')
  await fsp.mkdir(path.dirname(localVideo), { recursive: true })
  await fsp.mkdir(path.dirname(localAudio), { recursive: true })
  await fsp.writeFile(localVideo, Buffer.from('fake-mp4'))
  await fsp.writeFile(localAudio, Buffer.from('RIFFxxxxWAVE'))

  await assert.rejects(
    resolveArkMediaInputUrl('static/videos/clay.mp4', 'video'),
    /不支持 Base64 内联/,
  )

  const inlineAudio = await resolveArkMediaInputUrl('static/uploads/voice.wav', 'audio')
  assert.match(inlineAudio, /^data:audio\/wav;base64,/)
})

test('openai relay provider posts /v1/audio/speech with metadata pass-through and parses official Ark JSON', async () => {
  capturedRequests.length = 0
  nextResponseMode = 'sync_ok'

  const relayCfg = {
    provider: 'openai',
    baseUrl: `  ${mockBaseUrl}/ `,
    apiKey: 'sk-relay-test',
    model: 'doubao-seed-audio-1-5-261128',
  }
  const result = await runVolcengineArkAudioTask(relayCfg, {
    prompt: '林建国（@音频1）温和地说：“走吧小舟，回家吃饭。”',
    referenceAudioUrls: ['data:audio/mp3;base64,SUQzBAAAAAA='],
    audioConfig: { sample_rate: 48000, speech_rate: 30 },
    include: ['subtitles.jsonl', 'subtitles.srt'],
    outputFormat: 'wav',
  })

  assert.equal(capturedRequests.length, 1)
  assert.equal(capturedRequests[0].url, '/v1/audio/speech')
  const body = capturedRequests[0].body
  assert.equal(body.model, 'doubao-seed-audio-1-5-261128')
  assert.equal(body.input, '林建国温和地说：“走吧小舟，回家吃饭。”')
  assert.equal(body.response_format, 'wav')
  assert.equal(body.speed, 1.3)
  assert.ok(body.metadata, 'expected metadata object for relay pass-through')
  assert.equal(body.metadata.output_format, 'wav')
  assert.deepEqual(body.metadata.audio_config, { sample_rate: 48000, speech_rate: 30 })
  assert.deepEqual(body.metadata.include, ['subtitles.jsonl', 'subtitles.srt'])
  assert.equal(body.metadata.content.length, 2)
  assert.equal(body.metadata.content[0].text, '林建国（@音频1）温和地说：“走吧小舟，回家吃饭。”')
  assert.equal(body.metadata.content[1].role, 'reference_audio')

  assert.equal(result.viaRelaySpeechEndpoint, undefined)
  assert.equal(result.subtitles?.length, 2)
  assert.ok(result.buffer.length > 1024)
})

test('404 ModelNotOpen throws VolcengineModelNotOpenError', async () => {
  nextResponseMode = 'model_not_open'
  await assert.rejects(
    runVolcengineArkAudioTask(mockConfig, { prompt: '测试未开通模型', outputFormat: 'mp3' }),
    (err: any) => err instanceof VolcengineModelNotOpenError && err.code === 'ModelNotOpen',
  )
})

test.after(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()))
  db.$client.close()
  await fsp.rm(tmpRoot, { recursive: true, force: true })
})
