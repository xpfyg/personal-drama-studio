/**
 * 路线 A（默认开箱即用 · 免 Python）原片硬字幕「笔画级时空无痕擦除」引擎
 *
 * 核心流程：
 * 1. 仅裁剪字幕框局部条带（Crop Strip，约占整帧 10%~14%），画面其余 86%+ 零损耗保留；
 * 2. 仅在有对白时段处理帧（空镜直通 0ms）；
 * 3. 提取高对比文字笔画 + 描边轮廓细 Mask（掩码占比通常仅 5%~15%，彻底告别整块 delogo 果冻糊块）；
 * 4. 同镜头跨帧干净像素借用（Temporal Clean-Pixel Borrowing，在 ±10 帧滑窗内借用未被字幕遮挡的真实背景像素）；
 * 5. 对剩余运动遮挡笔画执行多壳层方向感知快速行军修复（Directional Telea FMM）+ 3 帧防闪烁平滑。
 */
import { spawn } from 'node:child_process'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { ffmpegPath } from '../../utils/ffmpeg.js'

/**
 * 判断某时间戳是否命中活跃对白区间
 */
export function isTimeInIntervals(timeSec: number, intervals: Array<[number, number]> | null): boolean {
  if (!intervals) return true
  for (let i = 0; i < intervals.length; i++) {
    if (timeSec >= intervals[i][0] && timeSec <= intervals[i][1]) return true
  }
  return false
}

/**
 * 在字幕条带 RGB24 图像上提取「文字笔画 + 描边外扩」细粒度掩码：
 * - 0 = 保留原像素
 * - 1 = 文字笔画/描边核心（全量修复）
 * - 2 = 外缘 1-2px 羽化过渡带（柔化混合）
 */
export function detectSubtitleStrokeMask(rgb: Uint8Array, w: number, h: number): Uint8Array {
  const n = w * h
  const mask = new Uint8Array(n)
  if (w < 8 || h < 8 || rgb.length < n * 3) return mask

  // 1. 亮度通道 Y
  const lum = new Uint8Array(n)
  for (let i = 0, p = 0; i < n; i++, p += 3) {
    lum[i] = (77 * rgb[p] + 150 * rgb[p + 1] + 29 * rgb[p + 2]) >> 8
  }

  // 2. 可分离 7×7 局部极值（O(1) 捕获白字黑边 / 黄字黑边 / 黑字白边）
  const tmpMin = new Uint8Array(n)
  const tmpMax = new Uint8Array(n)
  const min7 = new Uint8Array(n)
  const max7 = new Uint8Array(n)
  const r7 = 3

  for (let y = 0; y < h; y++) {
    const row = y * w
    for (let x = 0; x < w; x++) {
      const x0 = x > r7 ? x - r7 : 0
      const x1 = x + r7 < w ? x + r7 : w - 1
      let lo = 255
      let hi = 0
      for (let k = x0; k <= x1; k++) {
        const v = lum[row + k]
        if (v < lo) lo = v
        if (v > hi) hi = v
      }
      tmpMin[row + x] = lo
      tmpMax[row + x] = hi
    }
  }
  for (let y = 0; y < h; y++) {
    const y0 = y > r7 ? y - r7 : 0
    const y1 = y + r7 < h ? y + r7 : h - 1
    const row = y * w
    for (let x = 0; x < w; x++) {
      let lo = 255
      let hi = 0
      for (let k = y0; k <= y1; k++) {
        const vLo = tmpMin[k * w + x]
        const vHi = tmpMax[k * w + x]
        if (vLo < lo) lo = vLo
        if (vHi > hi) hi = vHi
      }
      min7[row + x] = lo
      max7[row + x] = hi
    }
  }

  // 3. 3×3 局部极值 + 盒式平滑背景估计（捕获无黑边的纯亮字）
  const min3 = new Uint8Array(n)
  const max3 = new Uint8Array(n)
  for (let y = 1; y < h - 1; y++) {
    const row = y * w
    for (let x = 1; x < w - 1; x++) {
      const i = row + x
      let lo = 255
      let hi = 0
      for (let dy = -1; dy <= 1; dy++) {
        const r = (y + dy) * w
        for (let dx = -1; dx <= 1; dx++) {
          const v = lum[r + x + dx]
          if (v < lo) lo = v
          if (v > hi) hi = v
        }
      }
      min3[i] = lo
      max3[i] = hi
    }
  }

  const bgR = Math.max(5, Math.min(14, Math.round(h * 0.1)))
  const bgTmp = new Float32Array(n)
  const bgY = new Uint8Array(n)
  for (let y = 0; y < h; y++) {
    const row = y * w
    let acc = 0
    let cnt = 0
    for (let x = 0; x <= Math.min(w - 1, bgR); x++) {
      acc += lum[row + x]
      cnt++
    }
    for (let x = 0; x < w; x++) {
      bgTmp[row + x] = acc / cnt
      const addX = x + bgR + 1
      const remX = x - bgR
      if (addX < w) { acc += lum[row + addX]; cnt++ }
      if (remX >= 0) { acc -= lum[row + remX]; cnt-- }
    }
  }
  for (let x = 0; x < w; x++) {
    let acc = 0
    let cnt = 0
    for (let y = 0; y <= Math.min(h - 1, bgR); y++) {
      acc += bgTmp[y * w + x]
      cnt++
    }
    for (let y = 0; y < h; y++) {
      bgY[y * w + x] = Math.round(acc / cnt)
      const addY = y + bgR + 1
      const remY = y - bgR
      if (addY < h) { acc += bgTmp[addY * w + x]; cnt++ }
      if (remY >= 0) { acc -= bgTmp[remY * w + x]; cnt-- }
    }
  }

  // 4. 候选笔画/描边像素提取
  const cand = new Uint8Array(n)
  for (let y = 1; y < h - 1; y++) {
    const row = y * w
    for (let x = 2; x < w - 2; x++) {
      const i = row + x
      const v = lum[i]
      const lo7 = min7[i]
      const hi7 = max7[i]
      const span7 = hi7 - lo7
      const outlinedBright = v >= 166 && lo7 <= 96 && span7 >= 80
      const outlinedDarkHalo = v <= 84 && max3[i] >= 176 && span7 >= 86
      const reverseDarkText = v <= 52 && hi7 >= 198 && span7 >= 120
      const unoutlinedBright = v >= 208 && (v - bgY[i]) >= 46 && (max3[i] - min3[i]) >= 30
      if (outlinedBright || outlinedDarkHalo || reverseDarkText || unoutlinedBright) {
        cand[i] = 1
      }
    }
  }

  // 5. 连通域过滤：剔除孤立噪点与紧贴边界的大块衣物/背景亮斑
  const visited = new Uint8Array(n)
  const queue = new Int32Array(n)
  const compPixels = new Int32Array(n)
  const clean = new Uint8Array(n)

  for (let i = 0; i < n; i++) {
    if (!cand[i] || visited[i]) continue
    let head = 0
    let tail = 0
    let compLen = 0
    queue[tail++] = i
    visited[i] = 1

    let minX = w
    let maxX = 0
    let minY = h
    let maxY = 0
    let edgeStrongCount = 0

    while (head < tail) {
      const cur = queue[head++]
      compPixels[compLen++] = cur
      const cy = (cur / w) | 0
      const cx = cur - cy * w
      if (cx < minX) minX = cx
      if (cx > maxX) maxX = cx
      if (cy < minY) minY = cy
      if (cy > maxY) maxY = cy
      if (max7[cur] - min7[cur] >= 110) edgeStrongCount++

      if (cx > 0 && cand[cur - 1] && !visited[cur - 1]) { visited[cur - 1] = 1; queue[tail++] = cur - 1 }
      if (cx + 1 < w && cand[cur + 1] && !visited[cur + 1]) { visited[cur + 1] = 1; queue[tail++] = cur + 1 }
      if (cy > 0 && cand[cur - w] && !visited[cur - w]) { visited[cur - w] = 1; queue[tail++] = cur - w }
      if (cy + 1 < h && cand[cur + w] && !visited[cur + w]) { visited[cur + w] = 1; queue[tail++] = cur + w }
    }

    if (compLen < 4) continue
    const bw = maxX - minX + 1
    const bh = maxY - minY + 1
    const fillRatio = compLen / Math.max(1, bw * bh)
    const touchesVerticalBorder = minY <= 1 || maxY >= h - 2
    const edgeRatio = edgeStrongCount / compLen

    // 紧贴上下边缘的大块实心区域（如白衬衫领口）且缺乏高对比描边特征 -> 排除
    if (touchesVerticalBorder && bh > h * 0.55 && fillRatio > 0.58 && edgeRatio < 0.45) {
      continue
    }
    for (let k = 0; k < compLen; k++) {
      clean[compPixels[k]] = 1
    }
  }

  // 6. 圆形紧致膨胀（包裹抗锯齿边缘与压缩振铃），最外圈 1px 标记为 2（羽化带）
  const dilateR = Math.max(2, Math.min(4, Math.round(h * 0.032)))
  const featherR = dilateR + 1
  const r2Core = dilateR * dilateR
  const r2Feather = featherR * featherR

  for (let y = 0; y < h; y++) {
    const row = y * w
    for (let x = 0; x < w; x++) {
      if (!clean[row + x]) continue
      const y0 = Math.max(0, y - featherR)
      const y1 = Math.min(h - 1, y + featherR)
      const x0 = Math.max(0, x - featherR)
      const x1 = Math.min(w - 1, x + featherR)
      for (let ny = y0; ny <= y1; ny++) {
        const dy = ny - y
        const dy2 = dy * dy
        const nrow = ny * w
        for (let nx = x0; nx <= x1; nx++) {
          const dx = nx - x
          const d2 = dx * dx + dy2
          if (d2 <= r2Core) {
            mask[nrow + nx] = 1
          } else if (d2 <= r2Feather && mask[nrow + nx] === 0) {
            mask[nrow + nx] = 2
          }
        }
      }
    }
  }

  return mask
}

/**
 * 计算相邻两帧在未掩码背景像素上的平均 L1 RGB 差异（用于判断同镜头连续性，避免跨切镜借像素）
 */
function computeUnmaskedBgDiff(
  rgbA: Uint8Array,
  maskA: Uint8Array,
  rgbB: Uint8Array,
  maskB: Uint8Array,
  n: number,
): number {
  let sum = 0
  let count = 0
  const stride = Math.max(1, (n / 1600) | 0)
  for (let i = 0; i < n; i += stride) {
    if (maskA[i] !== 0 || maskB[i] !== 0) continue
    const p = i * 3
    sum += Math.abs(rgbA[p] - rgbB[p]) + Math.abs(rgbA[p + 1] - rgbB[p + 1]) + Math.abs(rgbA[p + 2] - rgbB[p + 2])
    count++
  }
  if (count < 16) return 999
  return sum / (count * 3)
}

/**
 * 多壳层方向感知快速行军修复（Telea 思想的轻量高速实现）：
 * 仅对仍未通过跨帧借用解决的细笔画区域向内逐层推进插值，沿图像等照度线平滑补齐背景纹理。
 */
function spatialTeleaInpaint(
  outRgb: Uint8Array,
  origRgb: Uint8Array,
  mask: Uint8Array,
  resolved: Uint8Array,
  w: number,
  h: number,
): void {
  const n = w * h
  const known = new Uint8Array(n)
  let remaining = 0
  for (let i = 0; i < n; i++) {
    if (mask[i] === 0 || resolved[i] === 1) {
      known[i] = 1
    } else {
      remaining++
    }
  }
  if (remaining === 0) return

  // 按距已知边界的曼哈顿层序（BFS 壳层）由外向内修复
  const dist = new Int16Array(n).fill(-1)
  const bfsQueue = new Int32Array(n)
  let qHead = 0
  let qTail = 0

  for (let y = 0; y < h; y++) {
    const row = y * w
    for (let x = 0; x < w; x++) {
      const i = row + x
      if (known[i]) continue
      const touchesKnown =
        (x > 0 && known[i - 1]) ||
        (x + 1 < w && known[i + 1]) ||
        (y > 0 && known[i - w]) ||
        (y + 1 < h && known[i + w])
      if (touchesKnown) {
        dist[i] = 1
        bfsQueue[qTail++] = i
      }
    }
  }

  let scanEnd = qTail
  while (qHead < scanEnd) {
    const cur = bfsQueue[qHead++]
    const cy = (cur / w) | 0
    const cx = cur - cy * w
    const nextD = dist[cur] + 1
    if (cx > 0 && !known[cur - 1] && dist[cur - 1] === -1) { dist[cur - 1] = nextD; bfsQueue[qTail++] = cur - 1 }
    if (cx + 1 < w && !known[cur + 1] && dist[cur + 1] === -1) { dist[cur + 1] = nextD; bfsQueue[qTail++] = cur + 1 }
    if (cy > 0 && !known[cur - w] && dist[cur - w] === -1) { dist[cur - w] = nextD; bfsQueue[qTail++] = cur - w }
    if (cy + 1 < h && !known[cur + w] && dist[cur + w] === -1) { dist[cur + w] = nextD; bfsQueue[qTail++] = cur + w }
    if (qHead === scanEnd) scanEnd = qTail
  }

  const radius = 4
  for (let idx = 0; idx < qTail; idx++) {
    const i = bfsQueue[idx]
    const cy = (i / w) | 0
    const cx = i - cy * w
    let sumR = 0
    let sumG = 0
    let sumB = 0
    let sumW = 0

    const y0 = Math.max(0, cy - radius)
    const y1 = Math.min(h - 1, cy + radius)
    const x0 = Math.max(0, cx - radius)
    const x1 = Math.min(w - 1, cx + radius)

    for (let ny = y0; ny <= y1; ny++) {
      const dy = ny - cy
      const dy2 = dy * dy
      const nrow = ny * w
      for (let nx = x0; nx <= x1; nx++) {
        const ni = nrow + nx
        if (!known[ni]) continue
        const dx = nx - cx
        const d2 = dx * dx + dy2
        if (d2 === 0 || d2 > radius * radius) continue
        // 优先信任原始未掩码像素（权重 ×1.8），抑制深层传播糊化
        const origBoost = mask[ni] === 0 ? 1.8 : 1.0
        // 垂直方向略加权（短剧字幕横向扁长，上下背景纹理相关性高于左右字间）
        const dirWeight = Math.abs(dy) >= Math.abs(dx) ? 1.35 : 0.85
        const weight = (origBoost * dirWeight) / (d2 * Math.sqrt(d2))
        const p = ni * 3
        sumR += outRgb[p] * weight
        sumG += outRgb[p + 1] * weight
        sumB += outRgb[p + 2] * weight
        sumW += weight
      }
    }

    const p = i * 3
    if (sumW > 0) {
      const rVal = sumR / sumW
      const gVal = sumG / sumW
      const bVal = sumB / sumW
      if (mask[i] === 2) {
        // 最外圈 1px 羽化融合
        outRgb[p] = Math.round(rVal * 0.55 + origRgb[p] * 0.45)
        outRgb[p + 1] = Math.round(gVal * 0.55 + origRgb[p + 1] * 0.45)
        outRgb[p + 2] = Math.round(bVal * 0.55 + origRgb[p + 2] * 0.45)
      } else {
        outRgb[p] = Math.round(rVal)
        outRgb[p + 1] = Math.round(gVal)
        outRgb[p + 2] = Math.round(bVal)
      }
    }
    known[i] = 1
  }
}

/**
 * 对一段连续滑窗内的字幕条带帧执行「同镜头跨帧背景借用 + Telea 快速行军修复 + 3 帧防闪烁平滑」
 */
export function inpaintStripWindowFrames(
  frames: Uint8Array[],
  masks: Uint8Array[],
  w: number,
  h: number,
): Uint8Array[] {
  const T = frames.length
  const n = w * h
  if (T === 0) return []

  // 1. 预计算相邻帧是否属于同一连续镜头（无切镜）
  const sameShotAsPrev = new Uint8Array(T)
  for (let t = 1; t < T; t++) {
    const diff = computeUnmaskedBgDiff(frames[t], masks[t], frames[t - 1], masks[t - 1], n)
    sameShotAsPrev[t] = diff < 22 ? 1 : 0
  }

  // 为每帧划分镜头段 ID，杜绝跨切镜借像素
  const shotId = new Int32Array(T)
  for (let t = 1; t < T; t++) {
    shotId[t] = sameShotAsPrev[t] ? shotId[t - 1] : shotId[t - 1] + 1
  }

  const outputs: Uint8Array[] = new Array(T)
  const spatiallyFilledFlags: Uint8Array[] = new Array(T)

  for (let t = 0; t < T; t++) {
    const orig = frames[t]
    const mask = masks[t]
    const out = new Uint8Array(orig)
    const resolved = new Uint8Array(n)
    const spatialFlag = new Uint8Array(n)

    let hasMask = false
    for (let i = 0; i < n; i++) {
      if (mask[i] !== 0) { hasMask = true; break }
    }
    if (!hasMask) {
      outputs[t] = out
      spatiallyFilledFlags[t] = spatialFlag
      continue
    }

    // 2. 阶段一：同镜头跨帧干净像素借用（±10 帧滑窗内寻找未被字幕遮挡的真实像素）
    const curShot = shotId[t]
    const maxLook = 10
    for (let y = 1; y < h - 1; y++) {
      const row = y * w
      for (let x = 1; x < w - 1; x++) {
        const i = row + x
        if (mask[i] === 0) continue

        let prevT = -1
        for (let dt = 1; dt <= maxLook && t - dt >= 0; dt++) {
          const nt = t - dt
          if (shotId[nt] !== curShot) break
          const nm = masks[nt]
          if (nm[i] === 0 && nm[i - 1] === 0 && nm[i + 1] === 0 && nm[i - w] === 0 && nm[i + w] === 0) {
            prevT = nt
            break
          }
        }

        let nextT = -1
        for (let dt = 1; dt <= maxLook && t + dt < T; dt++) {
          const nt = t + dt
          if (shotId[nt] !== curShot) break
          const nm = masks[nt]
          if (nm[i] === 0 && nm[i - 1] === 0 && nm[i + 1] === 0 && nm[i - w] === 0 && nm[i + w] === 0) {
            nextT = nt
            break
          }
        }

        if (prevT >= 0 || nextT >= 0) {
          const p = i * 3
          if (prevT >= 0 && nextT >= 0) {
            const wPrev = 1 / (t - prevT)
            const wNext = 1 / (nextT - t)
            const wSum = wPrev + wNext
            const fP = frames[prevT]
            const fN = frames[nextT]
            const rVal = (fP[p] * wPrev + fN[p] * wNext) / wSum
            const gVal = (fP[p + 1] * wPrev + fN[p + 1] * wNext) / wSum
            const bVal = (fP[p + 2] * wPrev + fN[p + 2] * wNext) / wSum
            if (mask[i] === 2) {
              out[p] = Math.round(rVal * 0.6 + orig[p] * 0.4)
              out[p + 1] = Math.round(gVal * 0.6 + orig[p + 1] * 0.4)
              out[p + 2] = Math.round(bVal * 0.6 + orig[p + 2] * 0.4)
            } else {
              out[p] = Math.round(rVal)
              out[p + 1] = Math.round(gVal)
              out[p + 2] = Math.round(bVal)
            }
            resolved[i] = 1
          } else {
            const srcT = prevT >= 0 ? prevT : nextT
            const fS = frames[srcT]
            if (mask[i] === 2) {
              out[p] = Math.round(fS[p] * 0.6 + orig[p] * 0.4)
              out[p + 1] = Math.round(fS[p + 1] * 0.6 + orig[p + 1] * 0.4)
              out[p + 2] = Math.round(fS[p + 2] * 0.6 + orig[p + 2] * 0.4)
            } else {
              out[p] = fS[p]
              out[p + 1] = fS[p + 1]
              out[p + 2] = fS[p + 2]
            }
            resolved[i] = 1
          }
        }
      }
    }

    // 3. 阶段二：剩余遮挡笔画执行方向感知 Telea 快速行军空间修复
    for (let i = 0; i < n; i++) {
      if (mask[i] !== 0 && resolved[i] === 0) spatialFlag[i] = 1
    }
    spatialTeleaInpaint(out, orig, mask, resolved, w, h)

    outputs[t] = out
    spatiallyFilledFlags[t] = spatialFlag
  }

  // 4. 阶段三：对空间修复像素做同镜头 3 帧防闪烁平滑（0.22 / 0.56 / 0.22）
  const stabilized: Uint8Array[] = new Array(T)
  for (let t = 0; t < T; t++) {
    if (t === 0 || t === T - 1 || shotId[t] !== shotId[t - 1] || shotId[t] !== shotId[t + 1]) {
      stabilized[t] = outputs[t]
      continue
    }
    const cur = outputs[t]
    const prev = outputs[t - 1]
    const next = outputs[t + 1]
    const sFlag = spatiallyFilledFlags[t]
    const res = new Uint8Array(cur)
    for (let i = 0; i < n; i++) {
      if (!sFlag[i]) continue
      const p = i * 3
      res[p] = Math.round(prev[p] * 0.22 + cur[p] * 0.56 + next[p] * 0.22)
      res[p + 1] = Math.round(prev[p + 1] * 0.22 + cur[p + 1] * 0.56 + next[p + 1] * 0.22)
      res[p + 2] = Math.round(prev[p + 2] * 0.22 + cur[p + 2] * 0.56 + next[p + 2] * 0.22)
    }
    stabilized[t] = res
  }

  return stabilized
}

async function writeChunkWithBackpressure(stream: NodeJS.WritableStream, buf: Buffer): Promise<void> {
  if (stream.write(buf)) return
  await new Promise<void>((resolve, reject) => {
    const onDrain = () => {
      cleanup()
      resolve()
    }
    const onErr = (err: Error) => {
      cleanup()
      reject(err)
    }
    const cleanup = () => {
      stream.off('drain', onDrain)
      stream.off('error', onErr)
    }
    stream.once('drain', onDrain)
    stream.once('error', onErr)
  })
}

/**
 * 路线 A 流式字幕条带擦除：
 * 仅通过 FFmpeg 裁剪 [x, y, w, h] 字幕条带，按 36 帧（10 帧重叠）滑窗流式推理并编码回临时条带视频。
 */
export async function eraseSubtitleStripRouteA(opts: {
  absSourceVideo: string
  absOutStripVideo: string
  x: number
  y: number
  w: number
  h: number
  fps: number
  activeIntervals: Array<[number, number]> | null
}): Promise<{ processedFrames: number; totalFrames: number }> {
  const bin = ffmpegPath
  if (!bin) throw new Error('FFmpeg 不可用，无法执行路线 A 笔画级字幕擦除')

  const w = Math.max(16, opts.w - (opts.w % 2))
  const h = Math.max(16, opts.h - (opts.h % 2))
  const fps = Math.max(1, Number(opts.fps) || 24)
  const frameBytes = w * h * 3

  await fsp.mkdir(path.dirname(opts.absOutStripVideo), { recursive: true })

  // 启动编码器进程（接收 rgb24 条带帧输出 H.264 临时条带视频）
  const encoder = spawn(
    bin,
    [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'rawvideo',
      '-pix_fmt', 'rgb24',
      '-s', `${w}x${h}`,
      '-r', String(fps),
      '-i', 'pipe:0',
      '-c:v', 'libx264',
      '-preset', 'veryfast',
      '-crf', '15',
      '-pix_fmt', 'yuv420p',
      opts.absOutStripVideo,
    ],
    { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true },
  )
  let encErr = ''
  encoder.stderr.on('data', (d: Buffer) => { encErr += d.toString('utf8') })
  const encoderDone = new Promise<void>((resolve, reject) => {
    encoder.on('error', reject)
    encoder.on('close', (code) => {
      if (code === 0) resolve()
      else reject(new Error(`路线 A 条带编码失败 (${code}): ${encErr.slice(-300)}`))
    })
  })

  // 启动解码器进程（仅解码裁剪后的字幕条带）
  const decoder = spawn(
    bin,
    [
      '-hide_banner', '-loglevel', 'error',
      '-i', opts.absSourceVideo,
      '-vf', `crop=${w}:${h}:${opts.x}:${opts.y}`,
      '-f', 'rawvideo',
      '-pix_fmt', 'rgb24',
      'pipe:1',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
  )
  let decErr = ''
  decoder.stderr.on('data', (d: Buffer) => { decErr += d.toString('utf8') })

  const WINDOW_STEP = 26
  const OVERLAP = 10
  const MAX_WIN = WINDOW_STEP + OVERLAP * 2

  let winFrames: Uint8Array[] = []
  let winMasks: Uint8Array[] = []
  let totalFrames = 0
  let processedFrames = 0
  let emittedFrames = 0
  let pendingBuf: Buffer = Buffer.alloc(0)

  const flushWindow = async (isFinal: boolean) => {
    if (!winFrames.length) return
    const repaired = inpaintStripWindowFrames(winFrames, winMasks, w, h)
    const startIdx = emittedFrames === 0 ? 0 : OVERLAP
    const endIdx = isFinal ? repaired.length : Math.max(startIdx, repaired.length - OVERLAP)

    for (let i = startIdx; i < endIdx; i++) {
      await writeChunkWithBackpressure(encoder.stdin, Buffer.from(repaired[i].buffer, repaired[i].byteOffset, repaired[i].byteLength))
      emittedFrames++
    }

    if (!isFinal) {
      const keepFrom = Math.max(0, endIdx - OVERLAP)
      winFrames = winFrames.slice(keepFrom)
      winMasks = winMasks.slice(keepFrom)
    } else {
      winFrames = []
      winMasks = []
    }
  }

  try {
    for await (const chunk of decoder.stdout) {
      pendingBuf = pendingBuf.length ? Buffer.concat([pendingBuf, chunk as Buffer]) : (chunk as Buffer)
      while (pendingBuf.length >= frameBytes) {
        const frameBuf = Buffer.allocUnsafe(frameBytes)
        pendingBuf.copy(frameBuf, 0, 0, frameBytes)
        pendingBuf = pendingBuf.subarray(frameBytes)

        const timeSec = totalFrames / fps
        const active = isTimeInIntervals(timeSec, opts.activeIntervals)
        const mask = active ? detectSubtitleStrokeMask(frameBuf, w, h) : new Uint8Array(w * h)
        if (active) processedFrames++

        winFrames.push(frameBuf)
        winMasks.push(mask)
        totalFrames++

        if (winFrames.length >= MAX_WIN) {
          await flushWindow(false)
        }
      }
    }

    const decCode = await new Promise<number | null>((resolve, reject) => {
      if (decoder.exitCode !== null) { resolve(decoder.exitCode); return }
      decoder.once('error', reject)
      decoder.once('close', resolve)
    })
    if (decCode !== 0) {
      throw new Error(`路线 A 条带解码失败 (${decCode}): ${decErr.slice(-300)}`)
    }

    await flushWindow(true)
    encoder.stdin.end()
    await encoderDone
    return { processedFrames, totalFrames }
  } catch (err) {
    try { decoder.kill('SIGKILL') } catch {}
    try { encoder.stdin.end() } catch {}
    try { encoder.kill('SIGKILL') } catch {}
    await encoderDone.catch(() => {})
    throw err
  }
}
