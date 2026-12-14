/**
 * 替换工作室 FFmpeg 媒体处理服务
 *
 * 负责：
 * - 原片探测（时长、帧率、宽高、画幅比、音轨）
 * - 智能切镜检测（select='gt(scene, threshold)',showinfo）
 * - 统一编码参数精确切段（cutSegmentClip）与生成结果归一化（normalizeVideoTake）
 * - 音轨抽取（extractSourceAudio）、代表关键帧抽取、三帧拼图、3×3 审片拼图
 * - 成片无缝拼接 + 原音轨混流（concatSegmentsAndMuxAudio）
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import sharp from 'sharp'
import { v4 as uuid } from 'uuid'
import { checkFfmpegSuite, ffmpeg, ffmpegPath } from '../../utils/ffmpeg.js'
import { DATA_ROOT, STORAGE_ROOT } from '../../utils/paths.js'
import { generateImageThumb } from '../../utils/storage.js'
import { decideDurationFix } from './segment-planner.js'
import type { DurationFixDecision, ReplaceSubShot } from './types.js'

/** 切段与归一化共享编码参数，保证最终 concat demuxer 可直接流复制 */
export const REPLACE_VIDEO_CODEC_ARGS = [
  '-c:v', 'libx264',
  '-preset', 'veryfast',
  '-crf', '18',
  '-pix_fmt', 'yuv420p',
  '-movflags', '+faststart',
  '-an',
] as const

export interface SourceVideoProbe {
  durationSec: number
  fps: number
  /** HappyWan reference_video 要求帧率 ∈ [24, 60] */
  workingFps: number
  width: number
  height: number
  aspectRatio: string
  hasAudio: boolean
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000
}

function toEven(n: number, fallback: number): number {
  const v = Math.round(Number(n) || fallback)
  return Math.max(2, v % 2 === 0 ? v : v - 1)
}

function parseFrameRate(raw?: string): number {
  if (!raw) return 24
  const parts = String(raw).split('/')
  if (parts.length === 2) {
    const a = Number(parts[0])
    const b = Number(parts[1])
    if (Number.isFinite(a) && Number.isFinite(b) && b > 0) return a / b
  }
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? n : 24
}

export function inferAspectRatio(width: number, height: number): string {
  if (!width || !height) return '16:9'
  const r = width / height
  const candidates: Array<[string, number]> = [
    ['21:9', 21 / 9],
    ['16:9', 16 / 9],
    ['4:3', 4 / 3],
    ['1:1', 1],
    ['3:4', 3 / 4],
    ['9:16', 9 / 16],
  ]
  let best = '16:9'
  let bestDiff = Infinity
  for (const [label, val] of candidates) {
    const diff = Math.abs(r - val)
    if (diff < bestDiff) {
      bestDiff = diff
      best = label
    }
  }
  return best
}

async function ensureFfmpegAvailable() {
  const suite = await checkFfmpegSuite()
  if (!suite.ffmpeg || !suite.ffprobe) {
    throw new Error('FFmpeg/FFprobe 不可用，请检查内置二进制或设置 FFMPEG_BIN / FFPROBE_BIN')
  }
}

export function runFfmpegArgs(args: string[]): Promise<{ stderr: string }> {
  const bin = ffmpegPath
  if (!bin) return Promise.reject(new Error('FFmpeg 路径未解析'))
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true })
    let stderr = ''
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString()
      if (stderr.length > 512_000) stderr = stderr.slice(-256_000)
    })
    child.on('error', reject)
    child.on('close', (code: number | null) => {
      if (code === 0) resolve({ stderr })
      else reject(new Error(`FFmpeg 退出码 ${code}: ${stderr.slice(-600)}`))
    })
  })
}

export async function probeSourceVideo(absPath: string): Promise<SourceVideoProbe> {
  await ensureFfmpegAvailable()
  return new Promise((resolve, reject) => {
    ffmpeg.ffprobe(absPath, (err, meta) => {
      if (err) return reject(new Error(`无法解析视频文件: ${err.message}`))
      const vStream = (meta?.streams || []).find(s => s.codec_type === 'video')
      const aStream = (meta?.streams || []).find(s => s.codec_type === 'audio')
      if (!vStream) return reject(new Error('该文件不包含视频流'))

      const width = toEven(Number(vStream.width || 1280), 1280)
      const height = toEven(Number(vStream.height || 720), 720)
      const fpsRaw = parseFrameRate(vStream.avg_frame_rate && vStream.avg_frame_rate !== '0/0'
        ? vStream.avg_frame_rate
        : vStream.r_frame_rate)
      const fps = Math.round(fpsRaw * 100) / 100
      const workingFps = Math.min(60, Math.max(24, Math.round(fpsRaw || 24)))
      const durCandidates = [Number(meta?.format?.duration), Number(vStream.duration)]
      const durationSec = round3(durCandidates.find(d => Number.isFinite(d) && d > 0) || 0)
      resolve({
        durationSec,
        fps,
        workingFps,
        width,
        height,
        aspectRatio: inferAspectRatio(width, height),
        hasAudio: Boolean(aStream),
      })
    })
  })
}

/**
 * 智能切镜检测：使用 FFmpeg scene 变化阈值 + showinfo 解析真实切镜时间戳
 */
export async function detectSceneCuts(absPath: string, threshold = 0.22): Promise<number[]> {
  await ensureFfmpegAvailable()
  const clampedThreshold = Math.min(0.85, Math.max(0.1, Number(threshold) || 0.22))
  const { stderr } = await runFfmpegArgs([
    '-hide_banner',
    '-i', absPath,
    '-vf', `select='gt(scene,${clampedThreshold.toFixed(2)})',showinfo`,
    '-vsync', 'vfr',
    '-f', 'null',
    '-',
  ])
  const cuts: number[] = []
  const re = /pts_time:\s*([0-9]+(?:\.[0-9]+)?)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(stderr)) !== null) {
    const t = round3(Number(m[1]))
    if (Number.isFinite(t) && t > 0) cuts.push(t)
  }
  return Array.from(new Set(cuts)).sort((a, b) => a - b)
}

/**
 * 抽取原片完整音轨为 AAC M4A（用于最终成片精确回铺）
 */
export async function extractSourceAudio(absSourcePath: string, absAudioOut: string): Promise<boolean> {
  await ensureFfmpegAvailable()
  await fsp.mkdir(path.dirname(absAudioOut), { recursive: true })
  try {
    await runFfmpegArgs([
      '-y', '-hide_banner',
      '-i', absSourcePath,
      '-vn',
      '-c:a', 'aac',
      '-b:a', '192k',
      absAudioOut,
    ])
    return fs.existsSync(absAudioOut) && fs.statSync(absAudioOut).size > 0
  } catch {
    return false
  }
}

/**
 * 精确重编码切段（与 normalizeVideoTake 共用编码参数，保障无接缝流复制拼接）
 */
export async function cutSegmentClip(
  absSourcePath: string,
  absClipOut: string,
  opts: { startSec: number; endSec: number; width: number; height: number; fps: number },
): Promise<void> {
  await ensureFfmpegAvailable()
  await fsp.mkdir(path.dirname(absClipOut), { recursive: true })
  const duration = Math.max(0.1, round3(opts.endSec - opts.startSec))
  const w = toEven(opts.width, 1280)
  const h = toEven(opts.height, 720)
  const fps = Math.min(60, Math.max(24, Math.round(opts.fps || 24)))
  const vf = `fps=${fps},scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:black,setsar=1`

  await runFfmpegArgs([
    '-y', '-hide_banner',
    '-ss', opts.startSec.toFixed(3),
    '-i', absSourcePath,
    '-t', duration.toFixed(3),
    '-vf', vf,
    ...REPLACE_VIDEO_CODEC_ARGS,
    absClipOut,
  ])
}

/**
 * 抽取分段代表关键帧（默认取开场 0.08s 处清晰帧，匹配首帧定妆需求）
 */
export async function extractSegmentKeyframe(
  absClipPath: string,
  absJpgOut: string,
  offsetSec = 0.08,
): Promise<void> {
  await ensureFfmpegAvailable()
  await fsp.mkdir(path.dirname(absJpgOut), { recursive: true })
  try {
    await runFfmpegArgs([
      '-y', '-hide_banner',
      '-ss', Math.max(0, offsetSec).toFixed(3),
      '-i', absClipPath,
      '-frames:v', '1',
      '-q:v', '2',
      absJpgOut,
    ])
  } catch {
    await runFfmpegArgs([
      '-y', '-hide_banner',
      '-i', absClipPath,
      '-frames:v', '1',
      '-q:v', '2',
      absJpgOut,
    ])
  }
  // 顺手生成缩略图（若位于 DATA_ROOT/static 下）
  const rel = path.relative(DATA_ROOT, absJpgOut).replace(/\\/g, '/')
  if (rel.startsWith('static/')) {
    await generateImageThumb(rel).catch(() => {})
  }
}

/**
 * 构建三帧横拼图（开场 10% | 中段 50% | 收尾 90%），用于视觉 LLM 识别人物、朝向与场景
 */
export async function buildSegmentThreeFrameStrip(
  absClipPath: string,
  durationSec: number,
  absOutJpg: string,
): Promise<string> {
  await ensureFfmpegAvailable()
  await fsp.mkdir(path.dirname(absOutJpg), { recursive: true })
  const tempDir = path.join(STORAGE_ROOT, 'temp')
  await fsp.mkdir(tempDir, { recursive: true })
  const ratios = [0.1, 0.5, 0.9]
  const tmpFrames: string[] = []
  try {
    for (let i = 0; i < ratios.length; i++) {
      const t = Math.max(0, Math.min(Math.max(0.05, durationSec - 0.08), durationSec * ratios[i]))
      const framePath = path.join(tempDir, `rep3_${uuid()}_${i}.jpg`)
      await runFfmpegArgs([
        '-y', '-hide_banner',
        '-ss', t.toFixed(3),
        '-i', absClipPath,
        '-frames:v', '1',
        '-vf', 'scale=480:-2',
        '-q:v', '4',
        framePath,
      ])
      tmpFrames.push(framePath)
    }

    const metas = await Promise.all(tmpFrames.map(f => sharp(f).metadata()))
    const tileW = metas[0]?.width || 480
    const tileH = metas[0]?.height || 270
    const buffers = await Promise.all(
      tmpFrames.map(f => sharp(f).resize(tileW, tileH, { fit: 'cover' }).toBuffer()),
    )
    await sharp({
      create: {
        width: tileW * 3,
        height: tileH,
        channels: 3,
        background: { r: 16, g: 16, b: 16 },
      },
    })
      .composite([
        { input: buffers[0], left: 0, top: 0 },
        { input: buffers[1], left: tileW, top: 0 },
        { input: buffers[2], left: tileW * 2, top: 0 },
      ])
      .jpeg({ quality: 82 })
      .toFile(absOutJpg)

    return absOutJpg
  } finally {
    await Promise.all(tmpFrames.map(f => fsp.rm(f, { force: true }).catch(() => {})))
  }
}

/**
 * 构建 3×3 审片网格图（用于可选的 AI 视觉质检）
 */
export async function buildContactSheet3x3(
  absVideoPath: string,
  durationSec: number,
  absOutJpg: string,
): Promise<string> {
  await ensureFfmpegAvailable()
  await fsp.mkdir(path.dirname(absOutJpg), { recursive: true })
  const fpsVal = Math.max(0.2, 9 / Math.max(1, durationSec)).toFixed(4)
  await runFfmpegArgs([
    '-y', '-hide_banner',
    '-i', absVideoPath,
    '-vf', `fps=${fpsVal},scale=280:-2,tile=3x3`,
    '-frames:v', '1',
    '-q:v', '5',
    absOutJpg,
  ])
  return absOutJpg
}

/**
 * 根据归一化 bbox 从关键帧裁出角色头像缩略图
 */
export async function cropCharacterThumb(
  absKeyframePath: string,
  bbox: [number, number, number, number] | undefined,
  absThumbOut: string,
): Promise<string> {
  await fsp.mkdir(path.dirname(absThumbOut), { recursive: true })
  const meta = await sharp(absKeyframePath).metadata()
  const imgW = meta.width || 1280
  const imgH = meta.height || 720
  if (bbox && bbox.length === 4) {
    const [bx, by, bw, bh] = bbox.map(Number)
    if (Number.isFinite(bx) && Number.isFinite(by) && Number.isFinite(bw) && Number.isFinite(bh) && bw > 0.03 && bh > 0.03) {
      // 向四周略扩 16% 留白，保留完整头顶发型与服装特征
      const padX = bw * 0.16
      const padY = bh * 0.16
      const left = Math.max(0, Math.floor((bx - padX) * imgW))
      const top = Math.max(0, Math.floor((by - padY) * imgH))
      const right = Math.min(imgW, Math.ceil((bx + bw + padX) * imgW))
      const bottom = Math.min(imgH, Math.ceil((by + bh + padY) * imgH))
      const width = Math.max(32, right - left)
      const height = Math.max(32, bottom - top)
      await sharp(absKeyframePath)
        .extract({ left, top, width, height })
        .resize(512, 640, { fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: 90 })
        .toFile(absThumbOut)
      return absThumbOut
    }
  }
  await sharp(absKeyframePath)
    .resize(640, 640, { fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 90 })
    .toFile(absThumbOut)
  return absThumbOut
}

/**
 * 从视频任意指定时刻（秒）抽出一帧并按 bbox 裁切角色头像缩略图
 */
export async function cropCharacterThumbFromVideoAtTime(
  absClipPath: string,
  timeSec: number,
  clipDurationSec: number,
  bbox: [number, number, number, number] | undefined,
  absThumbOut: string,
): Promise<string> {
  await ensureFfmpegAvailable()
  const tempDir = path.join(STORAGE_ROOT, 'temp')
  await fsp.mkdir(tempDir, { recursive: true })
  const safeTime = Math.min(Math.max(0, Number(timeSec) || 0), Math.max(0, clipDurationSec - 0.08))
  const framePath = path.join(tempDir, `rep_crop_frame_${uuid()}.jpg`)
  try {
    await runFfmpegArgs([
      '-y', '-hide_banner',
      '-ss', safeTime.toFixed(3),
      '-i', absClipPath,
      '-frames:v', '1',
      '-q:v', '2',
      framePath,
    ])
    return await cropCharacterThumb(framePath, bbox, absThumbOut)
  } finally {
    await fsp.rm(framePath, { force: true }).catch(() => {})
  }
}

/**
 * 零成本本地视觉大场景切换点检测（单次 FFmpeg 2fps 极小分辨率流式提取）：
 * - 对每个原子镜头取中点帧的 3×3 空间均值 RGB（27 维向量）
 * - 若镜头 i 与镜头 i-1 AND 镜头 i-2 的色彩/亮度距离均超过阈值（0.28），判定为跨场景硬断点
 *   （A-B-A-B 正反打对话因为 i 与 i-2 同背景，不会被误判为跨场景！）
 */
export async function detectHardSceneBreakCuts(
  absSourcePath: string,
  cutTimesSec: number[],
  totalDurationSec: number,
  distanceThreshold = 0.28,
): Promise<number[]> {
  if (!cutTimesSec.length) return []
  await ensureFfmpegAvailable()
  const bin = ffmpegPath
  if (!bin) return []

  const sampleFps = 2
  const w = 24
  const h = 15
  const frameBytes = w * h * 3

  const rawBuf = await new Promise<Buffer>((resolve, reject) => {
    const child = spawn(
      bin,
      [
        '-hide_banner', '-loglevel', 'error',
        '-i', absSourcePath,
        '-vf', `fps=${sampleFps},scale=${w}:${h}`,
        '-f', 'rawvideo',
        '-pix_fmt', 'rgb24',
        'pipe:1',
      ],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    )
    const chunks: Buffer[] = []
    child.stdout.on('data', (c: Buffer) => chunks.push(c))
    child.on('error', reject)
    child.on('close', (code: number | null) => {
      if (code === 0) resolve(Buffer.concat(chunks))
      else reject(new Error(`FFmpeg raw stream exit ${code}`))
    })
  }).catch(() => Buffer.alloc(0))

  const totalFrames = Math.floor(rawBuf.length / frameBytes)
  if (totalFrames < 2) return []

  const computeSignature = (timeSec: number): number[] => {
    const fIdx = Math.min(totalFrames - 1, Math.max(0, Math.floor(timeSec * sampleFps)))
    const base = fIdx * frameBytes
    // 3×3 空间网格 RGB 均值（27 维，范围 0..1）
    const vec = new Array<number>(27).fill(0)
    const counts = new Array<number>(9).fill(0)
    for (let y = 0; y < h; y++) {
      const gy = Math.min(2, Math.floor((y * 3) / h))
      for (let x = 0; x < w; x++) {
        const gx = Math.min(2, Math.floor((x * 3) / w))
        const cell = gy * 3 + gx
        const p = base + (y * w + x) * 3
        vec[cell * 3] += rawBuf[p] / 255
        vec[cell * 3 + 1] += rawBuf[p + 1] / 255
        vec[cell * 3 + 2] += rawBuf[p + 2] / 255
        counts[cell] += 1
      }
    }
    for (let c = 0; c < 9; c++) {
      const cnt = Math.max(1, counts[c])
      vec[c * 3] /= cnt
      vec[c * 3 + 1] /= cnt
      vec[c * 3 + 2] /= cnt
    }
    return vec
  }

  const l1Dist = (a: number[], b: number[]): number => {
    let sum = 0
    for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i])
    return sum / a.length
  }

  const cleanCuts = Array.from(new Set(cutTimesSec.filter(t => t > 0.05 && t < totalDurationSec - 0.05))).sort((a, b) => a - b)
  const bounds = [0, ...cleanCuts, totalDurationSec]
  const sigs: number[][] = []
  for (let i = 0; i < bounds.length - 1; i++) {
    const mid = (bounds[i] + bounds[i + 1]) / 2
    sigs.push(computeSignature(mid))
  }

  const hardBreaks: number[] = []
  for (let i = 1; i < sigs.length; i++) {
    const dPrev1 = l1Dist(sigs[i], sigs[i - 1])
    const dPrev2 = i >= 2 ? l1Dist(sigs[i], sigs[i - 2]) : dPrev1
    if (dPrev1 >= distanceThreshold && dPrev2 >= distanceThreshold) {
      hardBreaks.push(bounds[i])
    }
  }
  return hardBreaks
}

export interface TimestampedVisionFrame {
  frameIndex: number
  timeSec: number
  subShotIndex: number
  subShotLabel?: string
  base64: string
}

/**
 * 抽取用于视觉 LLM 识别的独立单帧：
 * - 若段内有多个子镜头（subShots.length > 1），每个子镜头精准抽 1 张中点帧（最多 8 张），确保每个镜头都被看到
 * - 否则按段长均匀抽 3~4 张独立单帧
 */
export async function extractTimestampedFramesForVision(
  absClipPath: string,
  durationSec: number,
  subShots?: ReplaceSubShot[],
): Promise<TimestampedVisionFrame[]> {
  await ensureFfmpegAvailable()
  const dur = Math.max(0.5, Number(durationSec) || 1)

  const plan: Array<{ timeSec: number; subShotIndex: number; label: string }> = []
  if (Array.isArray(subShots) && subShots.length > 1) {
    // 若子镜头超过 8 个，均匀抽样 8 个
    const step = subShots.length > 8 ? subShots.length / 8 : 1
    for (let k = 0; k < Math.min(8, subShots.length); k++) {
      const idx = Math.min(subShots.length - 1, Math.floor(k * step))
      const ss = subShots[idx]
      const mid = Math.round(((ss.startSec + ss.endSec) / 2) * 100) / 100
      const safeT = Math.min(Math.max(0.05, mid), Math.max(0.05, dur - 0.08))
      plan.push({
        timeSec: safeT,
        subShotIndex: idx,
        label: `S${idx + 1} ${ss.startSec.toFixed(1)}-${ss.endSec.toFixed(1)}s`,
      })
    }
  } else {
    const rawTimes = dur <= 3.5
      ? [Math.min(0.1, dur * 0.08), dur * 0.5, Math.max(0.1, dur - 0.12)]
      : [Math.min(0.1, dur * 0.05), dur * 0.35, dur * 0.68, Math.max(0.1, dur - 0.12)]
    const uniq = Array.from(
      new Set(rawTimes.map(t => Math.round(Math.min(Math.max(0, t), Math.max(0, dur - 0.08)) * 100) / 100)),
    ).sort((a, b) => a - b)
    uniq.forEach((t, i) => {
      plan.push({ timeSec: t, subShotIndex: 0, label: `F${i + 1} t=${t.toFixed(1)}s` })
    })
  }

  const tempDir = path.join(STORAGE_ROOT, 'temp')
  await fsp.mkdir(tempDir, { recursive: true })
  const out: TimestampedVisionFrame[] = []

  for (let i = 0; i < plan.length; i++) {
    const item = plan[i]
    const framePath = path.join(tempDir, `rep_tsf_${uuid()}_${i}.jpg`)
    try {
      await runFfmpegArgs([
        '-y', '-hide_banner',
        '-ss', item.timeSec.toFixed(3),
        '-i', absClipPath,
        '-frames:v', '1',
        '-vf', 'scale=640:-2',
        '-q:v', '4',
        framePath,
      ])
      if (!fs.existsSync(framePath)) continue
      const badgeW = Math.max(106, item.label.length * 8 + 16)
      const badgeSvg = Buffer.from(
        `<svg width="${badgeW}" height="26" xmlns="http://www.w3.org/2000/svg">` +
        `<rect x="0" y="0" width="${badgeW}" height="24" rx="4" fill="rgba(0,0,0,0.75)"/>` +
        `<text x="8" y="17" font-family="Arial,sans-serif" font-size="13" font-weight="bold" fill="#ffffff">${item.label}</text>` +
        `</svg>`,
      )
      const buf = await sharp(framePath)
        .composite([{ input: badgeSvg, left: 6, top: 6 }])
        .jpeg({ quality: 80 })
        .toBuffer()
      out.push({
        frameIndex: i + 1,
        timeSec: item.timeSec,
        subShotIndex: item.subShotIndex,
        subShotLabel: item.label,
        base64: buf.toString('base64'),
      })
    } finally {
      await fsp.rm(framePath, { force: true }).catch(() => {})
    }
  }
  return out
}

/**
 * 归一化 HappyWan 返回的替换视频：
 * 统一分辨率、帧率、像素格式并精确对齐原段时长
 */
export async function normalizeVideoTake(
  absRawVideo: string,
  absNormalizedOut: string,
  opts: { targetDurationSec: number; width: number; height: number; fps: number },
): Promise<{ actualDurationSec: number; decision: DurationFixDecision }> {
  await ensureFfmpegAvailable()
  await fsp.mkdir(path.dirname(absNormalizedOut), { recursive: true })

  const probe = await probeSourceVideo(absRawVideo)
  const actualDurationSec = probe.durationSec
  const decision = decideDurationFix(opts.targetDurationSec, actualDurationSec)

  const w = toEven(opts.width, 1280)
  const h = toEven(opts.height, 720)
  const fps = Math.min(60, Math.max(24, Math.round(opts.fps || 24)))
  const scalePad = `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:black,setsar=1`

  if (decision.mode === 'trim') {
    const needsTinyPad = actualDurationSec < opts.targetDurationSec
    const vf = needsTinyPad
      ? `fps=${fps},${scalePad},tpad=stop_mode=clone:stop_duration=0.25`
      : `fps=${fps},${scalePad}`
    await runFfmpegArgs([
      '-y', '-hide_banner',
      '-i', absRawVideo,
      '-vf', vf,
      '-t', opts.targetDurationSec.toFixed(3),
      ...REPLACE_VIDEO_CODEC_ARGS,
      absNormalizedOut,
    ])
  } else if (decision.mode === 'stretch') {
    const ptsFactor = (opts.targetDurationSec / Math.max(0.1, actualDurationSec)).toFixed(6)
    const vf = `setpts=${ptsFactor}*PTS,fps=${fps},${scalePad},tpad=stop_mode=clone:stop_duration=0.25`
    await runFfmpegArgs([
      '-y', '-hide_banner',
      '-i', absRawVideo,
      '-vf', vf,
      '-t', opts.targetDurationSec.toFixed(3),
      ...REPLACE_VIDEO_CODEC_ARGS,
      absNormalizedOut,
    ])
  } else {
    // mismatch：保留原始返回时长转码一份用于前端预览，不做强制拉伸
    const vf = `fps=${fps},${scalePad}`
    await runFfmpegArgs([
      '-y', '-hide_banner',
      '-i', absRawVideo,
      '-vf', vf,
      ...REPLACE_VIDEO_CODEC_ARGS,
      absNormalizedOut,
    ])
  }

  return { actualDurationSec, decision }
}

/**
 * 按片段顺序无缝拼接，并铺回原片音轨生成最终成片 MP4
 */
export async function concatSegmentsAndMuxAudio(opts: {
  segmentVideoAbsPaths: string[]
  absAudioPath?: string | null
  totalDurationSec: number
  absOutputMp4: string
}): Promise<void> {
  await ensureFfmpegAvailable()
  if (!opts.segmentVideoAbsPaths.length) {
    throw new Error('没有可拼接的视频片段')
  }
  await fsp.mkdir(path.dirname(opts.absOutputMp4), { recursive: true })
  const tempDir = path.join(STORAGE_ROOT, 'temp')
  await fsp.mkdir(tempDir, { recursive: true })

  const listPath = path.join(tempDir, `replace_concat_${uuid()}.txt`)
  const videoOnlyPath = path.join(tempDir, `replace_vonly_${uuid()}.mp4`)
  const listContent = opts.segmentVideoAbsPaths
    .map(p => `file '${p.replace(/'/g, "'\\''")}'`)
    .join('\n')
  await fsp.writeFile(listPath, listContent, 'utf8')

  try {
    // 1. 拼接纯视频流（因 cutClip 与 normalizeVideoTake 共用编码参数，优先 -c copy）
    try {
      await runFfmpegArgs([
        '-y', '-hide_banner',
        '-f', 'concat',
        '-safe', '0',
        '-i', listPath,
        '-c', 'copy',
        '-movflags', '+faststart',
        videoOnlyPath,
      ])
    } catch {
      // 兜底重编码拼接
      await runFfmpegArgs([
        '-y', '-hide_banner',
        '-f', 'concat',
        '-safe', '0',
        '-i', listPath,
        ...REPLACE_VIDEO_CODEC_ARGS,
        videoOnlyPath,
      ])
    }

    // 2. 铺回原片音轨（无音轨则直接落盘视频）
    const hasAudioFile = Boolean(opts.absAudioPath && fs.existsSync(opts.absAudioPath))
    if (hasAudioFile && opts.absAudioPath) {
      await runFfmpegArgs([
        '-y', '-hide_banner',
        '-i', videoOnlyPath,
        '-i', opts.absAudioPath,
        '-map', '0:v:0',
        '-map', '1:a:0',
        '-c:v', 'copy',
        '-c:a', 'aac',
        '-b:a', '192k',
        '-t', opts.totalDurationSec.toFixed(3),
        '-movflags', '+faststart',
        opts.absOutputMp4,
      ])
    } else {
      await fsp.copyFile(videoOnlyPath, opts.absOutputMp4)
    }
  } finally {
    await fsp.rm(listPath, { force: true }).catch(() => {})
    await fsp.rm(videoOnlyPath, { force: true }).catch(() => {})
  }
}
