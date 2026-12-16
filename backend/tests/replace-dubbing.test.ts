import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'huobao-replace-dub-test-'))
process.env.SQLITE_PATH = path.join(tmpRoot, 'test.sqlite3')
process.env.HUOBAO_DATA_DIR = tmpRoot
process.env.STORAGE_PATH = path.join(tmpRoot, 'static')
process.env.TUOTU_SUBTITLE_ERASER_DIR = path.join(tmpRoot, 'subtitle-eraser')
process.env.MYSQL_AUTO_IMPORT = 'false'

// 先起一个本地 Mock 火山方舟 + 静态资源下载服务器
let mockOrigin = ''
let mockAudioBuffer = Buffer.alloc(0)
const capturedArkRequests: Array<{ method: string; url: string; body: any }> = []

const mockTargetSrt = [
  '1',
  '00:00:00,100 --> 00:00:01,000',
  'Lin Yuan, you came back!',
  '',
  '2',
  '00:00:01,050 --> 00:00:01,950',
  'This time I will take everything back.',
  '',
].join('\n')

const mockSourceSrt = [
  '1',
  '00:00:00,120 --> 00:00:00,980',
  '林渊，你回来了！',
  '',
  '2',
  '00:00:01,060 --> 00:00:01,940',
  '这一次，我要拿回属于我的一切。',
  '',
].join('\n')

let failFirstRelayWith504 = false
let relayCallCount = 0

const server = http.createServer(async (req, res) => {
  const url = req.url || ''
  if (req.method === 'GET' && url === '/download/dub.mp3') {
    res.writeHead(200, { 'Content-Type': 'audio/mpeg' })
    res.end(mockAudioBuffer)
    return
  }
  if (req.method === 'GET' && url === '/download/sub.srt') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end(mockTargetSrt)
    return
  }
  if (req.method === 'GET' && url === '/download/src.srt') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end(mockSourceSrt)
    return
  }

  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(Buffer.from(chunk))
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
  capturedArkRequests.push({ method: req.method || '', url, body })

  if (failFirstRelayWith504 && url === '/v1/audio/speech') {
    relayCallCount += 1
    if (relayCallCount === 1) {
      res.writeHead(504, { 'Content-Type': 'text/html' })
      res.end('<html><head><title>504 Gateway Time-out</title></head><body><h1>504 Gateway Time-out</h1><hr><center>nginx</center></body></html>')
      return
    }
  }

  res.writeHead(200, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({
    id: 'cg-dub-auto-001',
    model: 'doubao-seed-audio-1-5-261128',
    content: {
      audios: [{ url: `${mockOrigin}/download/dub.mp3` }],
      subtitles: [{ format: 'srt', url: `${mockOrigin}/download/sub.srt` }],
      subtitles_source: [{ format: 'srt', url: `${mockOrigin}/download/src.srt` }],
    },
    dubbing_config: { target_language: body?.dubbing_config?.target_language || 'en' },
    output_format: 'mp3',
    usage: { duration_ms: 2000, final_duration_ms: 2000 },
  }))
})

await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
mockOrigin = `http://127.0.0.1:${(server.address() as any).port}`
process.env.PUBLIC_BASE_URL = mockOrigin

const { db, schema } = await import('../src/db/index.js')
const { parseSrt, formatAss } = await import('../src/services/subtitle.js')
const { alignSourceAndTargetSubtitles, listAvailableSeedAudioConfigs, resolveSeedAudioDubbingConfig } = await import('../src/services/replace/dubbing.js')
const { detectEpisodeHardSubtitles, pickSubtitleSampleTimestamps } = await import('../src/services/replace/subtitle-erase.js')
const { detectSubtitleStrokeMask } = await import('../src/services/replace/stroke-inpaint.js')
const { analyzeVocalSpeechBurstsFromPcm, buildCueTimelineEnableExpr, muxDubAudioAndBurnSubtitles, probeSourceVideo, runFfmpegArgs } = await import('../src/services/replace/ffmpeg-ops.js')
const { default: replaceRoutes } = await import('../src/routes/replace.js')
const { eq } = await import('drizzle-orm')

// 用内置 ffmpeg-static 生成 2 秒带 440Hz 音轨的测试原片与一段真实 mp3 译制音轨
const sampleDir = path.join(tmpRoot, 'static', 'samples')
await fsp.mkdir(sampleDir, { recursive: true })
const sampleVideoAbs = path.join(sampleDir, 'source_ep1.mp4')
const sampleDubAudioAbs = path.join(sampleDir, 'mock_dub.mp3')

await runFfmpegArgs([
  '-y', '-hide_banner',
  '-f', 'lavfi', '-i', 'color=c=0x1e293b:s=640x360:d=2:r=24',
  '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
  '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
  '-c:a', 'aac', '-b:a', '128k',
  '-shortest',
  sampleVideoAbs,
])

await runFfmpegArgs([
  '-y', '-hide_banner',
  '-f', 'lavfi', '-i', 'sine=frequency=660:duration=2',
  '-c:a', 'libmp3lame', '-b:a', '128k',
  sampleDubAudioAbs,
])
mockAudioBuffer = await fsp.readFile(sampleDubAudioAbs)

// 插入一条 Mock 火山方舟 SeedAudio 1.5 音频配置
const nowIso = new Date().toISOString()
db.insert(schema.aiServiceConfigs).values({
  serviceType: 'audio',
  name: 'Mock Volcengine SeedAudio 1.5',
  provider: 'volcengine',
  baseUrl: mockOrigin,
  apiKey: 'ark-test-key',
  model: JSON.stringify(['doubao-seed-audio-1-5-261128']),
  priority: 100,
  isActive: true,
  isDefault: true,
  createdAt: nowIso,
  updatedAt: nowIso,
}).run()

test('parseSrt, alignSourceAndTargetSubtitles, and bilingual formatAss produce valid output', () => {
  const tgt = parseSrt(`\uFEFF${mockTargetSrt}`)
  const src = parseSrt(mockSourceSrt)
  assert.equal(tgt.length, 2)
  assert.equal(src.length, 2)
  assert.equal(tgt[0].startSec, 0.1)
  assert.equal(tgt[0].endSec, 1.0)

  const aligned = alignSourceAndTargetSubtitles(src, tgt)
  assert.equal(aligned.length, 2)
  assert.equal(aligned[0].targetText, 'Lin Yuan, you came back!')
  assert.equal(aligned[0].sourceText, '林渊，你回来了！')
  assert.equal(aligned[1].sourceText, '这一次，我要拿回属于我的一切。')

  const ass = formatAss(
    aligned.map(c => ({
      index: c.index,
      startSec: c.startSec,
      endSec: c.endSec,
      text: c.targetText,
      secondaryText: c.sourceText,
    })),
    { width: 640, height: 360, preset: 'comic_cinema', fontScale: 1.1, marginVPct: 12 },
  )
  assert.match(ass, /Style: SubSecondary,/)
  assert.match(ass, /\\N\{\\rSubSecondary\}林渊，你回来了！/)
})

test('standalone video_translate project: auto SeedAudio dubbing (no custom_subtitle) + bilingual ASS burn-in MP4 export', async () => {
  // 1. 新建独立的 video_translate 项目
  const createRes = await replaceRoutes.request('/', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: '出海测试剧 · 自动译制',
      project_type: 'video_translate',
    }),
  })
  assert.equal(createRes.status, 201)
  const createdJson = await createRes.json() as any
  const projectId = createdJson.data.id
  const episodeId = createdJson.data.active_episode_id
  assert.equal(createdJson.data.project_type, 'video_translate')

  // 2. 绑定本地测试原片（无需切镜、无需演员换脸）
  const probe = await probeSourceVideo(sampleVideoAbs)
  const relSource = path.relative(tmpRoot, sampleVideoAbs).replace(/\\/g, '/')
  await db.update(schema.replaceEpisodes)
    .set({
      sourcePath: relSource,
      durationSec: probe.durationSec,
      fps: probe.fps,
      width: probe.width,
      height: probe.height,
      aspectRatio: probe.aspectRatio,
      hasAudio: true,
      updatedAt: nowIso,
    })
    .where(eq(schema.replaceEpisodes.id, episodeId))

  // 3. 发起 SeedAudio 1.5 全自动翻配（不传字幕，仅传原片与目标语种 + 术语表）
  const dubRes = await replaceRoutes.request(`/${projectId}/dubs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      episode_id: episodeId,
      target_language: 'en',
      dialogue_enhancement: 'medium',
      glossaries: [{ source: '林渊', target: 'Lin Yuan' }],
      sync: true,
    }),
  })
  assert.equal(dubRes.status, 200)
  const dubJson = await dubRes.json() as any
  const dub = dubJson.data.dub
  assert.equal(dub.status, 'completed')
  assert.equal(dub.target_language, 'en')
  assert.equal(dub.cues.length, 2)
  assert.equal(dub.cues[0].sourceText, '林渊，你回来了！')
  assert.equal(dub.cues[0].targetText, 'Lin Yuan, you came back!')
  assert.ok(dub.dubbed_audio_path && fs.existsSync(path.join(tmpRoot, dub.dubbed_audio_path)))
  assert.ok(dub.target_srt_path && fs.existsSync(path.join(tmpRoot, dub.target_srt_path)))
  assert.ok(dub.source_srt_path && fs.existsSync(path.join(tmpRoot, dub.source_srt_path)))
  assert.ok(dub.ass_path && fs.existsSync(path.join(tmpRoot, dub.ass_path)))

  // 校验发往方舟的请求严格为全自动翻配：只有 1 条 dubbing_video，无 text，无 custom_subtitle
  const arkReq = capturedArkRequests.at(-1)!
  assert.equal(arkReq.url, '/api/v3/contents/generations')
  assert.equal(arkReq.body.content.length, 1)
  assert.equal(arkReq.body.content[0].type, 'video_url')
  assert.equal(arkReq.body.content[0].role, 'dubbing_video')
  assert.equal(arkReq.body.dubbing_config.target_language, 'en')
  assert.equal('custom_subtitle' in arkReq.body.dubbing_config, false)
  assert.deepEqual(arkReq.body.dubbing_config.glossaries, [{ source: '林渊', target: 'Lin Yuan' }])
  assert.deepEqual(arkReq.body.include, ['subtitles.srt', 'subtitles_source.srt'])

  // 4. 修改字幕样式为双语对照并微调第 1 句译文（零大模型调用）
  const patchRes = await replaceRoutes.request(`/${projectId}/dubs/${dub.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      subtitle_mode: 'bilingual',
      subtitle_preset: 'comic_cinema',
      subtitle_scale: 1.05,
      margin_v_pct: 10,
      cues: [
        { ...dub.cues[0], targetText: 'Lin Yuan, you are finally back!' },
        dub.cues[1],
      ],
    }),
  })
  assert.equal(patchRes.status, 200)
  const patched = (await patchRes.json() as any).data
  assert.equal(patched.subtitle_mode, 'bilingual')
  assert.equal(patched.cues[0].targetText, 'Lin Yuan, you are finally back!')

  // 校验外挂双语 SRT 下载接口
  const srtDlRes = await replaceRoutes.request(`/${projectId}/dubs/${dub.id}/subtitle-file?format=srt&track=bilingual`)
  assert.equal(srtDlRes.status, 200)
  const srtText = await srtDlRes.text()
  assert.match(srtText, /Lin Yuan, you are finally back!\n林渊，你回来了！/)

  // 5. 端到端执行 FFmpeg libass 双语字幕烧录 + 译制音轨混流导出 MP4
  const expRes = await replaceRoutes.request(`/${projectId}/dubs/${dub.id}/export`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sync: true }),
  })
  assert.equal(expRes.status, 200)
  const expJson = await expRes.json() as any
  const outRel = expJson.data.dubbed_video_path
  assert.ok(outRel)
  const outAbs = path.join(tmpRoot, outRel)
  assert.ok(fs.existsSync(outAbs))

  const outProbe = await probeSourceVideo(outAbs)
  assert.equal(outProbe.width, 640)
  assert.equal(outProbe.height, 360)
  assert.equal(outProbe.hasAudio, true)
  assert.ok(outProbe.durationSec >= 1.8 && outProbe.durationSec <= 2.3)

  // 6. 校验项目列表返回 project_type 与 dub_languages
  const listRes = await replaceRoutes.request('/')
  assert.equal(listRes.status, 200)
  const listJson = await listRes.json() as any
  const found = listJson.data.items.find((i: any) => i.id === projectId)
  assert.equal(found.project_type, 'video_translate')
  assert.deepEqual(found.dub_languages, ['EN'])
})

test('OpenAI-compatible gateway (Tuotu Office / tokensatu) with SeedAudio 1.5 is recognized and routes via /v1/audio/speech metadata pass-through', async () => {
  const relayRow = db.insert(schema.aiServiceConfigs).values({
    serviceType: 'audio',
    name: '拓途办公 · SeedAudio 音频生成',
    provider: 'openai',
    baseUrl: mockOrigin,
    apiKey: 'sk-tokensatu-test',
    model: JSON.stringify(['doubao-seed-audio-1-5-261128']),
    priority: 999,
    isActive: true,
    isDefault: true,
    createdAt: nowIso,
    updatedAt: nowIso,
  }).returning().get()

  const list = await listAvailableSeedAudioConfigs()
  const relayItem = list.find(c => c.id === relayRow.id)
  assert.ok(relayItem)
  assert.equal(relayItem.supports_video_dubbing, true)

  const resolved = await resolveSeedAudioDubbingConfig()
  assert.equal(resolved.id, relayRow.id)
  assert.equal(resolved.provider, 'openai')

  const createRes = await replaceRoutes.request('/', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: '拓途网关翻配测试', project_type: 'video_translate' }),
  })
  const createdJson = await createRes.json() as any
  const projectId = createdJson.data.id
  const episodeId = createdJson.data.active_episode_id
  const probe = await probeSourceVideo(sampleVideoAbs)
  const relSource = path.relative(tmpRoot, sampleVideoAbs).replace(/\\/g, '/')
  await db.update(schema.replaceEpisodes)
    .set({
      sourcePath: relSource,
      durationSec: probe.durationSec,
      fps: probe.fps,
      width: probe.width,
      height: probe.height,
      aspectRatio: probe.aspectRatio,
      hasAudio: true,
      updatedAt: nowIso,
    })
    .where(eq(schema.replaceEpisodes.id, episodeId))

  const dubRes = await replaceRoutes.request(`/${projectId}/dubs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ episode_id: episodeId, target_language: 'ja', sync: true }),
  })
  assert.equal(dubRes.status, 200)
  const relayReq = capturedArkRequests.at(-1)!
  assert.equal(relayReq.url, '/v1/audio/speech')
  assert.equal(relayReq.body.model, 'doubao-seed-audio-1-5-261128')
  assert.equal(relayReq.body.metadata.content[0].role, 'dubbing_video')
  assert.equal(relayReq.body.metadata.dubbing_config.target_language, 'ja')
  assert.equal('custom_subtitle' in relayReq.body.metadata.dubbing_config, false)

  // 验证显式选择「官方直连」audio_config_id 时，即使中转站优先级更高也直接走官方 /api/v3/contents/generations 且单次完整直传
  const directCfg = list.find(c => c.channel_type === 'direct')
  assert.ok(directCfg)
  assert.equal(directCfg.channel_label, '官方直连')
  assert.equal(relayItem.channel_type, 'relay')
  assert.equal(relayItem.channel_label, '中转站')

  const directRes = await replaceRoutes.request(`/${projectId}/dubs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      episode_id: episodeId,
      target_language: 'ko',
      audio_config_id: directCfg.id,
      sync: true,
    }),
  })
  assert.equal(directRes.status, 200)
  const directReq = capturedArkRequests.at(-1)!
  assert.equal(directReq.url, '/api/v3/contents/generations')
  assert.equal(directReq.body.content.length, 1)
  assert.equal(directReq.body.content[0].role, 'dubbing_video')
  assert.equal(directReq.body.dubbing_config.target_language, 'ko')
  assert.ok(String(directReq.body.content[0].video_url.url).endsWith('source_ep1.mp4'))
})

test('vision hard-subtitle precheck skips erase on clean video, auto-enables on hard-subtitled video, and exports both delogo and frosted_bar MP4', async () => {
  // 1. 新建项目并绑定 2s 测试原片
  const createRes = await replaceRoutes.request('/', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: '硬字幕视觉预检与擦除测试', project_type: 'video_translate' }),
  })
  const createdJson = await createRes.json() as any
  const projectId = createdJson.data.id
  const episodeId = createdJson.data.active_episode_id
  const relSource = path.relative(tmpRoot, sampleVideoAbs).replace(/\\/g, '/')
  await db.update(schema.replaceEpisodes)
    .set({
      sourcePath: relSource,
      durationSec: 2,
      fps: 24,
      width: 640,
      height: 360,
      aspectRatio: '16:9',
      hasAudio: true,
      updatedAt: nowIso,
    })
    .where(eq(schema.replaceEpisodes.id, episodeId))

  // 2. 场景 A：原片无硬字幕 → 必须自动保持 mode='off'（绝不无脑加遮罩）
  const cleanRes = await detectEpisodeHardSubtitles({
    projectId,
    episodeId,
    visionCaller: async (_prompt, imgs) => {
      assert.ok(imgs.length >= 1, 'Expected sampled frames sent to vision model')
      return {
        hasHardSubtitles: false,
        confidence: 0.96,
        bboxPct: null,
        sampleTexts: [],
        reason: '抽样帧画面干净，未检测到烧录对白硬字幕',
      }
    },
  })
  assert.equal(cleanRes.config.detectStatus, 'clean')
  assert.equal(cleanRes.config.hasHardSubtitles, false)
  assert.equal(cleanRes.config.mode, 'off')

  // 3. 场景 B：原片检测到硬字幕 → 自动定位坐标框并默认开启路线 A（smart_stroke 笔画级无痕擦除）
  const detRes = await detectEpisodeHardSubtitles({
    projectId,
    episodeId,
    cues: [
      { index: 1, startSec: 0.1, endSec: 1.0, sourceText: '林渊，你回来了！', targetText: 'Lin Yuan!' },
      { index: 2, startSec: 1.05, endSec: 1.95, sourceText: '这一次我要拿回一切', targetText: 'I will take it back.' },
    ],
    visionCaller: async () => ({
      hasHardSubtitles: true,
      confidence: 0.94,
      bboxPct: [10, 78, 80, 9],
      sampleTexts: ['林渊，你回来了！'],
      reason: '画面底部居中检测到白色黑边中文硬字幕',
    }),
  })
  assert.equal(detRes.config.detectStatus, 'detected')
  assert.equal(detRes.config.hasHardSubtitles, true)
  assert.equal(detRes.config.mode, 'smart_stroke')
  assert.equal(detRes.config.onlyDuringCues, true)
  assert.ok(detRes.config.box.yPct < 78 && detRes.config.box.hPct > 9, 'Expected bbox padded outward')
  assert.ok(detRes.recommendedMarginVPct >= 4 && detRes.recommendedMarginVPct <= 32)

  // 4. 校验时间门控表达式
  const enableExpr = buildCueTimelineEnableExpr([
    { startSec: 0.1, endSec: 0.8 },
    { startSec: 1.4, endSec: 1.9 },
  ])
  assert.ok(enableExpr && enableExpr.includes('between(t,'))

  // 5. 校验路线 A（smart_stroke）笔画级细掩码仅覆盖文字笔画（绝不整框糊死），并端到端导出 MP4
  const sw = 240
  const sh = 60
  const synthStrip = new Uint8Array(sw * sh * 3)
  // 平滑蓝灰背景
  for (let i = 0; i < sw * sh; i++) {
    synthStrip[i * 3] = 55
    synthStrip[i * 3 + 1] = 80
    synthStrip[i * 3 + 2] = 110
  }
  // 模拟居中白字黑边字幕条（宽 80px × 高 12px 内含笔画）
  for (let y = 24; y <= 36; y++) {
    for (let x = 80; x <= 160; x++) {
      const idx = (y * sw + x) * 3
      const isBorder = y === 24 || y === 36 || x === 80 || x === 160 || (x % 8 === 0)
      const val = isBorder ? 12 : 248
      synthStrip[idx] = val
      synthStrip[idx + 1] = val
      synthStrip[idx + 2] = val
    }
  }
  const strokeMask = detectSubtitleStrokeMask(synthStrip, sw, sh)
  let maskedPixels = 0
  for (let i = 0; i < strokeMask.length; i++) if (strokeMask[i] > 0) maskedPixels++
  assert.ok(maskedPixels > 100 && maskedPixels < sw * sh * 0.45, `Expected fine stroke mask ratio, got ${maskedPixels}/${sw * sh}`)

  const cues = [
    { index: 1, startSec: 0.1, endSec: 0.9, text: 'Lin Yuan, you came back!', secondaryText: '林渊，你回来了！' },
  ]
  const assAbs = path.join(sampleDir, 'erase_test.ass')
  await fsp.writeFile(assAbs, formatAss(cues, { width: 640, height: 360, preset: 'comic_cinema' }), 'utf8')

  const routeAOut = path.join(sampleDir, 'out_route_a.mp4')
  await muxDubAudioAndBurnSubtitles({
    absSourceVideo: sampleVideoAbs,
    absDubAudio: sampleDubAudioAbs,
    absAssPath: assAbs,
    eraseConfig: detRes.config, // mode = 'smart_stroke'
    cues: [{ startSec: 0.1, endSec: 0.9 }],
    totalDurationSec: 2,
    absOutputMp4: routeAOut,
  })
  const routeAProbe = await probeSourceVideo(routeAOut)
  assert.equal(routeAProbe.width, 640)
  assert.equal(routeAProbe.height, 360)
  assert.equal(routeAProbe.hasAudio, true)

  // 校验路线 B（sttn_ai）未安装时的状态接口与拦截提示
  const eraserStatusRes = await replaceRoutes.request('/subtitle-eraser/status')
  assert.equal(eraserStatusRes.status, 200)
  const eraserStatus = (await eraserStatusRes.json() as any).data
  assert.equal(eraserStatus.route_a.available, true)
  assert.equal(eraserStatus.route_b.installed, false)

  const blockRouteBRes = await replaceRoutes.request(`/${projectId}/episodes/${episodeId}/subtitle-erase`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'sttn_ai' }),
  })
  assert.equal(blockRouteBRes.status, 400)
  const blockRouteBJson = await blockRouteBRes.json() as any
  assert.match(String(blockRouteBJson.error || blockRouteBJson.message || ''), /尚未安装下载/)

  // 校验传统 delogo（时间门控）与 frosted_bar（毛玻璃柔化底条）同样可正常导出
  const delogoOut = path.join(sampleDir, 'out_delogo.mp4')
  await muxDubAudioAndBurnSubtitles({
    absSourceVideo: sampleVideoAbs,
    absDubAudio: sampleDubAudioAbs,
    absAssPath: assAbs,
    eraseConfig: { ...detRes.config, mode: 'delogo' },
    cues: [{ startSec: 0.1, endSec: 0.9 }],
    totalDurationSec: 2,
    absOutputMp4: delogoOut,
  })
  const delogoProbe = await probeSourceVideo(delogoOut)
  assert.equal(delogoProbe.width, 640)
  assert.equal(delogoProbe.height, 360)
  assert.equal(delogoProbe.hasAudio, true)

  // 通过 PATCH 路由切换为毛玻璃底条 frosted_bar 并验证导出
  const patchEraseRes = await replaceRoutes.request(`/${projectId}/episodes/${episodeId}/subtitle-erase`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      mode: 'frosted_bar',
      only_during_cues: true,
      box: detRes.config.box,
    }),
  })
  assert.equal(patchEraseRes.status, 200)
  const frostedCfg = (await patchEraseRes.json() as any).data.subtitle_erase
  assert.equal(frostedCfg.mode, 'frosted_bar')

  const frostedOut = path.join(sampleDir, 'out_frosted.mp4')
  await muxDubAudioAndBurnSubtitles({
    absSourceVideo: sampleVideoAbs,
    absDubAudio: sampleDubAudioAbs,
    absAssPath: assAbs,
    eraseConfig: frostedCfg,
    cues: [{ startSec: 0.1, endSec: 0.9 }],
    totalDurationSec: 2,
    absOutputMp4: frostedOut,
  })
  const frostedProbe = await probeSourceVideo(frostedOut)
  assert.equal(frostedProbe.width, 640)
  assert.equal(frostedProbe.height, 360)
  assert.equal(frostedProbe.hasAudio, true)
})

test('vocal-band (260Hz-3400Hz) waveform detector samples ONLY inside real speech windows over continuous BGM and skips silent tracks', async () => {
  // 1. 合成 12 秒视频：全程铺底 120Hz 低频持续 BGM，仅在 [1.8..2.8s]、[5.4..6.6s]、[9.0..10.2s] 三处叠加 900Hz 人声波段发声
  const vocalTestMp4 = path.join(sampleDir, 'vocal_band_12s.mp4')
  await runFfmpegArgs([
    '-y', '-hide_banner',
    '-f', 'lavfi', '-i', 'color=c=0x111827:s=320x180:d=12:r=24',
    '-f', 'lavfi', '-i', "aevalsrc='0.18*sin(2*PI*120*t)+0.45*sin(2*PI*900*t)*(between(t,1.8,2.8)+between(t,5.4,6.6)+between(t,9.0,10.2))':s=16000:d=12",
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '128k',
    '-shortest',
    vocalTestMp4,
  ])

  const { timestamps, vocalBurstCount } = await pickSubtitleSampleTimestamps({
    absVideoPath: vocalTestMp4,
    durationSec: 12,
    maxSamples: 6,
  })
  assert.equal(vocalBurstCount, 3, `Expected 3 vocal bursts, got ${vocalBurstCount}`)
  assert.equal(timestamps.length, 3)
  const expectedWindows: Array<[number, number]> = [
    [1.7, 2.9],
    [5.3, 6.7],
    [8.9, 10.3],
  ]
  timestamps.forEach((t, idx) => {
    const [lo, hi] = expectedWindows[idx]
    assert.ok(t >= lo && t <= hi, `Sampled timestamp ${t}s must fall inside vocal window [${lo}, ${hi}]`)
  })

  // 2. 纯静音 PCM 波形：不得乱抽帧，必须返回 0 段
  const silentPcm = new Int16Array(8000 * 5)
  const silentBursts = analyzeVocalSpeechBurstsFromPcm(silentPcm, 8000)
  assert.equal(silentBursts.length, 0)
})

test('POST /:id/source JSON file_path fast-path and pds translate CLI subcommands work end-to-end', async () => {
  const { serve } = await import('@hono/node-server')
  const { Hono } = await import('hono')
  const { execFile } = await import('node:child_process')
  const { promisify } = await import('node:util')
  const execFileAsync = promisify(execFile)

  const apiApp = new Hono()
  apiApp.route('/api/v1/replace', replaceRoutes)
  const apiServer = serve({ fetch: apiApp.fetch, port: 0 })
  await new Promise<void>(resolve => apiServer.once('listening', resolve))
  const apiAddr = apiServer.address() as { port: number }
  const apiBase = `http://127.0.0.1:${apiAddr.port}`

  const runPds = async (args: string[]) => {
    const tsxBin = path.resolve(process.cwd(), 'node_modules/.bin/tsx')
    const pdsEntry = path.resolve(process.cwd(), 'src/cli/pds.ts')
    const { stdout } = await execFileAsync(tsxBin, [pdsEntry, ...args, '--base-url', apiBase, '--json'], {
      env: { ...process.env, HUOBAO_DATA_DIR: tmpRoot },
      timeout: 30_000,
    })
    return JSON.parse(stdout)
  }

  try {
    const modelsOut = await runPds(['translate', 'models'])
    assert.equal(modelsOut.ok, true)
    assert.equal(modelsOut.data.direct_available, true)
    assert.equal(modelsOut.data.supported_languages.length, 13)

    const eraserOut = await runPds(['translate', 'eraser-status'])
    assert.equal(eraserOut.ok, true)
    assert.equal(eraserOut.data.route_a.available, true)
    assert.equal(eraserOut.data.route_b.installed, false)

    const createOut = await runPds(['translate', 'create', '--title', 'CLI测试视频翻译', '--channel', 'direct'])
    assert.equal(createOut.ok, true)
    const projectId = Number(createOut.data.id)
    assert.equal(createOut.data.project_type, 'video_translate')

    const uploadOut = await runPds(['translate', 'upload', '--project', String(projectId), '--file', sampleVideoAbs])
    assert.equal(uploadOut.ok, true)
    assert.ok(uploadOut.data.duration_sec >= 1.8)

    const eraseOut = await runPds([
      'translate', 'set-erase',
      '--project', String(projectId),
      '--mode', 'frosted_bar',
      '--only-during-cues', 'true',
      '--x', '5', '--y', '78', '--w', '90', '--h', '14',
    ])
    assert.equal(eraseOut.ok, true)
    assert.equal(eraseOut.data.subtitle_erase.mode, 'frosted_bar')
    assert.equal(eraseOut.data.subtitle_erase.onlyDuringCues, true)

    const getOut = await runPds(['translate', 'get', '--project', String(projectId)])
    assert.equal(getOut.ok, true)
    assert.equal(getOut.data.project.id, projectId)
    assert.equal(getOut.data.active_episode.subtitle_erase.mode, 'frosted_bar')

    const listOut = await runPds(['translate', 'list'])
    assert.equal(listOut.ok, true)
    assert.ok(listOut.data.items.some((item: any) => item.id === projectId && item.project_type === 'video_translate'))
  } finally {
    await new Promise<void>(resolve => apiServer.close(() => resolve()))
  }
})

test.after(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()))
  await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {})
})
