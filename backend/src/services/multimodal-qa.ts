/**
 * 三层多模态短剧质检与高清对比联排图（Contact Sheet）服务
 *
 * 1. 资产质检（inspectEpisodeAssets）：
 *    - Tier-1 硬指标：Sharp 校验分辨率/画幅/方差防纯黑纯白废图；FFmpeg/ffprobe 校验角色音色时长与非静音人声占比
 *    - Tier-2 高清总览拼图：生成 `data/static/qa/episode_<id>_assets_sheet.jpg`（1920px 宽，2 列卡片，含清晰标签与状态），
 *      同时返回每个资产原图与音色的绝对路径供主控 Agent 原生多模态 `read_file` 精审
 *
 * 2. 分镜视频质检（inspectEpisodeVideos）：
 *    - Tier-1 硬指标：复用 `probeClipStream` + `runFfmpegSignalProbe`（人声带通静音检测 + 静止死帧检测 + 内部切镜检测）
 *    - 智能分类：`missing` | `hard_fail_regenerate` | `salvageable_by_trim`（给出精确 trim_in_sec / trim_out_sec 零成本剪辑抢救）| `signal_ok_needs_visual_review`
 *    - Tier-2 对比联排图：每页最多 5 镜，2440px 超清宽幅，左侧 Cell 0 为「角色设定/首帧基准参考图（金框高亮）」，
 *      右侧 Cell 1~6 为视频 0%/20%/40%/60%/80%/100% 抽帧并叠加时间戳角标，方便一眼识别换脸/崩坏/伪字幕
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import sharp from 'sharp'
import { and, eq, isNull } from 'drizzle-orm'
import { db, schema } from '../db/index.js'
import { DATA_ROOT, STORAGE_ROOT } from '../utils/paths.js'
import { ffmpeg, checkFfmpegSuite } from '../utils/ffmpeg.js'
import { probeClipStream } from './ffmpeg-merge.js'
import { runFfmpegSignalProbe } from './clip-qa-probe.js'
import { extractDialogueFromDescription } from './subtitle.js'
import { getStylingsByCharacterIds } from './character-stylings.js'
import { estimateDialogueSpeechSeconds, resolveEpisodeVideoCapability } from './video-model-capabilities.js'

const CJK_FONT_STACK = '"PingFang SC", "Microsoft YaHei", "Hiragino Sans GB", "SimHei", "Heiti SC", "Noto Sans CJK SC", sans-serif'

function toAbsMediaPath(relOrAbs?: string | null): string | null {
  const raw = String(relOrAbs || '').trim()
  if (!raw || /^https?:\/\//i.test(raw)) return null
  const normalized = raw.replace(/\\/g, '/')
  if (/^\/?static\//i.test(normalized)) {
    const relStatic = normalized.replace(/^\/+/, '')
    return path.join(DATA_ROOT, relStatic)
  }
  if (path.isAbsolute(raw)) {
    if (fs.existsSync(raw)) return raw
    return path.join(STORAGE_ROOT, normalized.replace(/^\/+/, ''))
  }
  const cleaned = normalized.replace(/^\/+/, '')
  return path.join(STORAGE_ROOT, cleaned)
}

function escapeXml(str: string): string {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function truncateText(str: string, maxLen: number): string {
  const s = String(str || '').replace(/\s+/g, ' ').trim()
  return s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s
}

function round2(n: number): number {
  return Math.round(n * 100) / 100
}

export interface ImageSignalCheck {
  exists: boolean
  width: number
  height: number
  aspect_ratio: number
  mean_stddev: number
  verdict: 'pass' | 'missing' | 'fail'
  issues: string[]
}

export interface VoiceSignalCheck {
  bound: boolean
  exists: boolean
  duration_sec: number
  active_speech_ratio: number
  verdict: 'pass' | 'missing' | 'fail'
  issues: string[]
}

async function checkImageSignals(absPath: string | null): Promise<ImageSignalCheck> {
  if (!absPath || !fs.existsSync(absPath)) {
    return { exists: false, width: 0, height: 0, aspect_ratio: 0, mean_stddev: 0, verdict: 'missing', issues: ['图片文件缺失'] }
  }
  try {
    const img = sharp(absPath)
    const [meta, stats] = await Promise.all([img.metadata(), img.stats()])
    const width = meta.width || 0
    const height = meta.height || 0
    const aspectRatio = width > 0 && height > 0 ? round2(width / height) : 0
    const meanStddev = stats.channels.length
      ? round2(stats.channels.reduce((sum, ch) => sum + (ch.stdev || 0), 0) / stats.channels.length)
      : 0

    const issues: string[] = []
    if (width < 512 || height < 288) issues.push(`分辨率过低 (${width}x${height})`)
    if (aspectRatio > 0 && (aspectRatio < 0.5 || aspectRatio > 2.4)) issues.push(`画幅异常 (${aspectRatio})`)
    if (meanStddev < 8) issues.push(`画面方差过低 (${meanStddev})，疑似纯色/黑屏废图`)

    return {
      exists: true,
      width,
      height,
      aspect_ratio: aspectRatio,
      mean_stddev: meanStddev,
      verdict: issues.length ? 'fail' : 'pass',
      issues,
    }
  } catch (err: any) {
    return {
      exists: false,
      width: 0,
      height: 0,
      aspect_ratio: 0,
      mean_stddev: 0,
      verdict: 'fail',
      issues: [`图片损坏或无法解码: ${err?.message || 'unknown'}`],
    }
  }
}

async function checkVoiceSignals(absPath: string | null): Promise<VoiceSignalCheck> {
  if (!absPath) {
    return { bound: false, exists: false, duration_sec: 0, active_speech_ratio: 0, verdict: 'missing', issues: ['尚未绑定角色参考音色'] }
  }
  if (!fs.existsSync(absPath)) {
    return { bound: true, exists: false, duration_sec: 0, active_speech_ratio: 0, verdict: 'fail', issues: ['音色文件丢失'] }
  }

  const suite = await checkFfmpegSuite()
  let durationSec = 0
  if (suite.ffprobe) {
    durationSec = await new Promise<number>((resolve) => {
      ffmpeg.ffprobe(absPath, (err, md) => {
        const d = Number(md?.format?.duration)
        resolve(!err && Number.isFinite(d) && d > 0 ? round2(d) : 0)
      })
    })
  }

  let activeRatio = durationSec > 0 ? 1 : 0
  if (suite.ffmpeg && durationSec > 0) {
    const probe = await runFfmpegSignalProbe(absPath, durationSec, true)
    const voicedSec = probe.vocalBursts.reduce((sum, b) => sum + Math.max(0, b.end - b.start), 0)
    activeRatio = round2(Math.min(1, voicedSec / Math.max(0.1, durationSec)))
  }

  const issues: string[] = []
  if (durationSec < 1.0) issues.push(`音色时长过短 (${durationSec}s < 1.0s)`)
  if (durationSec > 35) issues.push(`音色时长过长 (${durationSec}s > 35s)`)
  if (durationSec >= 1.0 && activeRatio < 0.2) issues.push(`有效人声占比过低 (${Math.round(activeRatio * 100)}%)，疑似静音文件`)

  return {
    bound: true,
    exists: true,
    duration_sec: durationSec,
    active_speech_ratio: activeRatio,
    verdict: issues.length ? 'fail' : 'pass',
    issues,
  }
}

function makePlaceholderSvg(width: number, height: number, title: string, subtitle = ''): Buffer {
  const svg = `<svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">
    <rect width="100%" height="100%" fill="#181c24"/>
    <rect x="2" y="2" width="${width - 4}" height="${height - 4}" fill="none" stroke="#334155" stroke-width="2" stroke-dasharray="8 6"/>
    <text x="50%" y="48%" fill="#94a3b8" font-family='${CJK_FONT_STACK}' font-size="22" font-weight="600" text-anchor="middle">${escapeXml(title)}</text>
    ${subtitle ? `<text x="50%" y="62%" fill="#64748b" font-family='${CJK_FONT_STACK}' font-size="14" text-anchor="middle">${escapeXml(subtitle)}</text>` : ''}
  </svg>`
  return Buffer.from(svg)
}

function makeBannerSvg(width: number, height: number, title: string, badge: string, badgeColor: string, subline?: string): Buffer {
  const svg = `<svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">
    <rect width="100%" height="100%" fill="#0f172a"/>
    <rect x="0" y="${height - 2}" width="${width}" height="2" fill="#1e293b"/>
    <rect x="14" y="10" width="96" height="28" rx="6" fill="${badgeColor}"/>
    <text x="62" y="29" fill="#ffffff" font-family='${CJK_FONT_STACK}' font-size="14" font-weight="700" text-anchor="middle">${escapeXml(badge)}</text>
    <text x="124" y="30" fill="#f8fafc" font-family='${CJK_FONT_STACK}' font-size="18" font-weight="700">${escapeXml(truncateText(title, 95))}</text>
    ${subline ? `<text x="14" y="58" fill="#cbd5e1" font-family='${CJK_FONT_STACK}' font-size="14">${escapeXml(truncateText(subline, 130))}</text>` : ''}
  </svg>`
  return Buffer.from(svg)
}

function makeFrameOverlaySvg(width: number, height: number, label: string, highlightGold = false): Buffer {
  const pillW = Math.min(width - 12, Math.max(92, label.length * 10 + 22))
  const svg = `<svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">
    ${highlightGold ? `<rect x="2" y="2" width="${width - 4}" height="${height - 4}" fill="none" stroke="#f59e0b" stroke-width="4"/>` : `<rect x="1" y="1" width="${width - 2}" height="${height - 2}" fill="none" stroke="#334155" stroke-width="1"/>`}
    <rect x="8" y="8" width="${pillW}" height="24" rx="5" fill="${highlightGold ? '#b45309' : 'rgba(15,23,42,0.82)'}"/>
    <text x="${8 + pillW / 2}" y="24" fill="#ffffff" font-family='${CJK_FONT_STACK}' font-size="13" font-weight="700" text-anchor="middle">${escapeXml(label)}</text>
  </svg>`
  return Buffer.from(svg)
}

async function renderCellBuffer(absImgPath: string | null, width: number, height: number, fallbackLabel: string): Promise<Buffer> {
  if (absImgPath && fs.existsSync(absImgPath)) {
    try {
      return await sharp(absImgPath)
        .resize(width, height, { fit: 'cover', position: 'centre' })
        .jpeg({ quality: 88 })
        .toBuffer()
    } catch {}
  }
  return sharp(makePlaceholderSvg(width, height, fallbackLabel)).jpeg({ quality: 85 }).toBuffer()
}

function makeSlotBottomLabelSvg(width: number, height: number, label: string, drawLeftBorder = false, drawTopBorder = false): Buffer {
  const barH = Math.min(24, Math.max(18, Math.round(height * 0.16)))
  const fontSize = Math.min(13, Math.max(10, barH - 7))
  const textY = height - Math.round((barH - fontSize) / 2) - 2
  const svg = `<svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">
    ${drawLeftBorder ? `<line x1="0.5" y1="0" x2="0.5" y2="${height}" stroke="#f59e0b" stroke-width="1.5"/>` : ''}
    ${drawTopBorder ? `<line x1="0" y1="0.5" x2="${width}" y2="0.5" stroke="#f59e0b" stroke-width="1.5"/>` : ''}
    <rect x="0" y="${height - barH}" width="${width}" height="${barH}" fill="rgba(15,23,42,0.84)"/>
    <text x="${width / 2}" y="${textY}" fill="#fef3c7" font-family='${CJK_FONT_STACK}' font-size="${fontSize}" font-weight="700" text-anchor="middle">${escapeXml(truncateText(label, 8))}</text>
  </svg>`
  return Buffer.from(svg)
}

/**
 * 渲染多角色基准格中的单个角色肖像槽：
 * 本项目角色三视图/造型卡多为 16:9 横图，左侧 ~48% 为高清正面大头+衣领特写，右侧为全身三视图。
 * 拼进窄槽位时优先提取左侧正面人像区域，确保每位同场角色的五官与服装领口都清晰可辨。
 */
async function renderPortraitSlotBuffer(
  absImgPath: string | null,
  slotW: number,
  slotH: number,
  label: string,
  drawLeftBorder = false,
  drawTopBorder = false,
): Promise<Buffer> {
  let baseBuf: Buffer | null = null
  if (absImgPath && fs.existsSync(absImgPath)) {
    try {
      const meta = await sharp(absImgPath).metadata()
      const imgW = meta.width || 0
      const imgH = meta.height || 0
      if (imgW > 0 && imgH > 0 && imgW > imgH * 1.28 && slotW < slotH * 1.25) {
        const extractW = Math.max(1, Math.min(imgW, Math.round(imgW * 0.48)))
        baseBuf = await sharp(absImgPath)
          .extract({ left: 0, top: 0, width: extractW, height: imgH })
          .resize(slotW, slotH, { fit: 'cover', position: 'top' })
          .jpeg({ quality: 88 })
          .toBuffer()
      } else {
        baseBuf = await sharp(absImgPath)
          .resize(slotW, slotH, { fit: 'cover', position: 'centre' })
          .jpeg({ quality: 88 })
          .toBuffer()
      }
    } catch {
      try {
        baseBuf = await sharp(absImgPath)
          .resize(slotW, slotH, { fit: 'cover', position: 'centre' })
          .jpeg({ quality: 88 })
          .toBuffer()
      } catch {}
    }
  }
  if (!baseBuf) {
    baseBuf = await sharp(makePlaceholderSvg(slotW, slotH, truncateText(label, 6))).jpeg({ quality: 84 }).toBuffer()
  }
  return sharp(baseBuf)
    .composite([{ input: makeSlotBottomLabelSvg(slotW, slotH, label, drawLeftBorder, drawTopBorder), top: 0, left: 0 }])
    .jpeg({ quality: 88 })
    .toBuffer()
}

/**
 * 渲染多角色/多主体基准参考格：
 * - 0 项：占位图
 * - 1 项：单图全格渲染
 * - 2 项：左右 2x1 并排拼图（各自裁取正面头像+衣领并带底部姓名角标）
 * - 3~4 项：2x2 四宫格拼图（3人时第4格可放额外道具或“同场3人”提示）
 */
async function renderMultiRefCellBuffer(
  refs: Array<{ path: string | null; name: string }>,
  width: number,
  height: number,
  fallbackLabel: string,
  extraFourthSlot?: { path: string | null; name: string } | null,
): Promise<Buffer> {
  if (!refs.length) {
    return renderCellBuffer(null, width, height, fallbackLabel)
  }
  if (refs.length === 1) {
    return renderCellBuffer(refs[0].path, width, height, fallbackLabel)
  }
  if (refs.length === 2) {
    const leftW = Math.floor(width / 2)
    const rightW = width - leftW
    const [leftBuf, rightBuf] = await Promise.all([
      renderPortraitSlotBuffer(refs[0].path, leftW, height, refs[0].name, false, false),
      renderPortraitSlotBuffer(refs[1].path, rightW, height, refs[1].name, true, false),
    ])
    return sharp({
      create: { width, height, channels: 3, background: { r: 15, g: 23, b: 42 } },
    })
      .composite([
        { input: leftBuf, top: 0, left: 0 },
        { input: rightBuf, top: 0, left: leftW },
      ])
      .jpeg({ quality: 88 })
      .toBuffer()
  }

  const slots = refs.slice(0, 4)
  const leftW = Math.floor(width / 2)
  const rightW = width - leftW
  const topH = Math.floor(height / 2)
  const bottomH = height - topH

  const gridSpecs: Array<{ item: { path: string | null; name: string } | null; w: number; h: number; left: number; top: number; drawLeft: boolean; drawTop: boolean }> = [
    { item: slots[0] || null, w: leftW, h: topH, left: 0, top: 0, drawLeft: false, drawTop: false },
    { item: slots[1] || null, w: rightW, h: topH, left: leftW, top: 0, drawLeft: true, drawTop: false },
    { item: slots[2] || null, w: leftW, h: bottomH, left: 0, top: topH, drawLeft: false, drawTop: true },
    { item: slots[3] || extraFourthSlot || null, w: rightW, h: bottomH, left: leftW, top: topH, drawLeft: true, drawTop: true },
  ]

  const composites: sharp.OverlayOptions[] = []
  for (const spec of gridSpecs) {
    if (spec.item) {
      const buf = await renderPortraitSlotBuffer(spec.item.path, spec.w, spec.h, spec.item.name, spec.drawLeft, spec.drawTop)
      composites.push({ input: buf, top: spec.top, left: spec.left })
    } else {
      const placeholder = await sharp(makePlaceholderSvg(spec.w, spec.h, `同场${slots.length}人`)).jpeg({ quality: 84 }).toBuffer()
      composites.push({ input: placeholder, top: spec.top, left: spec.left })
    }
  }

  return sharp({
    create: { width, height, channels: 3, background: { r: 15, g: 23, b: 42 } },
  })
    .composite(composites)
    .jpeg({ quality: 88 })
    .toBuffer()
}

function buildCompactCharacterLook(
  ch: typeof schema.characters.$inferSelect,
  activeSt?: typeof schema.characterStylings.$inferSelect | null,
): string {
  const clean = (s?: string | null) => String(s || '').replace(/\s+/g, ' ').trim()
  const appearance = truncateText(clean(ch.appearance || ch.description), 70)
  const outfit = truncateText(clean(activeSt?.styling || ch.styling), 70)
  if (appearance && outfit && !appearance.includes(outfit.slice(0, 12))) {
    return `${appearance}；着装：${outfit}`
  }
  return appearance || outfit || truncateText(clean(ch.role), 40)
}

/**
 * 资产三层质检 + 高清总览联排图生成
 */
export async function inspectEpisodeAssets(episodeId: number) {
  const [ep] = await db.select().from(schema.episodes).where(eq(schema.episodes.id, episodeId))
  if (!ep) throw new Error(`剧集 #${episodeId} 不存在`)

  const charLinks = await db.select().from(schema.episodeCharacters).where(eq(schema.episodeCharacters.episodeId, episodeId))
  const sceneLinks = await db.select().from(schema.episodeScenes).where(eq(schema.episodeScenes.episodeId, episodeId))
  const propLinks = await db.select().from(schema.episodeProps).where(eq(schema.episodeProps.episodeId, episodeId))

  const charIds = new Set(charLinks.map(l => l.characterId))
  const sceneIds = new Set(sceneLinks.map(l => l.sceneId))
  const propIds = new Set(propLinks.map(l => l.propId))

  const chars = (await db.select().from(schema.characters).where(and(eq(schema.characters.dramaId, ep.dramaId), isNull(schema.characters.deletedAt))))
    .filter(c => charIds.size === 0 || charIds.has(c.id))
  const stylingsMap = await getStylingsByCharacterIds(chars.map(c => c.id))
  const scenes = (await db.select().from(schema.scenes).where(and(eq(schema.scenes.dramaId, ep.dramaId), isNull(schema.scenes.deletedAt))))
    .filter(s => sceneIds.size === 0 || sceneIds.has(s.id) || s.episodeId === episodeId)
  const props = (await db.select().from(schema.props).where(and(eq(schema.props.dramaId, ep.dramaId), isNull(schema.props.deletedAt))))
    .filter(p => propIds.size === 0 || propIds.has(p.id))

  const charReports = []
  const sheetCards: { badge: string; badgeColor: string; title: string; subline: string; absImage: string | null }[] = []

  for (const ch of chars) {
    const absImg = toAbsMediaPath(ch.localPath || ch.imageUrl)
    const absVoice = toAbsMediaPath(ch.voiceAudioUrl)
    const [imgCheck, voiceCheck] = await Promise.all([checkImageSignals(absImg), checkVoiceSignals(absVoice)])
    const stylings = stylingsMap.get(ch.id) || []
    const stylingReports = []
    for (const st of stylings) {
      const stAbs = toAbsMediaPath(st.localPath || st.imageUrl)
      const stCheck = await checkImageSignals(stAbs)
      stylingReports.push({ id: st.id, name: st.name, abs_image_path: stAbs, image_check: stCheck })
      sheetCards.push({
        badge: 'STYLING',
        badgeColor: '#6366f1',
        title: `造型 #${st.id} · ${ch.name}（${st.name}）`,
        subline: `${stCheck.width}x${stCheck.height} | 状态: ${stCheck.verdict.toUpperCase()} ${stCheck.issues.join('; ')}`,
        absImage: stAbs,
      })
    }

    const overall = imgCheck.verdict === 'pass' && voiceCheck.verdict === 'pass'
      ? 'pass'
      : (imgCheck.verdict === 'fail' || voiceCheck.verdict === 'fail' ? 'fail' : 'missing')

    charReports.push({
      id: ch.id,
      name: ch.name,
      role: ch.role || '',
      image_url: ch.imageUrl || null,
      abs_image_path: absImg,
      voice_audio_url: ch.voiceAudioUrl || null,
      abs_voice_path: absVoice,
      image_check: imgCheck,
      voice_check: voiceCheck,
      overall_verdict: overall,
      stylings: stylingReports,
    })

    sheetCards.push({
      badge: `CHAR #${ch.id}`,
      badgeColor: overall === 'pass' ? '#059669' : overall === 'fail' ? '#dc2626' : '#d97706',
      title: `${ch.name} ${ch.role ? `(${ch.role})` : ''}`,
      subline: `图: ${imgCheck.width}x${imgCheck.height}(${imgCheck.verdict}) | 音色: ${voiceCheck.bound ? `${voiceCheck.duration_sec}s/${Math.round(voiceCheck.active_speech_ratio * 100)}%人声(${voiceCheck.verdict})` : '未绑定'}`,
      absImage: absImg,
    })
  }

  const sceneReports = []
  for (const sc of scenes) {
    const absImg = toAbsMediaPath(sc.localPath || sc.imageUrl)
    const imgCheck = await checkImageSignals(absImg)
    sceneReports.push({
      id: sc.id,
      location: sc.location,
      time: sc.time,
      image_url: sc.imageUrl || null,
      abs_image_path: absImg,
      image_check: imgCheck,
    })
    sheetCards.push({
      badge: `SCENE #${sc.id}`,
      badgeColor: imgCheck.verdict === 'pass' ? '#0284c7' : imgCheck.verdict === 'fail' ? '#dc2626' : '#d97706',
      title: `${sc.location} · ${sc.time}`,
      subline: `空镜校验(需确认无乱入人物) | ${imgCheck.width}x${imgCheck.height} | ${imgCheck.verdict.toUpperCase()} ${imgCheck.issues.join('; ')}`,
      absImage: absImg,
    })
  }

  const propReports = []
  for (const pr of props) {
    const absImg = toAbsMediaPath(pr.localPath || pr.imageUrl)
    const imgCheck = await checkImageSignals(absImg)
    propReports.push({
      id: pr.id,
      name: pr.name,
      image_url: pr.imageUrl || null,
      abs_image_path: absImg,
      image_check: imgCheck,
    })
    sheetCards.push({
      badge: `PROP #${pr.id}`,
      badgeColor: imgCheck.verdict === 'pass' ? '#7c3aed' : '#d97706',
      title: pr.name,
      subline: `${imgCheck.width}x${imgCheck.height} | ${imgCheck.verdict.toUpperCase()}`,
      absImage: absImg,
    })
  }

  // 生成 1920px 宽 2 列高清资产总览拼图
  const qaDir = path.join(STORAGE_ROOT, 'qa')
  await fsp.mkdir(qaDir, { recursive: true })
  const relSheetUrl = `static/qa/episode_${episodeId}_assets_sheet.jpg`
  const absSheetPath = path.join(DATA_ROOT, relSheetUrl)

  const cols = 2
  const pad = 24
  const cardW = 924
  const bannerH = 72
  const imgH = 520
  const cardH = bannerH + imgH
  const headerH = 68
  const rows = Math.max(1, Math.ceil(sheetCards.length / cols))
  const canvasW = pad + cols * (cardW + pad)
  const canvasH = headerH + pad + rows * (cardH + pad)

  const composites: sharp.OverlayOptions[] = [
    {
      input: makeBannerSvg(
        canvasW,
        headerH,
        `Episode #${episodeId} (${ep.title || ''}) 资产定妆质检总览 — 角色 ${charReports.length} · 场景 ${sceneReports.length} · 道具 ${propReports.length}`,
        'ASSET QA',
        '#2563eb',
        '请重点核查：角色五官/画风一致性、肢体手指是否正常、场景空镜是否误画入人物',
      ),
      top: 0,
      left: 0,
    },
  ]

  for (let i = 0; i < sheetCards.length; i++) {
    const card = sheetCards[i]
    const col = i % cols
    const row = Math.floor(i / cols)
    const left = pad + col * (cardW + pad)
    const top = headerH + pad + row * (cardH + pad)
    const bannerBuf = makeBannerSvg(cardW, bannerH, card.title, card.badge, card.badgeColor, card.subline)
    const imgBuf = await renderCellBuffer(card.absImage, cardW, imgH, `${card.badge} 暂无图片`)
    composites.push({ input: bannerBuf, top, left })
    composites.push({ input: imgBuf, top: top + bannerH, left })
  }

  await sharp({
    create: { width: canvasW, height: canvasH, channels: 3, background: { r: 10, g: 14, b: 23 } },
  })
    .composite(composites)
    .jpeg({ quality: 90 })
    .toFile(absSheetPath)

  const missingCount =
    charReports.filter(c => c.image_check.verdict === 'missing' || c.voice_check.verdict === 'missing').length +
    sceneReports.filter(s => s.image_check.verdict === 'missing').length +
    propReports.filter(p => p.image_check.verdict === 'missing').length
  const failedCount =
    charReports.filter(c => c.image_check.verdict === 'fail' || c.voice_check.verdict === 'fail').length +
    sceneReports.filter(s => s.image_check.verdict === 'fail').length +
    propReports.filter(p => p.image_check.verdict === 'fail').length

  return {
    episode_id: episodeId,
    drama_id: ep.dramaId,
    all_passed: missingCount === 0 && failedCount === 0,
    missing_count: missingCount,
    failed_count: failedCount,
    contact_sheet_path: absSheetPath,
    contact_sheet_url: relSheetUrl,
    characters: charReports,
    scenes: sceneReports,
    props: propReports,
  }
}

async function extractVideoKeyframes(absVideoPath: string, durationSec: number, width: number, height: number): Promise<{ ratio: number; timeSec: number; buffer: Buffer }[]> {
  const ratios = [0, 0.2, 0.4, 0.6, 0.8, 1.0]
  const tmpDir = path.join(STORAGE_ROOT, 'temp', `qa_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`)
  await fsp.mkdir(tmpDir, { recursive: true })
  const results: { ratio: number; timeSec: number; buffer: Buffer }[] = []

  try {
    for (let i = 0; i < ratios.length; i++) {
      const ratio = ratios[i]
      const rawTime = ratio === 1.0 ? Math.max(0, durationSec - 0.12) : durationSec * ratio
      const timeSec = round2(Math.max(0, Math.min(Math.max(0, durationSec - 0.05), rawTime)))
      const outPath = path.join(tmpDir, `f_${i}.jpg`)
      await new Promise<void>((resolve) => {
        ffmpeg(absVideoPath)
          .seekInput(timeSec)
          .outputOptions(['-frames:v', '1', '-q:v', '3'])
          .output(outPath)
          .on('end', () => resolve())
          .on('error', () => resolve())
          .run()
      })
      const buf = await renderCellBuffer(fs.existsSync(outPath) ? outPath : null, width, height, `${Math.round(ratio * 100)}% 抽帧失败`)
      results.push({ ratio, timeSec, buffer: buf })
    }
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
  }
  return results
}

/**
 * 分镜视频三层质检 + 分页高清对比联排图（每页 5 镜，左侧基准参考图 + 右侧 6 帧抽帧）
 */
export async function inspectEpisodeVideos(
  episodeId: number,
  options: { storyboardIds?: number[]; shotsPerSheet?: number } = {},
) {
  const [ep] = await db.select().from(schema.episodes).where(eq(schema.episodes.id, episodeId))
  if (!ep) throw new Error(`剧集 #${episodeId} 不存在`)

  let sbs = await db.select().from(schema.storyboards)
    .where(and(eq(schema.storyboards.episodeId, episodeId), isNull(schema.storyboards.deletedAt)))
    .orderBy(schema.storyboards.storyboardNumber)

  if (options.storyboardIds?.length) {
    const allowed = new Set(options.storyboardIds)
    sbs = sbs.filter(sb => allowed.has(sb.id) || allowed.has(sb.storyboardNumber))
  }

  const allCharLinks = await db.select().from(schema.storyboardCharacters)
  const allPropLinks = await db.select().from(schema.storyboardProps)
  const charsById = new Map<number, typeof schema.characters.$inferSelect>()
  for (const c of await db.select().from(schema.characters).where(and(eq(schema.characters.dramaId, ep.dramaId), isNull(schema.characters.deletedAt)))) {
    charsById.set(c.id, c)
  }
  const stylingsMap = await getStylingsByCharacterIds([...charsById.keys()])
  const scenesById = new Map<number, typeof schema.scenes.$inferSelect>()
  for (const sc of await db.select().from(schema.scenes).where(and(eq(schema.scenes.dramaId, ep.dramaId), isNull(schema.scenes.deletedAt)))) {
    scenesById.set(sc.id, sc)
  }
  const propsById = new Map<number, typeof schema.props.$inferSelect>()
  for (const pr of await db.select().from(schema.props).where(and(eq(schema.props.dramaId, ep.dramaId), isNull(schema.props.deletedAt)))) {
    propsById.set(pr.id, pr)
  }

  const shotsPerSheet = Math.max(1, Math.min(8, options.shotsPerSheet || 5))
  const shotReports: any[] = []
  const rowRenderJobs: {
    sbNum: number
    title: string
    subline: string
    badge: string
    badgeColor: string
    refAbsPath: string | null
    refEntries: Array<{ path: string | null; name: string }>
    extraFourthRef?: { path: string | null; name: string } | null
    refLabel: string
    frames: { ratio: number; timeSec: number; buffer: Buffer }[]
  }[] = []

  const cellW = 336
  const cellH = 189

  for (const sb of sbs) {
    const sbCharLinks = allCharLinks.filter(l => l.storyboardId === sb.id)
    const boundChars = sbCharLinks
      .map(l => {
        const ch = charsById.get(l.characterId)
        if (!ch) return null
        const stList = stylingsMap.get(ch.id) || []
        const activeSt = l.stylingId ? stList.find(s => s.id === l.stylingId) : null
        return {
          id: ch.id,
          name: ch.name,
          stylingName: activeSt?.name || '',
          appearanceSummary: buildCompactCharacterLook(ch, activeSt),
          imagePath: toAbsMediaPath(activeSt?.localPath || activeSt?.imageUrl || ch.localPath || ch.imageUrl),
        }
      })
      .filter((x): x is { id: number; name: string; stylingName: string; appearanceSummary: string; imagePath: string | null } => Boolean(x))

    const sbPropLinks = allPropLinks.filter(l => l.storyboardId === sb.id)
    const boundProps = sbPropLinks
      .map(l => {
        const pr = propsById.get(l.propId)
        if (!pr) return null
        return {
          id: pr.id,
          name: pr.name,
          description: truncateText(String(pr.description || pr.prompt || '').replace(/\s+/g, ' ').trim(), 90),
          imagePath: toAbsMediaPath(pr.localPath || pr.imageUrl),
        }
      })
      .filter((x): x is { id: number; name: string; description: string; imagePath: string | null } => Boolean(x))

    const scene = sb.sceneId ? scenesById.get(sb.sceneId) : null
    const charsWithImg = boundChars.filter(c => c.imagePath && fs.existsSync(c.imagePath))
    const refCandidate =
      charsWithImg[0]?.imagePath ||
      toAbsMediaPath(sb.firstFrameImage || sb.composedImage) ||
      toAbsMediaPath(scene?.localPath || scene?.imageUrl)
    const refEntries: Array<{ path: string | null; name: string }> = charsWithImg.length
      ? charsWithImg.slice(0, 4).map(c => ({ path: c.imagePath, name: c.name }))
      : (refCandidate ? [{ path: refCandidate, name: sb.firstFrameImage || sb.composedImage ? '分镜首帧' : (scene?.location || '场景图') }] : [])
    const firstPropWithImg = boundProps.find(p => p.imagePath && fs.existsSync(p.imagePath))
    const extraFourthRef = charsWithImg.length === 3 && firstPropWithImg
      ? { path: firstPropWithImg.imagePath, name: `道具:${truncateText(firstPropWithImg.name, 4)}` }
      : null
    const refLabel = charsWithImg.length >= 2
      ? `基准:${charsWithImg.slice(0, 4).map(c => truncateText(c.name, 4)).join('+')}`
      : charsWithImg.length === 1
        ? `基准:${truncateText(charsWithImg[0].name, 8)}`
        : (sb.firstFrameImage || sb.composedImage ? '基准:分镜首帧' : '基准:场景图')

    const charactersDetail = boundChars.map(c => ({
      id: c.id,
      name: c.name,
      styling_name: c.stylingName,
      look: c.appearanceSummary,
    }))
    const propsDetail = boundProps.map(p => ({
      id: p.id,
      name: p.name,
      look: p.description,
    }))
    const sceneSummary = scene
      ? `${scene.location}${scene.time ? `（${scene.time}）` : ''}`
      : (sb.location || '')

    const dialogueSegs = extractDialogueFromDescription(sb.description || sb.result || '')
    const dialogue = dialogueSegs.map(d => d.text).filter(Boolean).join(' ')
    const absVideo = toAbsMediaPath(sb.videoUrl || sb.composedVideoUrl)

    if (!absVideo || !fs.existsSync(absVideo)) {
      shotReports.push({
        storyboard_id: sb.id,
        storyboard_number: sb.storyboardNumber,
        location: sb.location || scene?.location || '',
        scene_summary: sceneSummary,
        characters: boundChars.map(c => c.name),
        characters_detail: charactersDetail,
        props: boundProps.map(p => p.name),
        props_detail: propsDetail,
        ref_label: refLabel || '',
        description: sb.description || '',
        video_prompt: sb.videoPrompt || '',
        video_prompt_excerpt: truncateText(sb.videoPrompt || '', 200),
        dialogue,
        abs_video_path: absVideo,
        abs_ref_image_path: refCandidate,
        verdict: 'missing',
        reasons: ['分镜视频尚未生成或文件缺失'],
        recommended_action: 'generate',
      })
      rowRenderJobs.push({
        sbNum: sb.storyboardNumber,
        badge: `#${String(sb.storyboardNumber).padStart(2, '0')} MISSING`,
        badgeColor: '#64748b',
        title: `${sb.location || scene?.location || '未知场景'} · ${boundChars.map(c => c.name).join('/') || '空镜'}`,
        subline: '尚未生成分镜视频',
        refAbsPath: refCandidate,
        refEntries,
        extraFourthRef,
        refLabel,
        frames: [],
      })
      continue
    }

    const stream = await probeClipStream(absVideo)
    const durationSec = round2(stream.durationSec || sb.duration || 0)
    const probe = await runFfmpegSignalProbe(absVideo, durationSec, stream.hasAudio)

    const totalFreezeSec = round2(probe.freezeWindows.reduce((s, w) => s + Math.max(0, w.end - w.start), 0))
    const freezeRatio = durationSec > 0 ? round2(totalFreezeSec / durationSec) : 0
    const reasons: string[] = []
    let verdict: 'signal_ok_needs_visual_review' | 'salvageable_by_trim' | 'hard_fail_regenerate' = 'signal_ok_needs_visual_review'
    let trimInSec = 0
    let trimOutSec = durationSec

    if (durationSec < 1.5) {
      verdict = 'hard_fail_regenerate'
      reasons.push(`视频时长过短 (${durationSec}s < 1.5s)`)
    }
    if (freezeRatio > 0.45) {
      verdict = 'hard_fail_regenerate'
      reasons.push(`静止死帧占比过高 (${Math.round(freezeRatio * 100)}%)`)
    }
    if (dialogue && dialogue.length >= 2 && probe.vocalBursts.length === 0) {
      verdict = 'hard_fail_regenerate'
      reasons.push('剧本包含台词但未检测到有效人声 (missing_vocal)')
    }

    // 局部头尾瑕疵检测 -> 优先走零成本剪辑抢救 (salvageable_by_trim)
    if (verdict !== 'hard_fail_regenerate') {
      const headFreeze = probe.freezeWindows.find(w => w.start <= 0.15 && w.end >= 0.35 && w.end < durationSec * 0.4)
      if (headFreeze) {
        trimInSec = round2(Math.max(0, headFreeze.end - 0.08))
        reasons.push(`片头静止 ${round2(headFreeze.end)}s，建议裁去起势 (trim_in=${trimInSec}s)`)
      }
      const tailFreeze = [...probe.freezeWindows].reverse().find(w => w.end >= durationSec - 0.25 && (w.end - w.start) >= 0.35 && w.start > trimInSec + 1.2)
      if (tailFreeze) {
        const lastVoiceEnd = probe.vocalBursts.length ? probe.vocalBursts[probe.vocalBursts.length - 1].end : 0
        trimOutSec = round2(Math.max(lastVoiceEnd + 0.15, tailFreeze.start + 0.08))
        if (trimOutSec < durationSec - 0.2) {
          reasons.push(`片尾静止 ${round2(tailFreeze.end - tailFreeze.start)}s，建议收尾裁剪 (trim_out=${trimOutSec}s)`)
        } else {
          trimOutSec = durationSec
        }
      }
      const lastVoiceEnd = probe.vocalBursts.length ? probe.vocalBursts[probe.vocalBursts.length - 1].end : 0
      const tailFlashCut = probe.internalSceneCuts.find(t => t > Math.max(lastVoiceEnd + 0.2, durationSec - 1.2) && t < durationSec - 0.08)
      if (tailFlashCut && tailFlashCut < trimOutSec) {
        trimOutSec = round2(tailFlashCut - 0.06)
        reasons.push(`片尾 ${tailFlashCut}s 处疑似闪切，建议裁剪至 ${trimOutSec}s`)
      }

      if (trimInSec > 0.15 || trimOutSec < durationSec - 0.2) {
        verdict = 'salvageable_by_trim'
      }
    }

    const frames = await extractVideoKeyframes(absVideo, durationSec, cellW, cellH)
    const badgeColor = verdict === 'hard_fail_regenerate' ? '#dc2626' : verdict === 'salvageable_by_trim' ? '#d97706' : '#059669'
    const badgeText = verdict === 'hard_fail_regenerate'
      ? `#${String(sb.storyboardNumber).padStart(2, '0')} REGEN`
      : verdict === 'salvageable_by_trim'
        ? `#${String(sb.storyboardNumber).padStart(2, '0')} TRIM`
        : `#${String(sb.storyboardNumber).padStart(2, '0')} OK`

    const vocalSummary = probe.vocalBursts.length
      ? `${probe.vocalBursts.length}段(${probe.vocalBursts[0].start}s-${probe.vocalBursts[probe.vocalBursts.length - 1].end}s)`
      : '无人声'

    rowRenderJobs.push({
      sbNum: sb.storyboardNumber,
      badge: badgeText,
      badgeColor,
      title: `[${sb.location || scene?.location || '场景'}] ${boundChars.map(c => c.name).join('+') || '空镜'} | ${durationSec}s · ${stream.width}x${stream.height} | 人声:${vocalSummary} | 静止:${totalFreezeSec}s`,
      subline: `${reasons.length ? `探针提示: ${reasons.join('；')} | ` : ''}台词: ${dialogue ? truncateText(dialogue, 55) : '(无台词)'}`,
      refAbsPath: refCandidate,
      refEntries,
      extraFourthRef,
      refLabel,
      frames,
    })

    shotReports.push({
      storyboard_id: sb.id,
      storyboard_number: sb.storyboardNumber,
      location: sb.location || scene?.location || '',
      scene_summary: sceneSummary,
      characters: boundChars.map(c => c.name),
      characters_detail: charactersDetail,
      props: boundProps.map(p => p.name),
      props_detail: propsDetail,
      ref_label: refLabel || '',
      description: sb.description || '',
      video_prompt: sb.videoPrompt || '',
      video_prompt_excerpt: truncateText(sb.videoPrompt || '', 200),
      dialogue,
      abs_video_path: absVideo,
      abs_ref_image_path: refCandidate,
      video_url: sb.videoUrl || sb.composedVideoUrl,
      duration_sec: durationSec,
      width: stream.width,
      height: stream.height,
      has_audio: stream.hasAudio,
      vocal_bursts: probe.vocalBursts,
      freeze_windows: probe.freezeWindows,
      freeze_ratio: freezeRatio,
      internal_scene_cuts: probe.internalSceneCuts,
      verdict,
      reasons,
      recommended_action: verdict === 'hard_fail_regenerate' ? 'regenerate' : verdict === 'salvageable_by_trim' ? 'trim_salvage' : 'visual_check',
      recommended_trim: verdict === 'salvageable_by_trim' ? { trim_in_sec: trimInSec, trim_out_sec: trimOutSec } : null,
    })
  }

  // 分页生成超清对比联排图（每页 shotsPerSheet 镜，width = 2440px）
  const qaDir = path.join(STORAGE_ROOT, 'qa')
  await fsp.mkdir(qaDir, { recursive: true })
  const contactSheets: { page: number; path: string; url: string; shot_numbers: number[] }[] = []

  const totalPages = Math.max(1, Math.ceil(rowRenderJobs.length / shotsPerSheet))
  const padX = 16
  const gapX = 10
  const rowBannerH = 68
  const rowGapY = 14
  const rowH = rowBannerH + cellH + 10
  const pageHeaderH = 68
  const canvasW = padX * 2 + 7 * cellW + 6 * gapX // 2444px

  for (let p = 0; p < totalPages; p++) {
    const pageJobs = rowRenderJobs.slice(p * shotsPerSheet, (p + 1) * shotsPerSheet)
    if (!pageJobs.length) continue
    const canvasH = pageHeaderH + rowGapY + pageJobs.length * (rowH + rowGapY)
    const relUrl = `static/qa/episode_${episodeId}_videos_sheet_${p + 1}.jpg`
    const absPath = path.join(DATA_ROOT, relUrl)

    const composites: sharp.OverlayOptions[] = [
      {
        input: makeBannerSvg(
          canvasW,
          pageHeaderH,
          `Episode #${episodeId} 分镜视频多模态质检对比图（第 ${p + 1}/${totalPages} 页 · 镜头 #${pageJobs[0].sbNum}~#${pageJobs[pageJobs.length - 1].sbNum}）`,
          'VIDEO QA',
          '#7c3aed',
          '审片要点：结合每镜时间轴剧本与左列金框全员基准图核对同角色是否换脸/变装（多角色正常切镜非换脸）、肢体畸形、乱码伪字幕',
        ),
        top: 0,
        left: 0,
      },
    ]

    for (let r = 0; r < pageJobs.length; r++) {
      const job = pageJobs[r]
      const rowTop = pageHeaderH + rowGapY + r * (rowH + rowGapY)
      composites.push({
        input: makeBannerSvg(canvasW - padX * 2, rowBannerH, job.title, job.badge, job.badgeColor, job.subline),
        top: rowTop,
        left: padX,
      })

      // Cell 0: 基准参考图（金框高亮；多角色镜头自动拼合全员正面头像+姓名标签）
      const refBuf = job.refEntries.length >= 2
        ? await renderMultiRefCellBuffer(job.refEntries, cellW, cellH, '无基准参考图', job.extraFourthRef)
        : await renderCellBuffer(job.refAbsPath, cellW, cellH, '无基准参考图')
      const refWithOverlay = await sharp(refBuf)
        .composite([{ input: makeFrameOverlaySvg(cellW, cellH, job.refLabel, true), top: 0, left: 0 }])
        .jpeg({ quality: 88 })
        .toBuffer()
      composites.push({ input: refWithOverlay, top: rowTop + rowBannerH + 4, left: padX })

      // Cells 1~6: 6 帧视频关键帧
      for (let f = 0; f < 6; f++) {
        const frame = job.frames[f]
        const left = padX + (f + 1) * (cellW + gapX)
        const baseBuf = frame
          ? frame.buffer
          : await sharp(makePlaceholderSvg(cellW, cellH, '无视频帧')).jpeg({ quality: 82 }).toBuffer()
        const label = frame ? `${Math.round(frame.ratio * 100)}% (${frame.timeSec}s)` : `帧 ${f + 1}`
        const framed = await sharp(baseBuf)
          .composite([{ input: makeFrameOverlaySvg(cellW, cellH, label, false), top: 0, left: 0 }])
          .jpeg({ quality: 88 })
          .toBuffer()
        composites.push({ input: framed, top: rowTop + rowBannerH + 4, left })
      }
    }

    await sharp({
      create: { width: canvasW, height: canvasH, channels: 3, background: { r: 10, g: 14, b: 23 } },
    })
      .composite(composites)
      .jpeg({ quality: 90 })
      .toFile(absPath)

    contactSheets.push({
      page: p + 1,
      path: absPath,
      url: relUrl,
      shot_numbers: pageJobs.map(j => j.sbNum),
    })
  }

  return {
    episode_id: episodeId,
    drama_id: ep.dramaId,
    summary: {
      total: shotReports.length,
      pass_signal: shotReports.filter(s => s.verdict === 'signal_ok_needs_visual_review').length,
      salvageable_by_trim: shotReports.filter(s => s.verdict === 'salvageable_by_trim').length,
      hard_fail_regenerate: shotReports.filter(s => s.verdict === 'hard_fail_regenerate').length,
      missing: shotReports.filter(s => s.verdict === 'missing').length,
    },
    contact_sheets: contactSheets,
    shots: shotReports,
  }
}

export interface StoryboardSheetQAReport {
  episode_id: number
  drama_id: number
  video_model: string
  duration_stats: {
    min_sec: number
    max_sec: number
    unique_durations: number[]
    uniform_warning: boolean
  }
  summary: {
    total: number
    ready: number
    missing: number
    failed: number
    with_storyboard_anchor: number
  }
  contact_sheets: Array<{ page: number; path: string; url: string; shot_numbers: number[] }>
  shots: Array<{
    storyboard_id: number
    storyboard_number: number
    duration_sec: number
    speech_sec: number
    sub_shot_count: number
    composed_image_url: string | null
    composed_image_path: string | null
    image_signal: ImageSignalCheck
    has_storyboard_anchor_in_video_prompt: boolean
    video_prompt_length: number
    verdict: 'ready_needs_visual_review' | 'missing' | 'fail'
    issues: string[]
  }>
}

/**
 * 分镜故事板多模态质检与高清对比联排图（供人工与主控 Agent 在生视频前审阅故事板质量）
 */
export async function inspectEpisodeStoryboards(
  episodeId: number,
  opts: { storyboardIds?: number[]; shotsPerSheet?: number } = {},
): Promise<StoryboardSheetQAReport> {
  const [ep] = await db.select().from(schema.episodes).where(eq(schema.episodes.id, episodeId))
  if (!ep) throw new Error(`剧集 #${episodeId} 不存在`)

  const videoCap = await resolveEpisodeVideoCapability(episodeId)
  const allSbs = (await db.select().from(schema.storyboards)
    .where(eq(schema.storyboards.episodeId, episodeId))
    .orderBy(schema.storyboards.storyboardNumber))
    .filter(sb => !sb.deletedAt)

  const targetSbs = opts.storyboardIds?.length
    ? allSbs.filter(sb => opts.storyboardIds!.includes(sb.id) || opts.storyboardIds!.includes(sb.storyboardNumber))
    : allSbs

  const allChars = await db.select().from(schema.characters)
    .where(and(eq(schema.characters.dramaId, ep.dramaId), isNull(schema.characters.deletedAt)))
  const allScenes = await db.select().from(schema.scenes)
    .where(and(eq(schema.scenes.dramaId, ep.dramaId), isNull(schema.scenes.deletedAt)))
  const charById = new Map(allChars.map(c => [c.id, c]))
  const sceneById = new Map(allScenes.map(s => [s.id, s]))

  const qaDir = path.join(DATA_ROOT, 'static', 'qa')
  await fsp.mkdir(qaDir, { recursive: true })

  const shotReports: StoryboardSheetQAReport['shots'] = []
  const renderJobs: Array<{
    sbNum: number
    title: string
    badge: string
    badgeColor: string
    subline: string
    sceneRef: { path: string | null; label: string } | null
    charRefs: Array<{ path: string | null; name: string }>
    charRefLabel: string
    sheetAbsPath: string | null
  }> = []

  for (const sb of targetSbs) {
    const absSheet = toAbsMediaPath(sb.composedImage)
    const imgSig = await checkImageSignals(absSheet)
    const est = estimateDialogueSpeechSeconds(sb.description)
    const issues = [...imgSig.issues]
    const dur = Number(sb.duration || 0)
    if (dur < videoCap.minDurationSec || dur > videoCap.maxDurationSec) {
      issues.push(`时长 ${dur}s 超出当前模型区间 (${videoCap.minDurationSec}-${videoCap.maxDurationSec}s)`)
    }
    if (est.speechSec > 0 && dur < Math.ceil(est.speechSec + 1.0)) {
      issues.push(`台词估算 ${est.speechSec}s，当前时长 ${dur}s 偏紧`)
    }
    const vp = String(sb.videoPrompt || '').trim()
    const hasAnchor = /@(?:图片1)?(?:故事板|Storyboard)/i.test(vp)

    const verdict: StoryboardSheetQAReport['shots'][number]['verdict'] =
      imgSig.verdict === 'missing' ? 'missing' : (imgSig.verdict === 'fail' ? 'fail' : 'ready_needs_visual_review')

    shotReports.push({
      storyboard_id: sb.id,
      storyboard_number: sb.storyboardNumber,
      duration_sec: dur,
      speech_sec: est.speechSec,
      sub_shot_count: est.subShotCount,
      composed_image_url: sb.composedImage || null,
      composed_image_path: absSheet,
      image_signal: imgSig,
      has_storyboard_anchor_in_video_prompt: hasAnchor,
      video_prompt_length: vp.length,
      verdict,
      issues,
    })

    const charLinks = await db.select().from(schema.storyboardCharacters)
      .where(eq(schema.storyboardCharacters.storyboardId, sb.id))
    const stylingsMap = await getStylingsByCharacterIds(charLinks.map(l => l.characterId))
    let sceneRef: { path: string | null; label: string } | null = null
    if (sb.sceneId) {
      const sc = sceneById.get(sb.sceneId)
      if (sc?.imageUrl) sceneRef = { path: toAbsMediaPath(sc.imageUrl), label: `场景: ${truncateText(sc.location, 14)}` }
    }
    const charRefs: Array<{ path: string | null; name: string }> = []
    for (const link of charLinks) {
      if (charRefs.length >= 4) break
      const ch = charById.get(link.characterId)
      if (!ch) continue
      const st = link.stylingId ? (stylingsMap.get(ch.id) || []).find(s => s.id === link.stylingId) : null
      const url = st?.imageUrl || ch.imageUrl
      if (url) charRefs.push({ path: toAbsMediaPath(url), name: ch.name })
    }
    const charRefLabel = charRefs.length >= 2
      ? `角色: ${charRefs.map(c => truncateText(c.name, 4)).join('+')}`
      : charRefs.length === 1
        ? `角色: ${truncateText(charRefs[0].name, 14)}`
        : '无角色参考图'

    const badge = verdict === 'missing' ? 'MISSING' : verdict === 'fail' ? 'FAIL' : (hasAnchor ? 'SB+VLM OK' : 'SB READY')
    const badgeColor = verdict === 'missing' ? '#64748b' : verdict === 'fail' ? '#dc2626' : (hasAnchor ? '#059669' : '#2563eb')
    renderJobs.push({
      sbNum: sb.storyboardNumber,
      title: `分镜 #${String(sb.storyboardNumber).padStart(2, '0')} · ${dur}s · ${est.subShotCount}子镜 · 提示词 ${vp.length}字`,
      badge,
      badgeColor,
      subline: truncateText(vp || sb.description || '', 118),
      sceneRef,
      charRefs,
      charRefLabel,
      sheetAbsPath: absSheet,
    })
  }

  const durations = shotReports.map(s => s.duration_sec).filter(d => d > 0)
  const uniqueDurations = [...new Set(durations)].sort((a, b) => a - b)
  const durFreq = new Map<number, number>()
  for (const d of durations) durFreq.set(d, (durFreq.get(d) || 0) + 1)
  const maxDurFreq = durations.length ? Math.max(...durFreq.values()) : 0
  const uniformWarning = durations.length >= 4 && maxDurFreq / durations.length >= 0.7

  const shotsPerSheet = Math.max(1, Math.min(6, opts.shotsPerSheet || 4))
  const totalPages = Math.max(1, Math.ceil(renderJobs.length / shotsPerSheet))
  const contactSheets: StoryboardSheetQAReport['contact_sheets'] = []

  const padX = 24
  const gapX = 16
  const refW = 360
  const sheetW = 1620
  const rowBannerH = 52
  const cellH = 420
  const rowH = rowBannerH + cellH + 12
  const pageHeaderH = 68
  const rowGapY = 18
  const canvasW = padX * 2 + refW * 2 + sheetW + gapX * 2 // 2420px

  for (let p = 0; p < totalPages; p++) {
    const pageJobs = renderJobs.slice(p * shotsPerSheet, (p + 1) * shotsPerSheet)
    if (!pageJobs.length) continue
    const canvasH = pageHeaderH + rowGapY + pageJobs.length * (rowH + rowGapY)
    const relUrl = `static/qa/episode_${episodeId}_storyboards_sheet_${p + 1}.jpg`
    const absPath = path.join(DATA_ROOT, relUrl)

    const composites: sharp.OverlayOptions[] = [
      {
        input: makeBannerSvg(
          canvasW,
          pageHeaderH,
          `Episode #${episodeId} 分镜故事板多模态质检图（第 ${p + 1}/${totalPages} 页 · 镜头 #${pageJobs[0].sbNum}~#${pageJobs[pageJobs.length - 1].sbNum}）`,
          'BOARD QA',
          '#0284c7',
          '审片要点：核对右侧多格故事板的角色/场景一致性、是否无文字气泡、景别切镜演进是否清晰，确认无误后再投入视频生成',
        ),
        top: 0,
        left: 0,
      },
    ]

    for (let r = 0; r < pageJobs.length; r++) {
      const job = pageJobs[r]
      const rowTop = pageHeaderH + rowGapY + r * (rowH + rowGapY)
      composites.push({
        input: makeBannerSvg(canvasW - padX * 2, rowBannerH, job.title, job.badge, job.badgeColor, job.subline),
        top: rowTop,
        left: padX,
      })

      const sceneBuf = await renderCellBuffer(job.sceneRef?.path || null, refW, cellH, '无场景参考图')
      const sceneOverlaid = await sharp(sceneBuf)
        .composite([{ input: makeFrameOverlaySvg(refW, cellH, job.sceneRef?.label || '场景参考图', true), top: 0, left: 0 }])
        .jpeg({ quality: 88 })
        .toBuffer()
      composites.push({ input: sceneOverlaid, top: rowTop + rowBannerH + 4, left: padX })

      const charBuf = job.charRefs.length >= 2
        ? await renderMultiRefCellBuffer(job.charRefs, refW, cellH, '无角色参考图')
        : await renderCellBuffer(job.charRefs[0]?.path || null, refW, cellH, '无角色参考图')
      const charOverlaid = await sharp(charBuf)
        .composite([{ input: makeFrameOverlaySvg(refW, cellH, job.charRefLabel, true), top: 0, left: 0 }])
        .jpeg({ quality: 88 })
        .toBuffer()
      composites.push({ input: charOverlaid, top: rowTop + rowBannerH + 4, left: padX + (refW + gapX) })

      const sheetBuf = await renderCellBuffer(job.sheetAbsPath, sheetW, cellH, '尚未生成多格分镜故事板')
      const sheetOverlaid = await sharp(sheetBuf)
        .composite([{ input: makeFrameOverlaySvg(sheetW, cellH, `分镜 #${job.sbNum} 多格故事板`, false), top: 0, left: 0 }])
        .jpeg({ quality: 90 })
        .toBuffer()
      composites.push({ input: sheetOverlaid, top: rowTop + rowBannerH + 4, left: padX + 2 * (refW + gapX) })
    }

    await sharp({
      create: { width: canvasW, height: canvasH, channels: 3, background: { r: 10, g: 14, b: 23 } },
    })
      .composite(composites)
      .jpeg({ quality: 90 })
      .toFile(absPath)

    contactSheets.push({
      page: p + 1,
      path: absPath,
      url: relUrl,
      shot_numbers: pageJobs.map(j => j.sbNum),
    })
  }

  return {
    episode_id: episodeId,
    drama_id: ep.dramaId,
    video_model: videoCap.label,
    duration_stats: {
      min_sec: durations.length ? Math.min(...durations) : 0,
      max_sec: durations.length ? Math.max(...durations) : 0,
      unique_durations: uniqueDurations,
      uniform_warning: uniformWarning,
    },
    summary: {
      total: shotReports.length,
      ready: shotReports.filter(s => s.verdict === 'ready_needs_visual_review').length,
      missing: shotReports.filter(s => s.verdict === 'missing').length,
      failed: shotReports.filter(s => s.verdict === 'fail').length,
      with_storyboard_anchor: shotReports.filter(s => s.has_storyboard_anchor_in_video_prompt).length,
    },
    contact_sheets: contactSheets,
    shots: shotReports,
  }
}
