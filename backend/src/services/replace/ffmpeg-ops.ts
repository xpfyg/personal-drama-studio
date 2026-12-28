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
import { eraseSubtitleStripRouteA } from './stroke-inpaint.js'
import { eraseSubtitleStripRouteB } from './subtitle-eraser-env.js'
import type {
  DurationFixDecision,
  ReplaceSubShot,
  ReplaceSubtitleEraseBox,
  ReplaceSubtitleEraseConfig,
  ReplaceSubtitleEraseMode,
} from './types.js'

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
 * 按输出扩展名匹配无错封装编码器，避免向 .wav/.mp3 误写原始 AAC 导致二次解码报错（FFmpeg exit 69）
 */
export function resolveExtractAudioCodecArgs(absAudioOut: string): string[] {
  const ext = path.extname(absAudioOut || '').toLowerCase()
  if (ext === '.wav') {
    return ['-c:a', 'pcm_s16le', '-ar', '48000', '-ac', '2']
  }
  if (ext === '.mp3') {
    return ['-c:a', 'libmp3lame', '-b:a', '192k', '-ar', '44100', '-ac', '2']
  }
  if (ext === '.flac') {
    return ['-c:a', 'flac']
  }
  return ['-c:a', 'aac', '-b:a', '192k']
}

/**
 * 抽取原片完整音轨（按目标后缀自动选择 PCM WAV / MP3 / AAC M4A 编码器）
 */
export async function extractSourceAudio(absSourcePath: string, absAudioOut: string): Promise<boolean> {
  await ensureFfmpegAvailable()
  await fsp.mkdir(path.dirname(absAudioOut), { recursive: true })
  try {
    await runFfmpegArgs([
      '-y', '-hide_banner',
      '-i', absSourcePath,
      '-vn',
      ...resolveExtractAudioCodecArgs(absAudioOut),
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
 * 统一分辨率、帧率、像素格式并精确对齐原段时长；
 * preserveAudio=true（模式 A native_voice）时保留并归一化原声轨（48kHz 立体声 AAC，同步变速/补齐），
 * preserveAudio=false（模式 B external_dub_sync）时剥离视频内音频供外部译制轨铺回。
 */
export async function normalizeVideoTake(
  absRawVideo: string,
  absNormalizedOut: string,
  opts: { targetDurationSec: number; width: number; height: number; fps: number; preserveAudio?: boolean },
): Promise<{ actualDurationSec: number; decision: DurationFixDecision; hasAudio: boolean }> {
  await ensureFfmpegAvailable()
  await fsp.mkdir(path.dirname(absNormalizedOut), { recursive: true })

  const probe = await probeSourceVideo(absRawVideo)
  const actualDurationSec = probe.durationSec
  const decision = decideDurationFix(opts.targetDurationSec, actualDurationSec)
  const keepAudio = Boolean(opts.preserveAudio)

  const w = toEven(opts.width, 1280)
  const h = toEven(opts.height, 720)
  const fps = Math.min(60, Math.max(24, Math.round(opts.fps || 24)))
  const scalePad = `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:black,setsar=1`
  const videoCodecOnly = [
    '-c:v', 'libx264',
    '-preset', 'veryfast',
    '-crf', '18',
    '-pix_fmt', 'yuv420p',
    '-movflags', '+faststart',
  ]

  if (!keepAudio) {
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
      const vf = `fps=${fps},${scalePad}`
      await runFfmpegArgs([
        '-y', '-hide_banner',
        '-i', absRawVideo,
        '-vf', vf,
        ...REPLACE_VIDEO_CODEC_ARGS,
        absNormalizedOut,
      ])
    }
    return { actualDurationSec, decision, hasAudio: false }
  }

  // preserveAudio = true：保留并归一化 HappyWan 原生音轨（48kHz stereo AAC）
  const targetStr = opts.targetDurationSec.toFixed(3)
  if (!probe.hasAudio) {
    // 偶发无音轨时补静音音轨，确保多段 concat 时音视频轨对齐不崩
    const vf = decision.mode === 'stretch'
      ? `setpts=${(opts.targetDurationSec / Math.max(0.1, actualDurationSec)).toFixed(6)}*PTS,fps=${fps},${scalePad},tpad=stop_mode=clone:stop_duration=0.25`
      : (decision.mode === 'trim' && actualDurationSec < opts.targetDurationSec
          ? `fps=${fps},${scalePad},tpad=stop_mode=clone:stop_duration=0.25`
          : `fps=${fps},${scalePad}`)
    await runFfmpegArgs([
      '-y', '-hide_banner',
      '-i', absRawVideo,
      '-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000',
      '-vf', vf,
      '-map', '0:v:0',
      '-map', '1:a:0',
      ...videoCodecOnly,
      '-c:a', 'aac', '-ar', '48000', '-ac', '2', '-b:a', '192k',
      ...(decision.mode === 'mismatch' ? ['-shortest'] : ['-t', targetStr]),
      absNormalizedOut,
    ])
    return { actualDurationSec, decision, hasAudio: true }
  }

  if (decision.mode === 'trim') {
    const needsTinyPad = actualDurationSec < opts.targetDurationSec
    const vf = needsTinyPad
      ? `fps=${fps},${scalePad},tpad=stop_mode=clone:stop_duration=0.25`
      : `fps=${fps},${scalePad}`
    const af = needsTinyPad ? 'aresample=48000,apad=pad_dur=0.3' : 'aresample=48000'
    await runFfmpegArgs([
      '-y', '-hide_banner',
      '-i', absRawVideo,
      '-vf', vf,
      '-af', af,
      '-t', targetStr,
      ...videoCodecOnly,
      '-c:a', 'aac', '-ar', '48000', '-ac', '2', '-b:a', '192k',
      absNormalizedOut,
    ])
  } else if (decision.mode === 'stretch') {
    const ptsFactor = opts.targetDurationSec / Math.max(0.1, actualDurationSec)
    const tempo = Math.min(1.5, Math.max(0.65, actualDurationSec / Math.max(0.1, opts.targetDurationSec)))
    const vf = `setpts=${ptsFactor.toFixed(6)}*PTS,fps=${fps},${scalePad},tpad=stop_mode=clone:stop_duration=0.25`
    const af = `atempo=${tempo.toFixed(6)},aresample=48000,apad=pad_dur=0.3`
    await runFfmpegArgs([
      '-y', '-hide_banner',
      '-i', absRawVideo,
      '-vf', vf,
      '-af', af,
      '-t', targetStr,
      ...videoCodecOnly,
      '-c:a', 'aac', '-ar', '48000', '-ac', '2', '-b:a', '192k',
      absNormalizedOut,
    ])
  } else {
    const vf = `fps=${fps},${scalePad}`
    await runFfmpegArgs([
      '-y', '-hide_banner',
      '-i', absRawVideo,
      '-vf', vf,
      '-af', 'aresample=48000',
      ...videoCodecOnly,
      '-c:a', 'aac', '-ar', '48000', '-ac', '2', '-b:a', '192k',
      absNormalizedOut,
    ])
  }

  return { actualDurationSec, decision, hasAudio: true }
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

function escapeAssFilterPath(p: string): string {
  return p
    .replace(/\\/g, '/')
    .replace(/:/g, '\\:')
    .replace(/'/g, "'\\\\\\''")
}

/**
 * 拼接多段音频文件为单一音轨（用于超长视频分段翻配后的音轨合并）
 */
export async function concatAudioFiles(absAudioPaths: string[], absAudioOut: string): Promise<void> {
  await ensureFfmpegAvailable()
  if (!absAudioPaths.length) throw new Error('没有可拼接的音频文件')
  await fsp.mkdir(path.dirname(absAudioOut), { recursive: true })
  if (absAudioPaths.length === 1) {
    await runFfmpegArgs([
      '-y', '-hide_banner',
      '-i', absAudioPaths[0],
      '-c:a', 'aac',
      '-ar', '44100',
      '-b:a', '192k',
      absAudioOut,
    ])
    return
  }
  const inputs: string[] = []
  const labels: string[] = []
  absAudioPaths.forEach((p, idx) => {
    inputs.push('-i', p)
    labels.push(`[${idx}:a:0]`)
  })
  const filterComplex = `${labels.join('')}concat=n=${absAudioPaths.length}:v=0:a=1[outa]`
  await runFfmpegArgs([
    '-y', '-hide_banner',
    ...inputs,
    '-filter_complex', filterComplex,
    '-map', '[outa]',
    '-c:a', 'aac',
    '-ar', '44100',
    '-b:a', '192k',
    absAudioOut,
  ])
}

export interface AudioSilenceInterval {
  start: number
  end: number
  mid: number
  dur: number
}

export interface VocalSpeechBurst {
  startSec: number
  endSec: number
  durationSec: number
  peakSec: number
  prominenceDb: number
  score: number
}

/**
 * 从视频中提取 260Hz–3400Hz 人声核心频段单声道 8kHz 16-bit PCM 波形
 * （过滤低频 BGM 鼓点贝斯与高频环境噪，用于精准识别人物说话时间段）
 */
export async function extractVocalBandPcm8k(absMediaPath: string, maxSeconds = 1200): Promise<Int16Array> {
  try {
    await ensureFfmpegAvailable()
    const bin = ffmpegPath
    if (!bin || !fs.existsSync(absMediaPath)) return new Int16Array(0)
    const maxBytes = Math.max(16_000, Math.round(maxSeconds * 8000 * 2))

    return await new Promise<Int16Array>((resolve) => {
      const child = spawn(bin, [
        '-hide_banner',
        '-loglevel', 'error',
        '-t', String(maxSeconds),
        '-i', absMediaPath,
        '-vn',
        '-af', 'highpass=f=260,lowpass=f=3400',
        '-ac', '1',
        '-ar', '8000',
        '-f', 's16le',
        'pipe:1',
      ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })

      const chunks: Buffer[] = []
      let totalBytes = 0
      child.stdout.on('data', (chunk: Buffer) => {
        if (totalBytes >= maxBytes) return
        const remain = maxBytes - totalBytes
        const slice = chunk.length > remain ? chunk.subarray(0, remain) : chunk
        chunks.push(slice)
        totalBytes += slice.length
      })
      child.on('error', () => resolve(new Int16Array(0)))
      child.on('close', () => {
        if (totalBytes < 800) {
          resolve(new Int16Array(0))
          return
        }
        const merged = Buffer.concat(chunks, totalBytes)
        const evenLen = merged.length - (merged.length % 2)
        const out = new Int16Array(evenLen / 2)
        for (let i = 0; i < out.length; i++) {
          out[i] = merged.readInt16LE(i * 2)
        }
        resolve(out)
      })
    })
  } catch {
    return new Int16Array(0)
  }
}

/**
 * 基于人声频段（260Hz–3400Hz）50ms RMS 能量包络与 ±3s 局部动态 BGM 底噪剥离，
 * 识别视频中真实的人物说话区间及每句台词的人声能量峰值时刻
 */
export function analyzeVocalSpeechBurstsFromPcm(
  samples: Int16Array,
  sampleRate = 8000,
): VocalSpeechBurst[] {
  const hop = Math.max(160, Math.round(sampleRate * 0.05)) // 50ms/帧
  const frameSec = hop / sampleRate
  const nFrames = Math.floor(samples.length / hop)
  if (nFrames < 6) return []

  const db = new Float32Array(nFrames)
  for (let i = 0; i < nFrames; i++) {
    let sum = 0
    const base = i * hop
    for (let j = 0; j < hop; j++) {
      const v = samples[base + j] / 32768
      sum += v * v
    }
    db[i] = 10 * Math.log10(sum / hop + 1e-10)
  }

  const sortedDb = Array.from(db).sort((a, b) => a - b)
  const p85Db = sortedDb[Math.floor(sortedDb.length * 0.85)]
  // 全片人声频段能量极低（纯静音或纯低频无对白底噪），直接返回空列表
  if (!Number.isFinite(p85Db) || p85Db <= -52) return []

  // ±3.0s 滑动窗口 25% 分位数作为局部动态 BGM 底噪基线
  const halfWin = Math.min(60, Math.max(8, Math.floor(nFrames / 4)))
  const prom = new Float32Array(nFrames)
  for (let i = 0; i < nFrames; i++) {
    const lo = Math.max(0, i - halfWin)
    const hi = Math.min(nFrames - 1, i + halfWin)
    const slice: number[] = []
    for (let k = lo; k <= hi; k++) slice.push(db[k])
    slice.sort((a, b) => a - b)
    const floor = slice[Math.floor(slice.length * 0.25)]
    prom[i] = db[i] - floor
  }

  const minAbsDb = Math.max(-50, p85Db - 20)

  const extractWithThreshold = (promThreshDb: number, minBurstSec: number): VocalSpeechBurst[] => {
    const active = new Uint8Array(nFrames)
    for (let i = 0; i < nFrames; i++) {
      if (db[i] >= minAbsDb && prom[i] >= promThreshDb) active[i] = 1
    }
    // 桥接 <= 250ms 的字词停顿间隙
    const maxGapFrames = Math.max(2, Math.round(0.25 / frameSec))
    let gap = 0
    for (let i = 0; i < nFrames; i++) {
      if (active[i]) {
        if (gap > 0 && gap <= maxGapFrames) {
          for (let k = i - gap; k < i; k++) active[k] = 1
        }
        gap = 0
      } else {
        gap += 1
      }
    }

    const out: VocalSpeechBurst[] = []
    let st = -1
    for (let i = 0; i <= nFrames; i++) {
      if (i < nFrames && active[i]) {
        if (st < 0) st = i
      } else if (st >= 0) {
        const len = i - st
        const durSec = len * frameSec
        if (durSec >= minBurstSec) {
          // 避开段首/段尾 0.1s 渐入渐出边沿，在核心说话段找能量峰值
          const innerLo = len >= 6 ? st + 2 : st
          const innerHi = len >= 6 ? i - 2 : i
          let peakIdx = Math.floor((st + i) / 2)
          let peakDb = -Infinity
          let sumProm = 0
          for (let k = st; k < i; k++) sumProm += prom[k]
          for (let k = innerLo; k < innerHi; k++) {
            if (db[k] > peakDb) {
              peakDb = db[k]
              peakIdx = k
            }
          }
          const avgProm = sumProm / len
          const score = avgProm * Math.min(2.2, Math.sqrt(durSec))
          out.push({
            startSec: round3(st * frameSec),
            endSec: round3(i * frameSec),
            durationSec: round3(durSec),
            peakSec: round3((peakIdx + 0.5) * frameSec),
            prominenceDb: round3(avgProm),
            score: round3(score),
          })
        }
        st = -1
      }
    }
    return out
  }

  let bursts = extractWithThreshold(3.2, 0.4)
  if (bursts.length < 2) {
    // 强 BGM 或低声细语场景放宽突显度阈值再检一次
    const relaxed = extractWithThreshold(2.0, 0.35)
    if (relaxed.length > bursts.length) bursts = relaxed
  }
  if (bursts.length > 0) return bursts

  // 兜底：若全片为无停顿紧凑口播（p85Db > -48 且无静音底噪可减），在平滑人声能量曲线上定位局部波峰
  if (p85Db > -48) {
    const smooth = new Float32Array(nFrames)
    for (let i = 0; i < nFrames; i++) {
      let s = 0
      let c = 0
      for (let k = Math.max(0, i - 2); k <= Math.min(nFrames - 1, i + 2); k++) {
        s += db[k]
        c += 1
      }
      smooth[i] = s / c
    }
    const minSpacingFrames = Math.max(12, Math.floor(nFrames / 8))
    const peaks: Array<{ idx: number; val: number }> = []
    for (let i = 2; i < nFrames - 2; i++) {
      if (smooth[i] < minAbsDb) continue
      if (smooth[i] >= smooth[i - 1] && smooth[i] >= smooth[i + 1]) {
        peaks.push({ idx: i, val: smooth[i] })
      }
    }
    peaks.sort((a, b) => b.val - a.val)
    const chosen: Array<{ idx: number; val: number }> = []
    for (const p of peaks) {
      if (chosen.some(c => Math.abs(c.idx - p.idx) < minSpacingFrames)) continue
      chosen.push(p)
      if (chosen.length >= 6) break
    }
    if (!chosen.length) {
      // 单峰持续音（如极短连续测试音频）：取全局最高人声能量帧
      let bestIdx = Math.floor(nFrames / 2)
      let bestVal = -Infinity
      for (let i = 1; i < nFrames - 1; i++) {
        if (smooth[i] > bestVal) {
          bestVal = smooth[i]
          bestIdx = i
        }
      }
      chosen.push({ idx: bestIdx, val: bestVal })
    }
    return chosen
      .sort((a, b) => a.idx - b.idx)
      .map(p => {
        const peakSec = round3((p.idx + 0.5) * frameSec)
        const startSec = round3(Math.max(0, peakSec - 0.35))
        const endSec = round3(Math.min(nFrames * frameSec, peakSec + 0.35))
        return {
          startSec,
          endSec,
          durationSec: round3(Math.max(0.2, endSec - startSec)),
          peakSec,
          prominenceDb: 2.0,
          score: round3(Math.max(1, p.val + 60)),
        }
      })
  }

  return []
}

/**
 * 从视频音轨的 260Hz–3400Hz 人声波段识别真实人物说话区间与峰值时刻
 */
export async function detectVocalSpeechBursts(absMediaPath: string): Promise<VocalSpeechBurst[]> {
  const pcm = await extractVocalBandPcm8k(absMediaPath)
  if (!pcm.length) return []
  return analyzeVocalSpeechBurstsFromPcm(pcm, 8000)
}

/**
 * 探测原片音轨中的自然气口与静音停顿区间（用于视频翻配分块时避免在说话字词中间硬切）
 */
export async function detectAudioSilences(
  absMediaPath: string,
  totalDurationSec?: number,
  noiseDb = -30,
  minSilenceSec = 0.2,
): Promise<AudioSilenceInterval[]> {
  try {
    await ensureFfmpegAvailable()
    const { stderr } = await runFfmpegArgs([
      '-hide_banner',
      '-i', absMediaPath,
      '-vn',
      '-af', `silencedetect=noise=${noiseDb}dB:d=${minSilenceSec}`,
      '-f', 'null',
      '-',
    ])
    const intervals: AudioSilenceInterval[] = []
    let openStart: number | null = null
    for (const line of stderr.split(/\r?\n/)) {
      const mStart = /silence_start:\s*([0-9]+(?:\.[0-9]+)?)/.exec(line)
      if (mStart) {
        openStart = round3(Number(mStart[1]))
        continue
      }
      const mEnd = /silence_end:\s*([0-9]+(?:\.[0-9]+)?)/.exec(line)
      if (mEnd && openStart !== null) {
        const end = round3(Number(mEnd[1]))
        if (end > openStart) {
          intervals.push({
            start: openStart,
            end,
            mid: round3((openStart + end) / 2),
            dur: round3(end - openStart),
          })
        }
        openStart = null
      }
    }
    if (openStart !== null && totalDurationSec && totalDurationSec > openStart) {
      const end = round3(totalDurationSec)
      intervals.push({
        start: openStart,
        end,
        mid: round3((openStart + end) / 2),
        dur: round3(end - openStart),
      })
    }
    return intervals.sort((a, b) => a.start - b.start)
  } catch {
    return []
  }
}

/**
 * 按静音气口中点规划分块窗口，保证每段起止精确闭合且不切在台词中间
 */
export function planSilenceAwareChunks(opts: {
  totalDurationSec: number
  silences: AudioSilenceInterval[]
  targetChunkSec: number
  minChunkSec: number
  maxChunkSec: number
}): Array<{ startSec: number; endSec: number }> {
  const total = round3(Math.max(0.1, opts.totalDurationSec))
  if (total <= opts.maxChunkSec) {
    return [{ startSec: 0, endSec: total }]
  }

  const chunks: Array<{ startSec: number; endSec: number }> = []
  let cursor = 0

  while (total - cursor > opts.maxChunkSec) {
    const ideal = cursor + opts.targetChunkSec
    const winMin = cursor + opts.minChunkSec
    const winMax = Math.min(total - 6, cursor + opts.maxChunkSec)

    if (winMax <= winMin) {
      const mid = round3(cursor + (total - cursor) / 2)
      chunks.push({ startSec: cursor, endSec: mid })
      cursor = mid
      break
    }

    let bestCut: number | null = null
    let bestScore = -Infinity
    for (const s of opts.silences) {
      if (s.mid < winMin || s.mid > winMax) continue
      const score = Math.min(1.2, s.dur) * 2 - Math.abs(s.mid - ideal) * 0.03
      if (score > bestScore) {
        bestScore = score
        bestCut = s.mid
      }
    }

    const cut = round3(bestCut ?? Math.min(winMax, ideal))
    chunks.push({ startSec: cursor, endSec: cut })
    cursor = cut
  }

  if (total - cursor > 0.05) {
    chunks.push({ startSec: cursor, endSec: total })
  }
  return chunks
}

/**
 * 生成发往 SeedAudio 1.5 的轻量 480p 24fps + 44.1kHz 192k AAC 翻配输入代理片
 * （大幅缩短中转上传与模型解码耗时，最终成片导出仍使用原片高清画质）
 */
export async function buildDubbingProxyClip(opts: {
  absSourceVideo: string
  startSec: number
  durationSec: number
  absOutMp4: string
}): Promise<void> {
  await ensureFfmpegAvailable()
  await fsp.mkdir(path.dirname(opts.absOutMp4), { recursive: true })
  const dur = Math.max(0.5, round3(opts.durationSec))
  const vf = "fps=24,scale='if(gt(iw,ih),-2,480)':'if(gt(iw,ih),480,-2)',setsar=1"
  await runFfmpegArgs([
    '-y', '-hide_banner',
    '-ss', Math.max(0, opts.startSec).toFixed(3),
    '-i', opts.absSourceVideo,
    '-t', dur.toFixed(3),
    '-vf', vf,
    '-c:v', 'libx264',
    '-preset', 'ultrafast',
    '-crf', '24',
    '-pix_fmt', 'yuv420p',
    '-c:a', 'aac',
    '-ar', '44100',
    '-b:a', '192k',
    '-movflags', '+faststart',
    opts.absOutMp4,
  ])
}

/**
 * 零漂移音轨拼接：将每段译制音轨精确 pad/trim 对齐到对应窗口目标时长并加 10ms 交界微淡入淡出
 */
export async function normalizeAndConcatDubAudioChunks(
  chunks: Array<{ absAudioPath: string; targetDurationSec: number }>,
  absAudioOut: string,
): Promise<void> {
  await ensureFfmpegAvailable()
  if (!chunks.length) throw new Error('没有可拼接的译制音轨片段')
  await fsp.mkdir(path.dirname(absAudioOut), { recursive: true })

  const inputs: string[] = []
  const filterParts: string[] = []
  const labels: string[] = []

  chunks.forEach((c, idx) => {
    inputs.push('-i', c.absAudioPath)
    const dur = Math.max(0.1, c.targetDurationSec)
    const fadeIn = idx > 0 ? ',afade=t=in:st=0:d=0.010' : ''
    const fadeOut = idx < chunks.length - 1
      ? `,afade=t=out:st=${Math.max(0, dur - 0.010).toFixed(4)}:d=0.010`
      : ''
    filterParts.push(
      `[${idx}:a:0]aresample=44100,apad,atrim=0:${dur.toFixed(4)},asetpts=PTS-STARTPTS${fadeIn}${fadeOut}[a${idx}]`,
    )
    labels.push(`[a${idx}]`)
  })

  if (chunks.length === 1) {
    filterParts.push('[a0]anull[outa]')
  } else {
    filterParts.push(`${labels.join('')}concat=n=${chunks.length}:v=0:a=1[outa]`)
  }

  await runFfmpegArgs([
    '-y', '-hide_banner',
    ...inputs,
    '-filter_complex', filterParts.join(';'),
    '-map', '[outa]',
    '-c:a', 'aac',
    '-ar', '44100',
    '-b:a', '192k',
    absAudioOut,
  ])
}

/**
 * 将对白字幕时间轴合并为精简的 FFmpeg timeline enable 表达式（仅在有台词时段启用擦除，空镜无损）
 */
export function buildCueTimelineEnableExpr(
  cues?: Array<{ startSec: number; endSec: number }>,
  padSec = 0.12,
): string | null {
  if (!Array.isArray(cues) || !cues.length) return null
  const raw = cues
    .filter(c => Number.isFinite(c.startSec) && Number.isFinite(c.endSec) && c.endSec > c.startSec)
    .map(c => [Math.max(0, c.startSec - padSec), c.endSec + padSec] as [number, number])
    .sort((a, b) => a[0] - b[0])
  if (!raw.length) return null

  const mergeWithGap = (list: Array<[number, number]>, gapSec: number): Array<[number, number]> => {
    const merged: Array<[number, number]> = []
    for (const [s, e] of list) {
      if (!merged.length || s > merged[merged.length - 1][1] + gapSec) {
        merged.push([s, e])
      } else {
        merged[merged.length - 1][1] = Math.max(merged[merged.length - 1][1], e)
      }
    }
    return merged
  }

  let intervals = mergeWithGap(raw, 0.35)
  if (intervals.length > 70) {
    intervals = mergeWithGap(intervals, 1.2)
  }
  return intervals.map(([s, e]) => `between(t,${s.toFixed(2)},${e.toFixed(2)})`).join('+')
}

/**
 * 将原片视频与译制音轨混流，并按需执行原片硬字幕快速遮罩擦除（delogo / 毛玻璃底条）与新 ASS 字幕烧录
 */
export async function muxDubAudioAndBurnSubtitles(opts: {
  absSourceVideo: string
  absDubAudio: string
  absAssPath?: string | null
  eraseConfig?: ReplaceSubtitleEraseConfig | null
  cues?: Array<{ startSec: number; endSec: number }>
  totalDurationSec?: number | null
  absOutputMp4: string
}): Promise<void> {
  await ensureFfmpegAvailable()
  if (!fs.existsSync(opts.absSourceVideo)) {
    throw new Error('原片视频文件不存在，无法导出译制成片')
  }
  if (!fs.existsSync(opts.absDubAudio)) {
    throw new Error('译制音轨文件不存在，请先执行 AI 自动翻译配音')
  }
  await fsp.mkdir(path.dirname(opts.absOutputMp4), { recursive: true })

  const durArgs = opts.totalDurationSec && opts.totalDurationSec > 0
    ? ['-t', opts.totalDurationSec.toFixed(3)]
    : []

  const hasAss = Boolean(opts.absAssPath && fs.existsSync(opts.absAssPath))
  const eraseMode = opts.eraseConfig?.mode && opts.eraseConfig.mode !== 'off'
    ? opts.eraseConfig.mode
    : 'off'

  if (eraseMode === 'off' && !hasAss) {
    await runFfmpegArgs([
      '-y', '-hide_banner',
      '-i', opts.absSourceVideo,
      '-i', opts.absDubAudio,
      '-map', '0:v:0',
      '-map', '1:a:0',
      '-c:v', 'copy',
      '-c:a', 'aac',
      '-ar', '48000',
      '-b:a', '192k',
      ...durArgs,
      '-movflags', '+faststart',
      opts.absOutputMp4,
    ])
    return
  }

  if (eraseMode === 'off' && hasAss && opts.absAssPath) {
    await runFfmpegArgs([
      '-y', '-hide_banner',
      '-i', opts.absSourceVideo,
      '-i', opts.absDubAudio,
      '-vf', `ass='${escapeAssFilterPath(opts.absAssPath)}'`,
      '-map', '0:v:0',
      '-map', '1:a:0',
      '-c:v', 'libx264',
      '-preset', 'veryfast',
      '-crf', '18',
      '-pix_fmt', 'yuv420p',
      '-c:a', 'aac',
      '-ar', '48000',
      '-b:a', '192k',
      ...durArgs,
      '-movflags', '+faststart',
      opts.absOutputMp4,
    ])
    return
  }

  // 计算安全像素边界（delogo 需要距画面四边留出至少 2px 余量防止越界报错；条带编码宽高需为偶数）
  const probe = await probeSourceVideo(opts.absSourceVideo)
  const W = Math.max(32, probe.width)
  const H = Math.max(32, probe.height)
  const box = opts.eraseConfig!.box
  const x = Math.max(2, Math.min(W - 18, Math.round((box.xPct / 100) * W)))
  const y = Math.max(2, Math.min(H - 18, Math.round((box.yPct / 100) * H)))
  const rawW = Math.max(16, Math.min(W - 2 - x, Math.round((box.wPct / 100) * W)))
  const rawH = Math.max(16, Math.min(H - 2 - y, Math.round((box.hPct / 100) * H)))
  const w = Math.max(16, rawW - (rawW % 2))
  const h = Math.max(16, rawH - (rawH % 2))
  const enableExpr = opts.eraseConfig!.onlyDuringCues ? buildCueTimelineEnableExpr(opts.cues) : null

  if (eraseMode === 'smart_stroke' || eraseMode === 'sttn_ai') {
    // 路线 A（笔画掩码）与路线 B（PP-OCRv4_det 神经网络检测）本身逐帧识别文字，无字帧掩码为 0 原画无损，
    // 不再用狭窄的英文译制 cues ± 0.12s 截断擦除，彻底杜绝句首早出 / 句尾晚退的原中文字幕闪现漏擦！
    const activeIntervals: Array<[number, number]> | null = null
    const targetFps = Math.max(1, Number(probe.fps) || 24)

    const tempDir = path.join(STORAGE_ROOT, 'temp')
    await fsp.mkdir(tempDir, { recursive: true })
    const tmpStripMp4 = path.join(tempDir, `substrip_${eraseMode}_${uuid()}.mp4`)
    try {
      const stripOpts = {
        absSourceVideo: opts.absSourceVideo,
        absOutStripVideo: tmpStripMp4,
        x,
        y,
        w,
        h,
        fps: targetFps,
        activeIntervals,
      }
      if (eraseMode === 'sttn_ai') {
        await eraseSubtitleStripRouteB(stripOpts)
      } else {
        await eraseSubtitleStripRouteA(stripOpts)
      }

      const parts = [
        `[0:v]fps=${targetFps}[vbase]`,
        `[vbase][1:v]overlay=${x}:${y}:eof_action=pass[verased]`,
      ]
      let finalVLabel = '[verased]'
      if (hasAss && opts.absAssPath) {
        parts.push(`[verased]ass='${escapeAssFilterPath(opts.absAssPath)}'[vout]`)
        finalVLabel = '[vout]'
      }

      await runFfmpegArgs([
        '-y', '-hide_banner',
        '-i', opts.absSourceVideo,
        '-i', tmpStripMp4,
        '-i', opts.absDubAudio,
        '-filter_complex', parts.join(';'),
        '-map', finalVLabel,
        '-map', '2:a:0',
        '-c:v', 'libx264',
        '-preset', 'veryfast',
        '-crf', '18',
        '-pix_fmt', 'yuv420p',
        '-c:a', 'aac',
        '-ar', '48000',
        '-b:a', '192k',
        ...durArgs,
        '-movflags', '+faststart',
        opts.absOutputMp4,
      ])
    } finally {
      await fsp.rm(tmpStripMp4, { force: true }).catch(() => {})
    }
    return
  }

  if (eraseMode === 'delogo') {
    const delogoFilter = enableExpr
      ? `delogo=x=${x}:y=${y}:w=${w}:h=${h}:enable='${enableExpr}'`
      : `delogo=x=${x}:y=${y}:w=${w}:h=${h}`
    const vf = hasAss && opts.absAssPath
      ? `${delogoFilter},ass='${escapeAssFilterPath(opts.absAssPath)}'`
      : delogoFilter
    await runFfmpegArgs([
      '-y', '-hide_banner',
      '-i', opts.absSourceVideo,
      '-i', opts.absDubAudio,
      '-vf', vf,
      '-map', '0:v:0',
      '-map', '1:a:0',
      '-c:v', 'libx264',
      '-preset', 'veryfast',
      '-crf', '18',
      '-pix_fmt', 'yuv420p',
      '-c:a', 'aac',
      '-ar', '48000',
      '-b:a', '192k',
      ...durArgs,
      '-movflags', '+faststart',
      opts.absOutputMp4,
    ])
    return
  }

  // frosted_bar：局部毛玻璃柔化 + 轻微压暗底条（文字遮盖力强且视觉自然）
  const blurRadius = Math.max(2, Math.min(16, Math.floor(Math.min(w, h) / 4) - 1))
  const ovFilter = enableExpr
    ? `overlay=${x}:${y}:enable='${enableExpr}'`
    : `overlay=${x}:${y}`
  const parts = [
    `[0:v]split=2[vbase][vcrop]`,
    `[vcrop]crop=${w}:${h}:${x}:${y},boxblur=${blurRadius}:2,eq=brightness=-0.10:contrast=0.92[vblur]`,
    `[vbase][vblur]${ovFilter}[verased]`,
  ]
  let finalVLabel = '[verased]'
  if (hasAss && opts.absAssPath) {
    parts.push(`[verased]ass='${escapeAssFilterPath(opts.absAssPath)}'[vout]`)
    finalVLabel = '[vout]'
  }

  await runFfmpegArgs([
    '-y', '-hide_banner',
    '-i', opts.absSourceVideo,
    '-i', opts.absDubAudio,
    '-filter_complex', parts.join(';'),
    '-map', finalVLabel,
    '-map', '1:a:0',
    '-c:v', 'libx264',
    '-preset', 'veryfast',
    '-crf', '18',
    '-pix_fmt', 'yuv420p',
    '-c:a', 'aac',
    '-ar', '48000',
    '-b:a', '192k',
    ...durArgs,
    '-movflags', '+faststart',
    opts.absOutputMp4,
  ])
}

/**
 * 一键硬字幕擦除预览：
 * 围绕指定说话帧截取约 3.2 秒短片段，分别生成「擦除前 / 擦除后」动态对比视频与中心说话帧高清静图，
 * 便于用户在整集翻配或导出前秒级对比路线 A / 路线 B / delogo / 毛玻璃效果。
 */
export async function renderSubtitleErasePreview(opts: {
  absSourceVideo: string
  outDir: string
  mode: Exclude<ReplaceSubtitleEraseMode, 'off'>
  box: ReplaceSubtitleEraseBox
  focusSec: number
  clipDurationSec?: number
}): Promise<{
  mode: Exclude<ReplaceSubtitleEraseMode, 'off'>
  startSec: number
  endSec: number
  durationSec: number
  focusSec: number
  beforeVideoAbs: string
  afterVideoAbs: string
  beforeFrameAbs: string
  afterFrameAbs: string
  elapsedMs: number
}> {
  const startedAt = Date.now()
  await ensureFfmpegAvailable()
  if (!fs.existsSync(opts.absSourceVideo)) {
    throw new Error('原片视频文件不存在，无法生成擦除预览')
  }

  const probe = await probeSourceVideo(opts.absSourceVideo)
  await fsp.mkdir(opts.outDir, { recursive: true })

  // 清理该集历史预览缓存，避免反复调试累积磁盘垃圾
  const oldFiles = await fsp.readdir(opts.outDir).catch(() => [])
  for (const name of oldFiles) {
    if (name.startsWith('preview_')) {
      await fsp.rm(path.join(opts.outDir, name), { force: true }).catch(() => {})
    }
  }

  const totalDur = Math.max(0.5, probe.durationSec)
  const targetDur = Math.min(5.0, Math.max(1.2, Number(opts.clipDurationSec) || 3.2))
  const safeFocus = Math.min(Math.max(0.05, Number(opts.focusSec) || 0), Math.max(0.05, totalDur - 0.05))
  const startSec = Number(Math.max(0, Math.min(Math.max(0, totalDur - targetDur), safeFocus - targetDur * 0.45)).toFixed(3))
  const durationSec = Number(Math.max(0.5, Math.min(targetDur, totalDur - startSec)).toFixed(3))
  const relFocusSec = Number(Math.max(0.05, Math.min(durationSec - 0.08, safeFocus - startSec)).toFixed(3))

  const tag = Date.now()
  const beforeVideoAbs = path.join(opts.outDir, `preview_before_${tag}.mp4`)
  const afterVideoAbs = path.join(opts.outDir, `preview_after_${tag}.mp4`)
  const beforeFrameAbs = path.join(opts.outDir, `preview_before_${tag}.jpg`)
  const afterFrameAbs = path.join(opts.outDir, `preview_after_${tag}.jpg`)

  // 1. 截取 3 秒左右源片段（时间戳归零，保留原声以便边听边验收）
  await runFfmpegArgs([
    '-y', '-hide_banner',
    '-ss', startSec.toFixed(3),
    '-i', opts.absSourceVideo,
    '-t', durationSec.toFixed(3),
    '-map', '0:v:0',
    '-map', '0:a?',
    '-c:v', 'libx264',
    '-preset', 'veryfast',
    '-crf', '17',
    '-pix_fmt', 'yuv420p',
    '-c:a', 'aac',
    '-b:a', '128k',
    '-movflags', '+faststart',
    beforeVideoAbs,
  ])

  const W = Math.max(32, probe.width)
  const H = Math.max(32, probe.height)
  const x = Math.max(2, Math.min(W - 18, Math.round((opts.box.xPct / 100) * W)))
  const y = Math.max(2, Math.min(H - 18, Math.round((opts.box.yPct / 100) * H)))
  const rawW = Math.max(16, Math.min(W - 2 - x, Math.round((opts.box.wPct / 100) * W)))
  const rawH = Math.max(16, Math.min(H - 2 - y, Math.round((opts.box.hPct / 100) * H)))
  const w = Math.max(16, rawW - (rawW % 2))
  const h = Math.max(16, rawH - (rawH % 2))

  // 2. 在 3 秒预览片段上执行对应擦除模式（全段生效，不叠加新译文字幕以看清真实底图修复质量）
  if (opts.mode === 'smart_stroke' || opts.mode === 'sttn_ai') {
    const tmpStripMp4 = path.join(opts.outDir, `tmp_strip_${tag}.mp4`)
    try {
      const stripOpts = {
        absSourceVideo: beforeVideoAbs,
        absOutStripVideo: tmpStripMp4,
        x,
        y,
        w,
        h,
        fps: probe.fps || 24,
        activeIntervals: null,
      }
      if (opts.mode === 'sttn_ai') {
        await eraseSubtitleStripRouteB(stripOpts)
      } else {
        await eraseSubtitleStripRouteA(stripOpts)
      }
      await runFfmpegArgs([
        '-y', '-hide_banner',
        '-i', beforeVideoAbs,
        '-i', tmpStripMp4,
        '-filter_complex', `[0:v][1:v]overlay=${x}:${y}:eof_action=pass[vout]`,
        '-map', '[vout]',
        '-map', '0:a?',
        '-c:v', 'libx264',
        '-preset', 'veryfast',
        '-crf', '17',
        '-pix_fmt', 'yuv420p',
        '-c:a', 'copy',
        '-movflags', '+faststart',
        afterVideoAbs,
      ])
    } finally {
      await fsp.rm(tmpStripMp4, { force: true }).catch(() => {})
    }
  } else if (opts.mode === 'delogo') {
    await runFfmpegArgs([
      '-y', '-hide_banner',
      '-i', beforeVideoAbs,
      '-vf', `delogo=x=${x}:y=${y}:w=${w}:h=${h}`,
      '-map', '0:v:0',
      '-map', '0:a?',
      '-c:v', 'libx264',
      '-preset', 'veryfast',
      '-crf', '17',
      '-pix_fmt', 'yuv420p',
      '-c:a', 'copy',
      '-movflags', '+faststart',
      afterVideoAbs,
    ])
  } else {
    const blurRadius = Math.max(2, Math.min(16, Math.floor(Math.min(w, h) / 4) - 1))
    const fc = [
      `[0:v]split=2[vbase][vcrop]`,
      `[vcrop]crop=${w}:${h}:${x}:${y},boxblur=${blurRadius}:2,eq=brightness=-0.10:contrast=0.92[vblur]`,
      `[vbase][vblur]overlay=${x}:${y}[vout]`,
    ].join(';')
    await runFfmpegArgs([
      '-y', '-hide_banner',
      '-i', beforeVideoAbs,
      '-filter_complex', fc,
      '-map', '[vout]',
      '-map', '0:a?',
      '-c:v', 'libx264',
      '-preset', 'veryfast',
      '-crf', '17',
      '-pix_fmt', 'yuv420p',
      '-c:a', 'copy',
      '-movflags', '+faststart',
      afterVideoAbs,
    ])
  }

  // 3. 抽取中心说话帧的高清原图 / 擦除后对比静图
  await Promise.all([
    runFfmpegArgs([
      '-y', '-hide_banner',
      '-ss', relFocusSec.toFixed(3),
      '-i', beforeVideoAbs,
      '-frames:v', '1',
      '-q:v', '2',
      beforeFrameAbs,
    ]),
    runFfmpegArgs([
      '-y', '-hide_banner',
      '-ss', relFocusSec.toFixed(3),
      '-i', afterVideoAbs,
      '-frames:v', '1',
      '-q:v', '2',
      afterFrameAbs,
    ]),
  ])

  return {
    mode: opts.mode,
    startSec,
    endSec: Number((startSec + durationSec).toFixed(3)),
    durationSec,
    focusSec: Number(safeFocus.toFixed(3)),
    beforeVideoAbs,
    afterVideoAbs,
    beforeFrameAbs,
    afterFrameAbs,
    elapsedMs: Date.now() - startedAt,
  }
}

// ─── 分镜复刻 v2 专用媒体算子（黑场吸附 / 轻量音频切片 / 音色样本裁剪 / 原生音轨+BGM闪避导出 / 6格并排审片）───

export interface BlackTransitionInterval {
  startSec: number
  endSec: number
  durationSec: number
}

/**
 * 检测原片中的黑场/淡黑转场区间（用于场景边界精确吸附至淡黑结束后，彻底杜绝上一场景尾帧漏穿）
 */
export async function detectBlackTransitions(
  absSourcePath: string,
  minDurationSec = 0.08,
  pixThreshold = 0.18,
): Promise<BlackTransitionInterval[]> {
  try {
    await ensureFfmpegAvailable()
    const { stderr } = await runFfmpegArgs([
      '-hide_banner',
      '-i', absSourcePath,
      '-vf', `blackdetect=d=${minDurationSec.toFixed(2)}:pix_th=${pixThreshold.toFixed(2)}`,
      '-an',
      '-f', 'null',
      '-',
    ])
    const out: BlackTransitionInterval[] = []
    const re = /black_start:([0-9.]+)\s+black_end:([0-9.]+)\s+black_duration:([0-9.]+)/g
    let m: RegExpExecArray | null
    while ((m = re.exec(stderr)) !== null) {
      const startSec = round3(Number(m[1]))
      const endSec = round3(Number(m[2]))
      const durationSec = round3(Number(m[3]))
      if (Number.isFinite(startSec) && Number.isFinite(endSec) && endSec > startSec) {
        out.push({ startSec, endSec, durationSec })
      }
    }
    return out
  } catch {
    return []
  }
}

/**
 * 抽取分段轻量单声道 16kHz 32kbps MP3（喂给多模态导演模型做音画联合拉片）
 */
export async function extractSegmentAudioLiteMp3(
  absMediaPath: string,
  startSec: number,
  endSec: number,
  absOutMp3: string,
): Promise<boolean> {
  try {
    await ensureFfmpegAvailable()
    await fsp.mkdir(path.dirname(absOutMp3), { recursive: true })
    const dur = Math.max(0.2, round3(endSec - startSec))
    await runFfmpegArgs([
      '-y', '-hide_banner',
      '-ss', Math.max(0, startSec).toFixed(3),
      '-i', absMediaPath,
      '-t', dur.toFixed(3),
      '-vn',
      '-ac', '1',
      '-ar', '16000',
      '-b:a', '32k',
      '-f', 'mp3',
      absOutMp3,
    ])
    return fs.existsSync(absOutMp3) && fs.statSync(absOutMp3).size > 256
  } catch {
    return false
  }
}

/**
 * 从纯净干声/译制音轨精确裁剪并响度归一化一段 2.2–4.2s 角色参考音色样本（满足 HappyWan reference_audio ≤15s 总预算）
 */
export async function trimVoiceSampleForHappyWan(
  absSrcAudio: string,
  startSec: number,
  durationSec: number,
  absOutMp3: string,
): Promise<boolean> {
  await ensureFfmpegAvailable()
  await fsp.mkdir(path.dirname(absOutMp3), { recursive: true })
  const safeDur = Math.min(4.2, Math.max(2.0, Number(durationSec) || 3.5))
  try {
    await runFfmpegArgs([
      '-y', '-hide_banner',
      '-ss', Math.max(0, startSec).toFixed(3),
      '-i', absSrcAudio,
      '-t', safeDur.toFixed(3),
      '-vn',
      '-af', 'highpass=f=80,loudnorm=I=-16:TP=-1.5:LRA=11',
      '-ac', '1',
      '-ar', '48000',
      '-b:a', '128k',
      '-f', 'mp3',
      absOutMp3,
    ])
    return fs.existsSync(absOutMp3) && fs.statSync(absOutMp3).size > 1024
  } catch {
    await runFfmpegArgs([
      '-y', '-hide_banner',
      '-ss', Math.max(0, startSec).toFixed(3),
      '-i', absSrcAudio,
      '-t', safeDur.toFixed(3),
      '-vn',
      '-ac', '1',
      '-ar', '48000',
      '-b:a', '128k',
      '-f', 'mp3',
      absOutMp3,
    ])
    return fs.existsSync(absOutMp3) && fs.statSync(absOutMp3).size > 1024
  }
}

/**
 * 抽取场景最清晰明亮的宽景候选帧（跳过过暗黑帧，按梯度清晰度+中亮区占比挑出最佳基准图，供场景母版合成）
 */
export async function extractBestSceneWideFrame(
  absSourcePath: string,
  intervals: Array<{ startSec: number; endSec: number }>,
  absOutJpg: string,
): Promise<string | null> {
  if (!intervals.length) return null
  await ensureFfmpegAvailable()
  await fsp.mkdir(path.dirname(absOutJpg), { recursive: true })
  const tempDir = path.join(STORAGE_ROOT, 'temp')
  await fsp.mkdir(tempDir, { recursive: true })

  // 均匀挑选最多 6 个候选时刻（偏向每个区间 25%/55%/80%，避开首尾黑场淡入淡出）
  const sampleTimes: number[] = []
  const totalInt = intervals.length
  const step = Math.max(1, Math.floor(totalInt / 3))
  for (let i = 0; i < totalInt && sampleTimes.length < 6; i += step) {
    const iv = intervals[i]
    const len = Math.max(0.2, iv.endSec - iv.startSec)
    sampleTimes.push(round3(iv.startSec + len * 0.35))
    if (len >= 3.5 && sampleTimes.length < 6) {
      sampleTimes.push(round3(iv.startSec + len * 0.72))
    }
  }
  if (!sampleTimes.length) {
    sampleTimes.push(round3((intervals[0].startSec + intervals[0].endSec) / 2))
  }

  const candPaths: Array<{ abs: string; score: number }> = []
  try {
    for (let i = 0; i < sampleTimes.length; i++) {
      const candAbs = path.join(tempDir, `scene_wide_${uuid()}_${i}.jpg`)
      await runFfmpegArgs([
        '-y', '-hide_banner',
        '-ss', Math.max(0, sampleTimes[i]).toFixed(3),
        '-i', absSourcePath,
        '-frames:v', '1',
        '-q:v', '2',
        candAbs,
      ]).catch(() => {})
      if (!fs.existsSync(candAbs)) continue
      try {
        const stats = await sharp(candAbs).resize(240, 240, { fit: 'inside' }).stats()
        const meanLuma = stats.channels.slice(0, 3).reduce((s, c) => s + c.mean, 0) / 3
        const stdLuma = stats.channels.slice(0, 3).reduce((s, c) => s + c.stdev, 0) / 3
        // 惩罚过暗黑帧（<22）与纯白爆帧（>238），奖励高对比度与丰富画面结构
        const darkPenalty = meanLuma < 22 ? -100 : (meanLuma > 238 ? -60 : 0)
        const entropy = stats.entropy || 0
        const score = stdLuma + entropy * 8 + darkPenalty
        candPaths.push({ abs: candAbs, score })
      } catch {
        candPaths.push({ abs: candAbs, score: 0 })
      }
    }
    if (!candPaths.length) return null
    candPaths.sort((a, b) => b.score - a.score)
    await fsp.copyFile(candPaths[0].abs, absOutJpg)
    const rel = path.relative(DATA_ROOT, absOutJpg).replace(/\\/g, '/')
    if (rel.startsWith('static/')) {
      await generateImageThumb(rel).catch(() => {})
    }
    return absOutJpg
  } finally {
    await Promise.all(candPaths.map(c => fsp.rm(c.abs, { force: true }).catch(() => {})))
  }
}

/**
 * 构建 6 格原片 vs 翻拍版并排对照图（4% / 20% / 40% / 60% / 80% / 96%），供高精故事板 QA 审片
 */
export async function buildSideBySide6FrameCompare(
  absOrigVideo: string,
  absRepVideo: string,
  origDurationSec: number,
  repDurationSec: number,
  absOutJpg: string,
): Promise<string> {
  await ensureFfmpegAvailable()
  await fsp.mkdir(path.dirname(absOutJpg), { recursive: true })
  const tempDir = path.join(STORAGE_ROOT, 'temp')
  await fsp.mkdir(tempDir, { recursive: true })

  const ratios = [0.04, 0.2, 0.4, 0.6, 0.8, 0.96]
  const tmpFiles: string[] = []
  const tileW = 240
  const tileH = 320
  const pairGap = 4
  const cellGap = 10
  const cols = 3
  const rows = 2
  const pairW = tileW * 2 + pairGap
  const sheetW = cols * pairW + (cols - 1) * cellGap
  const sheetH = rows * tileH + (rows - 1) * cellGap

  try {
    const composites: sharp.OverlayOptions[] = []
    for (let i = 0; i < ratios.length; i++) {
      const r = ratios[i]
      const tOrig = Math.min(Math.max(0.03, origDurationSec * r), Math.max(0.03, origDurationSec - 0.05))
      const tRep = Math.min(Math.max(0.03, repDurationSec * r), Math.max(0.03, repDurationSec - 0.05))
      const origF = path.join(tempDir, `qa6_o_${uuid()}_${i}.jpg`)
      const repF = path.join(tempDir, `qa6_r_${uuid()}_${i}.jpg`)
      tmpFiles.push(origF, repF)
      await Promise.all([
        runFfmpegArgs(['-y', '-hide_banner', '-ss', tOrig.toFixed(3), '-i', absOrigVideo, '-frames:v', '1', '-q:v', '4', origF]).catch(() => {}),
        runFfmpegArgs(['-y', '-hide_banner', '-ss', tRep.toFixed(3), '-i', absRepVideo, '-frames:v', '1', '-q:v', '4', repF]).catch(() => {}),
      ])
      const col = i % cols
      const row = Math.floor(i / cols)
      const baseX = col * (pairW + cellGap)
      const baseY = row * (tileH + cellGap)
      if (fs.existsSync(origF)) {
        const bufO = await sharp(origF).resize(tileW, tileH, { fit: 'contain', background: { r: 16, g: 16, b: 18 } }).jpeg({ quality: 80 }).toBuffer()
        composites.push({ input: bufO, left: baseX, top: baseY })
      }
      if (fs.existsSync(repF)) {
        const bufR = await sharp(repF).resize(tileW, tileH, { fit: 'contain', background: { r: 16, g: 16, b: 18 } }).jpeg({ quality: 80 }).toBuffer()
        composites.push({ input: bufR, left: baseX + tileW + pairGap, top: baseY })
      }
      const badgeSvg = Buffer.from(
        `<svg width="${pairW}" height="24" xmlns="http://www.w3.org/2000/svg">` +
        `<rect x="0" y="0" width="${pairW}" height="24" fill="rgba(0,0,0,0.72)"/>` +
        `<text x="8" y="16" font-family="Arial,sans-serif" font-size="12" font-weight="bold" fill="#fbbf24">ORIG ${tOrig.toFixed(1)}s</text>` +
        `<text x="${tileW + pairGap + 8}" y="16" font-family="Arial,sans-serif" font-size="12" font-weight="bold" fill="#34d399">NEW ${tRep.toFixed(1)}s</text>` +
        `</svg>`,
      )
      composites.push({ input: badgeSvg, left: baseX, top: baseY })
    }

    await sharp({
      create: { width: sheetW, height: sheetH, channels: 3, background: { r: 22, g: 22, b: 26 } },
    })
      .composite(composites)
      .jpeg({ quality: 84 })
      .toFile(absOutJpg)
    return absOutJpg
  } finally {
    await Promise.all(tmpFiles.map(f => fsp.rm(f, { force: true }).catch(() => {})))
  }
}

/**
 * 模式 A（native_voice）专用成片拼接：
 * - 完整保留每一段 HappyWan 原生音色克隆对白与物理音效；
 * - 未生成片段自动回退原片并补静音/对应区段音频以对齐声画流；
 * - 若传入无声人声剥离版 BGM（absBgmPath），自动以人声侧链闪避（sidechaincompress）将原片氛围配乐轻柔铺底！
 */
export async function concatSegmentsWithNativeAudioAndBgm(opts: {
  segmentItems: Array<{ absPath: string; durationSec: number; isNativeTake: boolean }>
  absBgmPath?: string | null
  mixOriginalBgm?: boolean
  bgmVolume?: number
  totalDurationSec: number
  width: number
  height: number
  fps: number
  absOutputMp4: string
}): Promise<void> {
  await ensureFfmpegAvailable()
  if (!opts.segmentItems.length) throw new Error('没有可拼接的视频片段')
  await fsp.mkdir(path.dirname(opts.absOutputMp4), { recursive: true })
  const tempDir = path.join(STORAGE_ROOT, 'temp')
  await fsp.mkdir(tempDir, { recursive: true })

  const prepPaths: string[] = []
  const tmpClean: string[] = []
  const w = toEven(opts.width, 1280)
  const h = toEven(opts.height, 720)
  const fps = Math.min(60, Math.max(24, Math.round(opts.fps || 24)))
  const scalePad = `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:black,setsar=1`

  try {
    // 统一保证每段均同时具备同规格 h264 视频流 + 48kHz stereo AAC 音轨
    for (let i = 0; i < opts.segmentItems.length; i++) {
      const item = opts.segmentItems[i]
      const pr = await probeSourceVideo(item.absPath)
      if (item.isNativeTake && pr.hasAudio) {
        prepPaths.push(item.absPath)
        continue
      }
      const normTmp = path.join(tempDir, `native_prep_${uuid()}_${i}.mp4`)
      tmpClean.push(normTmp)
      if (pr.hasAudio) {
        await runFfmpegArgs([
          '-y', '-hide_banner',
          '-i', item.absPath,
          '-vf', `fps=${fps},${scalePad}`,
          '-af', 'aresample=48000',
          '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p',
          '-c:a', 'aac', '-ar', '48000', '-ac', '2', '-b:a', '192k',
          '-t', Math.max(0.2, item.durationSec).toFixed(3),
          normTmp,
        ])
      } else {
        await runFfmpegArgs([
          '-y', '-hide_banner',
          '-i', item.absPath,
          '-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000',
          '-vf', `fps=${fps},${scalePad}`,
          '-map', '0:v:0', '-map', '1:a:0',
          '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p',
          '-c:a', 'aac', '-ar', '48000', '-ac', '2', '-b:a', '192k',
          '-t', Math.max(0.2, item.durationSec).toFixed(3),
          normTmp,
        ])
      }
      prepPaths.push(normTmp)
    }

    const listPath = path.join(tempDir, `native_concat_${uuid()}.txt`)
    const mergedNativePath = path.join(tempDir, `native_merged_${uuid()}.mp4`)
    tmpClean.push(listPath, mergedNativePath)
    await fsp.writeFile(
      listPath,
      prepPaths.map(p => `file '${p.replace(/'/g, "'\\''")}'`).join('\n'),
      'utf8',
    )

    // 先流复制拼接；若编码参数有细微差异则自动回退精确重编码拼接
    try {
      await runFfmpegArgs([
        '-y', '-hide_banner',
        '-f', 'concat', '-safe', '0',
        '-i', listPath,
        '-c', 'copy',
        '-movflags', '+faststart',
        mergedNativePath,
      ])
    } catch {
      await runFfmpegArgs([
        '-y', '-hide_banner',
        '-f', 'concat', '-safe', '0',
        '-i', listPath,
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-ar', '48000', '-ac', '2', '-b:a', '192k',
        '-movflags', '+faststart',
        mergedNativePath,
      ])
    }

    const hasBgm = Boolean(opts.mixOriginalBgm && opts.absBgmPath && fs.existsSync(opts.absBgmPath))
    if (!hasBgm || !opts.absBgmPath) {
      await fsp.copyFile(mergedNativePath, opts.absOutputMp4)
      return
    }

    // 侧链闪避将无声人声剥离原片 BGM 轻柔铺底（对白发声时自动压低 BGM，静音间隙自然回升）
    const bgmVol = Math.min(0.85, Math.max(0.08, Number(opts.bgmVolume) || 0.35))
    const fc = [
      `[0:a]aresample=48000,asplit=2[voice][voice_sc]`,
      `[1:a]aresample=48000,volume=${bgmVol.toFixed(2)}[bgm_raw]`,
      `[bgm_raw][voice_sc]sidechaincompress=threshold=0.03:ratio=4:attack=15:release=260[bgm_duck]`,
      `[voice][bgm_duck]amix=inputs=2:duration=first:dropout_transition=2:normalize=0,alimiter=limit=0.95[aout]`,
    ].join(';')
    await runFfmpegArgs([
      '-y', '-hide_banner',
      '-i', mergedNativePath,
      '-i', opts.absBgmPath,
      '-filter_complex', fc,
      '-map', '0:v:0',
      '-map', '[aout]',
      '-c:v', 'copy',
      '-c:a', 'aac', '-ar', '48000', '-ac', '2', '-b:a', '192k',
      '-t', opts.totalDurationSec.toFixed(3),
      '-movflags', '+faststart',
      opts.absOutputMp4,
    ])
  } finally {
    await Promise.all(tmpClean.map(f => fsp.rm(f, { force: true }).catch(() => {})))
  }
}
