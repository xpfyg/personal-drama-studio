import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { Hono } from 'hono'

const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'huobao-replace-studio-'))
process.env.SQLITE_PATH = path.join(root, 'huobao.sqlite3')
process.env.HUOBAO_DATA_DIR = root
process.env.STORAGE_PATH = path.join(root, 'static')
process.env.MYSQL_AUTO_IMPORT = 'false'

const {
  planSegments,
  validateManualCutPoints,
  decideDurationFix,
} = await import('../src/services/replace/segment-planner.ts')
const {
  buildKeyframeEditPrompt,
  buildHappyWanVideoEditPrompt,
} = await import('../src/services/replace/prompt-builder.ts')
const {
  probeSourceVideo,
  runFfmpegArgs,
} = await import('../src/services/replace/ffmpeg-ops.ts')
const { streamMultipartFileToDisk } = await import('../src/services/replace/multipart-stream.ts')
const { default: replaceRoutes } = await import('../src/routes/replace.ts')
const { collectActiveMediaReferences } = await import('../src/services/storage-gc.ts')
const { db, schema } = await import('../src/db/index.ts')
const { eq } = await import('drizzle-orm')
const { DEFAULT_REPLACE_SETTINGS } = await import('../src/services/replace/types.ts')
const { resolveHappyWanVideoConfig, listAvailableHappyWanConfigs } = await import('../src/services/replace/estimate.ts')
const { resumeInterruptedReplaceTasks } = await import('../src/services/replace/runner.ts')

test('segment planner merges <2s fragments, splits >maxSec shots, and maintains contiguous bounds', () => {
  // 18s 原片，含 0.8s 碎镜头与 17s 长镜头
  const segs = planSegments([0.8, 5.8, 12.4], 18.0, 15)
  assert.ok(segs.length >= 2)
  assert.equal(segs[0].startSec, 0)
  assert.equal(segs[segs.length - 1].endSec, 18)
  for (let i = 0; i < segs.length; i++) {
    const len = segs[i].endSec - segs[i].startSec
    assert.ok(len >= 2.0 - 0.001, `segment #${i + 1} len=${len} must be >= 2s`)
    assert.ok(len <= 15.0 + 0.001, `segment #${i + 1} len=${len} must be <= 15s`)
    if (i > 0) assert.equal(segs[i].startSec, segs[i - 1].endSec)
  }

  // 32s 无切镜长片按默认 15s 均分为 3 段
  const longSegs = planSegments([], 32.0, 15)
  assert.equal(longSegs.length, 3)
  assert.equal(longSegs[0].startSec, 0)
  assert.equal(longSegs[2].endSec, 32)

  // < 2s 原片直接拒绝
  assert.throws(() => planSegments([], 1.5, 15), /不得低于 2 秒/)

  // 手动切点校验：不允许产生 <2s 或 >45s 的分段
  assert.throws(() => validateManualCutPoints([1.2, 6.0], 12.0), /低于 HappyWan 最低 2 秒/)
  const manual = validateManualCutPoints([5.8, 12.4], 18.0)
  assert.equal(manual.length, 3)
  assert.deepEqual(
    manual.map(m => ({ startSec: m.startSec, endSec: m.endSec })),
    [
      { startSec: 0, endSec: 5.8 },
      { startSec: 5.8, endSec: 12.4 },
      { startSec: 12.4, endSec: 18 },
    ],
  )

  // merged 模式：同场景短镜按 maxSegmentSec=15 打包，并在 hardBreakCutsSec 处强制断开
  const merged = planSegments([3, 6, 9, 12, 15, 18, 21], 24.0, 15, {
    mode: 'merged',
    hardBreakCutsSec: [12],
  })
  assert.equal(merged.length, 2)
  assert.equal(merged[0].startSec, 0)
  assert.equal(merged[0].endSec, 12)
  assert.equal(merged[0].subShots.length, 4)
  assert.equal(merged[1].startSec, 12)
  assert.equal(merged[1].endSec, 24)
  assert.equal(merged[1].subShots.length, 4)
})

test('decideDurationFix handles trim, stretch (within 8%), and mismatch boundaries', () => {
  assert.equal(decideDurationFix(6.0, 6.2).mode, 'trim')
  assert.equal(decideDurationFix(6.0, 5.97).mode, 'trim')
  assert.equal(decideDurationFix(6.0, 5.7).mode, 'stretch')
  assert.equal(decideDurationFix(6.0, 5.52).mode, 'stretch')
  assert.equal(decideDurationFix(6.0, 5.1).mode, 'mismatch')
})

test('prompt builder aligns @图片N indices with referenceImageUrls for HappyWan edit mode', () => {
  const kf = buildKeyframeEditPrompt({
    originalKeyframePath: 'static/replace/1/keyframes/seg_001.jpg',
    characters: [
      {
        characterId: 1,
        name: '主角 A',
        orientation: 'front_right',
        originalAppearance: '穿黑西装短发青年',
        screenPosition: '左侧',
        replaceEnabled: true,
        targetImagePath: 'static/replace/1/targets/char_1.png',
        targetDescription: '银发未来感机能夹克青年',
      },
    ],
    scene: {
      name: '办公室',
      replaceEnabled: false,
    },
  })
  assert.deepEqual(kf.referenceImages, [
    'static/replace/1/keyframes/seg_001.jpg',
    'static/replace/1/targets/char_1.png',
  ])
  assert.match(kf.prompt, /位于画面左侧、穿黑西装短发青年的【主角 A】/)
  assert.doesNotMatch(kf.prompt, /镜头朝向/)
  assert.match(kf.prompt, /保持原第1张图不变/)

  // 带阶段②替换关键帧 + 启用场景替换
  const hw = buildHappyWanVideoEditPrompt({
    clipPath: 'static/replace/1/clips/seg_001.mp4',
    adoptedKeyframePath: 'static/replace/1/takes/kf_10.png',
    skipKeyframe: false,
    characters: [
      {
        characterId: 1,
        name: '主角 A',
        orientation: 'front',
        originalAppearance: '黑西装男',
        screenPosition: '左侧',
        replaceEnabled: true,
        targetImagePath: 'static/replace/1/targets/char_1.png',
        targetDescription: '银发机能青年',
      },
      {
        characterId: 2,
        name: '配角 B',
        orientation: 'left',
        originalAppearance: '米白风衣女',
        screenPosition: '右侧',
        replaceEnabled: false,
      },
    ],
    scene: {
      name: '办公室',
      replaceEnabled: true,
      targetImagePath: 'static/replace/1/targets/scene_1.png',
      targetDescription: '霓虹雨夜街头',
    },
  })

  assert.deepEqual(hw.referenceVideoUrls, ['static/replace/1/clips/seg_001.mp4'])
  assert.deepEqual(hw.referenceImageUrls, [
    'static/replace/1/takes/kf_10.png',
    'static/replace/1/targets/char_1.png',
    'static/replace/1/targets/scene_1.png',
  ])
  assert.match(hw.prompt, /以 @图片1 作为首帧定妆与光影构图参考锚点/)
  assert.match(hw.prompt, /@图片2 所示角色/)
  assert.match(hw.prompt, /@图片3 所示场景/)
  assert.match(hw.prompt, /配角 B.*保持原貌/)
  assert.match(hw.prompt, /开场按位置绑定，之后始终跟人/)
  assert.doesNotMatch(hw.prompt, /镜头朝向/)

  // 跳过关键帧 + 不替换场景
  const hwNoKf = buildHappyWanVideoEditPrompt({
    clipPath: 'static/replace/1/clips/seg_001.mp4',
    adoptedKeyframePath: 'static/replace/1/takes/kf_10.png',
    skipKeyframe: true,
    characters: [
      {
        characterId: 1,
        name: '主角 A',
        orientation: 'front',
        replaceEnabled: true,
        targetImagePath: 'static/replace/1/targets/char_1.png',
      },
    ],
    scene: { name: '办公室', replaceEnabled: false },
  })
  assert.deepEqual(hwNoKf.referenceImageUrls, ['static/replace/1/targets/char_1.png'])
  assert.match(hwNoKf.prompt, /@图片1 所示角色/)
  assert.match(hwNoKf.prompt, /背景环境、空间陈设、光位、色温与景深全部保持不变/)

  // 含 mid-shot 时间戳锚点的人物：HappyWan 提示词带「约 4.2s 画面中」，开场关键帧不把 4.2s 人物塞入 0s 首帧
  const midKf = buildKeyframeEditPrompt({
    originalKeyframePath: 'static/replace/1/keyframes/seg_001.jpg',
    characters: [
      {
        characterId: 1,
        name: '开场主角',
        orientation: 'front',
        replaceEnabled: true,
        targetImagePath: 'static/replace/1/targets/char_1.png',
        anchorTimeSec: 0.1,
      },
      {
        characterId: 2,
        name: '后入画女配',
        orientation: 'front_right',
        replaceEnabled: true,
        targetImagePath: 'static/replace/1/targets/char_2.png',
        anchorTimeSec: 4.2,
      },
    ],
  })
  assert.deepEqual(midKf.referenceImages, [
    'static/replace/1/keyframes/seg_001.jpg',
    'static/replace/1/targets/char_1.png',
  ])
  assert.doesNotMatch(midKf.prompt, /后入画女配/)

  const midHw = buildHappyWanVideoEditPrompt({
    clipPath: 'static/replace/1/clips/seg_001.mp4',
    characters: [
      {
        characterId: 2,
        name: '后入画女配',
        orientation: 'front_right',
        screenPosition: '右侧',
        replaceEnabled: true,
        targetImagePath: 'static/replace/1/targets/char_2.png',
        anchorTimeSec: 4.2,
      },
    ],
  })
  assert.match(midHw.prompt, /约 4\.2s 画面中/)

  // 多镜头合并长段 HappyWan 提示词：包含分镜头时间轴、保留切镜时刻、且同角色图去重
  const multiShotHw = buildHappyWanVideoEditPrompt({
    clipPath: 'static/replace/1/clips/seg_001.mp4',
    subShots: [
      { startSec: 0, endSec: 4.0 },
      { startSec: 4.0, endSec: 9.0 },
      { startSec: 9.0, endSec: 14.0 },
    ],
    characters: [
      {
        characterId: 1,
        name: '男主',
        orientation: 'front_right',
        screenPosition: '左侧',
        replaceEnabled: true,
        targetImagePath: 'static/replace/1/targets/char_1.png',
        anchorTimeSec: 1.5,
      },
      {
        characterId: 2,
        name: '女配',
        orientation: 'front',
        screenPosition: '居中',
        replaceEnabled: true,
        targetImagePath: 'static/replace/1/targets/char_2.png',
        anchorTimeSec: 6.2,
      },
      {
        characterId: 1,
        name: '男主',
        orientation: 'front',
        screenPosition: '右侧',
        replaceEnabled: true,
        targetImagePath: 'static/replace/1/targets/char_1.png',
        anchorTimeSec: 11.0,
      },
    ],
  })
  assert.deepEqual(multiShotHw.referenceImageUrls, [
    'static/replace/1/targets/char_1.png',
    'static/replace/1/targets/char_2.png',
  ])
  assert.match(multiShotHw.prompt, /全部 3 个子镜头切镜时刻（切点：4\.0s、9\.0s）/)
  assert.match(multiShotHw.prompt, /\[0\.0s - 4\.0s\]（子镜头1）/)
  assert.match(multiShotHw.prompt, /\[4\.0s - 9\.0s\]（子镜头2）/)
  assert.match(multiShotHw.prompt, /\[9\.0s - 14\.0s\]（子镜头3）/)
  assert.doesNotMatch(multiShotHw.prompt, /一个连续镜头/)
})

test('streaming multipart parser writes binary payload to disk cleanly', async () => {
  const boundary = '----ReplaceTestBoundary12345'
  const payloadBytes = Buffer.from('0123456789abcdef'.repeat(4096))
  const bodyBuf = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="note"\r\n\r\nhello\r\n`),
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="clip.mp4"\r\nContent-Type: video/mp4\r\n\r\n`),
    payloadBytes,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ])
  const req = new Request('http://localhost/upload', {
    method: 'POST',
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    body: bodyBuf,
  })
  const destDir = path.join(root, 'stream-test')
  const res = await streamMultipartFileToDisk(req, {
    destDir,
    allowedExt: new Set(['.mp4']),
    maxBytes: 10 * 1024 * 1024,
    targetBaseName: 'uploaded',
  })
  assert.equal(res.filename, 'clip.mp4')
  assert.equal(res.bytesWritten, payloadBytes.length)
  assert.deepEqual(fs.readFileSync(res.destPath), payloadBytes)
})

test('end-to-end Replace Studio API: synthetic video upload → analyze → manual re-cut → fallback export MP4 & ZIP', async () => {
  // 用 FFmpeg 合成一段 6 秒带音轨的两场景测试视频（0-3s 蓝色、3-6s 红色，触发明显场景切换）
  const synthPath = path.join(root, 'synthetic_6s.mp4')
  await runFfmpegArgs([
    '-y', '-hide_banner',
    '-f', 'lavfi', '-i', 'color=c=blue:s=320x240:r=24:d=3',
    '-f', 'lavfi', '-i', 'color=c=red:s=320x240:r=24:d=3',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6',
    '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0[v]',
    '-map', '[v]', '-map', '2:a',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '96k',
    synthPath,
  ])

  const app = new Hono()
  app.route('/api/v1/replace', replaceRoutes)

  // 1. 创建项目
  const createResp = await app.request('/api/v1/replace', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'E2E 合成测试项目' }),
  })
  assert.equal(createResp.status, 201)
  const createdJson: any = await createResp.json()
  const projectId = createdJson.data.id
  assert.ok(projectId > 0)

  // 2. 流式上传原片
  const boundary = '----E2EUploadBoundary'
  const mp4Buf = fs.readFileSync(synthPath)
  const formBody = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="sample.mp4"\r\nContent-Type: video/mp4\r\n\r\n`),
    mp4Buf,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ])
  const uploadResp = await app.request(`/api/v1/replace/${projectId}/source`, {
    method: 'POST',
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    body: formBody,
  })
  assert.equal(uploadResp.status, 200)
  const upJson: any = await uploadResp.json()
  assert.ok(Math.abs(upJson.data.duration_sec - 6.0) < 0.2)
  assert.equal(upJson.data.has_audio, true)

  // 3. 同步切镜分析（per_shot 模式应切出 ≥2 段）
  const analyzeResp = await app.request(`/api/v1/replace/${projectId}/analyze`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sync: true, max_segment_sec: 15, segment_mode: 'per_shot' }),
  })
  assert.equal(analyzeResp.status, 200)
  const analyzeJson: any = await analyzeResp.json()
  assert.ok(analyzeJson.data.segments.length >= 2, 'should detect scene cut around 3s')

  // 3.5 测试长段按当前时刻拆分为短段（并自动迁移角色绑定）
  const mergeAllResp = await app.request(`/api/v1/replace/${projectId}/segments`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ cut_points: [] }),
  })
  assert.equal(mergeAllResp.status, 200)
  const mergedOneSegId = ((await mergeAllResp.json()) as any).data.segments[0].id
  // 在 4.5s 处绑一个角色，然后从 3.0s 处切开，验证该角色自动迁移到第 2 段并平移 anchorTimeSec 为 1.5s
  await app.request(`/api/v1/replace/${projectId}/segments/${mergedOneSegId}/draw-character`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      bbox: [0.5, 0.1, 0.3, 0.7],
      new_name: '后段角色',
      orientation: 'front',
      anchor_time_sec: 4.5,
    }),
  })
  const splitResp = await app.request(`/api/v1/replace/${projectId}/segments/${mergedOneSegId}/split`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mode: 'at_time', time_sec: 3.0 }),
  })
  assert.equal(splitResp.status, 200)
  const splitJson: any = await splitResp.json()
  assert.equal(splitJson.data.split_count, 2)
  assert.equal(splitJson.data.segments[0].bindings.length, 0)
  assert.equal(splitJson.data.segments[1].bindings.length, 1)
  assert.equal(splitJson.data.segments[1].bindings[0].anchorTimeSec, 1.5)

  // 4. 手动改切点为 [2.5]（切成 0-2.5s 和 2.5-6.0s 两段）
  const recutResp = await app.request(`/api/v1/replace/${projectId}/segments`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ cut_points: [2.5] }),
  })
  assert.equal(recutResp.status, 200)
  const recutJson: any = await recutResp.json()
  assert.equal(recutJson.data.segments.length, 2)
  assert.equal(recutJson.data.segments[0].end_sec, 2.5)

  // 4.5 手动框选补人（新建角色自动裁图 + 自动推算左右站位）& 框选绑定已有角色
  const firstSegId = recutJson.data.segments[0].id
  // 4.4 按需抽取分段任意时刻高清原片帧（用于前端小图放大查看）
  const frameResp = await app.request(`/api/v1/replace/${projectId}/segments/${firstSegId}/frame?t=1.2`)
  assert.equal(frameResp.status, 200)
  const frameJson: any = await frameResp.json()
  assert.ok(frameJson.data.frame_path)
  assert.ok(fs.existsSync(path.join(root, frameJson.data.frame_path)), 'extracted HD frame JPEG must exist')
  const drawNewResp = await app.request(`/api/v1/replace/${projectId}/segments/${firstSegId}/draw-character`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      bbox: [0.68, 0.1, 0.28, 0.8],
      new_name: '右侧过肩女主',
      orientation: 'left',
      anchor_time_sec: 1.8,
    }),
  })
  assert.equal(drawNewResp.status, 200)
  const drawNewJson: any = await drawNewResp.json()
  assert.equal(drawNewJson.data.character.name, '右侧过肩女主')
  assert.ok(drawNewJson.data.character.thumb_path, 'should auto-crop character thumb from keyframe')
  assert.equal(drawNewJson.data.segment.bindings.length, 1)
  assert.equal(drawNewJson.data.segment.bindings[0].screenPosition, '右侧')
  assert.equal(drawNewJson.data.segment.bindings[0].orientation, 'left')
  assert.equal(drawNewJson.data.segment.bindings[0].anchorTimeSec, 1.8)

  // 用同一角色更新框位到左侧
  const drawUpdateResp = await app.request(`/api/v1/replace/${projectId}/segments/${firstSegId}/draw-character`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      bbox: [0.05, 0.12, 0.25, 0.78],
      character_id: drawNewJson.data.character.id,
      orientation: 'front_right',
    }),
  })
  assert.equal(drawUpdateResp.status, 200)
  const drawUpdateJson: any = await drawUpdateResp.json()
  assert.equal(drawUpdateJson.data.segment.bindings.length, 1)
  assert.equal(drawUpdateJson.data.segment.bindings[0].screenPosition, '左侧')

  // 5. 未传 confirm: true 提交视频替换必须被 400 拒绝
  const rejectResp = await app.request(`/api/v1/replace/${projectId}/video-takes`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ segment_ids: [recutJson.data.segments[0].id] }),
  })
  assert.equal(rejectResp.status, 400)

  // 5.5 AI 识别接口传入空 segment_ids 必须被 400 拒绝（防止未勾选误跑全片）
  const emptyDetectResp = await app.request(`/api/v1/replace/${projectId}/detect`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ segment_ids: [] }),
  })
  assert.equal(emptyDetectResp.status, 400)

  // 6. 费用预估接口返回单向输出计费秒数（全模态参考分镜复刻模式：零输入视频计费，省 50%）
  const estResp = await app.request(`/api/v1/replace/${projectId}/estimate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ segment_ids: recutJson.data.segments.map((s: any) => s.id) }),
  })
  assert.equal(estResp.status, 200)
  const estJson: any = await estResp.json()
  assert.equal(estJson.data.segmentCount, 2)
  assert.equal(estJson.data.inputVideoSec, 0)
  assert.equal(estJson.data.billingMode, 'reference_output_only')
  assert.ok(estJson.data.totalBilledSec >= 5 && estJson.data.totalBilledSec <= 8)

  // 7. 同步导出成片 MP4 + 分段 ZIP（全部回退原片）
  const exportResp = await app.request(`/api/v1/replace/${projectId}/export`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sync: true, include_zip: true }),
  })
  assert.equal(exportResp.status, 200)
  const expJson: any = await exportResp.json()
  const finalAbs = path.join(root, expJson.data.export_path)
  const zipAbs = path.join(root, expJson.data.export_zip_path)
  assert.ok(fs.existsSync(finalAbs), 'exported MP4 must exist')
  assert.ok(fs.existsSync(zipAbs), 'exported ZIP must exist')

  const exportedProbe = await probeSourceVideo(finalAbs)
  assert.equal(exportedProbe.hasAudio, true, 'exported MP4 must preserve source audio')
  assert.ok(
    Math.abs(exportedProbe.durationSec - upJson.data.duration_sec) < 0.08,
    `exported duration ${exportedProbe.durationSec}s should match source ${upJson.data.duration_sec}s within ~1-2 frames`,
  )

  // 8. Storage GC 活跃引用集合必须包含替换工作室资产
  const activeRefs = await collectActiveMediaReferences()
  assert.ok(activeRefs.has(expJson.data.export_path))
  assert.ok(activeRefs.has(upJson.data.source_path))
})

test('resolveHappyWanVideoConfig parses JSON-array ai_service_configs.model and picks highest priority active HappyWan', async () => {
  const ts = new Date().toISOString()
  db.insert(schema.aiServiceConfigs).values({
    serviceType: 'video',
    provider: 'aliyun',
    name: '阿里云百炼',
    baseUrl: 'https://ws-test.cn-beijing.maas.aliyuncs.com',
    apiKey: 'sk-aliyun-test',
    model: JSON.stringify(['happywan-prime']),
    priority: 100,
    isActive: true,
    createdAt: ts,
    updatedAt: ts,
  }).run()

  db.insert(schema.aiServiceConfigs).values({
    serviceType: 'video',
    provider: 'openai',
    name: '网关多模型',
    baseUrl: 'https://tokensatu.cn',
    apiKey: 'sk-gw-test',
    model: JSON.stringify(['seedance-2-5-260628', 'happywan-prime']),
    priority: 200,
    isActive: true,
    createdAt: ts,
    updatedAt: ts,
  }).run()

  const listed = await listAvailableHappyWanConfigs()
  assert.equal(listed.length, 2)
  assert.equal(listed[0].model, 'happywan-prime')
  assert.equal(listed[1].model, 'happywan-prime')

  const resolved = await resolveHappyWanVideoConfig()
  assert.ok(resolved)
  assert.equal(resolved.config.model, 'happywan-prime')
  assert.equal(resolved.config.provider, 'openai')
})

test('resumeInterruptedReplaceTasks recovers stale running jobJson and POST /:id/cancel-job clears job state', async () => {
  const ts = new Date().toISOString()
  const staleProject = db.insert(schema.replaceProjects).values({
    title: '僵尸任务恢复测试',
    jobJson: JSON.stringify({
      type: 'detect',
      status: 'running',
      progress: 13,
      message: '正在分析分段 #1 / 9…',
      updatedAt: ts,
    }),
    createdAt: ts,
    updatedAt: ts,
  }).returning().get()

  await resumeInterruptedReplaceTasks()

  const [afterResume] = await db.select().from(schema.replaceProjects)
    .where(eq(schema.replaceProjects.id, staleProject.id))
  assert.ok(afterResume?.jobJson)
  const parsedJob = JSON.parse(afterResume.jobJson!)
  assert.equal(parsedJob.status, 'failed')
  assert.match(parsedJob.message, /服务重启/)

  const app = new Hono()
  app.route('/api/v1/replace', replaceRoutes)
  const cancelResp = await app.request(`/api/v1/replace/${staleProject.id}/cancel-job`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  })
  assert.equal(cancelResp.status, 200)
  const cancelJson: any = await cancelResp.json()
  assert.equal(cancelJson.data.cancelled, true)
  assert.equal(cancelJson.data.project.job, null)
})

test('multi-episode Replace Studio defaults to merged (10-15s), isolates episode segments/files, and preserves shared bound characters across episodes', async () => {
  assert.equal(DEFAULT_REPLACE_SETTINGS.segmentMode, 'merged')

  const synthPath = path.join(root, 'synthetic_ep_4s.mp4')
  await runFfmpegArgs([
    '-y', '-hide_banner',
    '-f', 'lavfi', '-i', 'color=c=green:s=320x240:r=24:d=4',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '96k',
    synthPath,
  ])

  const app = new Hono()
  app.route('/api/v1/replace', replaceRoutes)

  // 1. 创建项目自动包含第 1 集
  const createResp = await app.request('/api/v1/replace', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: '多集跨集复用测试剧' }),
  })
  assert.equal(createResp.status, 201)
  const projectId = ((await createResp.json()) as any).data.id

  const detail1 = ((await (await app.request(`/api/v1/replace/${projectId}`)).json()) as any).data
  assert.equal(detail1.episodes.length, 1)
  assert.equal(detail1.episodes[0].episode_no, 1)
  const ep1Id = detail1.episodes[0].id

  // 2. 第 1 集上传并切镜 + 创建并配置目标角色
  const uploadToEp = async (eid: number) => {
    const boundary = `----EpBoundary${eid}`
    const mp4Buf = fs.readFileSync(synthPath)
    const formBody = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="ep${eid}.mp4"\r\nContent-Type: video/mp4\r\n\r\n`),
      mp4Buf,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ])
    return app.request(`/api/v1/replace/${projectId}/source?episode_id=${eid}`, {
      method: 'POST',
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      body: formBody,
    })
  }
  assert.equal((await uploadToEp(ep1Id)).status, 200)
  const an1 = await app.request(`/api/v1/replace/${projectId}/analyze`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sync: true, episode_id: ep1Id }),
  })
  assert.equal(an1.status, 200)

  const charCreate = await app.request(`/api/v1/replace/${projectId}/characters`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: '男主·林深',
      original_appearance: '黑色短发穿深蓝西装',
      target_description: '银发未来感青年',
    }),
  })
  assert.equal(charCreate.status, 201)
  const charId = ((await charCreate.json()) as any).data.id

  // 3. 新增第 2 集并上传切镜，确认第 1 集分段与全剧角色定妆 100% 保留
  const ep2Resp = await app.request(`/api/v1/replace/${projectId}/episodes`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  })
  assert.equal(ep2Resp.status, 201)
  const ep2 = ((await ep2Resp.json()) as any).data
  assert.equal(ep2.episode_no, 2)
  assert.equal(ep2.title, '第 2 集')

  assert.equal((await uploadToEp(ep2.id)).status, 200)
  const an2 = await app.request(`/api/v1/replace/${projectId}/analyze`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sync: true, episode_id: ep2.id }),
  })
  assert.equal(an2.status, 200)

  const viewEp1 = ((await (await app.request(`/api/v1/replace/${projectId}?episode_id=${ep1Id}`)).json()) as any).data
  const viewEp2 = ((await (await app.request(`/api/v1/replace/${projectId}?episode_id=${ep2.id}`)).json()) as any).data
  assert.equal(viewEp1.episodes.length, 2)
  assert.equal(viewEp1.segments.length, 1)
  assert.equal(viewEp2.segments.length, 1)
  assert.notEqual(viewEp1.segments[0].id, viewEp2.segments[0].id)
  // 两集共享同一个已建档角色
  assert.equal(viewEp2.characters.some((c: any) => c.id === charId && c.target_description === '银发未来感青年'), true)

  // 4. 删除第 2 集后，第 1 集与共享角色库完整保留；且禁止删除最后 1 集
  assert.equal((await app.request(`/api/v1/replace/${projectId}/episodes/${ep2.id}`, { method: 'DELETE' })).status, 200)
  assert.equal((await app.request(`/api/v1/replace/${projectId}/episodes/${ep1Id}`, { method: 'DELETE' })).status, 400)
  const afterDel = ((await (await app.request(`/api/v1/replace/${projectId}`)).json()) as any).data
  assert.equal(afterDel.episodes.length, 1)
  assert.equal(afterDel.segments.length, 1)
  assert.equal(afterDel.characters.some((c: any) => c.id === charId), true)
})

test('e-commerce wardrobe_only, actor+wardrobe+prop, pure product closeup prompts & draw-item API', async () => {
  const { buildHappyWanStoryboardReferencePrompt } = await import('../src/services/replace/prompt-builder.ts')
  // 1. 角色 + 服装 + 手持商品（分镜复刻全模态参考模式，零 reference_video）
  const ecomPrompt = buildHappyWanStoryboardReferencePrompt({
    durationSec: 6,
    aspectRatio: '9:16',
    audioOutputMode: 'native_voice',
    characters: [
      {
        characterId: 10,
        name: '女主播',
        replaceEnabled: true,
        replaceMode: 'wardrobe_only',
        originalAppearance: '穿灰色T恤长发女性',
        screenPosition: '居中',
      },
    ],
    items: [
      {
        itemId: 101,
        itemType: 'wardrobe',
        name: '米白法式连衣裙',
        originalDescription: '灰色短袖T恤',
        boundCharacterId: 10,
        boundCharacterName: '女主播',
        replaceEnabled: true,
        targetImagePath: 'static/replace/1/targets/dress_101.png',
        targetDescription: '亚麻收腰连衣裙，珍珠纽扣',
      },
      {
        itemId: 102,
        itemType: 'prop',
        name: '极简磨砂保温杯',
        originalDescription: '白色塑料水杯',
        boundCharacterId: 10,
        boundCharacterName: '女主播',
        replaceEnabled: true,
        targetImagePath: 'static/replace/1/targets/cup_102.png',
        targetDescription: '哑光银色圆柱形保温杯',
      },
    ],
  })
  assert.deepEqual(ecomPrompt.referenceVideoUrls, [])
  assert.deepEqual(ecomPrompt.referenceImageUrls, [
    'static/replace/1/targets/dress_101.png',
    'static/replace/1/targets/cup_102.png',
  ])
  assert.match(ecomPrompt.prompt, /@图片1/)
  assert.match(ecomPrompt.prompt, /米白法式连衣裙/)
  assert.match(ecomPrompt.prompt, /极简磨砂保温杯/)
  assert.match(ecomPrompt.prompt, /@图片2/)

  // 2. 纯桌面商品特写（无人物，仅商品道具）
  const pureProduct = buildHappyWanStoryboardReferencePrompt({
    durationSec: 4,
    aspectRatio: '9:16',
    audioOutputMode: 'external_dub_sync',
    characters: [],
    items: [
      {
        itemId: 201,
        itemType: 'prop',
        name: '新款面霜瓶',
        originalDescription: '桌上的蓝色面霜罐',
        screenPosition: '居中',
        replaceEnabled: true,
        targetImagePath: 'static/replace/1/targets/cream_201.png',
        targetDescription: '金色磨砂玻璃面霜瓶',
      },
    ],
  })
  assert.deepEqual(pureProduct.referenceVideoUrls, [])
  assert.deepEqual(pureProduct.referenceImageUrls, ['static/replace/1/targets/cream_201.png'])
  assert.match(pureProduct.prompt, /新款面霜瓶/)

  // 3. 端到端 API：创建服装/道具 + 框选商品 + 预览提示词
  const synthPath = path.join(root, 'synthetic_ecom_4s.mp4')
  await runFfmpegArgs([
    '-y', '-hide_banner',
    '-f', 'lavfi', '-i', 'color=c=white:s=320x240:r=24:d=4',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    synthPath,
  ])
  const app = new Hono()
  app.route('/api/v1/replace', replaceRoutes)
  const projId = ((await (await app.request('/api/v1/replace', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: '电商服装道具测试' }),
  })).json()) as any).data.id

  const boundary = '----EcomBoundary'
  const formBody = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="ad.mp4"\r\nContent-Type: video/mp4\r\n\r\n`),
    fs.readFileSync(synthPath),
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ])
  assert.equal((await app.request(`/api/v1/replace/${projId}/source`, {
    method: 'POST',
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    body: formBody,
  })).status, 200)
  const anJson: any = await (await app.request(`/api/v1/replace/${projId}/analyze`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sync: true }),
  })).json()
  const segId = anJson.data.segments[0].id

  const drawItemResp = await app.request(`/api/v1/replace/${projId}/segments/${segId}/draw-item`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      bbox: [0.35, 0.3, 0.3, 0.4],
      item_type: 'prop',
      new_name: '极简保温杯',
      original_description: '桌面白色杯子',
      anchor_time_sec: 1.0,
    }),
  })
  assert.equal(drawItemResp.status, 200)
  const drawItemJson: any = await drawItemResp.json()
  assert.equal(drawItemJson.data.item.name, '极简保温杯')
  assert.ok(drawItemJson.data.item.thumb_path)

  await app.request(`/api/v1/replace/${projId}/items/${drawItemJson.data.item.id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ target_description: '哑光银色保温杯，黑色旋盖' }),
  })

  const previewJson: any = await (await app.request(`/api/v1/replace/${projId}/segments/${segId}/prompt-preview`)).json()
  assert.deepEqual(previewJson.data.referenceVideoUrls, [])
  assert.match(previewJson.data.prompt, /极简保温杯/)
  assert.match(previewJson.data.prompt, /关键实体道具【极简保温杯】/)
})
