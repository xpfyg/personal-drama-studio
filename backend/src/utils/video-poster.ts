/**
 * 视频海报帧与结尾帧提取
 * - 海报帧 (_poster.jpg)：供 <video poster> 使用，避免列表页缓冲整个视频
 * - 结尾帧 (_tail.jpg)：供顺序链式视频生成将上一镜结尾状态衔接到下一镜提示词与参考图
 */
import fs from 'node:fs'
import path from 'path'
import { generateImageThumb, getAbsolutePath } from './storage.js'
import { ffmpeg, checkFfmpegSuite } from './ffmpeg.js'

/** 由视频相对路径推导海报帧路径：static/videos/x.mp4 → static/videos/x_poster.jpg */
export function posterPathFor(relativePath: string): string {
  return relativePath.replace(/\.[^./]+$/, '_poster.jpg')
}

/** 由视频相对路径推导结尾帧路径：static/videos/x.mp4 → static/videos/x_tail.jpg */
export function tailFramePathFor(relativePath: string): string {
  return relativePath.replace(/\.[^./]+$/, '_tail.jpg')
}

/**
 * 抽取视频 0.5s 处画面作为海报帧（宽 640，等比缩放，与原视频同目录）。
 * 失败返回 null，不阻断主流程。
 */
export async function extractVideoPoster(relativePath: string): Promise<string | null> {
  try {
    // ffmpeg 二进制损坏（跨平台拷贝 node_modules / 下载不完整）时静默跳过，
    // 避免 fluent-ffmpeg 延迟回调里的同步 EFTYPE 崩掉整个进程
    const { ffmpeg: ffmpegOk } = await checkFfmpegSuite()
    if (!ffmpegOk) return null

    const posterRel = posterPathFor(relativePath)
    const posterAbs = getAbsolutePath(posterRel)
    await new Promise<void>((resolve, reject) => {
      ffmpeg(getAbsolutePath(relativePath))
        .screenshots({
          timestamps: ['0.5'],
          filename: path.basename(posterAbs),
          folder: path.dirname(posterAbs),
          size: '640x?',
        })
        .on('end', () => resolve())
        .on('error', reject)
    })
    return posterRel
  } catch (err) {
    console.warn(`[video-poster] 海报帧提取失败 ${relativePath}:`, (err as Error).message)
    return null
  }
}

function probeVideoDurationSec(absPath: string): Promise<number> {
  return new Promise((resolve) => {
    ffmpeg.ffprobe(absPath, (err, metadata) => {
      if (err) {
        resolve(0)
        return
      }
      const d = Number(metadata?.format?.duration)
      resolve(Number.isFinite(d) && d > 0 ? d : 0)
    })
  })
}

async function captureFrameAtTimestamp(videoAbs: string, outAbs: string, timestampSec: number): Promise<boolean> {
  await new Promise<void>((resolve, reject) => {
    ffmpeg(videoAbs)
      .screenshots({
        timestamps: [timestampSec.toFixed(3)],
        filename: path.basename(outAbs),
        folder: path.dirname(outAbs),
        size: '1280x?',
      })
      .on('end', () => resolve())
      .on('error', reject)
  })
  try {
    return fs.existsSync(outAbs) && fs.statSync(outAbs).size >= 1024
  } catch {
    return false
  }
}

/**
 * 抽取视频末尾清晰结尾帧（宽 1280 等比缩放，默认距 EOF 0.12s，规避末尾空包/黑帧，
 * 失败时自动回退至距 EOF 0.35s 重试一次），并同步生成缩略图。
 * 失败返回 null，不阻断视频落盘主流程。
 */
export async function extractVideoTailFrame(relativePath: string): Promise<string | null> {
  try {
    const { ffmpeg: ffmpegOk, ffprobe: ffprobeOk } = await checkFfmpegSuite()
    if (!ffmpegOk) return null

    const videoAbs = getAbsolutePath(relativePath)
    if (!fs.existsSync(videoAbs)) return null

    const tailRel = tailFramePathFor(relativePath)
    const tailAbs = getAbsolutePath(tailRel)
    const durationSec = ffprobeOk ? await probeVideoDurationSec(videoAbs) : 0

    const primaryTs = durationSec > 0.25 ? Math.max(0.05, durationSec - 0.12) : 0.1
    let ok = await captureFrameAtTimestamp(videoAbs, tailAbs, primaryTs).catch(() => false)
    if (!ok) {
      const fallbackTs = durationSec > 0.5 ? Math.max(0.05, durationSec - 0.35) : 0.05
      ok = await captureFrameAtTimestamp(videoAbs, tailAbs, fallbackTs).catch(() => false)
    }
    if (!ok) return null

    await generateImageThumb(tailRel).catch(() => {})
    return tailRel
  } catch (err) {
    console.warn(`[video-poster] 结尾帧提取失败 ${relativePath}:`, (err as Error).message)
    return null
  }
}
