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
process.env.DRAMADUB_POLL_INTERVAL_MS = '80'

// 先起一个本地 Mock 火山方舟 + DramaDub /v1/videos + 静态资源下载服务器
let mockOrigin = ''
let mockAudioBuffer = Buffer.alloc(0)
const capturedArkRequests: Array<{ method: string; url: string; body: any }> = []
const dramaDubPollCounts = new Map<string, number>()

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
  if (req.method === 'GET' && url === '/download/dub_video.mp4') {
    res.writeHead(200, { 'Content-Type': 'video/mp4' })
    res.end(fs.readFileSync(sampleVideoAbs))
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
  if (req.method === 'GET' && url.startsWith('/v1/videos/vid_dramadub_')) {
    const parsedUrl = new URL(url, 'http://127.0.0.1')
    if (parsedUrl.pathname.endsWith('/content')) {
      const variant = parsedUrl.searchParams.get('variant')
      if (variant === 'manifest') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          task_id: 'vid_dramadub_001',
          target_language: 'English',
          duration_sec: 2.0,
          segments: [
            { id: 0, placed_start: 0.12, placed_end: 0.98, zh: '林渊，星辰集团已经准备好了！', en: 'Ethan, Starlight Group is ready!' },
            { id: 1, placed_start: 1.05, placed_end: 1.92, zh: '很好，立刻行动。', en: 'Great, move out right now.' },
          ],
        }))
        return
      }
      if (variant === 'srt') {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end(mockTargetSrt)
        return
      }
      res.writeHead(200, { 'Content-Type': 'audio/mpeg' })
      res.end(mockAudioBuffer)
      return
    }
    const taskId = parsedUrl.pathname.split('/').pop() || 'vid_dramadub_001'
    const count = (dramaDubPollCounts.get(taskId) || 0) + 1
    dramaDubPollCounts.set(taskId, count)
    res.writeHead(200, { 'Content-Type': 'application/json' })
    if (count === 1) {
      res.end(JSON.stringify({
        data: {
          id: taskId,
          object: 'video',
          model: 'dramadub',
          status: 'in_progress',
          progress: 58,
          metadata: { stage: 'cloning_voices' },
        },
      }))
      return
    }
    res.end(JSON.stringify({
      data: {
        id: taskId,
        object: 'video',
        model: 'dramadub',
        status: 'completed',
        progress: 100,
        url: `${mockOrigin}/v1/videos/${taskId}/content`,
        metadata: {
          stage: 'completed',
          duration_sec: 2.0,
          outputs: {
            audio_mp3_url: `${mockOrigin}/v1/videos/${taskId}/content`,
            manifest_url: `${mockOrigin}/v1/videos/${taskId}/content?variant=manifest`,
            srt_url: `${mockOrigin}/v1/videos/${taskId}/content?variant=srt`,
          },
        },
      },
    }))
    return
  }

  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(Buffer.from(chunk))
  const rawBodyText = Buffer.concat(chunks).toString('utf8') || '{}'
  let body: any = {}
  try { body = JSON.parse(rawBodyText) } catch { body = { _rawMultipartLength: rawBodyText.length } }
  capturedArkRequests.push({ method: req.method || '', url, body })

  if (req.method === 'POST' && url === '/v1/videos') {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({
      id: 'vid_dramadub_001',
      object: 'video',
      model: body?.model || 'dramadub',
      status: 'queued',
      progress: 0,
      metadata: { stage: 'queued', queue_position: 1 },
    }))
    return
  }

  if (req.method === 'POST' && url === '/v1/chat/completions') {
    const promptTxt = String(body?.messages?.[0]?.content?.find?.((p: any) => p?.type === 'text')?.text || '')
    const wantsUtterances = promptTxt.includes('"utterances"')
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({
      id: 'chatcmpl-seed-audio-001',
      model: body?.model || 'seed-2-2-turbo-261215',
      choices: [
        {
          index: 0,
          finish_reason: 'stop',
          message: {
            role: 'assistant',
            content: JSON.stringify({
              detected_language: 'zh',
              episode_summary: '林渊与沈墨在雨夜对峙，决定重启调查。',
              characters: [
                { name: '林渊', suggested_translation: 'Lin Yuan', gender: 'male', role_note: '男主' },
                { name: '沈墨', suggested_translation: 'Marcus', gender: 'male', role_note: '对手' },
              ],
              recommended_glossary: [
                { source: '林渊', target: 'Lin Yuan' },
                { source: '沈墨', target: 'Marcus' },
                { source: '青龙会', target: 'Azure Dragon Guild' },
              ],
              ...(wantsUtterances ? {
                utterances: [
                  {
                    index: 1,
                    start_sec: 0.2,
                    end_sec: 1.6,
                    speaker: '林渊',
                    source_text: '沈墨，青龙会的账我们今晚算清。',
                    target_text: 'Marcus, we settle the Azure Dragon Guild score tonight.',
                  },
                ],
              } : {}),
            }),
          },
        },
      ],
      usage: { prompt_tokens: 180, completion_tokens: 140, total_tokens: 320 },
    }))
    return
  }

  if (failFirstRelayWith504 && url === '/v1/audio/speech') {
    relayCallCount += 1
    if (relayCallCount === 1) {
      res.writeHead(504, { 'Content-Type': 'text/html' })
      res.end('<html><head><title>504 Gateway Time-out</title></head><body><h1>504 Gateway Time-out</h1><hr><center>nginx</center></body></html>')
      return
    }
  }

  if (body?.dubbing_config?.target_language === 'fr') {
    res.writeHead(400, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({
      error: {
        code: 'InputAudioCopyrightDetected',
        message: '检测到原视频背景音乐受版权保护，无法执行视频翻配 (music copyright restricted)',
      },
    }))
    return
  }

  const reqInclude = Array.isArray(body?.include)
    ? body.include
    : (Array.isArray(body?.metadata?.include) ? body.metadata.include : [])

  res.writeHead(200, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({
    id: 'cg-dub-auto-001',
    model: 'doubao-seed-audio-1-5-261128',
    content: {
      audios: [{ url: `${mockOrigin}/download/dub.mp3` }],
      ...(reqInclude.includes('video_url') ? { video_url: `${mockOrigin}/download/dub_video.mp4` } : {}),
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
  assert.equal(dub.subtitle_mode, 'target_only')
  assert.equal(dub.subtitle_preset, 'comic_cinema')
  assert.equal(dub.subtitle_scale, 0.85)
  assert.equal(dub.margin_v_pct, 15.5)
  assert.equal(dub.cues.length, 2)
  // 字幕擦除为纯可选工作流：自动翻配不应擅自开启擦除
  const [epAfterDub] = await db.select().from(schema.replaceEpisodes).where(eq(schema.replaceEpisodes.id, episodeId))
  assert.equal(epAfterDub.subtitleEraseJson, null)
  assert.equal(dub.cues[0].sourceText, '林渊，你回来了！')
  assert.equal(dub.cues[0].targetText, 'Lin Yuan, you came back!')
  assert.ok(dub.dubbed_audio_path && fs.existsSync(path.join(tmpRoot, dub.dubbed_audio_path)))
  assert.ok(dub.seed_video_path && fs.existsSync(path.join(tmpRoot, dub.seed_video_path)))
  assert.ok(dub.target_srt_path && fs.existsSync(path.join(tmpRoot, dub.target_srt_path)))
  assert.ok(dub.source_srt_path && fs.existsSync(path.join(tmpRoot, dub.source_srt_path)))
  assert.ok(dub.ass_path && fs.existsSync(path.join(tmpRoot, dub.ass_path)))

  // 校验发往方舟的请求严格为全自动翻配：只有 1 条 dubbing_video，无 text，无 custom_subtitle，且通过 include.video_url 输出成品视频且不含 speech_rate
  const arkReq = capturedArkRequests.at(-1)!
  assert.equal(arkReq.url, '/api/v3/contents/generations')
  assert.equal(arkReq.body.content.length, 1)
  assert.equal(arkReq.body.content[0].type, 'video_url')
  assert.equal(arkReq.body.content[0].role, 'dubbing_video')
  assert.equal(arkReq.body.dubbing_config.target_language, 'en')
  assert.equal('custom_subtitle' in arkReq.body.dubbing_config, false)
  assert.equal('speech_rate' in (arkReq.body.audio_config || {}), false)
  assert.deepEqual(arkReq.body.dubbing_config.glossaries, [{ source: '林渊', target: 'Lin Yuan' }])
  assert.deepEqual(arkReq.body.include, ['video_url', 'subtitles.srt', 'subtitles_source.srt'])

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

  // 5b. 校验导出接口原子选项：勾选「擦除原片硬字幕 + 对齐擦除区域」与「自定义底部安全边距」二选一互斥生效
  const setBoxRes = await replaceRoutes.request(`/${projectId}/episodes/${episodeId}/subtitle-erase`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      mode: 'smart_stroke',
      align_new_subtitle: true,
      box: { xPct: 10, yPct: 70, wPct: 80, hPct: 10 }, // bottom=20%, lift=1.2% -> aligned=21.2% -> MarginV=round(360*0.212)=76
    }),
  })
  assert.equal(setBoxRes.status, 200)

  const expAlignedRes = await replaceRoutes.request(`/${projectId}/dubs/${dub.id}/export`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sync: true,
      subtitle_mode: 'target_only',
      erase_mode: 'smart_stroke',
      align_new_subtitle: true,
      margin_v_pct: 10, // 开启对齐时必须忽略自定义 10%，按擦除框 21.2% (76px) 对齐
    }),
  })
  assert.equal(expAlignedRes.status, 200)
  const assAlignedRes = await replaceRoutes.request(`/${projectId}/dubs/${dub.id}/subtitle-file?format=ass&track=target`)
  assert.equal(assAlignedRes.status, 200)
  const assAlignedText = await assAlignedRes.text()
  assert.match(assAlignedText, /Style: Default,[^,\n]+,\d+,[^,\n]+,[^,\n]+,[^,\n]+,[^,\n]+,\d+,\d+,\d+,\d+,100,100,[^,\n]+,0,1,[^,\n]+,[^,\n]+,2,36,36,76,1/)

  const expCustomMarginRes = await replaceRoutes.request(`/${projectId}/dubs/${dub.id}/export`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sync: true,
      subtitle_mode: 'target_only',
      erase_mode: 'off',
      align_new_subtitle: false,
      margin_v_pct: 20, // 关闭对齐时按自定义 20% (round(360*0.20)=72px) 烧录
    }),
  })
  assert.equal(expCustomMarginRes.status, 200)
  const assCustomRes = await replaceRoutes.request(`/${projectId}/dubs/${dub.id}/subtitle-file?format=ass&track=target`)
  assert.equal(assCustomRes.status, 200)
  const assCustomText = await assCustomRes.text()
  assert.match(assCustomText, /Style: Default,[^,\n]+,\d+,[^,\n]+,[^,\n]+,[^,\n]+,[^,\n]+,\d+,\d+,\d+,\d+,100,100,[^,\n]+,0,1,[^,\n]+,[^,\n]+,2,36,36,72,1/)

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
      '--mode', 'smart_stroke',
      '--only-during-cues', 'true',
      '--x', '5', '--y', '78', '--w', '90', '--h', '14',
    ])
    assert.equal(eraseOut.ok, true)
    assert.equal(eraseOut.data.subtitle_erase.mode, 'smart_stroke')
    assert.equal(eraseOut.data.subtitle_erase.onlyDuringCues, true)

    const previewCopiedMp4 = path.join(sampleDir, 'cli_preview_after.mp4')
    const previewOut = await runPds([
      'translate', 'preview-erase',
      '--project', String(projectId),
      '--mode', 'smart_stroke',
      '--time', '1.0',
      '--duration', '1.5',
      '--out', previewCopiedMp4,
    ])
    assert.equal(previewOut.ok, true)
    assert.equal(previewOut.data.mode, 'smart_stroke')
    assert.ok(previewOut.data.before_video_abs_path && fs.existsSync(previewOut.data.before_video_abs_path))
    assert.ok(previewOut.data.after_video_abs_path && fs.existsSync(previewOut.data.after_video_abs_path))
    assert.ok(previewOut.data.before_frame_abs_path && fs.existsSync(previewOut.data.before_frame_abs_path))
    assert.ok(previewOut.data.after_frame_abs_path && fs.existsSync(previewOut.data.after_frame_abs_path))
    assert.ok(fs.existsSync(previewCopiedMp4))

    // 校验 pds translate glossary 按单集独立管理（上限 20 词、新建集默认复用上一集、独立 --set 不污染上一集）
    const glossAdd1 = await runPds([
      'translate', 'glossary',
      '--project', String(projectId),
      '--add', '林渊=Lin Yuan,苏晚=Elena',
    ])
    assert.equal(glossAdd1.ok, true)
    assert.equal(glossAdd1.data.updated, true)
    assert.equal(glossAdd1.data.max_items, 20)
    assert.equal(glossAdd1.data.total, 2)

    const glossAdd2 = await runPds([
      'translate', 'glossary',
      '--project', String(projectId),
      '--add', '[{"src":"顾总","dst":"Mr. Grant"}]',
    ])
    assert.equal(glossAdd2.ok, true)
    assert.equal(glossAdd2.data.total, 3)

    const glossRead = await runPds(['translate', 'glossary', '--project', String(projectId)])
    assert.equal(glossRead.ok, true)
    assert.deepEqual(glossRead.data.glossary, [
      { source: '林渊', target: 'Lin Yuan' },
      { source: '苏晚', target: 'Elena' },
      { source: '顾总', target: 'Mr. Grant' },
    ])

    const getOut = await runPds(['translate', 'get', '--project', String(projectId)])
    assert.equal(getOut.ok, true)
    assert.equal(getOut.data.project.id, projectId)
    assert.equal(getOut.data.active_episode.subtitle_erase.mode, 'smart_stroke')
    assert.equal(getOut.data.active_episode.glossary.length, 3)
    const ep1Id = getOut.data.active_episode.id

    // 新增第 2 集：默认自动复用上一集（第 1 集）术语表
    const ep2Created = await runPds(['translate', 'add-episode', '--project', String(projectId), '--title', '第 2 集'])
    assert.equal(ep2Created.ok, true)
    const ep2Id = ep2Created.data.id
    const ep2Read = await runPds(['translate', 'glossary', '--project', String(projectId), '--episode', String(ep2Id)])
    assert.equal(ep2Read.ok, true)
    assert.equal(ep2Read.data.episode_id, ep2Id)
    assert.equal(ep2Read.data.total, 3)

    // 外部 Agent 按第 2 集内容重新生成并 --set 覆盖第 2 集术语表，第 1 集不受影响
    const ep2Set = await runPds([
      'translate', 'glossary',
      '--project', String(projectId),
      '--episode', String(ep2Id),
      '--set', '[{"source":"林渊","target":"Lin Yuan"},{"source":"沈墨","target":"Marcus"}]',
    ])
    assert.equal(ep2Set.ok, true)
    assert.equal(ep2Set.data.total, 2)
    assert.deepEqual(ep2Set.data.glossary, [
      { source: '林渊', target: 'Lin Yuan' },
      { source: '沈墨', target: 'Marcus' },
    ])
    const ep1After = await runPds(['translate', 'glossary', '--project', String(projectId), '--episode', String(ep1Id)])
    assert.equal(ep1After.ok, true)
    assert.equal(ep1After.data.total, 3)

    // 超过单集 20 个词上限时应拒绝并给出明确提示
    const twentyOneTerms = Array.from({ length: 21 }, (_, idx) => ({ source: `角色${idx + 1}`, target: `Role${idx + 1}` }))
    const overLimitRes = await replaceRoutes.request(`/${projectId}/episodes/${ep2Id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ glossary: twentyOneTerms }),
    })
    assert.equal(overLimitRes.status, 400)
    const overLimitJson = await overLimitRes.json() as any
    assert.match(String(overLimitJson?.message || ''), /20/)

    const listOut = await runPds(['translate', 'list'])
    assert.equal(listOut.ok, true)
    assert.ok(listOut.data.items.some((item: any) => item.id === projectId && item.project_type === 'video_translate'))

    // 校验中转站 seed-2-2-turbo-261215 多模态音频理解与翻译能力（默认极速精简模式：免 utterances + reasoning_effort=minimal）
    db.insert(schema.aiServiceConfigs).values({
      serviceType: 'text',
      name: '拓途办公 · 文本与多模态 (Mock)',
      provider: 'openai',
      baseUrl: mockOrigin,
      apiKey: 'sk-seed-audio-test',
      model: JSON.stringify(['seed-2-2-turbo-261215']),
      priority: 999,
      isActive: true,
      isDefault: true,
      createdAt: nowIso,
      updatedAt: nowIso,
    }).run()

    const audioStatusOut = await runPds(['audio', 'status'])
    assert.equal(audioStatusOut.ok, true)
    assert.equal(audioStatusOut.data.available, true)
    assert.equal(audioStatusOut.data.model, 'seed-2-2-turbo-261215')

    const modelsWithAudio = await runPds(['translate', 'models'])
    assert.equal(modelsWithAudio.ok, true)
    assert.equal(modelsWithAudio.data.audio_understanding?.available, true)
    assert.equal(modelsWithAudio.data.audio_understanding?.model, 'seed-2-2-turbo-261215')

    const standaloneAudioOut = await runPds([
      'audio', 'understand',
      '--file', sampleVideoAbs,
      '--lang', 'en',
    ])
    assert.equal(standaloneAudioOut.ok, true)
    assert.equal(standaloneAudioOut.data.model, 'seed-2-2-turbo-261215')
    assert.equal(standaloneAudioOut.data.detected_language, 'zh')
    assert.equal(standaloneAudioOut.data.recommended_glossary.length, 3)
    // 默认极速精简模式不要求逐句 utterances，避免长集 Token 截断与 Agent 整理幻觉
    assert.equal(standaloneAudioOut.data.utterances.length, 0)

    const chatReq = capturedArkRequests.filter(r => r.url === '/v1/chat/completions').at(-1)!
    assert.equal(chatReq.body.model, 'seed-2-2-turbo-261215')
    assert.equal(chatReq.body.reasoning_effort, 'minimal')
    assert.ok(Number(chatReq.body.max_tokens) >= 16384)
    const audioPart = chatReq.body.messages?.[0]?.content?.find((p: any) => p?.type === 'input_audio')
    assert.ok(audioPart, 'expected input_audio content part')
    assert.equal(audioPart.input_audio.format, 'mp3')
    assert.ok(typeof audioPart.input_audio.data === 'string' && audioPart.input_audio.data.length > 100)
    assert.equal(audioPart.input_audio.data.startsWith('data:'), false)

    // 显式传 --with-utterances 时仍可返回逐句 utterances
    const withUttOut = await runPds([
      'audio', 'understand',
      '--file', sampleVideoAbs,
      '--lang', 'en',
      '--with-utterances',
    ])
    assert.equal(withUttOut.ok, true)
    assert.equal(withUttOut.data.utterances.length, 1)

    // 验证五步严格逐集工作流：
    // 第 1 集：extract-audio -> understand-audio -> glossary --set
    const ep1ExtractOut = await runPds([
      'translate', 'extract-audio',
      '--project', String(projectId),
      '--episode', String(ep1Id),
    ])
    assert.equal(ep1ExtractOut.ok, true)
    assert.equal(ep1ExtractOut.data.episode_id, ep1Id)
    assert.equal(ep1ExtractOut.data.cached, false)
    assert.ok(ep1ExtractOut.data.audio_abs_path && fs.existsSync(ep1ExtractOut.data.audio_abs_path))

    // 二次调用 extract-audio 命中缓存，零重复 FFmpeg 开销
    const ep1ExtractCached = await runPds([
      'translate', 'extract-audio',
      '--project', String(projectId),
      '--episode', String(ep1Id),
    ])
    assert.equal(ep1ExtractCached.ok, true)
    assert.equal(ep1ExtractCached.data.cached, true)

    const ep1UnderstandOut = await runPds([
      'translate', 'understand-audio',
      '--project', String(projectId),
      '--episode', String(ep1Id),
      '--lang', 'en',
    ])
    assert.equal(ep1UnderstandOut.ok, true)
    assert.equal(ep1UnderstandOut.data.previous_context_episodes_count, 0)

    await runPds([
      'translate', 'glossary',
      '--project', String(projectId),
      '--episode', String(ep1Id),
      '--set', '[{"source":"林渊","target":"Ethan Lin"},{"source":"苏晚","target":"Elena"}]',
    ])

    // 第 2 集：upload -> extract-audio -> understand-audio（自动携带第 1 集剧情摘要、人物表与确认版术语译名！）
    const uploadEp2Out = await runPds([
      'translate', 'upload',
      '--project', String(projectId),
      '--episode', String(ep2Id),
      '--file', sampleVideoAbs,
    ])
    assert.equal(uploadEp2Out.ok, true)

    const ep2ExtractOut = await runPds([
      'translate', 'extract-audio',
      '--project', String(projectId),
      '--episode', String(ep2Id),
    ])
    assert.equal(ep2ExtractOut.ok, true)
    assert.ok(ep2ExtractOut.data.audio_path)

    const ep2UnderstandOut = await runPds([
      'translate', 'understand-audio',
      '--project', String(projectId),
      '--episode', String(ep2Id),
      '--lang', 'en',
      '--apply-glossary',
    ])
    assert.equal(ep2UnderstandOut.ok, true)
    assert.equal(ep2UnderstandOut.data.episode_id, ep2Id)
    assert.equal(ep2UnderstandOut.data.previous_context_episodes_count, 1)
    assert.equal(ep2UnderstandOut.data.glossary_applied, true)
    assert.equal(ep2UnderstandOut.data.recommended_glossary.length, 3)

    // 断言发往 coze-2-2-turbo 的第 2 集请求 Prompt 中真实携带了第 1 集的剧情梗概、人物与确认后的译名 Ethan Lin / Elena
    const ep2ChatReq = capturedArkRequests.filter(r => r.url === '/v1/chat/completions').at(-1)!
    const ep2PromptText = ep2ChatReq.body.messages?.[0]?.content?.find((p: any) => p?.type === 'text')?.text || ''
    assert.match(ep2PromptText, /前序剧集剧情与人物上下文/)
    assert.match(ep2PromptText, /林渊与沈墨在雨夜对峙/)
    assert.match(ep2PromptText, /林渊 => Ethan Lin/)
    assert.match(ep2PromptText, /苏晚 => Elena/)

    const ep2GlossAfterUnderstand = await runPds([
      'translate', 'glossary',
      '--project', String(projectId),
      '--episode', String(ep2Id),
    ])
    assert.equal(ep2GlossAfterUnderstand.ok, true)
    assert.equal(ep2GlossAfterUnderstand.data.total, 3)
    assert.deepEqual(ep2GlossAfterUnderstand.data.glossary[2], { source: '青龙会', target: 'Azure Dragon Guild' })

    // 第 4 步版权拦截测试：当上游报版权问题时，pds translate dub --wait 必须返回结构化 COPYRIGHT_RESTRICTED + requires_user_decision=true
    let copyrightErrPayload: any = null
    try {
      const tsxBin = path.resolve(process.cwd(), 'node_modules/.bin/tsx')
      const pdsEntry = path.resolve(process.cwd(), 'src/cli/pds.ts')
      await execFileAsync(
        tsxBin,
        [pdsEntry, 'translate', 'dub', '--project', String(projectId), '--episode', String(ep2Id), '--lang', 'fr', '--wait', '--base-url', apiBase, '--json'],
        { env: { ...process.env, HUOBAO_DATA_DIR: tmpRoot }, timeout: 30_000 },
      )
    } catch (err: any) {
      copyrightErrPayload = JSON.parse(String(err?.stderr || '{}'))
    }
    assert.ok(copyrightErrPayload, 'expected structured JSON error on copyright block')
    assert.equal(copyrightErrPayload.ok, false)
    assert.equal(copyrightErrPayload.error_code, 'COPYRIGHT_RESTRICTED')
    assert.equal(copyrightErrPayload.requires_user_decision, true)
    assert.equal(copyrightErrPayload.episode_id, ep2Id)
    assert.match(String(copyrightErrPayload.action_required || ''), /由用户决定/)
  } finally {
    await new Promise<void>(resolve => apiServer.close(() => resolve()))
  }
})

test('domestic GitHub mirror candidate URL ordering and standalone zero-Python plugin archive install + SHA-256 verification', async () => {
  const crypto = await import('node:crypto')
  const { execFile } = await import('node:child_process')
  const { promisify } = await import('node:util')
  const execFileAsync = promisify(execFile)
  const { buildDomesticGitHubCandidateUrls } = await import('../src/utils/domestic-mirror.js')
  const {
    getCurrentPluginPlatformKey,
    getSubtitleEraserStatus,
    startSubtitleEraserInstall,
  } = await import('../src/services/replace/subtitle-eraser-env.js')

  // 1. 校验国内加速源排序：自定义国内 CDN > gh-proxy.com > hk.gh-proxy.com > ghfast.top > ghproxy.net > GitHub 官方源
  const ghUrl = 'https://github.com/xpfyg/tuotu-drama-releases/releases/download/plugin-subtitle-eraser-v1/subtitle-eraser-manifest.json'
  const withCustom = buildDomesticGitHubCandidateUrls(ghUrl, {
    customMirrorBase: 'https://installer.firemux.site/tuotu-drama/plugins/v1',
    assetRelativePath: 'subtitle-eraser-manifest.json',
  })
  assert.equal(withCustom[0].url, 'https://installer.firemux.site/tuotu-drama/plugins/v1/subtitle-eraser-manifest.json')
  assert.ok(withCustom[1].url.startsWith('https://gh-proxy.com/https://github.com/'))
  assert.ok(withCustom[2].url.startsWith('https://hk.gh-proxy.com/https://github.com/'))
  assert.ok(withCustom[3].url.startsWith('https://ghfast.top/https://github.com/'))
  assert.ok(withCustom[4].url.startsWith('https://ghproxy.net/https://github.com/'))
  assert.equal(withCustom.at(-1)!.url, ghUrl)

  // 非 GitHub 地址（如本地 mock 或私网）原样直连，不包裹代理
  const localCands = buildDomesticGitHubCandidateUrls('http://127.0.0.1:9999/manifest.json')
  assert.equal(localCands.length, 1)
  assert.equal(localCands[0].url, 'http://127.0.0.1:9999/manifest.json')

  // 2. 构建一个真实的模拟绿色插件包 .tar.gz（含伪可执行文件 + 两个 ONNX 占位文件），验证免 Python 一键下载/校验/解压/自检
  const mockPkgWork = path.join(tmpRoot, 'mock-standalone-pkg')
  const mockBundleDir = path.join(mockPkgWork, 'subtitle-eraser')
  const mockModelsDir = path.join(mockBundleDir, 'models')
  await fsp.mkdir(mockModelsDir, { recursive: true })
  await fsp.writeFile(path.join(mockModelsDir, 'ch_PP-OCRv4_det_infer.onnx'), Buffer.alloc(64, 1))
  await fsp.writeFile(path.join(mockModelsDir, 'sttn_win12.onnx'), Buffer.alloc(64, 2))
  const mockBinPath = path.join(mockBundleDir, 'subtitle-eraser')
  await fsp.writeFile(
    mockBinPath,
    '#!/bin/sh\necho \'{"ok":true,"engine":"standalone_onnx","version":"1.2.0","device":"coreml","providers":["CoreMLExecutionProvider","CPUExecutionProvider"],"onnxruntime_version":"1.20.0"}\'\n',
    'utf8',
  )
  await fsp.chmod(mockBinPath, 0o755)

  const platformKey = getCurrentPluginPlatformKey()
  const archiveName = `subtitle-eraser-${platformKey}.tar.gz`
  const archivePath = path.join(mockPkgWork, archiveName)
  await execFileAsync('tar', ['-czf', archivePath, '-C', mockPkgWork, 'subtitle-eraser'])
  const archiveBuf = await fsp.readFile(archivePath)
  const archiveSha256 = crypto.createHash('sha256').update(archiveBuf).digest('hex')

  // 启动本地临时插件源 HTTP 服务
  let pluginServerOrigin = ''
  const pluginServer = http.createServer((req, res) => {
    if (req.url === '/subtitle-eraser-manifest.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        schema_version: 1,
        plugin: 'subtitle-eraser',
        engine: 'standalone_onnx',
        version: '1.2.0',
        platforms: {
          [platformKey]: {
            filename: archiveName,
            url: `${pluginServerOrigin}/${archiveName}`,
            size: archiveBuf.length,
            sha256: archiveSha256,
          },
        },
      }))
      return
    }
    if (req.url === `/${archiveName}`) {
      res.writeHead(200, {
        'Content-Type': 'application/gzip',
        'Content-Length': String(archiveBuf.length),
      })
      res.end(archiveBuf)
      return
    }
    res.writeHead(404)
    res.end('not found')
  })
  await new Promise<void>(resolve => pluginServer.listen(0, '127.0.0.1', resolve))
  pluginServerOrigin = `http://127.0.0.1:${(pluginServer.address() as any).port}`

  const prevManifestUrl = process.env.TUOTU_SUBTITLE_ERASER_MANIFEST_URL
  const prevInstallDir = process.env.TUOTU_SUBTITLE_ERASER_DIR
  const isolatedInstallDir = path.join(tmpRoot, 'standalone-eraser-install')
  process.env.TUOTU_SUBTITLE_ERASER_MANIFEST_URL = `${pluginServerOrigin}/subtitle-eraser-manifest.json`
  process.env.TUOTU_SUBTITLE_ERASER_DIR = isolatedInstallDir

  try {
    const beforeStatus = await getSubtitleEraserStatus()
    assert.equal(beforeStatus.route_b.installed, false)
    assert.equal(beforeStatus.route_b.python_required, false)
    assert.equal(beforeStatus.route_b.can_install, true)

    const afterStatus = await startSubtitleEraserInstall({ sync: true })
    assert.equal(afterStatus.route_b.installed, true)
    assert.equal(afterStatus.route_b.engine_type, 'standalone_onnx')
    assert.equal(afterStatus.route_b.device, 'coreml')
    assert.equal(afterStatus.route_b.models.ppocr_det.present, true)
    assert.equal(afterStatus.route_b.models.sttn.present, true)
    assert.equal(afterStatus.route_b.models.sttn.filename, 'sttn_win12.onnx')
  } finally {
    if (prevManifestUrl === undefined) delete process.env.TUOTU_SUBTITLE_ERASER_MANIFEST_URL
    else process.env.TUOTU_SUBTITLE_ERASER_MANIFEST_URL = prevManifestUrl
    if (prevInstallDir === undefined) delete process.env.TUOTU_SUBTITLE_ERASER_DIR
    else process.env.TUOTU_SUBTITLE_ERASER_DIR = prevInstallDir
    await new Promise<void>(resolve => pluginServer.close(() => resolve()))
  }
})

test('auto-relocates mispositioned erase box (y=44% -> y=66%) and actually erases hard subtitle pixels on export', async () => {
  const { execFile } = await import('node:child_process')
  const { promisify } = await import('node:util')
  const execFileAsync = promisify(execFile)
  const { ensureValidSubtitleEraseBox } = await import('../src/services/replace/stroke-inpaint.js')
  const { ffmpegPath } = await import('../src/utils/ffmpeg.js')
  assert.ok(ffmpegPath, 'ffmpeg must be available')

  // 1. 生成 1.6s 竖屏测试片（360×640，中灰背景 + y=67% 处模拟白字黑边硬字幕条纹）
  const hardSubVideoAbs = path.join(tmpRoot, 'hard_sub_ep1_regression.mp4')
  const strokeBoxes = [
    // 黑色外描边 + 内部高亮白色笔画块（6 个模拟汉字笔画块，位于 y=428..448 即 66.9%~70.0%）
    ...Array.from({ length: 6 }, (_, i) => {
      const bx = 92 + i * 30
      return [
        `drawbox=x=${bx - 2}:y=426:w=22:h=24:color=black:t=fill`,
        `drawbox=x=${bx}:y=428:w=18:h=4:color=white:t=fill`,
        `drawbox=x=${bx + 7}:y=428:w=4:h=20:color=white:t=fill`,
        `drawbox=x=${bx}:y=444:w=18:h=4:color=white:t=fill`,
      ].join(',')
    }),
  ].join(',')

  await execFileAsync(ffmpegPath!, [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'color=c=0x384250:s=360x640:d=1.6:r=24',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1.6',
    '-vf', strokeBoxes,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-shortest',
    hardSubVideoAbs,
  ])

  // 2. 验证 ensureValidSubtitleEraseBox 能把误标在 y=44.4% 的擦除框自动纠偏到 y≈66.9%~70.0%
  const check = await ensureValidSubtitleEraseBox({
    absVideoPath: hardSubVideoAbs,
    videoW: 360,
    videoH: 640,
    durationSec: 1.6,
    currentBox: { xPct: 24.5, yPct: 44.4, wPct: 51, hPct: 5 },
  })
  assert.equal(check.corrected, true, `expected auto-correction, got reason=${check.reason}`)
  assert.ok(check.box.yPct <= 66.9 && check.box.yPct + check.box.hPct >= 70.0, `corrected box ${JSON.stringify(check.box)} must cover 66.9%..70.0%`)

  // 3. 端到端走导出接口：写入错误旧框 y=44.4%，调用 /export 开启 smart_stroke 擦除，验证导出成片像素真被擦干净
  const createRes = await replaceRoutes.request('/', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: '回归测试 · 自动纠偏并擦除', project_type: 'video_translate' }),
  })
  const projectId = (await createRes.json() as any).data.id
  const [ep] = await db.select().from(schema.replaceEpisodes).where(eq(schema.replaceEpisodes.projectId, projectId))
  const relVid = path.relative(tmpRoot, hardSubVideoAbs).replace(/\\/g, '/')
  await db.update(schema.replaceEpisodes)
    .set({
      sourcePath: relVid,
      durationSec: 1.6,
      fps: 24,
      width: 360,
      height: 640,
      aspectRatio: '9:16',
      hasAudio: true,
      subtitleEraseJson: JSON.stringify({
        detectStatus: 'detected',
        hasHardSubtitles: true,
        mode: 'smart_stroke',
        lastActiveMode: 'smart_stroke',
        alignNewSubtitle: true,
        onlyDuringCues: true,
        box: { xPct: 24.5, yPct: 44.4, wPct: 51, hPct: 5 },
      }),
      updatedAt: nowIso,
    })
    .where(eq(schema.replaceEpisodes.id, ep.id))

  // 复用已有 dub 音轨（或直接用原片音频导出）
  const dubAudioAbs = path.join(tmpRoot, 'hard_sub_ep1_audio.m4a')
  await execFileAsync(ffmpegPath!, [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'sine=frequency=520:duration=1.6',
    '-c:a', 'aac', dubAudioAbs,
  ])
  const [insertedDub] = await db.insert(schema.replaceDubs).values({
    projectId,
    episodeId: ep.id,
    targetLanguage: 'en',
    languageLabel: 'English（英语）',
    status: 'completed',
    dubbedAudioPath: path.relative(tmpRoot, dubAudioAbs).replace(/\\/g, '/'),
    subtitleMode: 'off',
    subtitlePreset: 'comic_cinema',
    subtitleScale: 0.85,
    marginVPct: 15.5,
    cuesJson: JSON.stringify([{ index: 1, startSec: 0.2, endSec: 1.4, sourceText: '测试字幕', targetText: 'Test sub' }]),
    createdAt: nowIso,
    updatedAt: nowIso,
  }).returning()

  const expRes = await replaceRoutes.request(`/${projectId}/dubs/${insertedDub.id}/export`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sync: true, subtitle_mode: 'off', erase_mode: 'smart_stroke', align_new_subtitle: true }),
  })
  assert.equal(expRes.status, 200)
  const expJson = await expRes.json() as any
  const outAbs = path.join(tmpRoot, expJson.data.dubbed_video_path)
  assert.ok(fs.existsSync(outAbs))

  // 校验数据库里的擦除框已被自动纠偏持久化
  const [epAfter] = await db.select().from(schema.replaceEpisodes).where(eq(schema.replaceEpisodes.id, ep.id))
  const savedErase = JSON.parse(epAfter.subtitleEraseJson || '{}')
  assert.ok(savedErase.box.yPct >= 58 && savedErase.box.yPct <= 66.9, `persisted box should be relocated, got ${JSON.stringify(savedErase.box)}`)

  // 抽帧比对：原片 y=428..448 有大量亮白像素（Y>220），导出成片对应区域应全部被擦除（Y>200 像素为 0）
  const countBrightPixels = async (vidAbs: string): Promise<number> => {
    const rawBuf = await new Promise<Buffer>((resolve, reject) => {
      const p = execFileAsync(ffmpegPath!, [
        '-hide_banner', '-loglevel', 'error',
        '-ss', '0.8', '-i', vidAbs,
        '-frames:v', '1',
        '-vf', 'crop=190:24:88:426',
        '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1',
      ], { encoding: 'buffer', maxBuffer: 5 * 1024 * 1024 })
      p.then(r => resolve(r.stdout as unknown as Buffer)).catch(reject)
    })
    let bright = 0
    for (let i = 0; i + 2 < rawBuf.length; i += 3) {
      const y = (77 * rawBuf[i] + 150 * rawBuf[i + 1] + 29 * rawBuf[i + 2]) >> 8
      if (y > 200) bright++
    }
    return bright
  }

  const beforeBright = await countBrightPixels(hardSubVideoAbs)
  const afterBright = await countBrightPixels(outAbs)
  assert.ok(beforeBright > 500, `source should have bright subtitle pixels, got ${beforeBright}`)
  assert.ok(afterBright < beforeBright * 0.05, `exported video should erase >=95% of bright subtitle pixels (before=${beforeBright}, after=${afterBright})`)
})

test('DramaDub model line expands alongside SeedAudio 1.5 and completes /v1/videos async dubbing with manifest bilingual cues', async () => {
  const tuotuRow = db.insert(schema.aiServiceConfigs).values({
    serviceType: 'audio',
    name: '拓途办公 · SeedAudio & DramaDub 音频译制',
    provider: 'openai',
    baseUrl: 'https://tokensatu.cn',
    apiKey: 'sk-tuotu-dual-models',
    model: JSON.stringify(['doubao-seed-audio-1-5-261128']),
    priority: 500,
    isActive: true,
    isDefault: false,
    createdAt: nowIso,
    updatedAt: nowIso,
  }).returning().get()

  const mockDualRelayRow = db.insert(schema.aiServiceConfigs).values({
    serviceType: 'audio',
    name: '本地测试中转站 · 双模型',
    provider: 'openai',
    baseUrl: mockOrigin,
    apiKey: 'sk-mock-dramadub',
    model: JSON.stringify(['doubao-seed-audio-1-5-261128', 'dramadub']),
    priority: 1200,
    isActive: true,
    isDefault: true,
    createdAt: nowIso,
    updatedAt: nowIso,
  }).returning().get()

  const allConfigs = await listAvailableSeedAudioConfigs()
  // TokenSatu row automatically exposes both SeedAudio 1.5 and dramadub even if DB row only had SeedAudio initially
  const tuotuEntries = allConfigs.filter(c => c.id === tuotuRow.id)
  assert.deepEqual(tuotuEntries.map(c => c.model), ['doubao-seed-audio-1-5-261128', 'dramadub'])
  const tuotuDrama = tuotuEntries.find(c => c.model === 'dramadub')!
  assert.equal(tuotuDrama.engine, 'dramadub')
  assert.equal(tuotuDrama.requires_media_relay, false)
  assert.equal(tuotuDrama.option_key, `${tuotuRow.id}::dramadub`)
  assert.deepEqual(tuotuDrama.supported_languages, ['en'])

  // Default resolution without preferredModel still picks SeedAudio 1.5 first
  const defaultResolved = await resolveSeedAudioDubbingConfig(mockDualRelayRow.id)
  assert.equal(defaultResolved.model, 'doubao-seed-audio-1-5-261128')

  // Explicit preferredModel='dramadub' resolves dramadub on the same config row
  const dramaResolved = await resolveSeedAudioDubbingConfig(mockDualRelayRow.id, 'dramadub')
  assert.equal(dramaResolved.id, mockDualRelayRow.id)
  assert.equal(dramaResolved.model, 'dramadub')

  // Create a video_translate project and run dubbing with audio_model: 'dramadub'
  const createRes = await replaceRoutes.request('/', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'DramaDub 4090D 译制工作流测试', project_type: 'video_translate' }),
  })
  assert.equal(createRes.status, 201)
  const createdJson = await createRes.json() as any
  const projectId = createdJson.data.id
  const episodeId = createdJson.data.active_episode_id
  const relSource = path.relative(tmpRoot, sampleVideoAbs).replace(/\\/g, '/')
  await db.update(schema.replaceEpisodes)
    .set({
      sourcePath: relSource,
      durationSec: 2.0,
      fps: 24,
      width: 640,
      height: 360,
      aspectRatio: '16:9',
      hasAudio: true,
      glossaryJson: JSON.stringify([
        { source: '林渊', target: 'Ethan' },
        { source: '星辰集团', target: 'Starlight Group' },
      ]),
      updatedAt: nowIso,
    })
    .where(eq(schema.replaceEpisodes.id, episodeId))

  // Non-English language (ja) on DramaDub gives clear guidance that DramaDub only supports English and to switch to SeedAudio 1.5
  const unsupportedRes = await replaceRoutes.request(`/${projectId}/dubs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      episode_id: episodeId,
      target_language: 'ja',
      audio_config_id: mockDualRelayRow.id,
      audio_model: 'dramadub',
      sync: true,
    }),
  })
  assert.equal(unsupportedRes.status, 400)
  const unsupportedJson = await unsupportedRes.json() as any
  assert.match(unsupportedJson.message, /仅支持英语/)
  assert.match(unsupportedJson.message, /SeedAudio 1\.5/)

  // Supported language (en) submits to POST /v1/videos, polls GET /v1/videos/:id, and saves manifest bilingual cues
  const dubRes = await replaceRoutes.request(`/${projectId}/dubs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      episode_id: episodeId,
      target_language: 'en',
      audio_config_id: mockDualRelayRow.id,
      audio_model: 'dramadub',
      sync: true,
    }),
  })
  assert.equal(dubRes.status, 200)
  const dubJson = await dubRes.json() as any
  assert.equal(dubJson.data.completed, true)
  const dub = dubJson.data.dub
  assert.equal(dub.status, 'completed')
  assert.equal(dub.upstream_task_id, 'vid_dramadub_001')
  assert.equal(dub.cues.length, 2)
  assert.equal(dub.cues[0].sourceText, '林渊，星辰集团已经准备好了！')
  assert.equal(dub.cues[0].targetText, 'Ethan, Starlight Group is ready!')
  assert.ok(dub.dubbed_audio_path && fs.existsSync(path.join(tmpRoot, dub.dubbed_audio_path)))
  assert.ok(dub.target_srt_path && fs.existsSync(path.join(tmpRoot, dub.target_srt_path)))
  assert.ok(dub.source_srt_path && fs.existsSync(path.join(tmpRoot, dub.source_srt_path)))

  const submitReq = [...capturedArkRequests].reverse().find(r => r.url === '/v1/videos')!
  assert.ok(submitReq)
  assert.equal(submitReq.body.model, 'dramadub')
  assert.equal(submitReq.body.target_language, 'English')
  assert.match(submitReq.body.prompt, /林渊 = Ethan/)
  assert.deepEqual(submitReq.body.metadata.glossary, {
    林渊: 'Ethan',
    星辰集团: 'Starlight Group',
  })

  // Project settings persisted audioModel = 'dramadub'
  const detailRes = await replaceRoutes.request(`/${projectId}`)
  const detailJson = await detailRes.json() as any
  assert.equal(detailJson.data.project.settings.audioConfigId, mockDualRelayRow.id)
  assert.equal(detailJson.data.project.settings.audioModel, 'dramadub')
})

test.after(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()))
  await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {})
})
