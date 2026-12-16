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
import { normalizeSubtitleEraseBox, type ReplaceSubtitleEraseBox } from './types.js'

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
  for (let y = 0; y < h; y++) {
    const row = y * w
    const y0 = y > 0 ? y - 1 : 0
    const y1 = y + 1 < h ? y + 1 : h - 1
    for (let x = 0; x < w; x++) {
      const i = row + x
      const x0 = x > 0 ? x - 1 : 0
      const x1 = x + 1 < w ? x + 1 : w - 1
      let lo = 255
      let hi = 0
      for (let ny = y0; ny <= y1; ny++) {
        const r = ny * w
        for (let nx = x0; nx <= x1; nx++) {
          const v = lum[r + nx]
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

  // 4. 候选笔画/描边像素提取（全高 0..h-1 扫描，避免紧框削顶留白点）
  const cand = new Uint8Array(n)
  let candCount = 0
  for (let y = 0; y < h; y++) {
    const row = y * w
    for (let x = 1; x < w - 1; x++) {
      const i = row + x
      const v = lum[i]
      const lo7 = min7[i]
      const hi7 = max7[i]
      const span7 = hi7 - lo7
      const outlinedBright = v >= 162 && lo7 <= 98 && span7 >= 76
      const outlinedDarkHalo = v <= 86 && max3[i] >= 174 && span7 >= 84
      const reverseDarkText = v <= 54 && hi7 >= 196 && span7 >= 118
      const unoutlinedBright = v >= 204 && (v - bgY[i]) >= 44 && (max3[i] - min3[i]) >= 28
      if (outlinedBright || outlinedDarkHalo || reverseDarkText || unoutlinedBright) {
        cand[i] = 1
        candCount++
      }
    }
  }
  if (candCount < 4) return mask

  // 5. 连通域过滤：剔除孤立噪点与紧贴边界的大块衣物/背景亮斑
  const visited = new Uint8Array(n)
  const queue = new Int32Array(n)
  const compPixels = new Int32Array(n)
  const clean = new Uint8Array(n)
  let cleanCount = 0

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
    cleanCount += compLen
  }
  if (cleanCount === 0) return mask

  // 5b. 可分离 9×9 形态学闭运算（dilate -> erode），彻底封死 "回/国/真/口" 等汉字内部孔洞
  const closeR = Math.max(3, Math.min(6, Math.round(h * 0.045)))
  const tmpClose = new Uint8Array(n)
  const dilated = new Uint8Array(n)
  const closed = new Uint8Array(n)

  for (let y = 0; y < h; y++) {
    const row = y * w
    for (let x = 0; x < w; x++) {
      const x0 = x > closeR ? x - closeR : 0
      const x1 = x + closeR < w ? x + closeR : w - 1
      let hit = 0
      for (let k = x0; k <= x1; k++) {
        if (clean[row + k]) { hit = 1; break }
      }
      tmpClose[row + x] = hit
    }
  }
  for (let y = 0; y < h; y++) {
    const y0 = y > closeR ? y - closeR : 0
    const y1 = y + closeR < h ? y + closeR : h - 1
    const row = y * w
    for (let x = 0; x < w; x++) {
      let hit = 0
      for (let k = y0; k <= y1; k++) {
        if (tmpClose[k * w + x]) { hit = 1; break }
      }
      dilated[row + x] = hit
    }
  }
  for (let y = 0; y < h; y++) {
    const row = y * w
    for (let x = 0; x < w; x++) {
      const x0 = x > closeR ? x - closeR : 0
      const x1 = x + closeR < w ? x + closeR : w - 1
      let all = 1
      for (let k = x0; k <= x1; k++) {
        if (!dilated[row + k]) { all = 0; break }
      }
      tmpClose[row + x] = all
    }
  }
  for (let y = 0; y < h; y++) {
    const y0 = y > closeR ? y - closeR : 0
    const y1 = y + closeR < h ? y + closeR : h - 1
    const row = y * w
    for (let x = 0; x < w; x++) {
      let all = 1
      for (let k = y0; k <= y1; k++) {
        if (!tmpClose[k * w + x]) { all = 0; break }
      }
      closed[row + x] = all || clean[row + x] ? 1 : 0
    }
  }

  // 6. 圆形紧致膨胀（5~9px 完整包裹抗锯齿边缘与压缩振铃），仅从 8-邻域边界像素向外盖圆（数学等价且提速 15x）
  const dilateR = Math.max(5, Math.min(9, Math.round(h * 0.068)))
  const featherR = dilateR + 1
  const r2Core = dilateR * dilateR
  const r2Feather = featherR * featherR

  for (let i = 0; i < n; i++) {
    if (closed[i]) mask[i] = 1
  }

  for (let y = 0; y < h; y++) {
    const row = y * w
    for (let x = 0; x < w; x++) {
      const idx = row + x
      if (!closed[idx]) continue
      // 8-邻域内部像素跳过（其半径圆盘必然被外围边界像素完全覆盖）
      if (
        x > 0 && x < w - 1 && y > 0 && y < h - 1 &&
        closed[idx - 1] && closed[idx + 1] &&
        closed[idx - w] && closed[idx + w] &&
        closed[idx - w - 1] && closed[idx - w + 1] &&
        closed[idx + w - 1] && closed[idx + w + 1]
      ) {
        continue
      }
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

  const radius = 6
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

    // 估计局部背景主纹理方向（如横条纹衣物 gy >> gx 时大幅提高水平连续性权重）
    let gradXAcc = 0
    let gradYAcc = 0
    let gradCnt = 0
    for (let ny = y0; ny <= y1; ny += 2) {
      const nrow = ny * w
      for (let nx = x0; nx <= x1; nx += 2) {
        const ni = nrow + nx
        if (mask[ni] !== 0) continue
        if (nx > 0 && nx + 1 < w && mask[ni - 1] === 0 && mask[ni + 1] === 0) {
          gradXAcc += Math.abs(outRgb[(ni + 1) * 3] - outRgb[(ni - 1) * 3])
          gradCnt++
        }
        if (ny > 0 && ny + 1 < h && mask[ni - w] === 0 && mask[ni + w] === 0) {
          gradYAcc += Math.abs(outRgb[(ni + w) * 3] - outRgb[(ni - w) * 3])
        }
      }
    }
    const horizontalStripe = gradCnt >= 4 && gradYAcc > gradXAcc * 1.35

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
        const origBoost = mask[ni] === 0 ? 2.2 : 1.0
        const dirWeight = horizontalStripe
          ? (Math.abs(dy) <= 1 ? 3.0 : (Math.abs(dx) >= Math.abs(dy) ? 1.8 : 0.45))
          : (Math.abs(dy) >= Math.abs(dx) ? 1.25 : 0.95)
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
      const origLum = (77 * origRgb[p] + 150 * origRgb[p + 1] + 29 * origRgb[p + 2]) >> 8
      // 外圈若仍是亮字抗锯齿边缘，绝不混回原像素，彻底杜绝灰白重影
      if (mask[i] === 2 && origLum < 140) {
        outRgb[p] = Math.round(rVal * 0.65 + origRgb[p] * 0.35)
        outRgb[p + 1] = Math.round(gVal * 0.65 + origRgb[p + 1] * 0.35)
        outRgb[p + 2] = Math.round(bVal * 0.65 + origRgb[p + 2] * 0.35)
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
 * 粗到精估计同镜头两帧未掩码背景间的全局微位移 (dx, dy) ∈ [-10..10]，用于补偿人物呼吸/微晃
 */
function estimateStripTranslation(
  targetRgb: Uint8Array,
  targetMask: Uint8Array,
  cleanRgb: Uint8Array,
  cleanMask: Uint8Array,
  w: number,
  h: number,
): { dx: number; dy: number; err: number } {
  const evalShift = (dx: number, dy: number): number => {
    let sum = 0
    let cnt = 0
    for (let y = 10; y < h - 10; y += 8) {
      const sy = y + dy
      if (sy < 0 || sy >= h) continue
      const row = y * w
      const srow = sy * w
      for (let x = 12; x < w - 12; x += 12) {
        const sx = x + dx
        if (sx < 0 || sx >= w) continue
        const i = row + x
        const si = srow + sx
        if (targetMask[i] !== 0 || cleanMask[si] !== 0) continue
        const p = i * 3
        const sp = si * 3
        sum += Math.abs(targetRgb[p] - cleanRgb[sp]) +
          Math.abs(targetRgb[p + 1] - cleanRgb[sp + 1]) +
          Math.abs(targetRgb[p + 2] - cleanRgb[sp + 2])
        cnt++
      }
    }
    return cnt >= 12 ? sum / (cnt * 3) : 999
  }

  let bestDx = 0
  let bestDy = 0
  let bestErr = evalShift(0, 0)
  for (let dy = -9; dy <= 9; dy += 3) {
    for (let dx = -9; dx <= 9; dx += 3) {
      if (dx === 0 && dy === 0) continue
      const e = evalShift(dx, dy)
      if (e < bestErr) { bestErr = e; bestDx = dx; bestDy = dy }
    }
  }
  const cx = bestDx
  const cy = bestDy
  for (let dy = cy - 2; dy <= cy + 2; dy++) {
    for (let dx = cx - 2; dx <= cx + 2; dx++) {
      const e = evalShift(dx, dy)
      if (e < bestErr) { bestErr = e; bestDx = dx; bestDy = dy }
    }
  }
  return { dx: bestDx, dy: bestDy, err: bestErr }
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

    // 2. 阶段一：同镜头跨帧运动补偿干净像素借用（±45 帧滑窗覆盖完整台词句，还原真实 1080p 背景纹理）
    const curShot = shotId[t]
    const maxLook = 45
    const shiftCache = new Map<number, { dx: number; dy: number; err: number }>()
    const getShift = (nt: number) => {
      let s = shiftCache.get(nt)
      if (!s) {
        s = estimateStripTranslation(orig, mask, frames[nt], masks[nt], w, h)
        shiftCache.set(nt, s)
      }
      return s
    }

    // 优先定位同镜头前后最近的整帧干净帧（或低掩码帧）
    let prevCleanT = -1
    for (let dt = 1; dt <= maxLook && t - dt >= 0; dt++) {
      const nt = t - dt
      if (shotId[nt] !== curShot) break
      let mCnt = 0
      const nm = masks[nt]
      for (let k = 0; k < n; k += 8) if (nm[k] !== 0) mCnt++
      if (mCnt <= 6) { prevCleanT = nt; break }
    }
    let nextCleanT = -1
    for (let dt = 1; dt <= maxLook && t + dt < T; dt++) {
      const nt = t + dt
      if (shotId[nt] !== curShot) break
      let mCnt = 0
      const nm = masks[nt]
      for (let k = 0; k < n; k += 8) if (nm[k] !== 0) mCnt++
      if (mCnt <= 6) { nextCleanT = nt; break }
    }

    const prevShift = prevCleanT >= 0 ? getShift(prevCleanT) : null
    const nextShift = nextCleanT >= 0 ? getShift(nextCleanT) : null
    const usePrevClean = prevShift !== null && prevShift.err < 20
    const useNextClean = nextShift !== null && nextShift.err < 20

    let maskedCount = 0
    let resolvedCount = 0
    for (let y = 1; y < h - 1; y++) {
      const row = y * w
      for (let x = 1; x < w - 1; x++) {
        const i = row + x
        if (mask[i] === 0) continue
        maskedCount++

        let pR = 0, pG = 0, pB = 0, pW = 0
        if (usePrevClean && prevCleanT >= 0 && prevShift) {
          const sx = x + prevShift.dx
          const sy = y + prevShift.dy
          if (sx >= 1 && sx < w - 1 && sy >= 1 && sy < h - 1) {
            const si = sy * w + sx
            const nm = masks[prevCleanT]
            if (nm[si] === 0 && nm[si - 1] === 0 && nm[si + 1] === 0 && nm[si - w] === 0 && nm[si + w] === 0) {
              const wt = 1 / ((t - prevCleanT) * (prevShift.err + 2))
              const sp = si * 3
              pR += frames[prevCleanT][sp] * wt
              pG += frames[prevCleanT][sp + 1] * wt
              pB += frames[prevCleanT][sp + 2] * wt
              pW += wt
            }
          }
        }
        if (useNextClean && nextCleanT >= 0 && nextShift) {
          const sx = x + nextShift.dx
          const sy = y + nextShift.dy
          if (sx >= 1 && sx < w - 1 && sy >= 1 && sy < h - 1) {
            const si = sy * w + sx
            const nm = masks[nextCleanT]
            if (nm[si] === 0 && nm[si - 1] === 0 && nm[si + 1] === 0 && nm[si - w] === 0 && nm[si + w] === 0) {
              const wt = 1 / ((nextCleanT - t) * (nextShift.err + 2))
              const sp = si * 3
              pR += frames[nextCleanT][sp] * wt
              pG += frames[nextCleanT][sp + 1] * wt
              pB += frames[nextCleanT][sp + 2] * wt
              pW += wt
            }
          }
        }

        if (pW > 0) {
          const p = i * 3
          const rVal = pR / pW
          const gVal = pG / pW
          const bVal = pB / pW
          const origLum = (77 * orig[p] + 150 * orig[p + 1] + 29 * orig[p + 2]) >> 8
          if (mask[i] === 2 && origLum < 140) {
            out[p] = Math.round(rVal * 0.65 + orig[p] * 0.35)
            out[p + 1] = Math.round(gVal * 0.65 + orig[p + 1] * 0.35)
            out[p + 2] = Math.round(bVal * 0.65 + orig[p + 2] * 0.35)
          } else {
            out[p] = Math.round(rVal)
            out[p + 1] = Math.round(gVal)
            out[p + 2] = Math.round(bVal)
          }
          resolved[i] = 1
          resolvedCount++
        }
      }
    }

    // 2b. 仅当整帧干净借用仍有未解决像素时，才执行同镜头错位帧局部像素借用
    if (resolvedCount < maskedCount) {
      const probeOffsets = [-10, 10, -22, 22, -36, 36]
      const probeFrames: Array<{ nt: number; dx: number; dy: number; wt: number }> = []
      for (const dt of probeOffsets) {
        const nt = t + dt
        if (nt < 0 || nt >= T || shotId[nt] !== curShot) continue
        if (nt === prevCleanT || nt === nextCleanT) continue
        const sh = getShift(nt)
        if (sh.err < 18) {
          probeFrames.push({ nt, dx: sh.dx, dy: sh.dy, wt: 1 / (Math.abs(dt) * (sh.err + 2.5)) })
        }
      }
      if (probeFrames.length > 0) {
        for (let y = 2; y < h - 2; y++) {
          const row = y * w
          for (let x = 2; x < w - 2; x++) {
            const i = row + x
            if (mask[i] === 0 || resolved[i] === 1) continue
            let pR = 0, pG = 0, pB = 0, pW = 0
            for (const pf of probeFrames) {
              const sx = x + pf.dx
              const sy = y + pf.dy
              if (sx < 2 || sx >= w - 2 || sy < 2 || sy >= h - 2) continue
              const si = sy * w + sx
              const nm = masks[pf.nt]
              if (
                nm[si] === 0 &&
                nm[si - 2] === 0 && nm[si + 2] === 0 &&
                nm[si - w * 2] === 0 && nm[si + w * 2] === 0
              ) {
                const sp = si * 3
                pR += frames[pf.nt][sp] * pf.wt
                pG += frames[pf.nt][sp + 1] * pf.wt
                pB += frames[pf.nt][sp + 2] * pf.wt
                pW += pf.wt
              }
            }
            if (pW > 0) {
              const p = i * 3
              out[p] = Math.round(pR / pW)
              out[p + 1] = Math.round(pG / pW)
              out[p + 2] = Math.round(pB / pW)
              resolved[i] = 1
              resolvedCount++
            }
          }
        }
      }
    }

    // 3. 阶段二：仅当仍有未解决遮挡笔画时执行方向感知 Telea 快速行军空间修复
    if (resolvedCount < maskedCount) {
      for (let i = 0; i < n; i++) {
        if (mask[i] !== 0 && resolved[i] === 0) spatialFlag[i] = 1
      }
      spatialTeleaInpaint(out, orig, mask, resolved, w, h)
    }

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

  // 启动解码器进程（固定与编码器完全一致的 fps，保证输出条带时间戳与原视频 100% 逐帧对齐）
  const decoder = spawn(
    bin,
    [
      '-hide_banner', '-loglevel', 'error',
      '-i', opts.absSourceVideo,
      '-vf', `fps=${fps},crop=${w}:${h}:${opts.x}:${opts.y}`,
      '-f', 'rawvideo',
      '-pix_fmt', 'rgb24',
      'pipe:1',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
  )
  let decErr = ''
  decoder.stderr.on('data', (d: Buffer) => { decErr += d.toString('utf8') })

  const WINDOW_STEP = 60
  const OVERLAP = 45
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

async function extractScaledRgbFrame(
  absVideoPath: string,
  timeSec: number,
  targetW: number,
  targetH: number,
): Promise<Buffer | null> {
  const bin = ffmpegPath
  if (!bin) return null
  const expectedBytes = targetW * targetH * 3
  return await new Promise<Buffer | null>((resolve) => {
    const proc = spawn(bin, [
      '-hide_banner', '-loglevel', 'error',
      '-ss', Math.max(0, timeSec).toFixed(3),
      '-i', absVideoPath,
      '-frames:v', '1',
      '-vf', `scale=${targetW}:${targetH}`,
      '-f', 'rawvideo',
      '-pix_fmt', 'rgb24',
      'pipe:1',
    ], { stdio: ['ignore', 'pipe', 'ignore'] })

    const chunks: Buffer[] = []
    let total = 0
    const timer = setTimeout(() => {
      try { proc.kill('SIGKILL') } catch {}
      resolve(null)
    }, 15_000)

    proc.stdout.on('data', (chunk: Buffer) => {
      chunks.push(chunk)
      total += chunk.length
    })
    proc.once('error', () => {
      clearTimeout(timer)
      resolve(null)
    })
    proc.once('close', (code) => {
      clearTimeout(timer)
      if (code !== 0 || total < expectedBytes) {
        resolve(null)
        return
      }
      const buf = Buffer.concat(chunks, total)
      resolve(buf.subarray(0, expectedBytes))
    })
  })
}

export interface AutoLocateSubtitleResult {
  found: boolean
  box: ReplaceSubtitleEraseBox | null
  bandTopPct: number | null
  bandBotPct: number | null
  sampleCount: number
}

/**
 * 零成本本地像素扫描：在对白活跃帧上用笔画检测定位原片硬字幕真实垂直带，
 * 防止视觉模型误报（如把框标在人脸）或默认框（y=76%）漏掉 65%~71% 区域的字幕。
 */
export async function autoLocateHardSubtitleBox(opts: {
  absVideoPath: string
  videoW: number
  videoH: number
  durationSec?: number
  cues?: Array<{ start: number; end: number }>
}): Promise<AutoLocateSubtitleResult> {
  const vw = Math.max(16, Math.round(opts.videoW || 1080))
  const vh = Math.max(16, Math.round(opts.videoH || 1920))
  const dur = Math.max(0.5, Number(opts.durationSec) || 0)

  const targetW = 360
  const rawTargetH = Math.max(160, Math.round((targetW * vh) / vw))
  const targetH = rawTargetH - (rawTargetH % 2)

  // 1. 选择对白采样时间点（最多 8 帧）
  const spokenTimes: number[] = []
  const validCues = (opts.cues || []).filter(c => Number.isFinite(c.start) && Number.isFinite(c.end) && c.end - c.start >= 0.35)
  if (validCues.length > 0) {
    const maxSamples = Math.min(8, validCues.length)
    for (let i = 0; i < maxSamples; i++) {
      const idx = Math.min(validCues.length - 1, Math.floor(((i + 0.5) * validCues.length) / maxSamples))
      const c = validCues[idx]
      spokenTimes.push((c.start + c.end) * 0.5)
    }
  } else {
    const span = dur > 1 ? dur : 20
    const count = span < 3 ? 4 : 8
    for (let i = 0; i < count; i++) {
      spokenTimes.push(span * (0.12 + (0.76 * i) / Math.max(1, count - 1)))
    }
  }

  // 2. 选择无对白间隔帧（用于排除静态台标/水印，至少 2 帧才启用排除）
  const gapTimes: number[] = []
  if (validCues.length >= 2) {
    const sorted = [...validCues].sort((a, b) => a.start - b.start)
    for (let i = 0; i < sorted.length - 1 && gapTimes.length < 3; i++) {
      const gap = sorted[i + 1].start - sorted[i].end
      if (gap >= 1.0) {
        gapTimes.push(sorted[i].end + gap * 0.5)
      }
    }
  }

  // 并发抽帧（限制 4 并发避免过多 ffmpeg 进程）
  const extractMany = async (times: number[]): Promise<Buffer[]> => {
    const out: Buffer[] = []
    const batchSize = 4
    for (let i = 0; i < times.length; i += batchSize) {
      const batch = times.slice(i, i + batchSize)
      const res = await Promise.all(batch.map(t => extractScaledRgbFrame(opts.absVideoPath, t, targetW, targetH)))
      for (const b of res) {
        if (b) out.push(b)
      }
    }
    return out
  }

  const spokenFrames = await extractMany(spokenTimes)
  if (spokenFrames.length === 0) {
    return { found: false, box: null, bandTopPct: null, bandBotPct: null, sampleCount: 0 }
  }
  const gapFrames = gapTimes.length >= 2 ? await extractMany(gapTimes) : []

  // 扫描中下区 y ∈ [45%, 96%], x ∈ [5%, 95%]
  const yStart = Math.floor(targetH * 0.45)
  const yEnd = Math.min(targetH, Math.ceil(targetH * 0.96))
  const xStart = Math.floor(targetW * 0.05)
  const xEnd = Math.min(targetW, Math.ceil(targetW * 0.95))
  const roiW = xEnd - xStart
  const roiH = yEnd - yStart
  if (roiW < 24 || roiH < 24) {
    return { found: false, box: null, bandTopPct: null, bandBotPct: null, sampleCount: spokenFrames.length }
  }

  const cropRoi = (fullRgb: Buffer): Uint8Array => {
    const roi = new Uint8Array(roiW * roiH * 3)
    for (let ry = 0; ry < roiH; ry++) {
      const srcOff = ((yStart + ry) * targetW + xStart) * 3
      const dstOff = ry * roiW * 3
      roi.set(fullRgb.subarray(srcOff, srcOff + roiW * 3), dstOff)
    }
    return roi
  }

  // 静态水印像素统计
  const staticCount = new Uint8Array(roiW * roiH)
  for (const gf of gapFrames) {
    const m = detectSubtitleStrokeMask(cropRoi(gf), roiW, roiH)
    for (let i = 0; i < m.length; i++) {
      if (m[i] === 1) staticCount[i]++
    }
  }
  const hasStaticFilter = gapFrames.length >= 2

  const rowHits = new Float32Array(roiH)
  const rowFrameCount = new Uint16Array(roiH)
  const rowCenterXSum = new Float32Array(roiH)
  const rowCenterXWeight = new Float32Array(roiH)
  const minRowPx = Math.max(4, Math.round(roiW * 0.015))

  for (const sf of spokenFrames) {
    const m = detectSubtitleStrokeMask(cropRoi(sf), roiW, roiH)
    for (let ry = 0; ry < roiH; ry++) {
      const base = ry * roiW
      let cnt = 0
      let xSum = 0
      for (let rx = 0; rx < roiW; rx++) {
        const idx = base + rx
        if (m[idx] === 1 && !(hasStaticFilter && staticCount[idx] >= gapFrames.length)) {
          cnt++
          xSum += rx
        }
      }
      if (cnt >= minRowPx) {
        rowHits[ry] += cnt
        rowFrameCount[ry] += 1
        rowCenterXSum[ry] += xSum
        rowCenterXWeight[ry] += cnt
      }
    }
  }

  const minFramesReq = spokenFrames.length >= 3 ? 2 : 1
  const minTotalHits = Math.max(8, Math.round(roiW * 0.025) * minFramesReq)

  // 提取连续活跃垂直带，并合并间隔 ≤ 1.8% 高度的相邻双行字幕
  interface Band {
    top: number
    bot: number
    hits: number
    maxFrames: number
    xSum: number
    xWeight: number
  }
  const rawBands: Band[] = []
  let cur: Band | null = null
  for (let ry = 0; ry < roiH; ry++) {
    const active = rowFrameCount[ry] >= minFramesReq && rowHits[ry] >= minTotalHits
    if (active) {
      if (!cur) {
        cur = {
          top: ry,
          bot: ry,
          hits: rowHits[ry],
          maxFrames: rowFrameCount[ry],
          xSum: rowCenterXSum[ry],
          xWeight: rowCenterXWeight[ry],
        }
      } else {
        cur.bot = ry
        cur.hits += rowHits[ry]
        if (rowFrameCount[ry] > cur.maxFrames) cur.maxFrames = rowFrameCount[ry]
        cur.xSum += rowCenterXSum[ry]
        cur.xWeight += rowCenterXWeight[ry]
      }
    } else if (cur) {
      rawBands.push(cur)
      cur = null
    }
  }
  if (cur) rawBands.push(cur)

  if (rawBands.length === 0) {
    return { found: false, box: null, bandTopPct: null, bandBotPct: null, sampleCount: spokenFrames.length }
  }

  const mergeGapPx = Math.max(4, Math.round(targetH * 0.018))
  const bands: Band[] = []
  for (const b of rawBands) {
    const prev = bands[bands.length - 1]
    if (prev && b.top - prev.bot <= mergeGapPx) {
      prev.bot = b.bot
      prev.hits += b.hits
      prev.maxFrames = Math.max(prev.maxFrames, b.maxFrames)
      prev.xSum += b.xSum
      prev.xWeight += b.xWeight
    } else {
      bands.push({ ...b })
    }
  }

  // 评选最优字幕带：高笔画密度 + 水平居中 + 合理高度（1.5% ~ 20% 画面高度）
  let bestBand: Band | null = null
  let bestScore = -1
  for (const b of bands) {
    const bandH = b.bot - b.top + 1
    const bandHPct = (bandH / targetH) * 100
    if (bandHPct < 1.2 || bandHPct > 22) continue
    const centerXNorm = b.xWeight > 0 ? (b.xSum / b.xWeight) / roiW : 0.5
    const centerDist = Math.abs(centerXNorm - 0.5)
    if (centerDist > 0.28) continue
    const centerBonus = 1 - centerDist * 1.4
    const frameBonus = 0.6 + 0.4 * (b.maxFrames / Math.max(1, spokenFrames.length))
    const score = b.hits * centerBonus * frameBonus
    if (score > bestScore) {
      bestScore = score
      bestBand = b
    }
  }

  if (!bestBand) {
    return { found: false, box: null, bandTopPct: null, bandBotPct: null, sampleCount: spokenFrames.length }
  }

  const bandTopPct = ((yStart + bestBand.top) / targetH) * 100
  const bandBotPct = ((yStart + bestBand.bot + 1) / targetH) * 100
  const rawHPct = bandBotPct - bandTopPct
  const padV = Math.max(2.2, Math.min(3.5, rawHPct * 0.4))
  const yPct = Math.max(2, Math.min(90, Number((bandTopPct - padV).toFixed(1))))
  const hPct = Math.max(8.5, Math.min(22, Number((rawHPct + padV * 2).toFixed(1))))
  const isPortrait = vh > vw
  const box = normalizeSubtitleEraseBox({
    xPct: isPortrait ? 6 : 8,
    yPct,
    wPct: isPortrait ? 88 : 84,
    hPct,
  }, isPortrait)

  return {
    found: true,
    box,
    bandTopPct: Number(bandTopPct.toFixed(1)),
    bandBotPct: Number(bandBotPct.toFixed(1)),
    sampleCount: spokenFrames.length,
  }
}

/**
 * 校验当前擦除框是否真的盖住了原片硬字幕；
 * - 若框严重偏离（如标在人脸 y=44% 或默认 y=76% 漏掉 66% 字幕），自动纠偏到真实字幕带；
 * - 若框虽命中但上下紧贴截断笔画（如 h=4%），自动外扩留出安全边距。
 */
export async function ensureValidSubtitleEraseBox(opts: {
  absVideoPath: string
  videoW: number
  videoH: number
  durationSec?: number
  cues?: Array<{ start: number; end: number }>
  currentBox: ReplaceSubtitleEraseBox | null | undefined
}): Promise<{ box: ReplaceSubtitleEraseBox; corrected: boolean; reason: string }> {
  const isPortrait = (opts.videoH || 1920) > (opts.videoW || 1080)
  const normalized = normalizeSubtitleEraseBox(opts.currentBox, isPortrait)
  const detected = await autoLocateHardSubtitleBox({
    absVideoPath: opts.absVideoPath,
    videoW: opts.videoW,
    videoH: opts.videoH,
    durationSec: opts.durationSec,
    cues: opts.cues,
  })

  if (!detected.found || !detected.box || detected.bandTopPct === null || detected.bandBotPct === null) {
    return { box: normalized, corrected: false, reason: 'no_clear_subtitle_band' }
  }

  const curTop = normalized.yPct
  const curBot = normalized.yPct + normalized.hPct
  const bandTop = detected.bandTopPct
  const bandBot = detected.bandBotPct
  const bandH = Math.max(0.5, bandBot - bandTop)
  const overlap = Math.max(0, Math.min(curBot, bandBot) - Math.max(curTop, bandTop))
  const overlapRatio = overlap / bandH

  if (overlapRatio < 0.55) {
    return {
      box: detected.box,
      corrected: true,
      reason: `relocated_from_${curTop.toFixed(1)}_to_${detected.box.yPct.toFixed(1)}`,
    }
  }

  // 框已命中字幕带，但上下/左右太窄容易裁切笔画边角 -> 自动安全外扩
  const needsTopPad = curTop > bandTop - 1.4
  const needsBotPad = curBot < bandBot + 1.4
  const needsWide = normalized.wPct < 70
  if (needsTopPad || needsBotPad || needsWide) {
    const newTop = Math.min(curTop, detected.box.yPct)
    const newBot = Math.max(curBot, detected.box.yPct + detected.box.hPct)
    const newW = Math.max(normalized.wPct, detected.box.wPct)
    const newX = Math.max(0, Math.min(100 - newW, (100 - newW) * 0.5))
    const expanded = normalizeSubtitleEraseBox({
      xPct: Number(newX.toFixed(1)),
      yPct: Number(newTop.toFixed(1)),
      wPct: Number(newW.toFixed(1)),
      hPct: Number(Math.max(8.5, newBot - newTop).toFixed(1)),
    }, isPortrait)
    return {
      box: expanded,
      corrected: true,
      reason: `expanded_tight_box_h_${normalized.hPct.toFixed(1)}_to_${expanded.hPct.toFixed(1)}`,
    }
  }

  return { box: normalized, corrected: false, reason: 'box_already_covers_band' }
}
