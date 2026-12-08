/**
 * 浏览器端 Web Audio 波形提取与缓存工具
 * 在 V1 轨道片段内绘制真实人声/音频能量波形条，帮助一眼看清开口区间与静音尾帧
 */

const peaksCache = new Map<string, Float32Array>()
const inflightCache = new Map<string, Promise<Float32Array>>()

let sharedAudioCtx: AudioContext | null = null

function getAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null
  if (!sharedAudioCtx) {
    const Ctor = window.AudioContext || (window as any).webkitAudioContext
    if (!Ctor) return null
    sharedAudioCtx = new Ctor()
  }
  return sharedAudioCtx
}

function normalizeUrl(url: string): string {
  if (!url) return ''
  if (/^https?:\/\//i.test(url) || url.startsWith('/')) return url
  return `/${url}`
}

/** 异步解码音视频并提取归一化峰值数组（[0..1]），同 URL 自动去重缓存 */
export async function loadWaveformPeaks(rawUrl: string, buckets = 160): Promise<Float32Array> {
  const url = normalizeUrl(rawUrl)
  if (!url) return new Float32Array(0)
  const hit = peaksCache.get(url)
  if (hit) return hit
  const pending = inflightCache.get(url)
  if (pending) return pending

  const job = (async () => {
    try {
      const ctx = getAudioContext()
      if (!ctx) return new Float32Array(0)
      const resp = await fetch(url)
      if (!resp.ok) return new Float32Array(0)
      const arrayBuf = await resp.arrayBuffer()
      const audioBuf = await ctx.decodeAudioData(arrayBuf.slice(0))
      const channel = audioBuf.getChannelData(0)
      const out = new Float32Array(buckets)
      const step = Math.max(1, Math.floor(channel.length / buckets))
      let maxVal = 0.001

      for (let i = 0; i < buckets; i++) {
        const start = i * step
        const end = Math.min(channel.length, start + step)
        let peak = 0
        // 抽样步进降低主线程耗时
        const stride = Math.max(1, Math.floor((end - start) / 48))
        for (let j = start; j < end; j += stride) {
          const v = Math.abs(channel[j])
          if (v > peak) peak = v
        }
        out[i] = peak
        if (peak > maxVal) maxVal = peak
      }

      for (let i = 0; i < buckets; i++) {
        out[i] = Math.min(1, Math.pow(out[i] / maxVal, 0.78))
      }
      peaksCache.set(url, out)
      return out
    } catch {
      const empty = new Float32Array(0)
      peaksCache.set(url, empty)
      return empty
    } finally {
      inflightCache.delete(url)
    }
  })()

  inflightCache.set(url, job)
  return job
}

export function getCachedWaveformPeaks(rawUrl: string): Float32Array | null {
  const url = normalizeUrl(rawUrl)
  return peaksCache.get(url) ?? null
}

/** 在指定 Canvas 上绘制 [inSec, outSec] 区间对应的真实音频波形条 */
export function drawClipWaveform(
  canvas: HTMLCanvasElement,
  peaks: Float32Array | null | undefined,
  inSec: number,
  outSec: number,
  sourceDurationSec: number,
  color = 'rgba(56, 189, 248, 0.78)',
): void {
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  const dpr = typeof window !== 'undefined' ? Math.min(2, window.devicePixelRatio || 1) : 1
  const cssW = Math.max(10, canvas.clientWidth || 100)
  const cssH = Math.max(10, canvas.clientHeight || 22)
  const targetW = Math.round(cssW * dpr)
  const targetH = Math.round(cssH * dpr)
  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW
    canvas.height = targetH
  }
  ctx.clearRect(0, 0, targetW, targetH)
  if (!peaks || peaks.length === 0 || sourceDurationSec <= 0) return

  const startRatio = Math.max(0, Math.min(1, inSec / sourceDurationSec))
  const endRatio = Math.max(startRatio + 0.01, Math.min(1, outSec / sourceDurationSec))
  const barW = Math.max(1.5 * dpr, 2 * dpr)
  const gap = Math.max(1 * dpr, 1.2 * dpr)
  const stride = barW + gap
  const count = Math.max(2, Math.floor(targetW / stride))

  ctx.fillStyle = color
  for (let i = 0; i < count; i++) {
    const frac = startRatio + (i / Math.max(1, count - 1)) * (endRatio - startRatio)
    const idx = Math.min(peaks.length - 1, Math.max(0, Math.floor(frac * peaks.length)))
    const amp = Math.max(0.08, peaks[idx])
    const h = Math.max(2 * dpr, amp * (targetH - 2 * dpr))
    const x = i * stride
    const y = targetH - h
    ctx.fillRect(x, y, barW, h)
  }
}
