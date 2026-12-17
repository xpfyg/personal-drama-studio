/**
 * HappyWan Clay Render · 专业级白模预演引擎（WebGL2 硬件软阴影 + 物理防穿模与视锥校准 + 多形态 4×4 层级骨骼 + 视觉自检 + 可编辑工程）
 *
 * 1. 多形态 4×4 层级白模主体：
 *    - human：严格遵循 SKILL.md 球形头部 + 柱形躯干，头身同色，无四肢与面部细节；
 *    - mech：双足机甲层级骨骼（骨盆→大腿→膝→小腿→水平着地脚掌；胸甲→头→肩→上臂→肘→前臂→拳），连续关节插值 + 自动步态；
 *    - quadruped：四足巨兽层级骨骼（全 4×4 yaw/pitch/roll 继承，侧翻自动贴地 + 张口颌骨 + 5 块背鳍 + 4 段甩尾）；
 *    - vehicle：简化载具轮廓 + 四轮着地；
 *    - objects：环境建筑（高层自动退台顶块）、滑门、可坍塌体块、附着道具与扩散冲击波环。
 * 2. 确定性空间与构图求解器（sanitizeAndSolveClayScene）：
 *    - 浅中性灰白模调色板兜底（避免夜景黑底吞没轮廓）；
 *    - 主体水平包围盒/长吻防穿模解算（杜绝怪兽吻部插进机甲躯干）；
 *    - 画幅感知（9:16 窄水平视锥 / 16:9 宽屏）多镜头自动视锥包络拉远，保证主体头脚完整入画。
 * 3. 双层高清渲染管线（720p @ 24fps）：
 *    - Tier 1：零依赖本地 Chrome/Edge/Chromium Headless WebGL2（4× MSAA + 2048×2048 3×3 PCF 软阴影 + 半球天光 + 空气雾）直连 FFmpeg；
 *    - Tier 2：升级版纯 TypeScript 3D Z-Buffer + 512×512 阴影图兜底（修复原 Math.abs 法线照明 Bug，支持无浏览器 Docker 环境）。
 * 4. 完整交付物：HD MP4 + 6 帧 3×2 质检联排图 + 可离线编辑 3D 工程（index.html + scene.json）+ 可选多模态视觉自检闭环。
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import sharp from 'sharp'
import { v4 as uuid } from 'uuid'
import { and, asc, desc, eq, inArray, isNull } from 'drizzle-orm'
import { db, schema } from '../db/index.js'
import { STORAGE_ROOT } from '../utils/paths.js'
import { ffmpegPath, ffprobePath } from '../utils/ffmpeg.js'
import { extractVideoPoster } from '../utils/video-poster.js'
import { now } from '../utils/response.js'
import { getActiveConfig, getTextProviderBaseUrl, type AIConfig } from './ai.js'
import { resolveVisionModelCandidates } from './storyboard-pipeline.js'
import { WORKSPACE_DIR } from '../agents/skills.js'
import { CLAY_WEBGL2_ENGINE_JS, writeEditableClayProject } from './clay-webgl-engine.js'
import {
  assertBlenderInstalled,
  getBlenderEngineStatus,
  renderClaySceneViaBlenderEevee,
} from './blender-clay-engine.js'
import { probeMediaAudioInfo, resolveLocalMediaAbsPath } from './clay-audio.js'

export { assertBlenderInstalled, getBlenderEngineStatus }

const __dirname = path.dirname(fileURLToPath(import.meta.url))

export const CLAY_CHARACTER_PALETTE = [
  '#E05252', // 红
  '#3B82F6', // 蓝
  '#EAB308', // 黄
  '#22C55E', // 绿
  '#A855F7', // 紫
  '#F97316', // 橙
  '#14B8A6', // 青
  '#EC4899', // 粉
] as const

const CLAY_EXACT_COLOR_ZH: Record<string, string> = {
  '#E05252': '红色',
  '#D9483B': '红色',
  '#3B82F6': '蓝色',
  '#2F74E0': '蓝色',
  '#EAB308': '黄色',
  '#22C55E': '绿色',
  '#A855F7': '紫色',
  '#F97316': '橙色',
  '#14B8A6': '青色',
  '#EC4899': '粉色',
  '#FFFFFF': '白色',
  '#F8FAFC': '白色',
  '#F1F5F9': '白色',
  '#000000': '黑色',
  '#111827': '黑色',
}

/**
 * 全剧确定性白模身份色注册表：按 (sortOrder, id) 固定排序，确保同一角色/关键道具
 * 在全剧所有分镜段落与跨集白模中永远保持同一纯色。
 */
export function buildDramaClayColorRegistry(
  dramaChars: Array<{ id: number; name: string; sortOrder?: number | null }>,
  dramaProps: Array<{ id: number; name: string }> = [],
): { charColorById: Map<number, string>; propColorById: Map<number, string> } {
  const charColorById = new Map<number, string>()
  const propColorById = new Map<number, string>()
  const sortedChars = [...dramaChars].sort((a, b) => ((a.sortOrder ?? 0) - (b.sortOrder ?? 0)) || (a.id - b.id))
  sortedChars.forEach((c, idx) => {
    charColorById.set(c.id, CLAY_CHARACTER_PALETTE[idx % CLAY_CHARACTER_PALETTE.length])
  })
  const propPalette = ['#A855F7', '#F97316', '#14B8A6', '#EC4899', '#EAB308', '#22C55E', '#3B82F6', '#E05252']
  const sortedProps = [...dramaProps].sort((a, b) => a.id - b.id)
  sortedProps.forEach((p, idx) => {
    const usedCharColors = new Set(charColorById.values())
    const preferred = propPalette.find(hex => !usedCharColors.has(hex) && ![...propColorById.values()].includes(hex))
    propColorById.set(p.id, preferred || propPalette[idx % propPalette.length])
  })
  return { charColorById, propColorById }
}

/** 将白模主体 Hex 颜色转为自然中文色名 */
export function describeClayColorZh(hex: string | null | undefined): string {
  const clean = String(hex || '').trim().toUpperCase()
  if (clean && CLAY_EXACT_COLOR_ZH[clean]) return CLAY_EXACT_COLOR_ZH[clean]
  const m = clean.match(/^#?([0-9A-F]{6})$/)
  if (!m) return '彩色'
  const r = parseInt(m[1].slice(0, 2), 16) / 255
  const g = parseInt(m[1].slice(2, 4), 16) / 255
  const b = parseInt(m[1].slice(4, 6), 16) / 255
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const l = (max + min) / 2
  const d = max - min
  const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1))

  if (s < 0.14) {
    if (l >= 0.82) return '白色'
    if (l <= 0.2) return '黑色'
    return '灰色'
  }
  let h = 0
  if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) * 60
  else if (max === g) h = ((b - r) / d + 2) * 60
  else h = ((r - g) / d + 4) * 60

  if (h < 15 || h >= 345) return '红色'
  if (h < 42) return '橙色'
  if (h < 70) return '黄色'
  if (h < 155) return '绿色'
  if (h < 195) return '青色'
  if (h < 255) return '蓝色'
  if (h < 305) return '紫色'
  return '粉色'
}

/** 将白模主体形态转为中文短称（与 HappyWan 白模参考提示词口径一致） */
export function describeClayArchetypeZh(archetype?: ClayArchetype | string | null): string {
  if (archetype === 'mech') return '双足机甲'
  if (archetype === 'quadruped') return '四足巨兽'
  if (archetype === 'vehicle') return '载具'
  return '人体'
}

export type ClayArchetype = 'human' | 'mech' | 'quadruped' | 'vehicle'
export type ClayArmPose = 'neutral' | 'charge' | 'brace' | 'grapple' | 'throw' | 'punch'

export interface ClayKeyframe {
  t: number
  x: number
  y?: number
  z: number
  yaw?: number
  pitch?: number
  roll?: number
  scale?: number
  tailYaw?: number
  jawOpen?: number
  armPose?: ClayArmPose
  crouch?: number
  stanceWide?: number
  torsoPitch?: number
  torsoYaw?: number
  lArm?: [number, number, number]
  rArm?: [number, number, number]
  airborne?: boolean
  walkPhase?: number
}

export interface ClayCharacterSpec {
  id: string
  name: string
  color: string
  archetype?: ClayArchetype
  height?: number
  radius?: number
  length?: number
  width?: number
  keyframes: ClayKeyframe[]
}

export interface ClayObjectSpec {
  id: string
  name: string
  shape: 'box' | 'cylinder' | 'sphere' | 'ring'
  color: string
  size: [number, number, number]
  attachTo?: string | null
  attachOffset?: [number, number, number]
  keyframes: ClayKeyframe[]
}

export interface ClayCameraCut {
  id?: string
  label?: string
  startSec: number
  endSec: number
  fromPos: [number, number, number]
  toPos: [number, number, number]
  fromLookAt: [number, number, number]
  toLookAt: [number, number, number]
  fov?: number
}

export interface ClayBeatSpec {
  startSec: number
  endSec: number
  action: string
  camera: string
}

export interface ClayScene {
  version: 1
  title: string
  summary: string
  durationSec: number
  aspectRatio: string
  skyColor: string
  groundColor: string
  beats: ClayBeatSpec[]
  characters: ClayCharacterSpec[]
  objects: ClayObjectSpec[]
  cameras: ClayCameraCut[]
  meta?: {
    renderer?: string
    blenderVersion?: string | null
    blendUrl?: string | null
    editableProjectUrl?: string | null
    contactSheetUrl?: string | null
  }
}

export interface ClayRenderResult {
  storyboard_id: number
  clay_video_url: string
  poster_url: string | null
  contact_sheet_url?: string | null
  editable_project_url?: string | null
  blend_url?: string | null
  blender_version?: string | null
  renderer_tier?: 'blender_eevee' | 'webgl2' | 'software'
  vision_qa_note?: string | null
  clay_scene: ClayScene
  color_legend: Array<{ name: string; color: string; archetype: ClayArchetype }>
  used_llm: boolean
}

/** 识别纯黑场/英文字卡等无 3D 空间调度的镜头，避免生成无意义的灰盒污染画面 */
export function isPureTitleCardStoryboard(
  sb: { title?: string | null; description?: string | null },
  boundCharCount: number,
): boolean {
  if (boundCharCount > 0) return false
  const text = `${sb.title || ''} ${sb.description || ''}`.trim()
  if (!text) return false
  return /^(?:字卡|字幕卡|黑场字卡)\b|纯黑场[^。]*?(?:字卡|字幕|压出.{0,16}字)|^\s*title\s*card\b/i.test(text)
}

function loadClayRenderSkillText(): string {
  const candidates = [
    path.resolve(__dirname, '../../../.agents/skills/personal-drama-studio/references/clay-3d-modeling.md'),
    path.join(WORKSPACE_DIR, 'skills', 'library', 'happywan-clay-render', 'SKILL.md'),
    path.resolve(__dirname, '../../workspace/skills/library/happywan-clay-render/SKILL.md'),
  ]
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      try {
        return fs.readFileSync(p, 'utf8')
      } catch { /* ignore */ }
    }
  }
  return ''
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v))
}
function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t
}
function smoothstep(t: number): number {
  const x = clamp(t, 0, 1)
  return x * x * (3 - 2 * x)
}
function lerpAngle(a: number, b: number, t: number): number {
  let diff = ((b - a + Math.PI) % (Math.PI * 2)) - Math.PI
  if (diff < -Math.PI) diff += Math.PI * 2
  return a + diff * t
}
function parseHexColor(hex: string, fallback: [number, number, number] = [200, 205, 212]): [number, number, number] {
  const raw = String(hex || '').trim().replace(/^#/, '')
  if (/^[0-9a-fA-F]{6}$/.test(raw)) {
    return [parseInt(raw.slice(0, 2), 16), parseInt(raw.slice(2, 4), 16), parseInt(raw.slice(4, 6), 16)]
  }
  if (/^[0-9a-fA-F]{3}$/.test(raw)) {
    return [parseInt(raw[0] + raw[0], 16), parseInt(raw[1] + raw[1], 16), parseInt(raw[2] + raw[2], 16)]
  }
  return fallback
}
function relativeLuminance(rgb: [number, number, number]): number {
  return (0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]) / 255
}

export function resolveCanvasDimensions(aspectRatio: string, scale = 1): { width: number; height: number } {
  const ar = String(aspectRatio || '9:16').trim()
  let base = { width: 720, height: 1280 }
  if (ar === '16:9') base = { width: 1280, height: 720 }
  else if (ar === '1:1') base = { width: 960, height: 960 }
  else if (ar === '4:3') base = { width: 960, height: 720 }
  else if (ar === '3:4') base = { width: 720, height: 960 }
  if (scale === 1) return base
  const w = Math.max(160, Math.round((base.width * scale) / 2) * 2)
  const h = Math.max(160, Math.round((base.height * scale) / 2) * 2)
  return { width: w, height: h }
}

type Vec3 = [number, number, number]
function vSub(a: Vec3, b: Vec3): Vec3 { return [a[0] - b[0], a[1] - b[1], a[2] - b[2]] }
function vCross(a: Vec3, b: Vec3): Vec3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
}
function vDot(a: Vec3, b: Vec3): number { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2] }
function vNorm(a: Vec3): Vec3 {
  const len = Math.hypot(a[0], a[1], a[2])
  return len > 1e-6 ? [a[0] / len, a[1] / len, a[2] / len] : [0, 0, 1]
}

// ─── 4×4 矩阵工具（供软件兜底渲染器与求解器共享） ──────────────────────
function m4Id(): Float32Array {
  const m = new Float32Array(16)
  m[0] = m[5] = m[10] = m[15] = 1
  return m
}
function m4Mul(a: Float32Array, b: Float32Array): Float32Array {
  const out = new Float32Array(16)
  for (let c = 0; c < 4; c++) {
    const b0 = b[c * 4], b1 = b[c * 4 + 1], b2 = b[c * 4 + 2], b3 = b[c * 4 + 3]
    out[c * 4] = a[0] * b0 + a[4] * b1 + a[8] * b2 + a[12] * b3
    out[c * 4 + 1] = a[1] * b0 + a[5] * b1 + a[9] * b2 + a[13] * b3
    out[c * 4 + 2] = a[2] * b0 + a[6] * b1 + a[10] * b2 + a[14] * b3
    out[c * 4 + 3] = a[3] * b0 + a[7] * b1 + a[11] * b2 + a[15] * b3
  }
  return out
}
function m4Trans(x: number, y: number, z: number): Float32Array {
  const m = m4Id(); m[12] = x; m[13] = y; m[14] = z; return m
}
function m4RotX(r: number): Float32Array {
  const m = m4Id(), c = Math.cos(r), s = Math.sin(r)
  m[5] = c; m[6] = s; m[9] = -s; m[10] = c; return m
}
function m4RotY(r: number): Float32Array {
  const m = m4Id(), c = Math.cos(r), s = Math.sin(r)
  m[0] = c; m[2] = -s; m[8] = s; m[10] = c; return m
}
function m4RotZ(r: number): Float32Array {
  const m = m4Id(), c = Math.cos(r), s = Math.sin(r)
  m[0] = c; m[1] = s; m[4] = -s; m[5] = c; return m
}
function m4Point(m: Float32Array, x: number, y: number, z: number): Vec3 {
  return [
    m[0] * x + m[4] * y + m[8] * z + m[12],
    m[1] * x + m[5] * y + m[9] * z + m[13],
    m[2] * x + m[6] * y + m[10] * z + m[14],
  ]
}

// ─── 关键帧采样（含连续姿态向量与自动步态相位积分） ───────────────────

interface SampledPose {
  x: number
  y: number
  z: number
  yaw: number
  pitch: number
  roll: number
  scale: number
  tailYaw: number
  jawOpen: number
  walkPhase: number
  airborne: boolean
  armPose: ClayArmPose
  lArm: [number, number, number]
  rArm: [number, number, number]
  torsoPitch: number
  torsoYaw: number
  crouch: number
  stanceWide: number
  speed: number
}

const MECH_POSE_VECS: Record<ClayArmPose, {
  lArm: [number, number, number]
  rArm: [number, number, number]
  torsoPitch: number
  crouch: number
  stanceWide: number
}> = {
  neutral: { lArm: [-0.28, 0.14, -0.52], rArm: [-0.28, -0.14, -0.52], torsoPitch: 0.04, crouch: 0.05, stanceWide: 0.12 },
  charge:  { lArm: [-0.55, 0.16, -0.82], rArm: [0.35, -0.16, -0.72], torsoPitch: 0.20, crouch: 0.08, stanceWide: 0.00 },
  brace:   { lArm: [-1.22, -0.42, -1.32], rArm: [-1.14, 0.42, -1.32], torsoPitch: -0.08, crouch: 0.38, stanceWide: 0.55 },
  grapple: { lArm: [-1.38, 0.12, -0.42], rArm: [-1.38, -0.12, -0.42], torsoPitch: 0.24, crouch: 0.45, stanceWide: 0.52 },
  punch:   { lArm: [-0.45, 0.24, -0.95], rArm: [-1.52, -0.10, -0.18], torsoPitch: 0.22, crouch: 0.28, stanceWide: 0.45 },
  throw:   { lArm: [-1.85, 0.22, -0.28], rArm: [-2.35, -0.22, -0.22], torsoPitch: 0.16, crouch: 0.22, stanceWide: 0.58 },
}

function resolveKfPoseVec(k: ClayKeyframe) {
  const base = MECH_POSE_VECS[k.armPose || 'neutral'] || MECH_POSE_VECS.neutral
  return {
    lArm: (Array.isArray(k.lArm) && k.lArm.length === 3 ? k.lArm : base.lArm) as [number, number, number],
    rArm: (Array.isArray(k.rArm) && k.rArm.length === 3 ? k.rArm : base.rArm) as [number, number, number],
    torsoPitch: typeof k.torsoPitch === 'number' ? k.torsoPitch : (typeof k.pitch === 'number' && k.pitch !== 0 ? k.pitch : base.torsoPitch),
    torsoYaw: typeof k.torsoYaw === 'number' ? k.torsoYaw : 0,
    crouch: typeof k.crouch === 'number' ? k.crouch : base.crouch,
    stanceWide: typeof k.stanceWide === 'number' ? k.stanceWide : base.stanceWide,
  }
}

function sampleKeyframes(kfs: ClayKeyframe[], t: number): SampledPose {
  const def: SampledPose = {
    x: 0, y: 0, z: 0, yaw: 0, pitch: 0, roll: 0, scale: 1,
    tailYaw: 0, jawOpen: 0, walkPhase: 0, airborne: false,
    armPose: 'neutral',
    lArm: MECH_POSE_VECS.neutral.lArm,
    rArm: MECH_POSE_VECS.neutral.rArm,
    torsoPitch: 0.04, torsoYaw: 0, crouch: 0.05, stanceWide: 0.12, speed: 0,
  }
  if (!kfs || !kfs.length) return def
  const sorted = [...kfs].sort((a, b) => a.t - b.t)
  const phases: number[] = [typeof sorted[0].walkPhase === 'number' ? sorted[0].walkPhase : 0]
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1], cur = sorted[i]
    const nextPhase = typeof cur.walkPhase === 'number'
      ? cur.walkPhase
      : phases[i - 1] + Math.hypot((cur.x || 0) - (prev.x || 0), (cur.z || 0) - (prev.z || 0)) * 0.42
    phases.push(nextPhase)
  }
  const fromKf = (k: ClayKeyframe, idx: number): SampledPose => {
    const pv = resolveKfPoseVec(k)
    return {
      x: k.x, y: k.y ?? 0, z: k.z,
      yaw: k.yaw ?? 0, pitch: k.pitch ?? 0, roll: k.roll ?? 0,
      scale: k.scale ?? 1, tailYaw: k.tailYaw ?? 0, jawOpen: k.jawOpen ?? 0,
      walkPhase: phases[idx],
      airborne: Boolean(k.airborne || (k.y ?? 0) > 1.2),
      armPose: k.armPose || 'neutral',
      ...pv,
      speed: 0,
    }
  }
  if (t <= sorted[0].t) return fromKf(sorted[0], 0)
  const lastIdx = sorted.length - 1
  if (t >= sorted[lastIdx].t) return fromKf(sorted[lastIdx], lastIdx)
  for (let i = 0; i < lastIdx; i++) {
    const a = sorted[i], b = sorted[i + 1]
    if (t >= a.t && t <= b.t) {
      const span = Math.max(0.001, b.t - a.t)
      const u = smoothstep((t - a.t) / span)
      const pa = resolveKfPoseVec(a), pb = resolveKfPoseVec(b)
      const dist = Math.hypot((b.x || 0) - (a.x || 0), (b.z || 0) - (a.z || 0))
      const yVal = lerp(a.y ?? 0, b.y ?? 0, u)
      return {
        x: lerp(a.x, b.x, u),
        y: yVal,
        z: lerp(a.z, b.z, u),
        yaw: lerpAngle(a.yaw ?? 0, b.yaw ?? 0, u),
        pitch: lerp(a.pitch ?? 0, b.pitch ?? 0, u),
        roll: lerp(a.roll ?? 0, b.roll ?? 0, u),
        scale: lerp(a.scale ?? 1, b.scale ?? 1, u),
        tailYaw: lerp(a.tailYaw ?? 0, b.tailYaw ?? 0, u),
        jawOpen: lerp(a.jawOpen ?? 0, b.jawOpen ?? 0, u),
        walkPhase: lerp(phases[i], phases[i + 1], u),
        airborne: Boolean((u < 0.5 ? a.airborne : b.airborne) || yVal > 1.2),
        armPose: u < 0.5 ? (a.armPose || 'neutral') : (b.armPose || a.armPose || 'neutral'),
        lArm: [lerp(pa.lArm[0], pb.lArm[0], u), lerp(pa.lArm[1], pb.lArm[1], u), lerp(pa.lArm[2], pb.lArm[2], u)],
        rArm: [lerp(pa.rArm[0], pb.rArm[0], u), lerp(pa.rArm[1], pb.rArm[1], u), lerp(pa.rArm[2], pb.rArm[2], u)],
        torsoPitch: lerp(pa.torsoPitch, pb.torsoPitch, u),
        torsoYaw: lerp(pa.torsoYaw, pb.torsoYaw, u),
        crouch: lerp(pa.crouch, pb.crouch, u),
        stanceWide: lerp(pa.stanceWide, pb.stanceWide, u),
        speed: dist / span,
      }
    }
  }
  return fromKf(sorted[lastIdx], lastIdx)
}

// ─── 确定性物理防穿模、调色板净化与画幅视锥自动构图求解器 ──────────────

function actorForwardReach(ch: ClayCharacterSpec): { fwd: number; back: number; rad: number; height: number } {
  const arch = ch.archetype || 'human'
  const h = clamp(ch.height ?? (arch === 'mech' ? 18 : arch === 'quadruped' ? 9 : arch === 'vehicle' ? 3.2 : 1.72), 0.4, 160)
  if (arch === 'quadruped') {
    const len = clamp(ch.length ?? h * 3.4, 1.4, 200)
    const wid = clamp(ch.width ?? h * 0.92, 0.6, 80)
    return { fwd: len * 0.45, back: len * 0.36, rad: wid * 0.48, height: h * 1.15 }
  }
  if (arch === 'mech') {
    return { fwd: h * 0.28, back: h * 0.22, rad: h * 0.26, height: h }
  }
  if (arch === 'vehicle') {
    const len = clamp(ch.length ?? h * 2.8, 1.4, 120)
    const wid = clamp(ch.width ?? h * 0.9, 0.7, 50)
    return { fwd: len * 0.48, back: len * 0.48, rad: wid * 0.5, height: h }
  }
  const r = clamp(ch.radius ?? Math.min(0.45, h * 0.14), 0.12, 20)
  return { fwd: r * 1.5, back: r * 1.5, rad: r * 1.5, height: h }
}

/**
 * 确定性白模空间与摄影求解器：
 * 1. 浅中性白模调色板保护（防止暗夜背景吞没轮廓与投影）；
 * 2. 主体物理包围盒防穿模（解决怪兽长吻插进机甲腹腔等 LLM 盲猜坐标问题）；
 * 3. 画幅感知（9:16 窄水平视锥 / 16:9 宽屏）镜头视锥自动拉远与抬焦，确保主体头脚与动作完整入画。
 */
export function sanitizeAndSolveClayScene(
  inputScene: ClayScene,
  opts: { preserveManualCamera?: boolean; preserveManualPositions?: boolean } = {},
): ClayScene {
  const scene: ClayScene = JSON.parse(JSON.stringify(inputScene))

  // 1. Studio Clay Palette Guard (lift muddy dark night sky/ground into high-contrast neutral clay)
  const skyRgb = parseHexColor(scene.skyColor, [211, 224, 238])
  if (relativeLuminance(skyRgb) < 0.56) {
    scene.skyColor = '#D3E0EE'
  }
  const groundRgb = parseHexColor(scene.groundColor, [189, 198, 208])
  if (relativeLuminance(groundRgb) < 0.50) {
    scene.groundColor = '#BDC6D0'
  }

  // 2. Pre-integrate smooth walkPhase on each actor's keyframes
  for (const ch of scene.characters) {
    if (!Array.isArray(ch.keyframes) || !ch.keyframes.length) continue
    ch.keyframes.sort((a, b) => a.t - b.t)
    let acc = typeof ch.keyframes[0].walkPhase === 'number' ? ch.keyframes[0].walkPhase : 0
    ch.keyframes[0].walkPhase = Math.round(acc * 100) / 100
    for (let i = 1; i < ch.keyframes.length; i++) {
      const prev = ch.keyframes[i - 1], cur = ch.keyframes[i]
      if (typeof cur.walkPhase === 'number') {
        acc = cur.walkPhase
      } else {
        const dist = Math.hypot((cur.x || 0) - (prev.x || 0), (cur.z || 0) - (prev.z || 0))
        acc += dist * 0.42
      }
      cur.walkPhase = Math.round(acc * 100) / 100
    }
  }

  // 3. Pairwise Grounded Actor Anti-Interpenetration Solver
  if (!opts.preserveManualPositions && scene.characters.length >= 2) {
    for (let aIdx = 0; aIdx < scene.characters.length; aIdx++) {
      for (let bIdx = aIdx + 1; bIdx < scene.characters.length; bIdx++) {
        const charA = scene.characters[aIdx]
        const charB = scene.characters[bIdx]
        const envA = actorForwardReach(charA)
        const envB = actorForwardReach(charB)
        for (const kfA of charA.keyframes) {
          const poseB = sampleKeyframes(charB.keyframes, kfA.t)
          // Skip vertical airborne separation when one actor is lifted significantly above the other
          if (Math.abs((kfA.y ?? 0) - poseB.y) > Math.min(envA.height, envB.height) * 0.55) continue
          const dx = poseB.x - kfA.x
          const dz = poseB.z - kfA.z
          const dist = Math.hypot(dx, dz)
          const dirX = dist > 1e-3 ? dx / dist : 1
          const dirZ = dist > 1e-3 ? dz / dist : 0

          // Directional reach of A toward B, and B toward A
          const fwdAx = Math.sin(kfA.yaw ?? 0), fwdAz = Math.cos(kfA.yaw ?? 0)
          const alignA = fwdAx * dirX + fwdAz * dirZ
          const reachA = alignA > 0.25 ? envA.fwd : (alignA < -0.25 ? envA.back : envA.rad)

          const fwdBx = Math.sin(poseB.yaw), fwdBz = Math.cos(poseB.yaw)
          const alignB = -(fwdBx * dirX + fwdBz * dirZ)
          const reachB = alignB > 0.25 ? envB.fwd : (alignB < -0.25 ? envB.back : envB.rad)

          // Allow slight close-combat touch margin (0.86) without impaling torso
          const minCenterDist = (reachA + reachB) * 0.86
          if (dist < minCenterDist) {
            const push = (minCenterDist - dist) * 0.52
            kfA.x = Math.round((kfA.x - dirX * push) * 100) / 100
            kfA.z = Math.round((kfA.z - dirZ * push) * 100) / 100
            // Also nudge nearest keyframe of B if within 0.6s
            let bestKfB: ClayKeyframe | null = null
            let bestDt = 0.65
            for (const kfB of charB.keyframes) {
              const dt = Math.abs(kfB.t - kfA.t)
              if (dt < bestDt) { bestDt = dt; bestKfB = kfB }
            }
            if (bestKfB) {
              bestKfB.x = Math.round((bestKfB.x + dirX * push) * 100) / 100
              bestKfB.z = Math.round((bestKfB.z + dirZ * push) * 100) / 100
            }
          }
        }
      }
    }

    // Keep tall static buildings from overlapping active grounded actor footprints
    const activeBounds = { minX: Infinity, maxX: -Infinity, minZ: Infinity, maxZ: -Infinity }
    for (const ch of scene.characters) {
      const env = actorForwardReach(ch)
      const r = Math.max(env.rad, env.fwd * 0.65)
      for (const k of ch.keyframes) {
        activeBounds.minX = Math.min(activeBounds.minX, k.x - r)
        activeBounds.maxX = Math.max(activeBounds.maxX, k.x + r)
        activeBounds.minZ = Math.min(activeBounds.minZ, k.z - r)
        activeBounds.maxZ = Math.max(activeBounds.maxZ, k.z + r)
      }
    }
    if (Number.isFinite(activeBounds.minX)) {
      for (const obj of scene.objects) {
        if (obj.attachTo || obj.shape === 'ring' || obj.keyframes.length !== 1) continue
        const [sx, sy, sz] = obj.size || [1, 1, 1]
        if (sy < 12) continue // only check tall static buildings
        const k = obj.keyframes[0]
        const overlapX = k.x + sx * 0.5 > activeBounds.minX && k.x - sx * 0.5 < activeBounds.maxX
        const overlapZ = k.z + sz * 0.5 > activeBounds.minZ && k.z - sz * 0.5 < activeBounds.maxZ
        if (overlapX && overlapZ) {
          // Push building cleanly to the north (-Z) backdrop side of the corridor
          k.z = Math.round((activeBounds.minZ - sz * 0.55 - 4) * 100) / 100
        }
      }
    }
  }

  // 3b. Grounding Snap for Floor-Standing Architectural Objects (fixes LLM mistakenly writing center-Y = sy/2 instead of base-Y = 0!)
  const archNameRe = /墙|壁|门|柜|桌|床|台|椅|屏风|柱|楼|坞|架|wall|door|table|bed|desk|cabinet|shelf|screen|pillar|bldg|building|console|gantry/i
  for (const obj of scene.objects) {
    if (obj.attachTo || obj.shape === 'ring' || !Array.isArray(obj.keyframes) || obj.keyframes.length !== 1) continue
    const [sx, sy, sz] = obj.size || [1, 1, 1]
    const k = obj.keyframes[0]
    const isFloorArch = archNameRe.test(String(obj.name || obj.id || '')) || (sy >= 1.8 && Math.min(sx, sz) <= 1.2)
    if (isFloorArch && (k.y ?? 0) > 0.15 && Math.abs((k.y ?? 0) - sy * 0.5) <= Math.max(0.35, sy * 0.22)) {
      k.y = 0
    }
  }

  // 4. Shot-Scale-Aware Camera Frustum Auto-Framing Solver
  //    - Close-Up / Medium / OTS human shots preserve intimate framing (never pulled out behind room walls!)
  //    - Wide / Establishing / Giant-Combat shots pull back cleanly so combatants fit 9:16 / 16:9 without clipping
  if (!opts.preserveManualCamera && scene.characters.length > 0 && scene.cameras.length > 0) {
    const { width, height } = resolveCanvasDimensions(scene.aspectRatio)
    const aspect = width / Math.max(1, height)
    const maxActorHeight = scene.characters.reduce((m, c) => Math.max(m, actorForwardReach(c).height), 1.75)

    for (const cam of scene.cameras) {
      const t0 = clamp(cam.startSec, 0, scene.durationSec)
      const t1 = clamp(cam.endSec, t0 + 0.1, scene.durationSec)
      const overlappingBeats = (scene.beats || []).filter(b => b.endSec > t0 + 0.05 && b.startSec < t1 - 0.05)
      const cutMetaText = [cam.id, cam.label, ...overlappingBeats.map(b => `${b.camera || ''} ${b.action || ''}`)].filter(Boolean).join(' ')
      const isCloseOrMediumCut = /特写|近景|中近景|中景|过肩|OTS|半身|框中框|close|medium/i.test(cutMetaText)
        && !/全景|远景|大远景|wide|establishing|master/i.test(cutMetaText)

      if (isCloseOrMediumCut && maxActorHeight <= 3.0) {
        // Keep intended intimate indoor framing; only prevent lens from clipping inside an actor's head
        const enforceClearance = (pos: Vec3, lookAt: Vec3): Vec3 => {
          const ray = vSub(pos, lookAt)
          const dist = Math.hypot(ray[0], ray[1], ray[2]) || 1.2
          if (dist < 1.15) {
            const dir = vNorm(ray)
            return [
              Math.round((lookAt[0] + dir[0] * 1.15) * 100) / 100,
              Math.round(Math.max(0.8, lookAt[1] + dir[1] * 1.15) * 100) / 100,
              Math.round((lookAt[2] + dir[2] * 1.15) * 100) / 100,
            ]
          }
          return pos
        }
        cam.fromPos = enforceClearance(cam.fromPos, cam.fromLookAt)
        cam.toPos = enforceClearance(cam.toPos, cam.toLookAt)
        continue
      }

      const sampleCount = 6
      const pts: Vec3[] = []
      let sumX = 0, sumY = 0, sumZ = 0, cnt = 0

      for (let s = 0; s <= sampleCount; s++) {
        const ts = lerp(t0, t1, s / sampleCount)
        for (const ch of scene.characters) {
          const st = sampleKeyframes(ch.keyframes, ts)
          if (st.scale <= 0.05) continue
          const env = actorForwardReach(ch)
          const fx = Math.sin(st.yaw), fz = Math.cos(st.yaw)
          const rx = Math.cos(st.yaw), rz = -Math.sin(st.yaw)
          const baseY = Math.max(0, st.y)
          const topY = baseY + env.height * st.scale
          const midY = (baseY + topY) * 0.5
          // Feet, head, forward extremity, rear extremity, side shoulders
          pts.push([st.x, baseY, st.z])
          pts.push([st.x, topY, st.z])
          pts.push([st.x + fx * env.fwd * 0.92, midY, st.z + fz * env.fwd * 0.92])
          pts.push([st.x - fx * env.back * 0.78, midY, st.z - fz * env.back * 0.78])
          pts.push([st.x + rx * env.rad, midY, st.z + rz * env.rad])
          pts.push([st.x - rx * env.rad, midY, st.z - rz * env.rad])
          sumX += st.x; sumY += midY; sumZ += st.z; cnt++
        }
      }
      if (!pts.length || cnt === 0) continue

      const avgCenter: Vec3 = [sumX / cnt, sumY / cnt, sumZ / cnt]
      const fovDeg = clamp(cam.fov ?? 50, 32, 62)
      const tanHalfV = Math.tan((fovDeg * Math.PI) / 360)
      const tanHalfH = tanHalfV * aspect

      // Blend lookAt gently toward the true actor centroid vertically/horizontally so heads aren't pushed to the top edge
      const blendLook = (orig: Vec3): Vec3 => [
        Math.round(lerp(orig[0], avgCenter[0], 0.55) * 100) / 100,
        Math.round(lerp(orig[1], avgCenter[1], 0.65) * 100) / 100,
        Math.round(lerp(orig[2], avgCenter[2], 0.45) * 100) / 100,
      ]
      cam.fromLookAt = blendLook(cam.fromLookAt)
      cam.toLookAt = blendLook(cam.toLookAt)

      // Check worst-case NDC overflow at start and end camera positions; pull back along camera ray if needed
      const adjustEndpoint = (pos: Vec3, lookAt: Vec3): Vec3 => {
        const ray = vSub(pos, lookAt)
        const origDist = Math.hypot(ray[0], ray[1], ray[2]) || 10
        const dir = vNorm(ray)
        const forward: Vec3 = [-dir[0], -dir[1], -dir[2]]
        const worldUp: Vec3 = Math.abs(forward[1]) > 0.97 ? [0, 0, 1] : [0, 1, 0]
        const right = vNorm(vCross(forward, worldUp))
        const up = vCross(right, forward)

        let reqDist = origDist
        const margin = 0.84 // keep all primary actors within 84% of frame width/height
        for (const p of pts) {
          const rel = vSub(p, lookAt)
          const px = Math.abs(vDot(rel, right))
          const py = Math.abs(vDot(rel, up))
          const pz = vDot(rel, forward) // positive = further from camera along forward
          const needX = px / (tanHalfH * margin) - pz
          const needY = py / (tanHalfV * margin) - pz
          const needNear = 3.0 - pz
          reqDist = Math.max(reqDist, needX, needY, needNear)
        }
        reqDist = clamp(reqDist, origDist, Math.max(origDist * 3.4, 150))
        if (reqDist > origDist + 0.5) {
          return [
            Math.round((lookAt[0] + dir[0] * reqDist) * 100) / 100,
            Math.round(Math.max(1.8, lookAt[1] + dir[1] * reqDist) * 100) / 100,
            Math.round((lookAt[2] + dir[2] * reqDist) * 100) / 100,
          ]
        }
        return pos
      }

      cam.fromPos = adjustEndpoint(cam.fromPos, cam.fromLookAt)
      cam.toPos = adjustEndpoint(cam.toPos, cam.toLookAt)
    }
  }

  return scene
}

// ─── Tier 1: 本地 Headless Chrome / Edge / Chromium WebGL2 硬件渲染桥 ──

function findLocalChromiumBinary(): string | null {
  const candidates: string[] = []
  if (process.env.CHROME_BIN?.trim()) candidates.push(process.env.CHROME_BIN.trim())
  if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    )
  } else if (process.platform === 'win32') {
    const pf = process.env['ProgramFiles'] || 'C:\\Program Files'
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'
    const local = process.env['LOCALAPPDATA'] || ''
    candidates.push(
      path.join(pf, 'Google\\Chrome\\Application\\chrome.exe'),
      path.join(pf86, 'Google\\Chrome\\Application\\chrome.exe'),
      path.join(local, 'Google\\Chrome\\Application\\chrome.exe'),
      path.join(pf, 'Microsoft\\Edge\\Application\\msedge.exe'),
      path.join(pf86, 'Microsoft\\Edge\\Application\\msedge.exe'),
    )
  } else {
    candidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/microsoft-edge',
    )
  }
  for (const bin of candidates) {
    if (bin && fs.existsSync(bin)) return bin
  }
  return null
}

async function renderClaySceneViaWebGL2(
  scene: ClayScene,
  width: number,
  height: number,
  fps: number,
  durationSec: number,
  totalFrames: number,
  absPath: string,
): Promise<boolean> {
  if (process.env.CLAY_RENDER_TIER === 'software') return false
  const browserBin = findLocalChromiumBinary()
  if (!browserBin) return false

  const ffmpegBin = ffmpegPath || 'ffmpeg'
  const tmpProfile = await fsp.mkdtemp(path.join(os.tmpdir(), 'huobao-clay-gl-'))
  let browserProc: ChildProcess | null = null
  let ffmpegProc: ChildProcess | null = null
  let server: http.Server | null = null

  try {
    const htmlPage = `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body style="margin:0;overflow:hidden;background:#000">
<canvas id="c" width="${width}" height="${height}"></canvas>
<script>${CLAY_WEBGL2_ENGINE_JS}</script>
<script>
(async function(){
  try {
    var scene = ${JSON.stringify(scene)};
    var canvas = document.getElementById('c');
    var renderer = new window.ClayWebGLEngine.ClayRenderer(canvas);
    var gl = renderer.gl;
    var W = ${width}, H = ${height}, total = ${totalFrames}, dur = ${durationSec};
    var frameBytes = W * H * 4;
    var batchFrames = 6;
    var buf = new Uint8Array(frameBytes * batchFrames);
    var inBatch = 0;
    for (var i = 0; i < total; i++) {
      var t = (i / Math.max(1, total - 1)) * dur;
      renderer.render(scene, t, null);
      gl.finish();
      gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, buf.subarray(inBatch * frameBytes, (inBatch + 1) * frameBytes));
      inBatch++;
      if (inBatch === batchFrames || i === total - 1) {
        var payload = inBatch === batchFrames ? buf : buf.subarray(0, inBatch * frameBytes);
        var resp = await fetch('/batch', { method: 'POST', body: payload });
        if (!resp.ok) throw new Error('batch upload failed ' + resp.status);
        inBatch = 0;
      }
    }
    await fetch('/done', { method: 'POST' });
  } catch (err) {
    try { await fetch('/error', { method: 'POST', body: String(err && err.stack || err) }); } catch (e) {}
  }
})();
</script></body></html>`

    ffmpegProc = spawn(ffmpegBin, [
      '-y',
      '-f', 'rawvideo',
      '-pix_fmt', 'rgba',
      '-s', `${width}x${height}`,
      '-r', String(fps),
      '-i', 'pipe:0',
      '-vf', 'vflip',
      '-c:v', 'libx264',
      '-preset', 'fast',
      '-crf', '19',
      '-pix_fmt', 'yuv420p',
      '-movflags', '+faststart',
      absPath,
    ], { stdio: ['pipe', 'ignore', 'pipe'] })

    let ffStderr = ''
    ffmpegProc.stderr?.on('data', (d) => {
      ffStderr += String(d)
      if (ffStderr.length > 3000) ffStderr = ffStderr.slice(-3000)
    })

    const ffmpegExit = new Promise<void>((resolve, reject) => {
      ffmpegProc!.on('error', reject)
      ffmpegProc!.on('close', (code) => {
        if (code === 0) resolve()
        else reject(new Error(`FFmpeg WebGL2 encode failed (${code}): ${ffStderr.slice(-240)}`))
      })
    })

    let doneResolve!: () => void
    let doneReject!: (err: Error) => void
    const renderDone = new Promise<void>((resolve, reject) => {
      doneResolve = resolve
      doneReject = reject
    })

    let receivedBytes = 0
    const expectedBytes = width * height * 4 * totalFrames

    server = http.createServer((req, res) => {
      if (req.method === 'GET' && req.url === '/render') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(htmlPage)
        return
      }
      if (req.method === 'POST' && req.url === '/batch') {
        const chunks: Buffer[] = []
        req.on('data', (c: Buffer) => chunks.push(c))
        req.on('end', () => {
          const data = Buffer.concat(chunks)
          receivedBytes += data.length
          if (!ffmpegProc?.stdin || ffmpegProc.stdin.destroyed) {
            res.writeHead(500); res.end('ffmpeg closed'); return
          }
          const ok = ffmpegProc.stdin.write(data)
          if (ok) {
            res.writeHead(200); res.end('ok')
          } else {
            ffmpegProc.stdin.once('drain', () => { res.writeHead(200); res.end('ok') })
          }
        })
        return
      }
      if (req.method === 'POST' && req.url === '/done') {
        res.writeHead(200); res.end('ok')
        doneResolve()
        return
      }
      if (req.method === 'POST' && req.url === '/error') {
        let msg = ''
        req.on('data', (c) => { msg += String(c) })
        req.on('end', () => {
          res.writeHead(200); res.end('ok')
          doneReject(new Error(`WebGL2 page error: ${msg.slice(0, 300)}`))
        })
        return
      }
      res.writeHead(404); res.end()
    })

    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()))
    const addr = server.address()
    const port = typeof addr === 'object' && addr ? addr.port : 0
    if (!port) throw new Error('Failed to bind localhost render bridge')

    const chromeArgs = [
      '--headless=new',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
      '--enable-webgl',
      '--ignore-gpu-blocklist',
      '--autoplay-policy=no-user-gesture-required',
      `--user-data-dir=${tmpProfile}`,
      `--window-size=${width},${height}`,
      `http://127.0.0.1:${port}/render`,
    ]
    if (process.platform === 'linux') chromeArgs.push('--no-sandbox', '--disable-dev-shm-usage')

    browserProc = spawn(browserBin, chromeArgs, { stdio: ['ignore', 'ignore', 'pipe'] })
    const timeoutMs = Math.max(25_000, totalFrames * 120)
    const timer = setTimeout(() => doneReject(new Error('WebGL2 headless render timed out')), timeoutMs)
    browserProc.on('error', (err) => doneReject(err))
    browserProc.on('exit', (code) => {
      if (receivedBytes < expectedBytes) {
        doneReject(new Error(`Headless browser exited early (code=${code}, bytes=${receivedBytes}/${expectedBytes})`))
      }
    })

    try {
      await renderDone
    } finally {
      clearTimeout(timer)
    }

    if (receivedBytes < expectedBytes) {
      throw new Error(`Incomplete WebGL2 stream (${receivedBytes}/${expectedBytes})`)
    }
    ffmpegProc.stdin?.end()
    await ffmpegExit
    return fs.existsSync(absPath) && fs.statSync(absPath).size > 2000
  } catch (err) {
    console.warn('[ClayRender] WebGL2 headless render fallback to software:', (err as Error)?.message || err)
    try { ffmpegProc?.stdin?.destroy(); ffmpegProc?.kill('SIGKILL') } catch { /* ignore */ }
    return false
  } finally {
    try { browserProc?.kill('SIGKILL') } catch { /* ignore */ }
    try { server?.close() } catch { /* ignore */ }
    await fsp.rm(tmpProfile, { recursive: true, force: true }).catch(() => {})
  }
}

// ─── Tier 2: 升级版纯 TypeScript 3D Z-Buffer + 512×512 方向阴影图兜底 ───

interface Tri3D {
  a: Vec3; b: Vec3; c: Vec3
  r: number; g: number; bl: number
  unlit?: boolean
  castShadow?: boolean
}

function tintRgb(rgb: [number, number, number], factor: number): [number, number, number] {
  return [
    clamp(Math.round(rgb[0] * factor), 0, 255),
    clamp(Math.round(rgb[1] * factor), 0, 255),
    clamp(Math.round(rgb[2] * factor), 0, 255),
  ]
}

function pushMatBoxTris(
  mat: Float32Array,
  sx: number, sy: number, sz: number,
  rgb: [number, number, number],
  out: Tri3D[],
  unlit = false,
  castShadow = true,
) {
  const hx = sx * 0.5, hy = sy * 0.5, hz = sz * 0.5
  const p = [
    m4Point(mat, -hx, -hy, -hz), m4Point(mat, hx, -hy, -hz),
    m4Point(mat, hx, hy, -hz), m4Point(mat, -hx, hy, -hz),
    m4Point(mat, -hx, -hy, hz), m4Point(mat, hx, -hy, hz),
    m4Point(mat, hx, hy, hz), m4Point(mat, -hx, hy, hz),
  ]
  const faces: [number, number, number, number][] = [
    [4, 5, 6, 7], [1, 0, 3, 2], [5, 1, 2, 6], [0, 4, 7, 3], [3, 7, 6, 2], [0, 1, 5, 4],
  ]
  for (const [i0, i1, i2, i3] of faces) {
    out.push({ a: p[i0], b: p[i1], c: p[i2], r: rgb[0], g: rgb[1], bl: rgb[2], unlit, castShadow })
    out.push({ a: p[i0], b: p[i2], c: p[i3], r: rgb[0], g: rgb[1], bl: rgb[2], unlit, castShadow })
  }
}

function pushMatCylinderTris(
  mat: Float32Array,
  radius: number, height: number,
  rgb: [number, number, number],
  out: Tri3D[],
  segments = 18,
) {
  const hy = height * 0.5
  const cTop = m4Point(mat, 0, hy, 0)
  const cBot = m4Point(mat, 0, -hy, 0)
  for (let i = 0; i < segments; i++) {
    const a0 = (i / segments) * Math.PI * 2, a1 = ((i + 1) / segments) * Math.PI * 2
    const x0 = Math.cos(a0) * radius, z0 = Math.sin(a0) * radius
    const x1 = Math.cos(a1) * radius, z1 = Math.sin(a1) * radius
    const b0 = m4Point(mat, x0, -hy, z0), b1 = m4Point(mat, x1, -hy, z1)
    const t0 = m4Point(mat, x0, hy, z0), t1 = m4Point(mat, x1, hy, z1)
    out.push({ a: b0, b: t1, c: t0, r: rgb[0], g: rgb[1], bl: rgb[2], castShadow: true })
    out.push({ a: b0, b: b1, c: t1, r: rgb[0], g: rgb[1], bl: rgb[2], castShadow: true })
    out.push({ a: cTop, b: t1, c: t0, r: rgb[0], g: rgb[1], bl: rgb[2], castShadow: true })
    out.push({ a: cBot, b: b0, c: b1, r: rgb[0], g: rgb[1], bl: rgb[2], castShadow: true })
  }
}

function pushMatSphereTris(
  mat: Float32Array,
  radius: number,
  rgb: [number, number, number],
  out: Tri3D[],
  stacks = 10,
  slices = 16,
) {
  for (let i = 0; i < stacks; i++) {
    const phi0 = (i / stacks) * Math.PI, phi1 = ((i + 1) / stacks) * Math.PI
    for (let j = 0; j < slices; j++) {
      const th0 = (j / slices) * Math.PI * 2, th1 = ((j + 1) / slices) * Math.PI * 2
      const pt = (phi: number, th: number): Vec3 => m4Point(
        mat,
        radius * Math.sin(phi) * Math.cos(th),
        radius * Math.cos(phi),
        radius * Math.sin(phi) * Math.sin(th),
      )
      const p00 = pt(phi0, th0), p10 = pt(phi1, th0), p11 = pt(phi1, th1), p01 = pt(phi0, th1)
      if (i > 0) out.push({ a: p00, b: p01, c: p10, r: rgb[0], g: rgb[1], bl: rgb[2], castShadow: true })
      if (i < stacks - 1) out.push({ a: p10, b: p01, c: p11, r: rgb[0], g: rgb[1], bl: rgb[2], castShadow: true })
    }
  }
}

function pushRingTris(
  cx: number, cy: number, cz: number,
  outerR: number, innerR: number, thickness: number,
  rgb: [number, number, number],
  out: Tri3D[],
  segments = 28,
) {
  const y0 = Math.max(0.22, cy), y1 = y0 + Math.max(0.12, thickness)
  for (let i = 0; i < segments; i++) {
    const a0 = (i / segments) * Math.PI * 2, a1 = ((i + 1) / segments) * Math.PI * 2
    const c0 = Math.cos(a0), s0 = Math.sin(a0), c1 = Math.cos(a1), s1 = Math.sin(a1)
    const o0: Vec3 = [cx + c0 * outerR, y1, cz + s0 * outerR]
    const o1: Vec3 = [cx + c1 * outerR, y1, cz + s1 * outerR]
    const i0: Vec3 = [cx + c0 * innerR, y1, cz + s0 * innerR]
    const i1: Vec3 = [cx + c1 * innerR, y1, cz + s1 * innerR]
    out.push({ a: i0, b: o1, c: o0, r: rgb[0], g: rgb[1], bl: rgb[2], unlit: true, castShadow: false })
    out.push({ a: i0, b: i1, c: o1, r: rgb[0], g: rgb[1], bl: rgb[2], unlit: true, castShadow: false })
  }
}

const KEY_LIGHT = vNorm([-0.45, 0.85, 0.52])
const FILL_LIGHT = vNorm([0.62, 0.38, -0.46])

function estimateSceneExtent(scene: ClayScene): number {
  let maxCoord = 14
  for (const ch of scene.characters) {
    maxCoord = Math.max(maxCoord, (ch.height || 2) * 2.4, (ch.length || 2) * 2.0)
    for (const k of ch.keyframes) maxCoord = Math.max(maxCoord, Math.abs(k.x) + 12, Math.abs(k.z) + 12)
  }
  for (const obj of scene.objects) {
    for (const k of obj.keyframes) maxCoord = Math.max(maxCoord, Math.abs(k.x) + (obj.size?.[0] || 2), Math.abs(k.z) + (obj.size?.[2] || 2))
  }
  for (const cam of scene.cameras) {
    maxCoord = Math.max(maxCoord, Math.abs(cam.fromPos[0]) + 10, Math.abs(cam.fromPos[2]) + 10, Math.abs(cam.toPos[0]) + 10, Math.abs(cam.toPos[2]) + 10)
  }
  return clamp(maxCoord, 16, 180)
}

function buildSoftwareSceneTris(scene: ClayScene, t: number, extent: number): Tri3D[] {
  const tris: Tri3D[] = []
  const groundRgb = parseHexColor(scene.groundColor, [189, 198, 208])
  const roadRgb = tintRgb(groundRgb, 0.92)
  const groundSpan = Math.max(120, extent * 4.5)
  pushMatBoxTris(m4Trans(0, -1, 0), groundSpan, 2, groundSpan, groundRgb, tris, false, false)
  if (extent >= 28) {
    const roadW = clamp(extent * 0.48, 16, 36)
    pushMatBoxTris(m4Trans(0, 0.03, 0), groundSpan * 0.8, 0.06, roadW, roadRgb, tris, false, false)
  }

  const actorMats = new Map<string, { mat: Float32Array; height: number }>()
  for (const ch of scene.characters) {
    const st = sampleKeyframes(ch.keyframes, t)
    if (st.scale <= 0.01) continue
    const arch: ClayArchetype = ch.archetype || 'human'
    const rgb = parseHexColor(ch.color, [217, 72, 59])
    const darkRgb = tintRgb(rgb, 0.80)
    const lightRgb = tintRgb(rgb, 1.15)
    const h = clamp(ch.height ?? (arch === 'mech' ? 18 : arch === 'quadruped' ? 9 : arch === 'vehicle' ? 3.2 : 1.72), 0.4, 160) * st.scale

    if (arch === 'mech') {
      const unit = h / 40
      const phase = st.walkPhase * (1 / Math.max(0.35, unit * 0.85))
      const ww = clamp(1 - st.stanceWide * 1.4, 0, 1) * (st.speed > 0.15 ? 1 : 0)
      const lS = Math.sin(phase) * 0.46 * ww, rS = -Math.sin(phase) * 0.46 * ww
      const lK = Math.max(0, -Math.cos(phase)) * 0.40 * ww + st.crouch * 0.58
      const rK = Math.max(0, Math.cos(phase)) * 0.40 * ww + st.crouch * 0.58
      const thL = 9.6 * unit, shL = 9.6 * unit, fH = 2.4 * unit
      const hipY = Math.max(0, st.y) + Math.max(
        thL * Math.cos(lS - st.crouch * 0.3) + shL * Math.cos(lS - st.crouch * 0.3 + lK) + fH,
        thL * Math.cos(rS - st.crouch * 0.3) + shL * Math.cos(rS - st.crouch * 0.3 + rK) + fH,
      )
      const pelvisM = m4Mul(m4Mul(m4Trans(st.x, 0, st.z), m4RotY(st.yaw)), m4Trans(0, hipY, 0))
      actorMats.set(ch.id, { mat: pelvisM, height: h })
      pushMatBoxTris(pelvisM, 9.6 * unit, 4.2 * unit, 6.2 * unit, darkRgb, tris)
      for (const lg of [{ side: -1, hp: lS - st.crouch * 0.3, kn: lK }, { side: 1, hp: rS - st.crouch * 0.3, kn: rK }]) {
        const tp = m4Mul(m4Mul(pelvisM, m4Trans(lg.side * (3.3 + st.stanceWide * 1.7) * unit, -1.2 * unit, lg.side * st.stanceWide * 1.4 * unit)), m4RotX(lg.hp))
        pushMatBoxTris(m4Mul(tp, m4Trans(0, -thL * 0.5, 0)), 4.4 * unit, thL, 4.8 * unit, rgb, tris)
        const kp = m4Mul(m4Mul(tp, m4Trans(0, -thL, 0)), m4RotX(lg.kn))
        pushMatBoxTris(m4Mul(kp, m4Trans(0, -shL * 0.5, 0)), 4.9 * unit, shL, 5.6 * unit, darkRgb, tris)
        const ap = m4Mul(m4Mul(kp, m4Trans(0, -shL, 0)), m4RotX(-(lg.hp + lg.kn)))
        pushMatBoxTris(m4Mul(ap, m4Trans(0, -fH * 0.5, 1.2 * unit)), 5.6 * unit, fH, 8.6 * unit, darkRgb, tris)
      }
      const torsoM = m4Mul(m4Mul(m4Mul(m4Mul(pelvisM, m4Trans(0, 2.2 * unit, 0)), m4RotY(st.torsoYaw)), m4RotX(st.torsoPitch)), m4RotZ(st.roll))
      pushMatBoxTris(m4Mul(torsoM, m4Trans(0, 5.8 * unit, 0)), 14.8 * unit, 11.4 * unit, 8.6 * unit, rgb, tris)
      pushMatBoxTris(m4Mul(torsoM, m4Trans(0, 6.2 * unit, -5.6 * unit)), 8.6 * unit, 8.4 * unit, 4.0 * unit, darkRgb, tris)
      pushMatBoxTris(m4Mul(torsoM, m4Trans(0, 13.8 * unit, 0.5 * unit)), 4.8 * unit, 4.5 * unit, 5.2 * unit, lightRgb, tris)
      pushMatBoxTris(m4Mul(torsoM, m4Trans(0, 14.0 * unit, 3.2 * unit)), 3.9 * unit, 1.3 * unit, 0.7 * unit, [194, 230, 255], tris, true, false)
      for (const arm of [{ side: -1, cfg: st.lArm }, { side: 1, cfg: st.rArm }]) {
        let sh = m4Mul(torsoM, m4Trans(arm.side * 9.8 * unit, 9.5 * unit, 0))
        pushMatBoxTris(m4Mul(sh, m4Trans(0, 0.4 * unit, 0)), 5.4 * unit, 5.4 * unit, 7.2 * unit, lightRgb, tris)
        sh = m4Mul(m4Mul(sh, m4RotX(arm.cfg[0])), m4RotZ(arm.cfg[1]))
        pushMatBoxTris(m4Mul(sh, m4Trans(0, -4.4 * unit, 0)), 3.8 * unit, 8.8 * unit, 3.8 * unit, darkRgb, tris)
        const elb = m4Mul(m4Mul(sh, m4Trans(0, -8.8 * unit, 0)), m4RotX(arm.cfg[2]))
        pushMatBoxTris(m4Mul(elb, m4Trans(0, -4.6 * unit, 0)), 4.4 * unit, 9.2 * unit, 4.6 * unit, rgb, tris)
        pushMatBoxTris(m4Mul(elb, m4Trans(0, -10.2 * unit, 0.3 * unit)), 4.8 * unit, 4.2 * unit, 5.0 * unit, darkRgb, tris)
      }
    } else if (arch === 'quadruped') {
      const qLen = clamp(ch.length ?? h * 3.4, 1.4, 200) * st.scale
      const qWid = clamp(ch.width ?? h * 0.92, 0.6, 80) * st.scale
      const bodyLen = qLen * 0.36, bodyH = h * 0.56
      const sideF = clamp(Math.abs(Math.sin(st.roll)), 0, 1)
      const standY = h * 0.56, sideY = qWid * 0.54
      const centerY = Math.max(0, st.y) + lerp(standY, sideY, sideF)
      const qRoot = m4Mul(m4Mul(m4Mul(m4Trans(st.x, centerY, st.z), m4RotY(st.yaw)), m4RotZ(st.roll)), m4RotX(st.pitch))
      actorMats.set(ch.id, { mat: qRoot, height: h })
      pushMatBoxTris(qRoot, qWid, bodyH, bodyLen, rgb, tris)
      pushMatBoxTris(m4Mul(qRoot, m4Trans(0, bodyH * 0.14, bodyLen * 0.28)), qWid * 1.05, bodyH * 0.92, bodyLen * 0.46, rgb, tris)
      for (let fi = 0; fi < 5; fi++) {
        const fz = bodyLen * 0.35 - fi * (bodyLen * 0.18), fh = h * (0.20 - Math.abs(fi - 1.6) * 0.028)
        pushMatBoxTris(m4Mul(qRoot, m4Trans(0, bodyH * 0.5 + fh * 0.42, fz)), qWid * 0.21, fh, bodyLen * 0.11, darkRgb, tris)
      }
      const neckLen = qLen * 0.15, headLen = qLen * 0.19
      const neckM = m4Mul(m4Mul(qRoot, m4Trans(0, bodyH * 0.24, bodyLen * 0.5 + neckLen * 0.38)), m4RotX(-0.14))
      pushMatBoxTris(neckM, qWid * 0.68, bodyH * 0.64, neckLen, rgb, tris)
      const headPiv = m4Mul(neckM, m4Trans(0, bodyH * 0.08, neckLen * 0.52))
      const jawA = clamp(st.jawOpen, 0, 1) * 0.52
      pushMatBoxTris(m4Mul(m4Mul(headPiv, m4RotX(-jawA * 0.34)), m4Trans(0, bodyH * 0.13, headLen * 0.42)), qWid * 0.62, bodyH * 0.38, headLen, rgb, tris)
      pushMatBoxTris(m4Mul(m4Mul(headPiv, m4RotX(jawA)), m4Trans(0, -bodyH * 0.13, headLen * 0.36)), qWid * 0.52, bodyH * 0.22, headLen * 0.86, darkRgb, tris)
      const swAmp = (st.airborne || sideF > 0.55 || st.speed < 0.1) ? 0.12 : 0.42
      const lA = standY * 0.52, lB = standY * 0.48
      for (const lm of [
        { x: -qWid * 0.6, z: bodyLen * 0.32, w: qWid * 0.32, sw: Math.sin(st.walkPhase) * swAmp },
        { x: qWid * 0.6, z: bodyLen * 0.32, w: qWid * 0.32, sw: -Math.sin(st.walkPhase) * swAmp },
        { x: -qWid * 0.62, z: -bodyLen * 0.32, w: qWid * 0.38, sw: -Math.sin(st.walkPhase) * swAmp },
        { x: qWid * 0.62, z: -bodyLen * 0.32, w: qWid * 0.38, sw: Math.sin(st.walkPhase) * swAmp },
      ]) {
        const hip = m4Mul(m4Mul(qRoot, m4Trans(lm.x, -bodyH * 0.14, lm.z)), m4RotX(lm.sw))
        pushMatBoxTris(m4Mul(hip, m4Trans(0, -lA * 0.5, 0)), lm.w, lA, lm.w * 1.12, darkRgb, tris)
        const knee = m4Mul(m4Mul(hip, m4Trans(0, -lA, 0)), m4RotX(-lm.sw * 0.65))
        pushMatBoxTris(m4Mul(knee, m4Trans(0, -lB * 0.5, lm.w * 0.12)), lm.w * 0.88, lB, lm.w * 1.05, rgb, tris)
      }
      let tailPiv = m4Mul(qRoot, m4Trans(0, -bodyH * 0.05, -bodyLen * 0.49))
      const segLen = (qLen * 0.42) / 4
      for (let ti = 0; ti < 4; ti++) {
        tailPiv = m4Mul(m4Mul(tailPiv, m4RotY(st.tailYaw * (0.4 + ti * 0.16))), m4RotX(0.06 - ti * 0.02))
        const taper = 1 - ti * 0.21
        pushMatBoxTris(m4Mul(tailPiv, m4Trans(0, 0, -segLen * 0.5)), qWid * 0.56 * taper, bodyH * 0.5 * taper, segLen * 1.06, ti % 2 === 0 ? rgb : darkRgb, tris)
        tailPiv = m4Mul(tailPiv, m4Trans(0, 0, -segLen))
      }
    } else if (arch === 'vehicle') {
      const vLen = clamp(ch.length ?? h * 2.8, 1.4, 120) * st.scale
      const vWid = clamp(ch.width ?? h * 0.9, 0.7, 50) * st.scale
      const vRoot = m4Mul(m4Mul(m4Mul(m4Trans(st.x, Math.max(0, st.y), st.z), m4RotY(st.yaw)), m4RotX(st.pitch)), m4RotZ(st.roll))
      actorMats.set(ch.id, { mat: vRoot, height: h })
      pushMatBoxTris(m4Mul(vRoot, m4Trans(0, h * 0.34, 0)), vWid, h * 0.48, vLen, rgb, tris)
      pushMatBoxTris(m4Mul(vRoot, m4Trans(0, h * 0.72, -vLen * 0.06)), vWid * 0.86, h * 0.34, vLen * 0.54, lightRgb, tris)
    } else {
      const rad = clamp(ch.radius ?? Math.min(0.45, h * 0.14), 0.12, 20) * st.scale
      const torsoH = h * 0.70, headR = rad * 0.95
      const hRoot = m4Mul(m4Mul(m4Trans(st.x, Math.max(0, st.y), st.z), m4RotY(st.yaw)), m4RotX(st.pitch))
      actorMats.set(ch.id, { mat: hRoot, height: h })
      pushMatCylinderTris(m4Mul(hRoot, m4Trans(0, torsoH * 0.5, 0)), rad, torsoH, rgb, tris, 18)
      pushMatSphereTris(m4Mul(hRoot, m4Trans(0, torsoH + headR * 1.04, 0)), headR, rgb, tris, 10, 16)
    }
  }

  for (const obj of scene.objects) {
    const ost = sampleKeyframes(obj.keyframes, t)
    if (ost.scale <= 0.01) continue
    const sx = clamp((obj.size?.[0] ?? 1) * ost.scale, 0.05, 220)
    const sy = clamp((obj.size?.[1] ?? 1) * ost.scale, 0.05, 220)
    const sz = clamp((obj.size?.[2] ?? 1) * ost.scale, 0.05, 220)
    const rgb = parseHexColor(obj.color, [154, 166, 180])
    let om: Float32Array
    if (obj.attachTo && actorMats.has(obj.attachTo)) {
      const host = actorMats.get(obj.attachTo)!
      const off = obj.attachOffset || [0.35, host.height * 0.55, 0.35]
      om = m4Mul(host.mat, m4Trans(off[0], off[1], off[2]))
    } else {
      om = m4Mul(m4Mul(m4Mul(m4Trans(ost.x, ost.y, ost.z), m4RotY(ost.yaw)), m4RotX(ost.pitch)), m4RotZ(ost.roll))
    }
    if (obj.shape === 'ring') {
      const r = Math.max(sx, sz) * 0.5
      pushRingTris(ost.x, ost.y, ost.z, r, r * 0.78, sy, rgb, tris, 28)
    } else if (obj.shape === 'cylinder') {
      pushMatCylinderTris(m4Mul(om, m4Trans(0, sy * 0.5, 0)), Math.max(sx, sz) * 0.5, sy, rgb, tris, 18)
    } else if (obj.shape === 'sphere') {
      const sr = Math.max(sx, sy, sz) * 0.5
      pushMatSphereTris(m4Mul(om, m4Trans(0, sr, 0)), sr, rgb, tris, 10, 16)
    } else {
      pushMatBoxTris(m4Mul(om, m4Trans(0, sy * 0.5, 0)), sx, sy, sz, rgb, tris)
      if (sy >= 26 && Math.abs(ost.pitch) < 0.05 && Math.abs(ost.roll) < 0.05 && !obj.attachTo) {
        pushMatBoxTris(m4Mul(om, m4Trans(0, sy + 1.8, 0)), sx * 0.72, 3.6, sz * 0.72, tintRgb(rgb, 0.93), tris)
      }
    }
  }
  return tris
}

function renderSoftwareFrameRgba(
  scene: ClayScene,
  t: number,
  width: number,
  height: number,
  rgba: Uint8Array,
  zbuf: Float32Array,
  shadowBuf: Float32Array,
  extent: number,
) {
  const sky = parseHexColor(scene.skyColor, [211, 224, 238])
  const skyHorizon: [number, number, number] = [
    clamp(sky[0] + 20, 0, 255),
    clamp(sky[1] + 15, 0, 255),
    clamp(sky[2] + 10, 0, 255),
  ]

  for (let y = 0; y < height; y++) {
    const gy = y / height
    const sr = Math.round(lerp(sky[0], skyHorizon[0], gy))
    const sg = Math.round(lerp(sky[1], skyHorizon[1], gy))
    const sb = Math.round(lerp(sky[2], skyHorizon[2], gy))
    const row = y * width * 4
    for (let x = 0; x < width; x++) {
      const idx = row + x * 4
      rgba[idx] = sr; rgba[idx + 1] = sg; rgba[idx + 2] = sb; rgba[idx + 3] = 255
    }
  }
  zbuf.fill(Infinity)

  const camCut = scene.cameras.find(c => t >= c.startSec && t < c.endSec)
    || scene.cameras[scene.cameras.length - 1]
    || { startSec: 0, endSec: scene.durationSec, fromPos: [0, 3.2, 8] as Vec3, toPos: [0, 3.2, 8] as Vec3, fromLookAt: [0, 1.2, 0] as Vec3, toLookAt: [0, 1.2, 0] as Vec3, fov: 48 }
  const cu = smoothstep((t - camCut.startSec) / Math.max(0.001, camCut.endSec - camCut.startSec))
  const camPos: Vec3 = [lerp(camCut.fromPos[0], camCut.toPos[0], cu), lerp(camCut.fromPos[1], camCut.toPos[1], cu), lerp(camCut.fromPos[2], camCut.toPos[2], cu)]
  const camTarget: Vec3 = [lerp(camCut.fromLookAt[0], camCut.toLookAt[0], cu), lerp(camCut.fromLookAt[1], camCut.toLookAt[1], cu), lerp(camCut.fromLookAt[2], camCut.toLookAt[2], cu)]
  const fovRad = (clamp(camCut.fov ?? 48, 22, 80) * Math.PI) / 180
  const focal = (height * 0.5) / Math.tan(fovRad * 0.5)
  const halfW = width * 0.5, halfH = height * 0.5

  const forward = vNorm(vSub(camTarget, camPos))
  const worldUp: Vec3 = Math.abs(forward[1]) > 0.98 ? [0, 0, 1] : [0, 1, 0]
  const right = vNorm(vCross(forward, worldUp))
  const up = vCross(right, forward)

  const tris = buildSoftwareSceneTris(scene, t, extent)

  // Orthographic 512x512 Directional Shadow Map Pass
  const SM = 512
  shadowBuf.fill(Infinity)
  const shSpan = clamp(extent * 1.15, 16, 145)
  const lFwd: Vec3 = [-KEY_LIGHT[0], -KEY_LIGHT[1], -KEY_LIGHT[2]]
  const lRight = vNorm(vCross(lFwd, [0, 1, 0]))
  const lUp = vCross(lRight, lFwd)
  const toLight = (p: Vec3): Vec3 => [
    (vDot(p, lRight) / shSpan * 0.5 + 0.5) * SM,
    (vDot(p, lUp) / shSpan * 0.5 + 0.5) * SM,
    vDot(p, lFwd),
  ]
  for (const tri of tris) {
    if (tri.castShadow === false) continue
    const p0 = toLight(tri.a), p1 = toLight(tri.b), p2 = toLight(tri.c)
    const area = (p1[0] - p0[0]) * (p2[1] - p0[1]) - (p2[0] - p0[0]) * (p1[1] - p0[1])
    if (Math.abs(area) < 0.25) continue
    const invA = 1 / area
    const minX = Math.max(0, Math.floor(Math.min(p0[0], p1[0], p2[0])))
    const maxX = Math.min(SM - 1, Math.ceil(Math.max(p0[0], p1[0], p2[0])))
    const minY = Math.max(0, Math.floor(Math.min(p0[1], p1[1], p2[1])))
    const maxY = Math.min(SM - 1, Math.ceil(Math.max(p0[1], p1[1], p2[1])))
    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        const w0 = ((p1[0] - x) * (p2[1] - y) - (p2[0] - x) * (p1[1] - y)) * invA
        if (w0 < -1e-4) continue
        const w1 = ((p2[0] - x) * (p0[1] - y) - (p0[0] - x) * (p2[1] - y)) * invA
        if (w1 < -1e-4) continue
        const w2 = 1 - w0 - w1
        if (w2 < -1e-4) continue
        const d = w0 * p0[2] + w1 * p1[2] + w2 * p2[2]
        const idx = y * SM + x
        if (d < shadowBuf[idx]) shadowBuf[idx] = d
      }
    }
  }

  const toCam = (p: Vec3): Vec3 => {
    const dx = p[0] - camPos[0], dy = p[1] - camPos[1], dz = p[2] - camPos[2]
    return [dx * right[0] + dy * right[1] + dz * right[2], dx * up[0] + dy * up[1] + dz * up[2], dx * forward[0] + dy * forward[1] + dz * forward[2]]
  }

  const NEAR = 0.25
  const fogStart = Math.max(45, extent * 1.45)
  const fogSpan = Math.max(10, Math.max(160, extent * 4.5) - fogStart)

  const rasterizeTri = (
    p0: Vec3, p1: Vec3, p2: Vec3,
    w0p: Vec3, w1p: Vec3, w2p: Vec3,
    baseR: number, baseG: number, baseB: number,
    ndl: number, unlit: boolean,
  ) => {
    const sx0 = halfW + (p0[0] / p0[2]) * focal, sy0 = halfH - (p0[1] / p0[2]) * focal
    const sx1 = halfW + (p1[0] / p1[2]) * focal, sy1 = halfH - (p1[1] / p1[2]) * focal
    const sx2 = halfW + (p2[0] / p2[2]) * focal, sy2 = halfH - (p2[1] / p2[2]) * focal
    const area = (sx1 - sx0) * (sy2 - sy0) - (sx2 - sx0) * (sy1 - sy0)
    if (Math.abs(area) < 0.25) return
    const invArea = 1 / area
    const minX = Math.max(0, Math.floor(Math.min(sx0, sx1, sx2)))
    const maxX = Math.min(width - 1, Math.ceil(Math.max(sx0, sx1, sx2)))
    const minY = Math.max(0, Math.floor(Math.min(sy0, sy1, sy2)))
    const maxY = Math.min(height - 1, Math.ceil(Math.max(sy0, sy1, sy2)))
    if (minX > maxX || minY > maxY) return

    const iz0 = 1 / p0[2], iz1 = 1 / p1[2], iz2 = 1 / p2[2]
    for (let y = minY; y <= maxY; y++) {
      const py = y + 0.5
      for (let x = minX; x <= maxX; x++) {
        const px = x + 0.5
        const b0 = ((sx1 - px) * (sy2 - py) - (sx2 - px) * (sy1 - py)) * invArea
        if (b0 < -1e-4) continue
        const b1 = ((sx2 - px) * (sy0 - py) - (sx0 - px) * (sy2 - py)) * invArea
        if (b1 < -1e-4) continue
        const b2 = 1 - b0 - b1
        if (b2 < -1e-4) continue
        const invZ = b0 * iz0 + b1 * iz1 + b2 * iz2
        const depth = 1 / invZ
        const zIdx = y * width + x
        if (depth < zbuf[zIdx]) {
          zbuf[zIdx] = depth
          let cr = baseR, cg = baseG, cb = baseB
          if (!unlit && ndl > 0.02) {
            const wx = (b0 * w0p[0] * iz0 + b1 * w1p[0] * iz1 + b2 * w2p[0] * iz2) * depth
            const wy = (b0 * w0p[1] * iz0 + b1 * w1p[1] * iz1 + b2 * w2p[1] * iz2) * depth
            const wz = (b0 * w0p[2] * iz0 + b1 * w1p[2] * iz1 + b2 * w2p[2] * iz2) * depth
            const lp = toLight([wx, wy, wz])
            const sx = Math.round(lp[0]), sy = Math.round(lp[1])
            if (sx >= 1 && sx < SM - 1 && sy >= 1 && sy < SM - 1) {
              if (lp[2] - 0.55 > shadowBuf[sy * SM + sx]) {
                cr *= 0.68; cg *= 0.70; cb *= 0.74
              }
            }
          }
          const fog = clamp((depth - fogStart) / fogSpan, 0, 0.65)
          const pIdx = zIdx * 4
          rgba[pIdx] = clamp(Math.round(lerp(cr, skyHorizon[0], fog)), 0, 255)
          rgba[pIdx + 1] = clamp(Math.round(lerp(cg, skyHorizon[1], fog)), 0, 255)
          rgba[pIdx + 2] = clamp(Math.round(lerp(cb, skyHorizon[2], fog)), 0, 255)
          rgba[pIdx + 3] = 255
        }
      }
    }
  }

  for (const tri of tris) {
    let baseR = tri.r, baseG = tri.g, baseB = tri.bl
    let ndl = 0
    if (!tri.unlit) {
      const n = vNorm(vCross(vSub(tri.b, tri.a), vSub(tri.c, tri.a)))
      // Fixed signed Lambertian lighting (eliminates old Math.abs flat-box bug!)
      ndl = Math.max(0, vDot(n, KEY_LIGHT))
      const fill = Math.max(0, vDot(n, FILL_LIGHT))
      const hemi = n[1] * 0.5 + 0.5
      const amb = lerp(0.32, 0.52, hemi)
      const shade = clamp(amb + ndl * 0.54 + fill * 0.14, 0.28, 1.06)
      baseR = tri.r * shade
      baseG = tri.g * shade
      baseB = tri.bl * shade
    }
    const c0 = toCam(tri.a), c1 = toCam(tri.b), c2 = toCam(tri.c)
    if (c0[2] >= NEAR && c1[2] >= NEAR && c2[2] >= NEAR) {
      rasterizeTri(c0, c1, c2, tri.a, tri.b, tri.c, baseR, baseG, baseB, ndl, Boolean(tri.unlit))
    }
  }
}

async function generateClayContactSheet(videoAbsPath: string, durationSec: number, idTag: string): Promise<string | null> {
  const qaDir = path.join(STORAGE_ROOT, 'qa')
  await fsp.mkdir(qaDir, { recursive: true })
  const sheetName = `clay-sheet-${idTag}.jpg`
  const sheetAbs = path.join(qaDir, sheetName)
  const bin = ffmpegPath || 'ffmpeg'
  const fpsVal = Math.max(0.25, 6 / Math.max(1, durationSec)).toFixed(4)
  try {
    await new Promise<void>((resolve, reject) => {
      const proc = spawn(bin, [
        '-y', '-i', videoAbsPath,
        '-vf', `fps=${fpsVal},scale=420:-1,tile=3x2`,
        '-frames:v', '1',
        '-q:v', '3',
        sheetAbs,
      ], { stdio: 'ignore' })
      proc.on('error', reject)
      proc.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`contact sheet exit ${code}`))))
    })
    return fs.existsSync(sheetAbs) ? `static/qa/${sheetName}` : null
  } catch {
    return null
  }
}

export async function renderClaySceneToMp4(
  scene: ClayScene,
  opts: {
    fps?: number
    preserveManualCamera?: boolean
    preserveManualPositions?: boolean
    skipSolver?: boolean
    eeveeSamples?: number
  } = {},
): Promise<{
  relUrl: string
  absPath: string
  posterUrl: string | null
  contactSheetUrl: string | null
  editableProjectUrl: string | null
  blendUrl: string | null
  blenderVersion: string | null
  rendererTier: 'blender_eevee' | 'webgl2' | 'software'
  solvedScene: ClayScene
}> {
  const solvedScene = opts.skipSolver
    ? scene
    : sanitizeAndSolveClayScene(scene, {
        preserveManualCamera: opts.preserveManualCamera,
        preserveManualPositions: opts.preserveManualPositions,
      })

  const durationSec = clamp(Number(solvedScene.durationSec) || 8, 3, 30)
  const fps = clamp(Number(opts.fps) || 24, 12, 30)
  const totalFrames = Math.max(24, Math.round(durationSec * fps))
  const { width, height } = resolveCanvasDimensions(solvedScene.aspectRatio)

  const idTag = uuid()
  const projectSlug = `clay-${idTag.slice(0, 12)}`
  const outDir = path.join(STORAGE_ROOT, 'videos')
  await fsp.mkdir(outDir, { recursive: true })
  const filename = `clay-${idTag}.mp4`
  const absPath = path.join(outDir, filename)
  const relUrl = `static/videos/${filename}`

  const explicitTestTier = String(process.env.CLAY_RENDER_TIER || '').trim().toLowerCase()
  let rendererTier: 'blender_eevee' | 'webgl2' | 'software' = 'blender_eevee'
  let blendUrl: string | null = null
  let blenderVersion: string | null = null
  let contactSheetUrl: string | null = null

  if (explicitTestTier === 'software' || explicitTestTier === 'webgl2') {
    const glOk = explicitTestTier === 'webgl2'
      ? await renderClaySceneViaWebGL2(solvedScene, width, height, fps, durationSec, totalFrames, absPath)
      : false
    if (glOk) {
      rendererTier = 'webgl2'
    } else {
      rendererTier = 'software'
      const swDims = resolveCanvasDimensions(solvedScene.aspectRatio, 0.75)
      const swFps = Math.min(fps, 18)
      const swFrames = Math.max(18, Math.round(durationSec * swFps))
      const extent = estimateSceneExtent(solvedScene)
      const bin = ffmpegPath || 'ffmpeg'
      const proc = spawn(bin, [
        '-y', '-f', 'rawvideo', '-pix_fmt', 'rgba',
        '-s', `${swDims.width}x${swDims.height}`, '-r', String(swFps), '-i', 'pipe:0',
        '-c:v', 'libx264', '-preset', 'fast', '-crf', '20',
        '-pix_fmt', 'yuv420p', '-movflags', '+faststart', absPath,
      ], { stdio: ['pipe', 'ignore', 'pipe'] })

      let stderrBuf = ''
      proc.stderr?.on('data', (chunk) => {
        stderrBuf += String(chunk)
        if (stderrBuf.length > 3000) stderrBuf = stderrBuf.slice(-3000)
      })
      const exitPromise = new Promise<void>((resolve, reject) => {
        proc.on('error', reject)
        proc.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`FFmpeg 白模渲染失败 (exit ${code}): ${stderrBuf.slice(-260)}`))))
      })

      const rgba = new Uint8Array(swDims.width * swDims.height * 4)
      const zbuf = new Float32Array(swDims.width * swDims.height)
      const shadowBuf = new Float32Array(512 * 512)
      for (let i = 0; i < swFrames; i++) {
        const t = (i / Math.max(1, swFrames - 1)) * durationSec
        renderSoftwareFrameRgba(solvedScene, t, swDims.width, swDims.height, rgba, zbuf, shadowBuf, extent)
        const ok = proc.stdin.write(Buffer.from(rgba.buffer, rgba.byteOffset, rgba.byteLength))
        if (!ok) await new Promise<void>((resolve) => proc.stdin.once('drain', resolve))
      }
      proc.stdin.end()
      await exitPromise
    }
    contactSheetUrl = await generateClayContactSheet(absPath, durationSec, idTag.slice(0, 12))
  } else {
    // 生产默认强制直连本机 Blender 5.x EEVEE（未安装 Blender 直接报错，绝不静默降级为简陋 WebGL）
    const blenderRes = await renderClaySceneViaBlenderEevee(solvedScene, {
      fps,
      outMp4AbsPath: absPath,
      projectSlug,
      eeveeSamples: opts.eeveeSamples,
    })
    rendererTier = 'blender_eevee'
    blendUrl = blenderRes.blendRelUrl
    blenderVersion = blenderRes.blenderVersion
    contactSheetUrl = blenderRes.contactSheetRelUrl || await generateClayContactSheet(absPath, durationSec, idTag.slice(0, 12))
  }

  // Export offline-editable 3D HTML viewer + poster alongside .blend
  let editableProjectUrl: string | null = null
  try {
    const projectDir = path.join(STORAGE_ROOT, 'clay-projects', projectSlug)
    await writeEditableClayProject(projectDir, solvedScene, width, height)
    editableProjectUrl = `static/clay-projects/${projectSlug}/index.html`
  } catch {
    editableProjectUrl = null
  }

  let posterUrl: string | null = null
  try {
    posterUrl = await extractVideoPoster(relUrl)
  } catch {
    posterUrl = null
  }

  solvedScene.meta = {
    renderer: rendererTier,
    blenderVersion,
    blendUrl,
    editableProjectUrl,
    contactSheetUrl,
  }

  return { relUrl, absPath, posterUrl, contactSheetUrl, editableProjectUrl, blendUrl, blenderVersion, rendererTier, solvedScene }
}

// ─── 稳定 LLM 调用封装 ──────────────────────────────────────────────────

async function callFastTextLlm(
  cfg: AIConfig,
  systemPrompt: string,
  userPrompt: string,
  opts: { temperature?: number; maxTokens?: number; timeoutMs?: number } = {},
): Promise<string> {
  const baseURL = getTextProviderBaseUrl(cfg).replace(/\/+$/, '')
  const modelName = (cfg.model || '').split(',')[0]?.trim() || 'gpt-4o-mini'
  const maxTokens = opts.maxTokens ?? 4096
  const timeoutMs = opts.timeoutMs ?? 90_000

  const baseBody: Record<string, any> = {
    model: modelName,
    temperature: opts.temperature ?? 0.35,
    max_tokens: maxTokens,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
  }

  const candidates: Array<Record<string, any>> = []
  if (/deepseek|qwen|doubao|seed|glm/i.test(modelName)) {
    candidates.push({ ...baseBody, response_format: { type: 'json_object' }, enable_thinking: false, thinking: { type: 'disabled' } })
    candidates.push({ ...baseBody, enable_thinking: false, thinking: { type: 'disabled' } })
  } else {
    candidates.push({ ...baseBody, response_format: { type: 'json_object' } })
  }
  candidates.push(baseBody)

  let lastErr = ''
  for (const body of candidates) {
    try {
      const resp = await fetch(`${baseURL}/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${cfg.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (!resp.ok) {
        lastErr = `HTTP ${resp.status}: ${(await resp.text()).slice(0, 240)}`
        if (resp.status === 400 && candidates.length > 1) continue
        throw new Error(lastErr)
      }
      const data = await resp.json() as any
      const rawContent = String(data?.choices?.[0]?.message?.content || '').trim()
      const cleaned = rawContent.replace(/<think>[\s\S]*?<\/think>/gi, '').trim()
      if (cleaned) return cleaned
    } catch (err: any) {
      lastErr = String(err?.message || err)
    }
  }
  throw new Error(lastErr || 'LLM returned empty response')
}

/** 可选 1 轮多模态视觉自检（遵循 SKILL.md 第四步：基于真实抽帧核对构图、遮挡与事件连贯性） */
async function reviewClayContactSheetWithVision(
  contactSheetRelUrl: string | null,
  scene: ClayScene,
  briefText: string,
): Promise<{ ok: boolean; note: string; fixInstruction?: string } | null> {
  if (!contactSheetRelUrl) return null
  const absPath = path.join(STORAGE_ROOT, contactSheetRelUrl.replace(/^\/?static\//, ''))
  if (!fs.existsSync(absPath)) return null
  try {
    const candidates = await resolveVisionModelCandidates()
    if (!candidates.length) return null
    const jpegBuf = await sharp(absPath).resize({ width: 1400, withoutEnlargement: true }).jpeg({ quality: 82 }).toBuffer()
    const b64 = jpegBuf.toString('base64')
    const prompt = [
      '你是影视白模预演（Clay Render）审片总监，请查看这张 3×2 六帧抽帧网格（从左到右、从上到下覆盖全片 0%→100%）。',
      `目标创意/分镜：${briefText.slice(0, 400)}`,
      `设计主体：${scene.characters.map(c => `${c.name}(${describeClayColorZh(c.color)}${describeClayArchetypeZh(c.archetype)})`).join('、')}`,
      '仅检查严重观看缺陷：1) 主体头部或全身被严重裁切出画；2) 前景障碍物完全挡住核心动作；3) 两主体严重穿模重叠无法分辨轮廓。',
      '请只返回严格 JSON：{"ok": true/false, "note": "一句中文复查结论", "fix_instruction": "若 ok=false 给出具体可执行的机位或间距修正指令，否则空字符串"}',
    ].join('\n')

    for (const cand of candidates.slice(0, 2)) {
      const cfg = cand.config
      const model = cand.model
      if (!cfg.apiKey) continue
      const baseUrl = getTextProviderBaseUrl(cfg).replace(/\/+$/, '')
      const provider = String(cfg.provider || '').toLowerCase()
      try {
        let rawText = ''
        if (provider === 'gemini') {
          const resp = await fetch(`${baseUrl}/models/${model}:generateContent`, {
            method: 'POST',
            headers: { 'x-goog-api-key': cfg.apiKey, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              contents: [{ parts: [{ text: prompt }, { inlineData: { mimeType: 'image/jpeg', data: b64 } }] }],
            }),
            signal: AbortSignal.timeout(45_000),
          })
          if (!resp.ok) continue
          const data = await resp.json() as any
          rawText = String(data?.candidates?.[0]?.content?.parts?.[0]?.text || '')
        } else {
          const resp = await fetch(`${baseUrl}/chat/completions`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${cfg.apiKey}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              model,
              temperature: 0.1,
              max_tokens: 400,
              messages: [{
                role: 'user',
                content: [
                  { type: 'text', text: prompt },
                  { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${b64}` } },
                ],
              }],
            }),
            signal: AbortSignal.timeout(45_000),
          })
          if (!resp.ok) continue
          const data = await resp.json() as any
          rawText = String(data?.choices?.[0]?.message?.content || '')
        }
        const m = rawText.match(/\{[\s\S]*\}/)
        if (m) {
          const parsed = JSON.parse(m[0])
          return {
            ok: parsed.ok !== false,
            note: String(parsed.note || '已完成六帧白模视觉复查。').trim(),
            fixInstruction: String(parsed.fix_instruction || '').trim() || undefined,
          }
        }
      } catch { /* try next vision candidate */ }
    }
  } catch { /* graceful skip */ }
  return null
}

// ─── 场景归一化、智能形态推断与兜底构建 ────────────────────────────────

function inferArchetypeFromText(name: string, desc: string): ClayArchetype {
  const n = String(name || '').toLowerCase()
  if (/巨兽|怪兽|鳄|爬行|利维坦|四足|leviathan|kaiju|monster|dragon|creature|beast|reptile|crocodil/.test(n)) return 'quadruped'
  if (/机甲|巨械|泰坦|aegis|mech|jaeger|titan|robot|gundam|装甲巨人/.test(n)) return 'mech'
  if (/公交|汽车|卡车|战机|舰|直升机|飞船|bus|car|truck|fighter|aircraft|tank|ship|vehicle/.test(n)) return 'vehicle'
  const d = String(desc || '').toLowerCase()
  if (/四足|爬行动物|鳄鱼|鳄类|巨兽|怪兽|背鳍|尾鳍|利维坦|quadruped|leviathan|kaiju|crocodil|reptile/.test(d)) return 'quadruped'
  if (/机甲|巨械|驾驶舱|装甲巨人|液压|mech|jaeger|exoskeleton/.test(d)) return 'mech'
  if (/公交|卡车|战机|舰船|直升机|bus|truck|fighter|aircraft|vehicle/.test(d)) return 'vehicle'
  return 'human'
}

function normalizeBeats(rawBeats: any, durationSec: number, fallbackSummary: string): ClayBeatSpec[] {
  if (Array.isArray(rawBeats) && rawBeats.length > 0) {
    const out = rawBeats
      .filter((b: any) => b && typeof b === 'object' && (b.action || b.camera))
      .slice(0, 8)
      .map((b: any) => ({
        startSec: clamp(Number(b.startSec) || 0, 0, durationSec),
        endSec: clamp(Number(b.endSec) || durationSec, 0.5, durationSec),
        action: String(b.action || '').trim(),
        camera: String(b.camera || '').trim(),
      }))
    if (out.length) return out
  }
  return [{
    startSec: 0,
    endSec: durationSec,
    action: fallbackSummary || '主体按分镜设定完成走位与核心交互动作。',
    camera: '平滑跟拍推进并稳住收尾构图。',
  }]
}

function normalizeClayScene(
  raw: any,
  fallbackDuration: number,
  fallbackAspect: string,
  actorHints: Array<{ name: string; color: string; archetype: ClayArchetype }>,
): ClayScene {
  const durationSec = clamp(Number(raw?.durationSec) || fallbackDuration || 8, 3, 30)
  const aspectRatio = String(raw?.aspectRatio || fallbackAspect || '9:16')
  const skyColor = typeof raw?.skyColor === 'string' && raw.skyColor.startsWith('#') ? raw.skyColor : '#D3E0EE'
  const groundColor = typeof raw?.groundColor === 'string' && raw.groundColor.startsWith('#') ? raw.groundColor : '#BDC6D0'

  const hintByName = new Map(actorHints.map(c => [c.name.toLowerCase(), c]))
  const validArmPoses = new Set<ClayArmPose>(['neutral', 'charge', 'brace', 'grapple', 'throw', 'punch'])

  const characters: ClayCharacterSpec[] = Array.isArray(raw?.characters)
    ? raw.characters
      .filter((c: any) => c && typeof c === 'object' && Array.isArray(c.keyframes) && c.keyframes.length > 0)
      .slice(0, 10)
      .map((c: any, idx: number) => {
        const name = String(c.name || `主体${idx + 1}`).trim()
        const hint = hintByName.get(name.toLowerCase())
        const rawArch = String(c.archetype || '').toLowerCase()
        const archetype: ClayArchetype = (rawArch === 'mech' || rawArch === 'quadruped' || rawArch === 'vehicle' || rawArch === 'human')
          ? rawArch as ClayArchetype
          : (hint?.archetype || inferArchetypeFromText(name, ''))
        const color = (typeof c.color === 'string' && /^#[0-9a-f]{6}$/i.test(c.color.trim()) ? c.color.trim() : '')
          || hint?.color
          || CLAY_CHARACTER_PALETTE[idx % CLAY_CHARACTER_PALETTE.length]
        const defaultH = archetype === 'mech' ? 18 : archetype === 'quadruped' ? 9 : archetype === 'vehicle' ? 3.2 : 1.72
        return {
          id: String(c.id || `actor_${idx + 1}`),
          name,
          color,
          archetype,
          height: Number.isFinite(Number(c.height)) ? clamp(Number(c.height), 0.4, 160) : defaultH,
          radius: Number.isFinite(Number(c.radius)) ? clamp(Number(c.radius), 0.12, 20) : undefined,
          length: Number.isFinite(Number(c.length)) ? clamp(Number(c.length), 0.6, 200) : undefined,
          width: Number.isFinite(Number(c.width)) ? clamp(Number(c.width), 0.4, 80) : undefined,
          keyframes: c.keyframes.map((k: any) => ({
            t: clamp(Number(k.t) || 0, 0, durationSec),
            x: Number(k.x) || 0,
            y: Number(k.y) || 0,
            z: Number(k.z) || 0,
            yaw: Number(k.yaw) || 0,
            pitch: Number(k.pitch) || 0,
            roll: Number(k.roll) || 0,
            scale: Number.isFinite(Number(k.scale)) ? Number(k.scale) : 1,
            tailYaw: Number(k.tailYaw) || 0,
            jawOpen: Number(k.jawOpen) || 0,
            armPose: validArmPoses.has(k.armPose) ? k.armPose : 'neutral',
            ...(typeof k.crouch === 'number' ? { crouch: k.crouch } : {}),
            ...(typeof k.stanceWide === 'number' ? { stanceWide: k.stanceWide } : {}),
            ...(typeof k.torsoPitch === 'number' ? { torsoPitch: k.torsoPitch } : {}),
            ...(typeof k.torsoYaw === 'number' ? { torsoYaw: k.torsoYaw } : {}),
            ...(Array.isArray(k.lArm) && k.lArm.length === 3 ? { lArm: k.lArm.map(Number) as [number, number, number] } : {}),
            ...(Array.isArray(k.rArm) && k.rArm.length === 3 ? { rArm: k.rArm.map(Number) as [number, number, number] } : {}),
            ...(typeof k.airborne === 'boolean' ? { airborne: k.airborne } : {}),
            ...(typeof k.walkPhase === 'number' ? { walkPhase: k.walkPhase } : {}),
          })),
        }
      })
    : []

  const objects: ClayObjectSpec[] = Array.isArray(raw?.objects)
    ? raw.objects
      .filter((o: any) => o && typeof o === 'object' && Array.isArray(o.keyframes) && o.keyframes.length > 0)
      .slice(0, 32)
      .map((o: any, idx: number) => ({
        id: String(o.id || `obj_${idx + 1}`),
        name: String(o.name || `物体${idx + 1}`),
        shape: (o.shape === 'cylinder' || o.shape === 'sphere' || o.shape === 'ring') ? o.shape : 'box',
        color: typeof o.color === 'string' && o.color.startsWith('#') ? o.color : '#8E9AA8',
        size: Array.isArray(o.size) && o.size.length === 3
          ? [Number(o.size[0]) || 1, Number(o.size[1]) || 1, Number(o.size[2]) || 1] as [number, number, number]
          : [1, 1, 1] as [number, number, number],
        attachTo: typeof o.attachTo === 'string' && o.attachTo.trim() ? o.attachTo.trim() : null,
        attachOffset: Array.isArray(o.attachOffset) && o.attachOffset.length === 3
          ? [Number(o.attachOffset[0]) || 0, Number(o.attachOffset[1]) || 1, Number(o.attachOffset[2]) || 0.35] as [number, number, number]
          : undefined,
        keyframes: o.keyframes.map((k: any) => ({
          t: clamp(Number(k.t) || 0, 0, durationSec),
          x: Number(k.x) || 0,
          y: Number(k.y) || 0,
          z: Number(k.z) || 0,
          yaw: Number(k.yaw) || 0,
          pitch: Number(k.pitch) || 0,
          roll: Number(k.roll) || 0,
          scale: Number.isFinite(Number(k.scale)) ? Number(k.scale) : 1,
        })),
      }))
    : []

  const cameras: ClayCameraCut[] = Array.isArray(raw?.cameras) && raw.cameras.length > 0
    ? raw.cameras.slice(0, 12).map((c: any, idx: number) => ({
      ...(c.id ? { id: String(c.id) } : { id: `Shot_${String(idx + 1).padStart(2, '0')}` }),
      ...(c.label ? { label: String(c.label) } : {}),
      startSec: clamp(Number(c.startSec) || 0, 0, durationSec),
      endSec: clamp(Number(c.endSec) || durationSec, 0.2, durationSec),
      fromPos: Array.isArray(c.fromPos) && c.fromPos.length === 3 ? c.fromPos.map(Number) as Vec3 : [0, 2.4, 6.2],
      toPos: Array.isArray(c.toPos) && c.toPos.length === 3 ? c.toPos.map(Number) as Vec3 : [0, 2.1, 4.8],
      fromLookAt: Array.isArray(c.fromLookAt) && c.fromLookAt.length === 3 ? c.fromLookAt.map(Number) as Vec3 : [0, 1.15, 0],
      toLookAt: Array.isArray(c.toLookAt) && c.toLookAt.length === 3 ? c.toLookAt.map(Number) as Vec3 : [0, 1.15, 0],
      fov: Number.isFinite(Number(c.fov)) ? Number(c.fov) : 48,
    }))
    : [{
      id: 'Shot_01',
      startSec: 0,
      endSec: durationSec,
      fromPos: [0, 2.4, 6.2],
      toPos: [0.3, 2.0, 4.5],
      fromLookAt: [0, 1.15, 0],
      toLookAt: [0, 1.15, 0],
      fov: 48,
    }]

  const summary = String(raw?.summary || '采用多形态彩色白模呈现主体体量、走位动线与镜头运动。')
  return {
    version: 1,
    title: String(raw?.title || '白模预演'),
    summary,
    durationSec,
    aspectRatio,
    skyColor,
    groundColor,
    beats: normalizeBeats(raw?.beats, durationSec, summary),
    characters,
    objects,
    cameras,
  }
}

function buildFallbackClayScene(
  title: string,
  desc: string,
  durationSec: number,
  aspectRatio: string,
  actorHints: Array<{ name: string; color: string; archetype: ClayArchetype }>,
): ClayScene {
  const hasMech = actorHints.some(a => a.archetype === 'mech') || /机甲|泰坦|mech|jaeger/i.test(desc)
  const hasQuad = actorHints.some(a => a.archetype === 'quadruped') || /怪兽|巨兽|利维坦|kaiju|leviathan|monster/i.test(desc)

  if (hasMech || hasQuad) {
    const mech = actorHints.find(a => a.archetype === 'mech') || { name: '蓝色机甲', color: '#2F74E0', archetype: 'mech' as const }
    const beast = actorHints.find(a => a.archetype === 'quadruped') || { name: '红色怪兽', color: '#D9483B', archetype: 'quadruped' as const }
    const t1 = Math.round(durationSec * 0.33 * 10) / 10
    const t2 = Math.round(durationSec * 0.68 * 10) / 10
    const tImpact = Math.round(durationSec * 0.72 * 10) / 10
    const tHold = Math.round(durationSec * 0.86 * 10) / 10

    return {
      version: 1,
      title: title || '机甲大战怪兽 · 白模预演',
      summary: `采用蓝色双足机甲（${mech.name}）与红色四足巨兽（${beast.name}），在高层建筑与街面车辆尺度参照下完成三镜头连贯预演：双向冲锋→甩尾格挡与过肩抛摔→撞楼坍塌与终局压制定格。`,
      durationSec,
      aspectRatio,
      skyColor: '#D3E0EE',
      groundColor: '#BDC6D0',
      beats: [
        { startSec: 0, endSec: t1, action: `${mech.name}自左侧迈步冲锋，${beast.name}自右侧张口咆哮逼近`, camera: '镜头1：街道低机位跟拍建立尺度与双向冲锋' },
        { startSec: t1, endSec: t2, action: `${beast.name}转身长尾横扫，${mech.name}双臂格挡滑退后前踏擒抱并将其掀翻抛出`, camera: '镜头2：中景侧前方动态跟拍交锋与抛摔' },
        { startSec: t2, endSec: durationSec, action: `${beast.name}撞击东侧配楼侧翻倒地、楼顶体块倾倒坍塌并炸开白色冲击波环，${mech.name}上前压制定格`, camera: '镜头3：左后方斜广角揭示坍塌与终局构图' },
      ],
      characters: [
        {
          id: 'actor_mech', name: mech.name, color: mech.color, archetype: 'mech', height: 36,
          keyframes: [
            { t: 0, x: -42, y: 0, z: 0, yaw: 1.57, armPose: 'charge' },
            { t: t1, x: -18, y: 0, z: 0, yaw: 1.57, armPose: 'brace' },
            { t: Math.round((t1 + 0.9) * 10) / 10, x: -24, y: 0, z: 0.4, yaw: 1.55, armPose: 'brace' },
            { t: Math.round(((t1 + t2) * 0.55) * 10) / 10, x: -14, y: 0, z: 0, yaw: 1.57, armPose: 'grapple' },
            { t: t2, x: -10, y: 0, z: -1.2, yaw: 1.42, armPose: 'throw' },
            { t: tHold, x: -1, y: 0, z: -2.0, yaw: 1.72, armPose: 'punch' },
            { t: durationSec, x: -1, y: 0, z: -2.0, yaw: 1.72, armPose: 'punch' },
          ],
        },
        {
          id: 'actor_beast', name: beast.name, color: beast.color, archetype: 'quadruped', height: 24, length: 58, width: 12.5,
          keyframes: [
            { t: 0, x: 48, y: 0, z: -1, yaw: -1.57, tailYaw: 0.3, jawOpen: 0.25 },
            { t: t1, x: 20, y: 0, z: 0, yaw: -1.85, tailYaw: 0.75, jawOpen: 0.85 },
            { t: Math.round((t1 + 0.65) * 10) / 10, x: 19, y: 0, z: -1.2, yaw: 1.32, tailYaw: -0.7, jawOpen: 0.55 },
            { t: Math.round(((t1 + t2) * 0.55) * 10) / 10, x: 15, y: 0, z: 0, yaw: -1.57, tailYaw: -0.3, jawOpen: 0.95 },
            { t: t2, x: 25, y: 10.5, z: -6.5, yaw: -0.45, roll: 0.85, tailYaw: -0.6, jawOpen: 0.8, airborne: true },
            { t: tImpact, x: 35, y: 6.2, z: -10, yaw: 0.25, roll: 1.22, tailYaw: 0.4, jawOpen: 0.8, airborne: true },
            { t: tHold, x: 30, y: 0, z: -6.5, yaw: 0.78, roll: 1.42, tailYaw: 0.1, jawOpen: 0.25, airborne: false },
            { t: durationSec, x: 30, y: 0, z: -6.5, yaw: 0.78, roll: 1.42, tailYaw: 0.05, jawOpen: 0.2, airborne: false },
          ],
        },
      ],
      objects: [
        { id: 'building_w1', name: '西侧高楼', shape: 'box', color: '#8E9AA8', size: [18, 56, 16], keyframes: [{ t: 0, x: -52, y: 0, z: -30 }] },
        { id: 'building_c1', name: '中景主楼', shape: 'box', color: '#9AA6B4', size: [20, 64, 16], keyframes: [{ t: 0, x: -16, y: 0, z: -34 }] },
        { id: 'building_c2', name: '中景配楼', shape: 'box', color: '#8E9AA8', size: [18, 48, 16], keyframes: [{ t: 0, x: 14, y: 0, z: -33 }] },
        { id: 'building_east_base', name: '东侧受损楼基座', shape: 'box', color: '#8794A3', size: [16, 18, 14], keyframes: [{ t: 0, x: 44, y: 0, z: -18 }] },
        {
          id: 'building_top_collapse', name: '东侧坍塌楼顶', shape: 'box', color: '#8794A3', size: [15, 22, 13],
          keyframes: [
            { t: 0, x: 44, y: 18, z: -18, pitch: 0, roll: 0, yaw: 0 },
            { t: tImpact, x: 44, y: 18, z: -18, pitch: 0, roll: 0, yaw: 0 },
            { t: Math.min(durationSec, tImpact + 1.3), x: 50, y: 0, z: -7, pitch: 1.48, roll: -0.16, yaw: 0.16 },
            { t: durationSec, x: 50, y: 0, z: -7, pitch: 1.48, roll: -0.16, yaw: 0.16 },
          ],
        },
        { id: 'building_e2', name: '东侧高楼', shape: 'box', color: '#8E9AA8', size: [18, 58, 16], keyframes: [{ t: 0, x: 68, y: 0, z: -30 }] },
        { id: 'scale_bus', name: '街面公交参照', shape: 'box', color: '#9CA6B2', size: [11, 3.2, 2.8], keyframes: [{ t: 0, x: -20, y: 0, z: 19, yaw: 0.1 }] },
        { id: 'scale_car', name: '街面轿车参照', shape: 'box', color: '#A5AEB9', size: [4.6, 1.6, 2.0], keyframes: [{ t: 0, x: 14, y: 0, z: 20, yaw: 0.25 }] },
        {
          id: 'shockwave_slam', name: '撞击冲击波环', shape: 'ring', color: '#F4F8FC', size: [54, 1.1, 54],
          keyframes: [
            { t: 0, x: 32, y: 0.35, z: -7, scale: 0.001 },
            { t: Math.max(0.2, tImpact - 0.1), x: 32, y: 0.35, z: -7, scale: 0.001 },
            { t: tImpact + 0.15, x: 32, y: 0.35, z: -7, scale: 0.25 },
            { t: Math.min(durationSec, tImpact + 1.1), x: 32, y: 0.35, z: -7, scale: 1.05 },
            { t: Math.min(durationSec, tImpact + 1.5), x: 32, y: 0.35, z: -7, scale: 0.001 },
          ],
        },
      ],
      cameras: [
        { id: 'Shot_01_Approach', label: '镜头1 · 建立尺度与冲锋', startSec: 0, endSec: t1, fromPos: [-4, 10, 82], toPos: [-2, 12, 72], fromLookAt: [2, 19, -2], toLookAt: [0, 19, -1], fov: 50 },
        { id: 'Shot_02_Clash', label: '镜头2 · 甩尾格挡与抛摔', startSec: t1, endSec: t2, fromPos: [-6, 19, 72], toPos: [8, 21, 70], fromLookAt: [-1, 19, -1], toLookAt: [9, 19, -4], fov: 50 },
        { id: 'Shot_03_Finisher', label: '镜头3 · 坍塌与终局压制', startSec: t2, endSec: durationSec, fromPos: [-26, 23, 66], toPos: [-19, 20, 58], fromLookAt: [16, 18, -7], toLookAt: [14, 17, -6], fov: 52 },
      ],
    }
  }

  const chars: ClayCharacterSpec[] = (actorHints.length ? actorHints : [{ name: '主角', color: CLAY_CHARACTER_PALETTE[0], archetype: 'human' as const }]).map((c, idx) => {
    const startX = (idx - (Math.max(1, actorHints.length) - 1) / 2) * 1.6
    const endX = startX * 0.6
    return {
      id: `actor_${idx + 1}`,
      name: c.name,
      color: c.color,
      archetype: c.archetype,
      height: 1.72,
      radius: 0.24,
      keyframes: [
        { t: 0, x: startX, y: 0, z: idx % 2 === 0 ? 0.6 : -0.4, yaw: startX < 0 ? 0.7 : -0.7 },
        { t: durationSec * 0.5, x: lerp(startX, endX, 0.6), y: 0, z: 0.1, yaw: startX < 0 ? 1.1 : -1.1 },
        { t: durationSec, x: endX, y: 0, z: -0.2, yaw: startX < 0 ? 1.3 : -1.3 },
      ],
    }
  })

  return {
    version: 1,
    title: title || '白模预演',
    summary: `按设定站位与动线生成的标准白模预演（${chars.map(c => c.name).join('、')}）。`,
    durationSec,
    aspectRatio,
    skyColor: '#D3E0EE',
    groundColor: '#BDC6D0',
    beats: [{ startSec: 0, endSec: durationSec, action: `${chars.map(c => c.name).join('、')}完成基础走位与对视`, camera: '平视缓慢推进' }],
    characters: chars,
    objects: [
      { id: 'bg_wall', name: '背景墙', shape: 'box', color: '#9BA6B4', size: [9, 3.2, 0.3], keyframes: [{ t: 0, x: 0, y: 0, z: -3.2, yaw: 0 }] },
    ],
    cameras: [{ id: 'Shot_01', startSec: 0, endSec: durationSec, fromPos: [0.4, 2.3, 6.2], toPos: [-0.2, 1.9, 4.6], fromLookAt: [0, 1.15, 0], toLookAt: [0, 1.15, -0.1], fov: 46 }],
  }
}

async function planClaySceneWithLLM(params: {
  title: string
  briefText: string
  durationSec: number
  aspectRatio: string
  actorHints: Array<{ name: string; color: string; archetype: ClayArchetype; desc: string }>
  propHints?: Array<{ name: string; color: string; desc: string }>
  sharedEnvironmentObjects?: ClayObjectSpec[]
  sceneLocation?: string
  scenePrompt?: string
  shotMeta?: string
  videoPrompt?: string
  existingSceneJson?: string | null
  instruction?: string | null
  beatsOverride?: ClayBeatSpec[] | null
}): Promise<{ scene: ClayScene; usedLlm: boolean }> {
  const cfg = await getActiveConfig('text')
  if (!cfg?.apiKey) {
    const fallback = buildFallbackClayScene(params.title, params.briefText, params.durationSec, params.aspectRatio, params.actorHints)
    if (params.sharedEnvironmentObjects?.length) {
      const existingIds = new Set(fallback.objects.map(o => o.id))
      for (const obj of params.sharedEnvironmentObjects) {
        if (!existingIds.has(obj.id)) fallback.objects.push(obj)
      }
    }
    return {
      scene: fallback,
      usedLlm: false,
    }
  }

  const skillText = loadClayRenderSkillText()
  const systemPrompt = [
    '你是资深三维影视动作预演（Previs / Clay Render）导演，严格遵循《HappyWan Clay Render · 白模预演》官方 Skill 规范。',
    skillText ? `\n--- happywan-clay-render SKILL 摘要 ---\n${skillText.slice(0, 2400)}\n--- END SKILL ---\n` : '',
    '【WebGL2 专业白模引擎规范（必须遵守）】：',
    '- 坐标系：右手系 Y 轴向上（地面 y=0），X 轴右为正，Z 轴朝向默认南侧相机为正。',
    '- 调色板：天光 `skyColor` 必须用浅冷灰蓝（如 `#D3E0EE`）、地面 `groundColor` 用浅中性灰（如 `#BDC6D0`），即便夜景也绝不用暗黑底色，以保证软阴影与主体轮廓高对比清晰可见！',
    '- 主体 `characters` 的 `archetype` 与真实物理间距：',
    '  * `"human"`：人类（球头柱身，height≈1.72，无四肢细节，头身同色）；',
    '  * `"mech"`：双足机甲（4×4 层级骨骼+自动踏步+平滑手臂关节，`armPose` 支持 `"neutral"|"charge"|"brace"|"grapple"|"punch"|"throw"`）；',
    '  * `"quadruped"`：四足巨兽/鳄类利维坦（4×4 全继承骨骼+背鳍+张口 `jawOpen`+4段甩尾 `tailYaw`+侧翻 `roll` 自动贴地）；注意：长吻向前伸出约 `0.45 * length`，与其他主体中心距至少保持 `0.45 * length + 0.3 * 对方高度`，严禁吻部插进对方躯干穿模！',
    '  * `"vehicle"`：车辆/公交/战机。',
    '- 尺度参照与固定空间地标 `objects`：巨物场景在背景（`z <= -22`）布置 4~6 栋高大残楼（size 如 `[16, 48, 16]`）+ 前景街面车辆（长 4.6~11m）；固定室内外文戏场景必须在北/西/东三面布置差异化中性灰建筑地标（如北墙格栅窗与书柜、西墙可侧移滑门、东墙屏风/暖灯、中央会议桌与座椅），南侧（`+Z`）留空以保证所有正反打机位畅通；关键叙事道具放入 `objects` 并用连续 `keyframes` 表现呈递、推桌、拾取归属变化。撞击可用 `shape: "ring"` 白色冲击波环（`y: 0.35`, `scale` 从 `0.001` 扩到 `1.1` 再归零）。',
    '- 多镜头切镜与 180° 轴线：时长 `8~14s` 规划 `2~4` 个连贯切镜；时长 `15~30s`（HappyWan 长镜多切段落）必须严格对照描述中的 `[0s-...]` 子镜头时间点规划 `4~8` 个首尾无缝闭合的多机位切镜（全景建立 / 过肩正反打 / 横摇走位跟拍 / 门框纵深尾钩），全程严守 180° 轴线不跳轴。特别注意 `9:16` 竖屏水平视场极窄，机位距离必须足够远以让所有主体头脚完整入画！',
    '- 只输出严格合法 JSON 对象（不要 markdown 代码块与多余解释）：',
    `{
  "title": "简短中文标题",
  "summary": "简短中文预演说明（主体配色、尺度参照、关键动作与切镜意图）",
  "durationSec": ${params.durationSec},
  "aspectRatio": "${params.aspectRatio}",
  "skyColor": "#D3E0EE",
  "groundColor": "#BDC6D0",
  "beats": [{ "startSec": 0, "endSec": 4, "action": "本拍动作", "camera": "本拍机位" }],
  "characters": [{ "id": "actor_1", "name": "主体名", "color": "#2F74E0", "archetype": "mech", "height": 36, "keyframes": [{ "t": 0, "x": -34, "y": 0, "z": 0, "yaw": 1.57, "armPose": "charge" }] }],
  "objects": [{ "id": "bldg_1", "name": "左侧高楼", "shape": "box", "color": "#8E9AA8", "size": [18, 56, 16], "keyframes": [{ "t": 0, "x": -48, "y": 0, "z": -30 }] }],
  "cameras": [{ "id": "Shot_01", "label": "镜头1", "startSec": 0, "endSec": ${params.durationSec}, "fromPos": [-4, 10, 76], "toPos": [-2, 12, 68], "fromLookAt": [0, 18, 0], "toLookAt": [0, 18, 0], "fov": 50 }]
}`,
  ].join('\n')

  const userParts = [
    `预演标题：${params.title}`,
    `目标时长：${params.durationSec}s · 画幅：${params.aspectRatio}`,
    params.sceneLocation ? `场景地点：${params.sceneLocation}` : '',
    params.scenePrompt ? `场景空间描述：${params.scenePrompt.slice(0, 320)}` : '',
    params.shotMeta ? `镜头设计：${params.shotMeta}` : '',
    params.actorHints.length
      ? `运动主体清单（必须全部落实并保持配色一致）：\n${params.actorHints.map(a => `- ${a.name} | 配色=${a.color} | 形态=${a.archetype} | 特征：${a.desc.slice(0, 140)}`).join('\n')}`
      : '请根据创意描述自行提取全部主体并分配高对比红/蓝/黄纯色配色与恰当形态。',
    params.propHints?.length
      ? `关键叙事道具清单（放入 objects，采用指定独立纯色并按剧情写出呈递/推桌/拾取 keyframes）：\n${params.propHints.map(p => `- ${p.name} | 配色=${p.color} | 描述：${p.desc.slice(0, 120)}`).join('\n')}`
      : '',
    params.sharedEnvironmentObjects?.length
      ? `【同场景前序段落已建好的固定房间/环境体块（必须原样复用这些墙体/门窗/桌椅的 id、size 与位置坐标，保证整集同场景跨段落空间 100% 一致）】：\n${JSON.stringify(params.sharedEnvironmentObjects.slice(0, 12))}`
      : '',
    `【核心创意/分镜描述】：\n${params.briefText}`,
    params.videoPrompt ? `【参考视频提示词】：\n${params.videoPrompt}` : '',
    params.beatsOverride?.length ? `【用户指定的分拍时间轴（最高优先级）】：\n${JSON.stringify(params.beatsOverride, null, 2)}` : '',
    params.existingSceneJson ? `【已有可编辑工程 JSON（微调时保留有效部分）】：\n${params.existingSceneJson.slice(0, 2600)}` : '',
    params.instruction ? `【用户/审片修正指令（最高优先级）】：\n${params.instruction}` : '',
  ].filter(Boolean).join('\n\n')

  try {
    const text = await callFastTextLlm(cfg, systemPrompt, userParts, { temperature: 0.35, maxTokens: 8192, timeoutMs: 90_000 })
    const match = text.match(/\{[\s\S]*\}/)
    if (match) {
      const parsed = JSON.parse(match[0].replace(/,\s*([}\]])/g, '$1'))
      if (Array.isArray(parsed?.characters) && parsed.characters.length > 0) {
        const normalized = normalizeClayScene(parsed, params.durationSec, params.aspectRatio, params.actorHints)
        if (params.sharedEnvironmentObjects?.length) {
          const staticNonRings = normalized.objects.filter(o => o.shape !== 'ring')
          if (staticNonRings.length < 2) {
            const existingIds = new Set(normalized.objects.map(o => o.id))
            for (const envObj of params.sharedEnvironmentObjects) {
              if (!existingIds.has(envObj.id)) normalized.objects.push(envObj)
            }
          }
        }
        return {
          scene: normalized,
          usedLlm: true,
        }
      }
    }
  } catch (err) {
    console.warn('[ClayRender] LLM scene plan fallback:', (err as Error)?.message || err)
  }

  const fallback = buildFallbackClayScene(params.title, params.briefText, params.durationSec, params.aspectRatio, params.actorHints)
  if (params.sharedEnvironmentObjects?.length) {
    const existingIds = new Set(fallback.objects.map(o => o.id))
    for (const obj of params.sharedEnvironmentObjects) {
      if (!existingIds.has(obj.id)) fallback.objects.push(obj)
    }
  }
  return {
    scene: fallback,
    usedLlm: false,
  }
}

async function collectClayStoryboardContext(storyboardId: number) {
  const [sb] = await db.select().from(schema.storyboards).where(eq(schema.storyboards.id, storyboardId))
  if (!sb) throw new Error(`分镜 #${storyboardId} 不存在`)

  const [ep] = await db.select().from(schema.episodes).where(eq(schema.episodes.id, sb.episodeId))
  const [drama] = ep ? await db.select().from(schema.dramas).where(eq(schema.dramas.id, ep.dramaId)) : []

  const dramaChars = drama ? await db.select().from(schema.characters).where(eq(schema.characters.dramaId, drama.id)) : []
  const dramaProps = drama ? await db.select().from(schema.props).where(eq(schema.props.dramaId, drama.id)) : []
  const sbCharRows = await db.select().from(schema.storyboardCharacters).where(eq(schema.storyboardCharacters.storyboardId, storyboardId))
  const sbPropRows = await db.select().from(schema.storyboardProps).where(eq(schema.storyboardProps.storyboardId, storyboardId))

  const charById = new Map(dramaChars.map(c => [c.id, c]))
  const propById = new Map(dramaProps.map(p => [p.id, p]))
  const activeDramaChars = dramaChars.filter(c => !c.deletedAt)
  const activeDramaProps = dramaProps.filter(p => !p.deletedAt)
  const { charColorById: dramaColorByCharId, propColorById: dramaColorByPropId } = buildDramaClayColorRegistry(
    activeDramaChars,
    activeDramaProps,
  )

  let sceneLocation = sb.location || ''
  let scenePrompt = ''
  if (sb.sceneId) {
    const [sc] = await db.select().from(schema.scenes).where(eq(schema.scenes.id, sb.sceneId))
    if (sc) {
      sceneLocation = sc.location || sceneLocation
      scenePrompt = sc.prompt || ''
    }
  }

  const fullContextText = `${sceneLocation} ${sb.title || ''} ${sb.description || ''}`
  const isEnclosedHumanRoom = /驾驶舱|舱内|半淹舱|cockpit|医疗室|病房|medical\s*bay|走廊|长廊|储物柜|corridor|locker|雷达室|指挥室|radar\s*bay|会议室|会谈室|办公室/i.test(fullContextText)
  const isGiantCombatAction = /巨兽|怪兽|利维坦|leviathan|kaiju|踏碎|蹋扁|踩碎|冲入街心|废墟街道|开出来|迈出机库/i.test(fullContextText)

  const actorHints: Array<{ name: string; color: string; archetype: ClayArchetype; desc: string }> = []
  const propHints: Array<{ name: string; color: string; desc: string }> = []
  for (const link of sbCharRows) {
    const ch = charById.get(link.characterId)
    if (!ch) continue
    const desc = `${ch.appearance || ''} ${ch.styling || ''}`.trim()
    actorHints.push({
      name: ch.name,
      color: dramaColorByCharId.get(ch.id) || CLAY_CHARACTER_PALETTE[actorHints.length % CLAY_CHARACTER_PALETTE.length],
      archetype: inferArchetypeFromText(ch.name, desc),
      desc,
    })
  }
  const hasHumanActors = actorHints.some(a => a.archetype === 'human')
  for (const link of sbPropRows) {
    const pr = propById.get(link.propId)
    if (!pr) continue
    const desc = `${pr.type || ''} ${pr.description || ''}`.trim()
    const arch = inferArchetypeFromText(pr.name, desc)
    if (arch === 'mech' || arch === 'quadruped' || arch === 'vehicle') {
      if (isEnclosedHumanRoom) {
        // 封闭室内/驾驶舱内景绝不把 36m 巨物外部全身塞进房间
        continue
      }
      if (hasHumanActors && !isGiantCombatAction) {
        // 机库人物文戏：机甲降级为后景静态停泊背景体块，不参与人物中近景视锥拉远
        propHints.push({
          name: `${pr.name}（后景停泊巨物背景）`,
          color: arch === 'mech' ? '#2F74E0' : (dramaColorByPropId.get(pr.id) || '#64748B'),
          desc: `置于 z=-10m 后景作尺度衬托的静态停泊体块，严禁拉远人物对话近景机位；${desc}`,
        })
        continue
      }
      actorHints.push({
        name: pr.name,
        color: arch === 'mech' ? '#2F74E0' : CLAY_CHARACTER_PALETTE[(actorHints.length + 1) % CLAY_CHARACTER_PALETTE.length],
        archetype: arch,
        desc,
      })
    } else {
      propHints.push({
        name: pr.name,
        color: dramaColorByPropId.get(pr.id) || '#A855F7',
        desc,
      })
    }
  }

  const durationSec = clamp(Number(sb.duration) || 8, 3, 30)
  let aspectRatio = drama?.aspectRatio || '9:16'
  if (drama?.metadata) {
    try {
      const meta = JSON.parse(drama.metadata)
      if (typeof meta?.aspect_ratio === 'string' && meta.aspect_ratio.trim()) aspectRatio = meta.aspect_ratio.trim()
    } catch { /* ignore */ }
  }

  const boundChars = sbCharRows.map(l => charById.get(l.characterId)).filter((c): c is typeof dramaChars[number] => Boolean(c))
  const boundProps = sbPropRows.map(l => propById.get(l.propId)).filter((p): p is typeof dramaProps[number] => Boolean(p))

  return { sb, ep, drama, actorHints, propHints, boundChars, boundProps, sceneLocation, scenePrompt, durationSec, aspectRatio }
}

export type ClayRenderStage = 'planning_scene' | 'rendering_blender' | 'vision_qa' | 'completed'

export interface StoryboardClayRenderOptions {
  instruction?: string | null
  sceneJson?: ClayScene | string | null
  beats?: ClayBeatSpec[] | null
  preserveManualCamera?: boolean
  autoQa?: boolean
  sharedEnvironmentObjects?: ClayObjectSpec[]
}

const activeClayRenderByStoryboard = new Map<number, {
  taskId: number
  episodeId: number
  shotNumber: number
  stage: ClayRenderStage
  startedAt: string
  promise: Promise<ClayRenderResult>
}>()

/**
 * 启动分镜 3D 白模预演任务并持久化到 sys_task（type = 'clay'），
 * 无论页面刷新或后台服务重启，均可准确还原「生成中（含阶段）」或「生成失败（含原因）」状态。
 */
export async function launchStoryboardClayRender(
  storyboardId: number,
  options: StoryboardClayRenderOptions = {},
): Promise<{
  taskId: number
  alreadyRunning: boolean
  stage: ClayRenderStage
  promise: Promise<ClayRenderResult>
}> {
  const explicitTestTier = String(process.env.CLAY_RENDER_TIER || '').trim().toLowerCase()
  if (explicitTestTier !== 'software' && explicitTestTier !== 'webgl2') {
    assertBlenderInstalled()
  }

  const isCustomEdit = Boolean(options.sceneJson || options.instruction || (Array.isArray(options.beats) && options.beats.length))
  const existing = activeClayRenderByStoryboard.get(storyboardId)
  if (existing && !isCustomEdit) {
    return {
      taskId: existing.taskId,
      alreadyRunning: true,
      stage: existing.stage,
      promise: existing.promise,
    }
  }

  const ctx = await collectClayStoryboardContext(storyboardId)
  if (isPureTitleCardStoryboard(ctx.sb, ctx.boundChars.length)) {
    throw new Error('该分镜为纯字卡/黑场字幕镜头，无需生成 3D 白模预演（直接生成视频即可避免灰盒污染画面）。')
  }

  const briefText = ctx.sb.description || ctx.sb.title || `分镜 #${ctx.sb.storyboardNumber}`
  const initialStage: ClayRenderStage = options.sceneJson ? 'rendering_blender' : 'planning_scene'
  const engineSt = getBlenderEngineStatus()
  const ts = now()
  const [{ id: taskId }] = await db.insert(schema.sysTask).values({
    type: 'clay',
    storyboardId,
    dramaId: ctx.ep?.dramaId ?? ctx.drama?.id ?? null,
    provider: explicitTestTier === 'software' ? 'software' : 'blender',
    model: engineSt.version ? `${engineSt.version} · EEVEE` : (explicitTestTier === 'software' ? 'Software Clay' : 'Blender EEVEE'),
    stage: initialStage,
    prompt: String(options.instruction || ctx.sb.videoPrompt || ctx.sb.description || '').slice(0, 1000),
    status: 'processing',
    createdAt: ts,
    updatedAt: ts,
  }).returning({ id: schema.sysTask.id })

  const entry: {
    taskId: number
    episodeId: number
    shotNumber: number
    stage: ClayRenderStage
    startedAt: string
    promise: Promise<ClayRenderResult>
  } = {
    taskId,
    episodeId: ctx.sb.episodeId,
    shotNumber: ctx.sb.storyboardNumber,
    stage: initialStage,
    startedAt: ts,
    promise: null as unknown as Promise<ClayRenderResult>,
  }

  const setStage = async (stage: ClayRenderStage) => {
    entry.stage = stage
    try {
      await db.update(schema.sysTask)
        .set({ stage, updatedAt: now() })
        .where(eq(schema.sysTask.id, taskId))
    } catch { /* non-fatal */ }
  }

  entry.promise = (async (): Promise<ClayRenderResult> => {
    try {
      let scene: ClayScene
      let usedLlm = false
      if (options.sceneJson) {
        const parsed = typeof options.sceneJson === 'string' ? JSON.parse(options.sceneJson) : options.sceneJson
        scene = normalizeClayScene(parsed, ctx.durationSec, ctx.aspectRatio, ctx.actorHints)
      } else {
        const planned = await planClaySceneWithLLM({
          title: `分镜 #${ctx.sb.storyboardNumber}${ctx.sb.title ? ` · ${ctx.sb.title}` : ''}`,
          briefText,
          durationSec: ctx.durationSec,
          aspectRatio: ctx.aspectRatio,
          actorHints: ctx.actorHints,
          propHints: ctx.propHints,
          sharedEnvironmentObjects: options.sharedEnvironmentObjects,
          sceneLocation: `${ctx.sceneLocation || ctx.sb.location || '未指定'}（${ctx.sb.time || '日'}）`,
          scenePrompt: ctx.scenePrompt,
          shotMeta: `景别=${ctx.sb.shotType || '自动'} / 角度=${ctx.sb.angle || '自动'} / 运镜=${ctx.sb.movement || '自动'}`,
          videoPrompt: ctx.sb.videoPrompt || undefined,
          existingSceneJson: ctx.sb.claySceneJson,
          instruction: options.instruction,
          beatsOverride: options.beats,
        })
        scene = planned.scene
        usedLlm = planned.usedLlm
      }

      await setStage('rendering_blender')
      let rendered = await renderClaySceneToMp4(scene, {
        preserveManualCamera: Boolean(options.preserveManualCamera),
        preserveManualPositions: Boolean(options.sceneJson && options.preserveManualCamera),
      })
      scene = rendered.solvedScene

      // 默认开启 1 轮多模态视觉自检闭环（未配置视觉模型时自动跳过；显式 autoQa: false 可关闭）
      let visionQaNote: string | null = null
      if (options.autoQa !== false && !options.sceneJson && rendered.contactSheetUrl) {
        await setStage('vision_qa')
        const qa = await reviewClayContactSheetWithVision(rendered.contactSheetUrl, scene, briefText)
        if (qa) {
          visionQaNote = qa.note
          if (!qa.ok && qa.fixInstruction) {
            await setStage('planning_scene')
            const replanned = await planClaySceneWithLLM({
              title: scene.title,
              briefText,
              durationSec: ctx.durationSec,
              aspectRatio: ctx.aspectRatio,
              actorHints: ctx.actorHints,
              sceneLocation: ctx.sceneLocation,
              existingSceneJson: JSON.stringify(scene),
              instruction: `视觉复查发现问题，请立即修正：${qa.fixInstruction}`,
              beatsOverride: options.beats,
            })
            await setStage('rendering_blender')
            rendered = await renderClaySceneToMp4(replanned.scene)
            scene = rendered.solvedScene
            visionQaNote = `${qa.note}（已自动二次修正重渲染）`
          }
        }
      }

      const doneTs = now()
      await db.update(schema.storyboards)
        .set({
          clayVideoUrl: rendered.relUrl,
          claySceneJson: JSON.stringify(scene, null, 2),
          updatedAt: doneTs,
        })
        .where(eq(schema.storyboards.id, storyboardId))

      const finalModel = rendered.blenderVersion
        ? `${rendered.blenderVersion} · EEVEE`
        : (rendered.rendererTier === 'software' ? 'Software Clay' : 'Blender EEVEE')
      await db.update(schema.sysTask)
        .set({
          status: 'completed',
          stage: 'completed',
          localPath: rendered.relUrl,
          resultUrl: rendered.relUrl,
          model: finalModel,
          errorCode: null,
          errorMsg: null,
          updatedAt: doneTs,
          completedAt: doneTs,
        })
        .where(eq(schema.sysTask.id, taskId))

      return {
        storyboard_id: storyboardId,
        clay_video_url: rendered.relUrl,
        poster_url: rendered.posterUrl,
        contact_sheet_url: rendered.contactSheetUrl,
        editable_project_url: rendered.editableProjectUrl,
        blend_url: rendered.blendUrl,
        blender_version: rendered.blenderVersion,
        renderer_tier: rendered.rendererTier,
        vision_qa_note: visionQaNote,
        clay_scene: scene,
        color_legend: scene.characters.map(c => ({ name: c.name, color: c.color, archetype: c.archetype || 'human' })),
        used_llm: usedLlm,
      }
    } catch (err: any) {
      const failTs = now()
      const errMsg = String(err?.message || '白模预演生成失败').slice(0, 1000)
      try {
        await db.update(schema.sysTask)
          .set({
            status: 'failed',
            errorCode: 'clay_render_failed',
            errorMsg: errMsg,
            updatedAt: failTs,
            completedAt: failTs,
          })
          .where(eq(schema.sysTask.id, taskId))
      } catch { /* non-fatal */ }
      throw err
    } finally {
      if (activeClayRenderByStoryboard.get(storyboardId)?.taskId === taskId) {
        activeClayRenderByStoryboard.delete(storyboardId)
      }
    }
  })()

  activeClayRenderByStoryboard.set(storyboardId, entry)
  return {
    taskId,
    alreadyRunning: false,
    stage: initialStage,
    promise: entry.promise,
  }
}

/** 为指定分镜生成（或微调重渲染）高质量 Blender EEVEE 白模预演 MP4 + .blend 工程 + 联排图，并写回 storyboards 表 */
export async function generateStoryboardClayRender(
  storyboardId: number,
  options: StoryboardClayRenderOptions = {},
): Promise<ClayRenderResult> {
  const launched = await launchStoryboardClayRender(storyboardId, options)
  return launched.promise
}

/** 独立创意白模预演（无需绑定分镜，供全局导演助手与 CLI 直接响应“机甲大战怪兽”等创意请求） */
export async function generateStandaloneClayRender(params: {
  brief: string
  durationSec?: number
  aspectRatio?: string
  instruction?: string | null
  sceneJson?: ClayScene | string | null
  autoQa?: boolean
}): Promise<ClayRenderResult> {
  const durationSec = clamp(Number(params.durationSec) || 12, 3, 30)
  const aspectRatio = String(params.aspectRatio || '16:9').trim()
  const brief = String(params.brief || '白模预演').trim()

  let scene: ClayScene
  let usedLlm = false
  if (params.sceneJson) {
    const parsed = typeof params.sceneJson === 'string' ? JSON.parse(params.sceneJson) : params.sceneJson
    scene = normalizeClayScene(parsed, durationSec, aspectRatio, [])
  } else {
    const planned = await planClaySceneWithLLM({
      title: `${brief.slice(0, 28)} · 白模预演`,
      briefText: brief,
      durationSec,
      aspectRatio,
      actorHints: [],
      instruction: params.instruction,
    })
    scene = planned.scene
    usedLlm = planned.usedLlm
  }

  let rendered = await renderClaySceneToMp4(scene)
  scene = rendered.solvedScene

  let visionQaNote: string | null = null
  if (params.autoQa && !params.sceneJson && rendered.contactSheetUrl) {
    const qa = await reviewClayContactSheetWithVision(rendered.contactSheetUrl, scene, brief)
    if (qa) {
      visionQaNote = qa.note
      if (!qa.ok && qa.fixInstruction) {
        const replanned = await planClaySceneWithLLM({
          title: scene.title,
          briefText: brief,
          durationSec,
          aspectRatio,
          actorHints: [],
          existingSceneJson: JSON.stringify(scene),
          instruction: `视觉复查发现问题，请立即修正：${qa.fixInstruction}`,
        })
        rendered = await renderClaySceneToMp4(replanned.scene)
        scene = rendered.solvedScene
        visionQaNote = `${qa.note}（已自动二次修正重渲染）`
      }
    }
  }

  return {
    storyboard_id: 0,
    clay_video_url: rendered.relUrl,
    poster_url: rendered.posterUrl,
    contact_sheet_url: rendered.contactSheetUrl,
    editable_project_url: rendered.editableProjectUrl,
    blend_url: rendered.blendUrl,
    blender_version: rendered.blenderVersion,
    renderer_tier: rendered.rendererTier,
    vision_qa_note: visionQaNote,
    clay_scene: scene,
    color_legend: scene.characters.map(c => ({ name: c.name, color: c.color, archetype: c.archetype || 'human' })),
    used_llm: usedLlm,
  }
}

// ─── 极简白模映射提示词反写（保持原有确定性规则 100% 兼容） ────────────

function extractConciseDialogueLine(
  sources: Array<string | null | undefined>,
  validVoiceNames: Set<string>,
): string {
  const quoteRe = /(?:[#@]?[^\s#@，。！？；：,.!?;:「」“”"'\n]{1,30}(?:（[^）]{1,18}）|\([^)]{1,18}\))?\s*(?:说|喊|低声|压低声音|轻声|冷声|沉声|嘶吼|道|问|回|开口|咬牙|呢喃|旁白)?\s*[：:]\s*)?(?:「[^」\n]{1,160}」|“[^”\n]{1,160}”|"[^"\n]{1,160}")/gu
  for (const raw of sources) {
    const text = String(raw || '').trim()
    if (!text) continue
    const matches = [...text.matchAll(quoteRe)]
      .map(m => m[0].trim())
      .filter(seg => {
        const inner = seg.replace(/^.*?[「“"]/, '').replace(/[」”"]$/, '').trim()
        return inner.length >= 2 && !/^(?:无台词|无对白|no dialogue)$/i.test(inner)
      })
    if (!matches.length) continue
    const cleaned = matches
      .slice(0, 16)
      .map(seg => seg.replace(/#([^\s#@，。！？；、：,.!?;:「」“”"'（）()[\]{}<>]{1,40})/gu, (full, name) => (
        validVoiceNames.has(name) ? full : name
      )))
      .join('；')
    if (cleaned) return `台词：${cleaned}`
  }
  return ''
}

function extractTimecodedBeatLines(
  sources: Array<string | null | undefined>,
  validVoiceNames: Set<string>,
): string[] {
  const lineRe = /^\s*(\[\d+(?:\.\d+)?s\s*-\s*\d+(?:\.\d+)?s\][^\n]+)/gm
  const hasQuoteRe = /[「“"][^」”"\n]{2,}[」”"]/
  for (const raw of sources) {
    const text = String(raw || '').trim()
    if (!text) continue
    const matches = [...text.matchAll(lineRe)].map(m => m[1].trim())
    if (matches.length >= 3 && matches.some(line => hasQuoteRe.test(line))) {
      return matches.slice(0, 12).map(line => (
        line
          .replace(/@图片\d+/g, '@')
          .replace(/#([^\s#@，。！？；、：,.!?;:「」“”"'（）()[\]{}<>]{1,40})/gu, (full, name) => (
            validVoiceNames.has(name) ? full : name
          ))
      ))
    }
  }
  return []
}

export function buildConciseClayVideoPrompt(params: {
  scene: ClayScene
  sceneLocation?: string | null
  boundChars: Array<{ name: string; voiceAudioUrl?: string | null }>
  boundProps: Array<{ name: string }>
  beforePrompt?: string | null
  description?: string | null
  instruction?: string | null
}): string {
  const actors = Array.isArray(params.scene.characters) ? params.scene.characters : []
  const allHuman = actors.length === 0 || actors.every(a => !a.archetype || a.archetype === 'human')
  const subjectNoun = allHuman ? '人物' : '主体'

  const lines: string[] = [
    `参考 @白模预演 这个白模视频的${subjectNoun}动作、运动轨迹、运镜、切镜、空间关系等时序信息。`,
  ]

  const boundAssetNames: string[] = [
    ...params.boundChars.map(c => String(c.name || '').trim()).filter(Boolean),
    ...params.boundProps.map(p => String(p.name || '').trim()).filter(Boolean),
  ]
  const boundByLower = new Map<string, string>()
  for (const name of boundAssetNames) {
    const key = name.toLowerCase()
    if (!boundByLower.has(key)) boundByLower.set(key, name)
  }

  const usedAssetKeys = new Set<string>()
  const matchBoundAssetName = (rawName: string): string | null => {
    const clean = String(rawName || '').trim()
    if (!clean) return null
    const lower = clean.toLowerCase()
    if (boundByLower.has(lower)) return boundByLower.get(lower)!
    for (const [k, v] of boundByLower.entries()) {
      if (k.includes(lower) || lower.includes(k)) return v
    }
    return null
  }

  actors.forEach((actor, idx) => {
    const colorZh = describeClayColorZh(actor.color)
    const archZh = describeClayArchetypeZh(actor.archetype)
    const matched = matchBoundAssetName(actor.name)
    if (matched) {
      usedAssetKeys.add(matched.toLowerCase())
      lines.push(`${subjectNoun}${idx + 1}参考 @${matched}，对应白模视频中的${colorZh}${archZh}`)
    } else {
      const suffix = actor.name ? `（${actor.name}）` : ''
      lines.push(`${subjectNoun}${idx + 1}对应白模视频中的${colorZh}${archZh}${suffix}`)
    }
  })

  const cleanScene = String(params.sceneLocation || '').trim()
  if (cleanScene) lines.push(`场景参考 @${cleanScene}`)

  const extraProps = params.boundProps
    .map(p => String(p.name || '').trim())
    .filter(name => name && !usedAssetKeys.has(name.toLowerCase()))
  if (extraProps.length) lines.push(`道具参考 ${extraProps.map(n => `@${n}`).join('、')}`)

  const validVoiceNames = new Set(
    params.boundChars.filter(c => Boolean(c.voiceAudioUrl?.trim())).map(c => String(c.name || '').trim()).filter(Boolean),
  )
  const isLongMultiCut = (Number(params.scene.durationSec) || 0) >= 14 || (params.scene.cameras?.length || 0) >= 3
  const timecodedBeats = isLongMultiCut
    ? extractTimecodedBeatLines([params.beforePrompt, params.description], validVoiceNames)
    : []
  if (timecodedBeats.length >= 3) {
    lines.push('【分镜切点与同步台词】', ...timecodedBeats)
  } else {
    const dialogueLine = extractConciseDialogueLine([params.beforePrompt, params.description], validVoiceNames)
    if (dialogueLine) lines.push(dialogueLine)
  }

  const extraInstruction = String(params.instruction || '').trim()
  if (extraInstruction) lines.push(`补充细节：${extraInstruction}`)

  return lines.join('\n')
}

export async function syncClaySceneToVideoPrompt(
  storyboardId: number,
  options: {
    instruction?: string | null
    sceneJson?: ClayScene | string | null
    beats?: ClayBeatSpec[] | null
    rerender?: boolean
  } = {},
): Promise<{
  storyboard_id: number
  before_prompt: string
  video_prompt: string
  clay_video_url: string | null
  clay_scene: ClayScene
}> {
  const ctx = await collectClayStoryboardContext(storyboardId)
  const beforePrompt = String(ctx.sb.videoPrompt || '').trim()

  let clayVideoUrl = ctx.sb.clayVideoUrl || null
  let scene: ClayScene
  if (options.rerender === true || !ctx.sb.clayVideoUrl || !ctx.sb.claySceneJson) {
    const rendered = await generateStoryboardClayRender(storyboardId, {
      instruction: options.instruction,
      sceneJson: options.sceneJson,
      beats: options.beats,
    })
    clayVideoUrl = rendered.clay_video_url
    scene = rendered.clay_scene
  } else if (options.sceneJson) {
    const parsed = typeof options.sceneJson === 'string' ? JSON.parse(options.sceneJson) : options.sceneJson
    if (options.beats?.length) parsed.beats = options.beats
    scene = normalizeClayScene(parsed, ctx.durationSec, ctx.aspectRatio, ctx.actorHints)
    await db.update(schema.storyboards)
      .set({ claySceneJson: JSON.stringify(scene, null, 2), updatedAt: now() })
      .where(eq(schema.storyboards.id, storyboardId))
  } else {
    const parsed = JSON.parse(ctx.sb.claySceneJson)
    if (options.beats?.length) parsed.beats = options.beats
    scene = normalizeClayScene(parsed, ctx.durationSec, ctx.aspectRatio, ctx.actorHints)
    if (options.beats?.length) {
      await db.update(schema.storyboards)
        .set({ claySceneJson: JSON.stringify(scene, null, 2), updatedAt: now() })
        .where(eq(schema.storyboards.id, storyboardId))
    }
  }

  const nextPrompt = buildConciseClayVideoPrompt({
    scene,
    sceneLocation: ctx.sceneLocation,
    boundChars: ctx.boundChars,
    boundProps: ctx.boundProps,
    beforePrompt,
    description: ctx.sb.description,
    instruction: options.rerender ? null : options.instruction,
  })

  await db.update(schema.storyboards)
    .set({
      videoPrompt: nextPrompt,
      duration: Math.round(scene.durationSec),
      updatedAt: now(),
    })
    .where(eq(schema.storyboards.id, storyboardId))

  return {
    storyboard_id: storyboardId,
    before_prompt: beforePrompt,
    video_prompt: nextPrompt,
    clay_video_url: clayVideoUrl,
    clay_scene: scene,
  }
}

export async function clearStoryboardClayRender(storyboardId: number) {
  const [sb] = await db.select().from(schema.storyboards).where(eq(schema.storyboards.id, storyboardId))
  if (!sb) throw new Error(`分镜 #${storyboardId} 不存在`)
  await db.update(schema.storyboards)
    .set({ clayVideoUrl: null, claySceneJson: null, updatedAt: now() })
    .where(eq(schema.storyboards.id, storyboardId))
  return { storyboard_id: storyboardId, cleared: true }
}

// ─── 整集白模预演批量调度（同场景共享 3D 房间体块）& 一键粗剪合并 ────────────

export interface EpisodeClayBatchItem {
  storyboard_id: number
  storyboard_number: number
  status: 'pending' | 'running' | 'completed' | 'failed' | 'skipped'
  clay_video_url?: string | null
  error?: string
}

export interface EpisodeClayBatchStatus {
  episode_id: number
  status: 'idle' | 'running' | 'done' | 'cancelled' | 'error'
  total: number
  completed: number
  failed: number
  current_storyboard_id?: number
  current_shot_number?: number
  auto_sync_prompt: boolean
  items: EpisodeClayBatchItem[]
  errors: Array<{ storyboard_id: number; storyboard_number: number; error: string }>
  started_at?: string
  finished_at?: string
}

const activeClayBatches = new Map<number, EpisodeClayBatchStatus>()
const clayBatchCancelFlags = new Set<number>()
const latestAnimaticByEpisode = new Map<number, string>()

function extractStaticEnvironmentObjects(sceneJson?: string | null): ClayObjectSpec[] {
  if (!sceneJson) return []
  try {
    const parsed = JSON.parse(sceneJson)
    if (!Array.isArray(parsed?.objects)) return []
    return (parsed.objects as ClayObjectSpec[]).filter(obj => {
      if (!obj || obj.shape === 'ring' || !Array.isArray(obj.keyframes) || obj.keyframes.length === 0) return false
      if (obj.keyframes.length === 1) return true
      const first = obj.keyframes[0]
      return obj.keyframes.every((kf: ClayKeyframe) => (
        Math.hypot((kf.x ?? 0) - (first.x ?? 0), (kf.y ?? 0) - (first.y ?? 0), (kf.z ?? 0) - (first.z ?? 0)) <= 0.05
      ))
    })
  } catch {
    return []
  }
}

function claySceneShareKey(sb: { sceneId?: number | null; location?: string | null }): string {
  if (sb.sceneId) return `scene:${sb.sceneId}`
  const loc = String(sb.location || '').trim()
  return loc ? `loc:${loc}` : ''
}

export async function startEpisodeClayBatch(
  episodeId: number,
  opts: {
    storyboardIds?: number[]
    force?: boolean
    autoSyncPrompt?: boolean
    autoQa?: boolean
  } = {},
): Promise<{ started: boolean; already_running?: boolean; status: EpisodeClayBatchStatus }> {
  const explicitTestTier = String(process.env.CLAY_RENDER_TIER || '').trim().toLowerCase()
  if (explicitTestTier !== 'software' && explicitTestTier !== 'webgl2') {
    assertBlenderInstalled()
  }
  const existing = activeClayBatches.get(episodeId)
  if (existing?.status === 'running') {
    return { started: false, already_running: true, status: existing }
  }

  const allRows = await db.select().from(schema.storyboards)
    .where(and(eq(schema.storyboards.episodeId, episodeId), isNull(schema.storyboards.deletedAt)))
    .orderBy(asc(schema.storyboards.storyboardNumber), asc(schema.storyboards.id))

  const requestedIds = Array.isArray(opts.storyboardIds) && opts.storyboardIds.length
    ? new Set(opts.storyboardIds.map(Number).filter(n => Number.isInteger(n) && n > 0))
    : null

  const targets = allRows.filter(sb => {
    if (requestedIds) return requestedIds.has(sb.id)
    if (opts.force === true) return true
    return !String(sb.clayVideoUrl || '').trim()
  })

  const autoSyncPrompt = opts.autoSyncPrompt !== false
  const state: EpisodeClayBatchStatus = {
    episode_id: episodeId,
    status: targets.length ? 'running' : 'done',
    total: targets.length,
    completed: 0,
    failed: 0,
    auto_sync_prompt: autoSyncPrompt,
    items: targets.map(sb => ({
      storyboard_id: sb.id,
      storyboard_number: sb.storyboardNumber,
      status: 'pending',
    })),
    errors: [],
    started_at: new Date().toISOString(),
    ...(!targets.length ? { finished_at: new Date().toISOString() } : {}),
  }

  activeClayBatches.set(episodeId, state)
  clayBatchCancelFlags.delete(episodeId)

  if (!targets.length) {
    return { started: false, status: state }
  }

  // 从本集已有白模中预热同场景固定房间环境体块，保证跨段落同场景 3D 建筑坐标一致
  const sharedEnvBySceneKey = new Map<string, ClayObjectSpec[]>()
  for (const row of allRows) {
    const key = claySceneShareKey(row)
    if (!key || sharedEnvBySceneKey.has(key)) continue
    const staticObjs = extractStaticEnvironmentObjects(row.claySceneJson)
    if (staticObjs.length) sharedEnvBySceneKey.set(key, staticObjs)
  }

  const sbById = new Map(allRows.map(r => [r.id, r]))

  ;(async () => {
    try {
      for (const item of state.items) {
        if (clayBatchCancelFlags.has(episodeId)) {
          item.status = 'skipped'
          continue
        }
        item.status = 'running'
        state.current_storyboard_id = item.storyboard_id
        state.current_shot_number = item.storyboard_number

        const sbRow = sbById.get(item.storyboard_id)
        const sbCharLinks = await db.select({ characterId: schema.storyboardCharacters.characterId })
          .from(schema.storyboardCharacters)
          .where(eq(schema.storyboardCharacters.storyboardId, item.storyboard_id))
        if (sbRow && isPureTitleCardStoryboard(sbRow, sbCharLinks.length)) {
          if (opts.force === true && sbRow.clayVideoUrl) {
            await clearStoryboardClayRender(item.storyboard_id).catch(() => {})
          }
          item.status = 'skipped'
          continue
        }
        const sceneKey = sbRow ? claySceneShareKey(sbRow) : ''
        const sharedEnv = sceneKey ? sharedEnvBySceneKey.get(sceneKey) : undefined

        try {
          const res = await generateStoryboardClayRender(item.storyboard_id, {
            autoQa: Boolean(opts.autoQa),
            sharedEnvironmentObjects: sharedEnv,
          })
          if (sceneKey && !sharedEnvBySceneKey.has(sceneKey)) {
            const staticObjs = extractStaticEnvironmentObjects(JSON.stringify(res.clay_scene))
            if (staticObjs.length) sharedEnvBySceneKey.set(sceneKey, staticObjs)
          }
          if (autoSyncPrompt) {
            await syncClaySceneToVideoPrompt(item.storyboard_id, { sceneJson: res.clay_scene })
          }
          item.status = 'completed'
          item.clay_video_url = res.clay_video_url
          state.completed++
        } catch (err: any) {
          const errMsg = String(err?.message || '白模预演生成失败')
          item.status = 'failed'
          item.error = errMsg
          state.failed++
          state.errors.push({
            storyboard_id: item.storyboard_id,
            storyboard_number: item.storyboard_number,
            error: errMsg,
          })
        }
      }

      state.current_storyboard_id = undefined
      state.current_shot_number = undefined
      state.status = clayBatchCancelFlags.has(episodeId)
        ? 'cancelled'
        : (state.failed > 0 && state.completed === 0 ? 'error' : 'done')
      state.finished_at = new Date().toISOString()
    } catch (err: any) {
      state.status = 'error'
      state.finished_at = new Date().toISOString()
      state.errors.push({ storyboard_id: 0, storyboard_number: 0, error: err?.message || '批量白模预演异常' })
    } finally {
      clayBatchCancelFlags.delete(episodeId)
    }
  })()

  return { started: true, status: state }
}

export async function getEpisodeClayBatchStatus(episodeId: number): Promise<
  EpisodeClayBatchStatus & {
    clay_ready_count: number
    total_storyboards: number
    all_clay_ready: boolean
    latest_animatic_url: string | null
    current_stage: string | null
    active_storyboard_ids: number[]
    storyboard_stages: Record<number, string>
    failed_storyboards: Record<number, string>
  }
> {
  const rows = await db.select({
    id: schema.storyboards.id,
    storyboardNumber: schema.storyboards.storyboardNumber,
    clayVideoUrl: schema.storyboards.clayVideoUrl,
    updatedAt: schema.storyboards.updatedAt,
  })
    .from(schema.storyboards)
    .where(and(eq(schema.storyboards.episodeId, episodeId), isNull(schema.storyboards.deletedAt)))
  const totalStoryboards = rows.length
  const clayReadyCount = rows.filter(r => Boolean(String(r.clayVideoUrl || '').trim())).length
  const sbIds = rows.map(r => r.id)
  const sbById = new Map(rows.map(r => [r.id, r]))

  const activeSet = new Set<number>()
  const storyboardStages: Record<number, string> = {}
  const failedStoryboards: Record<number, string> = {}

  for (const [sbId, active] of activeClayRenderByStoryboard.entries()) {
    if (!sbById.has(sbId)) continue
    activeSet.add(sbId)
    storyboardStages[sbId] = active.stage
  }

  if (sbIds.length > 0) {
    const clayTasks = await db.select({
      id: schema.sysTask.id,
      storyboardId: schema.sysTask.storyboardId,
      status: schema.sysTask.status,
      stage: schema.sysTask.stage,
      errorMsg: schema.sysTask.errorMsg,
      updatedAt: schema.sysTask.updatedAt,
      completedAt: schema.sysTask.completedAt,
      createdAt: schema.sysTask.createdAt,
    })
      .from(schema.sysTask)
      .where(and(eq(schema.sysTask.type, 'clay'), inArray(schema.sysTask.storyboardId, sbIds)))
      .orderBy(desc(schema.sysTask.id))

    const latestBySb = new Map<number, typeof clayTasks[number]>()
    for (const task of clayTasks) {
      if (!task.storyboardId || latestBySb.has(task.storyboardId)) continue
      latestBySb.set(task.storyboardId, task)
    }

    for (const [sbId, task] of latestBySb.entries()) {
      if (task.status === 'processing') {
        activeSet.add(sbId)
        if (!storyboardStages[sbId]) storyboardStages[sbId] = task.stage || 'rendering_blender'
      } else if (task.status === 'failed' && !activeSet.has(sbId)) {
        const sb = sbById.get(sbId)
        const hasClay = Boolean(String(sb?.clayVideoUrl || '').trim())
        const sbUpdated = String(sb?.updatedAt || '')
        const taskFinished = String(task.completedAt || task.updatedAt || task.createdAt || '')
        if (!hasClay || (taskFinished && sbUpdated && taskFinished >= sbUpdated)) {
          failedStoryboards[sbId] = task.errorMsg || '白模预演生成失败'
        }
      }
    }
  }

  const base: EpisodeClayBatchStatus = activeClayBatches.get(episodeId) || {
    episode_id: episodeId,
    status: 'idle',
    total: 0,
    completed: 0,
    failed: 0,
    auto_sync_prompt: true,
    items: [],
    errors: [],
  }
  const currentStage = base.current_storyboard_id
    ? (storyboardStages[base.current_storyboard_id] || activeClayRenderByStoryboard.get(base.current_storyboard_id)?.stage || null)
    : null

  return {
    ...base,
    clay_ready_count: clayReadyCount,
    total_storyboards: totalStoryboards,
    all_clay_ready: totalStoryboards > 0 && clayReadyCount === totalStoryboards,
    latest_animatic_url: latestAnimaticByEpisode.get(episodeId) || null,
    current_stage: currentStage,
    active_storyboard_ids: [...activeSet],
    storyboard_stages: storyboardStages,
    failed_storyboards: failedStoryboards,
  }
}

export function cancelEpisodeClayBatch(episodeId: number): { episode_id: number; cancelled: boolean } {
  const st = activeClayBatches.get(episodeId)
  if (!st || st.status !== 'running') return { episode_id: episodeId, cancelled: false }
  clayBatchCancelFlags.add(episodeId)
  return { episode_id: episodeId, cancelled: true }
}

function runFfmpegArgs(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const bin = ffmpegPath || 'ffmpeg'
    const child = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'] })
    let stderr = ''
    child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
    child.on('error', reject)
    child.on('close', (code: number | null) => {
      if (code === 0) resolve()
      else reject(new Error(`ffmpeg exited ${code}: ${stderr.slice(-300)}`))
    })
  })
}

export interface MergeEpisodeClayAnimaticOptions {
  withBgm?: boolean
  bgmId?: number | null
  bgmVolume?: number
}

/**
 * 将整集所有已生成的 3D 白模预演视频按镜号顺序拼接为单条整集白模粗剪片（Animatic MP4）。
 * 双轨防污染设计：
 * - 单镜白模（storyboards.clay_video_url）只保留「角色对白 + 物理动作音效」，绝不混入 BGM；
 * - 整集粗剪预演可选叠加侧链闪避 BGM（withBgm=true），仅作用于输出的整集预览 MP4，不修改单镜白模文件。
 */
export async function mergeEpisodeClayAnimatic(
  episodeId: number,
  options?: MergeEpisodeClayAnimaticOptions,
): Promise<{
  episode_id: number
  animatic_video_url: string
  shot_count: number
  total_duration_sec: number
  has_audio: boolean
  has_bgm: boolean
  bgm_track_id: number | null
  bgm_name: string | null
}> {
  const [ep] = await db.select().from(schema.episodes).where(eq(schema.episodes.id, episodeId))
  const rows = await db.select().from(schema.storyboards)
    .where(and(eq(schema.storyboards.episodeId, episodeId), isNull(schema.storyboards.deletedAt)))
    .orderBy(asc(schema.storyboards.storyboardNumber), asc(schema.storyboards.id))

  const outDir = path.join(STORAGE_ROOT, 'videos')
  await fsp.mkdir(outDir, { recursive: true })
  const withBgm = Boolean(options?.withBgm)
  const outFilename = `clay-animatic-ep${episodeId}-${withBgm ? 'bgm-' : ''}${uuid().slice(0, 8)}.mp4`
  const outAbs = path.join(outDir, outFilename)
  const relUrl = `static/videos/${outFilename}`

  const tempWorkDir = path.join(os.tmpdir(), `clay-animatic-work-${episodeId}-${uuid().slice(0, 8)}`)
  await fsp.mkdir(tempWorkDir, { recursive: true })

  let baseAnimaticAbs = withBgm ? path.join(tempWorkDir, 'base-animatic.mp4') : outAbs
  try {
    const clips: Array<{ absPath: string; duration: number; hasAudio: boolean }> = []
    for (const row of rows) {
      const rawUrl = String(row.clayVideoUrl || '').trim()
      if (rawUrl) {
        const absPath = resolveLocalMediaAbsPath(rawUrl)
        if (absPath && fs.existsSync(absPath)) {
          const info = await probeMediaAudioInfo(absPath)
          clips.push({
            absPath,
            duration: info.durationSec > 0 ? info.durationSec : Math.max(1, Number(row.duration) || 8),
            hasAudio: info.hasAudio,
          })
          continue
        }
      }

      // 动静混排兜底：分镜未绑定动态白模视频、但绑定了单帧「白模站位图」时，用站位图 + 该镜原声合成审片片段
      const rawBlocking = String(row.blockingImage || '').trim()
      if (rawBlocking) {
        const absImg = resolveLocalMediaAbsPath(rawBlocking)
        if (absImg && fs.existsSync(absImg)) {
          let metaAudioUrl = ''
          if (row.claySceneJson) {
            try {
              const parsed = JSON.parse(row.claySceneJson)
              metaAudioUrl = String(parsed?.blocking_audio_url || parsed?.prelay_audio_url || '').trim()
            } catch { /* ignore */ }
          }
          const absAudio = metaAudioUrl ? resolveLocalMediaAbsPath(metaAudioUrl) : null
          const hasValidAudio = Boolean(absAudio && fs.existsSync(absAudio))
          let clipDur = Math.max(2, Number(row.duration) || 5)
          if (hasValidAudio && absAudio) {
            const aInfo = await probeMediaAudioInfo(absAudio)
            if (aInfo.durationSec > 0) clipDur = Math.max(aInfo.durationSec, Number(row.duration) || aInfo.durationSec)
          }
          const stillMp4 = path.join(tempWorkDir, `blocking-shot-${row.storyboardNumber}-${row.id}.mp4`)
          if (hasValidAudio && absAudio) {
            await runFfmpegArgs([
              '-y', '-loop', '1', '-i', absImg,
              '-i', absAudio,
              '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2',
              '-t', clipDur.toFixed(3),
              '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-r', '24',
              '-c:a', 'aac', '-ar', '48000', '-ac', '2', '-b:a', '192k',
              '-shortest', stillMp4,
            ])
          } else {
            await runFfmpegArgs([
              '-y', '-loop', '1', '-i', absImg,
              '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2',
              '-t', clipDur.toFixed(3),
              '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-r', '24',
              '-an', stillMp4,
            ])
          }
          clips.push({ absPath: stillMp4, duration: clipDur, hasAudio: hasValidAudio })
        }
      }
    }
    if (!clips.length) {
      throw new Error('当前集还没有可拼接的 3D 白模预演视频或白模站位图，请先制作并上传白模预演')
    }

    const anyHasAudio = clips.some(c => c.hasAudio)
    const allHaveAudio = clips.every(c => c.hasAudio)
    const concatPaths: string[] = []
    if (anyHasAudio && !allHaveAudio) {
      // 混合了有声与无声白模：给无声片段补齐 48kHz 立体声静音轨，防止 concat 丢失音轨
      for (let i = 0; i < clips.length; i++) {
        const clip = clips[i]
        if (clip.hasAudio) {
          const normPath = path.join(tempWorkDir, `clip-${String(i).padStart(3, '0')}.mp4`)
          await runFfmpegArgs([
            '-y', '-i', clip.absPath,
            '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-r', '24',
            '-c:a', 'aac', '-ar', '48000', '-ac', '2', '-b:a', '192k',
            normPath,
          ])
          concatPaths.push(normPath)
        } else {
          const paddedPath = path.join(tempWorkDir, `clip-${String(i).padStart(3, '0')}.mp4`)
          await runFfmpegArgs([
            '-y', '-i', clip.absPath,
            '-f', 'lavfi', '-t', clip.duration.toFixed(3), '-i', 'anullsrc=r=48000:cl=stereo',
            '-map', '0:v:0', '-map', '1:a:0',
            '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-r', '24',
            '-c:a', 'aac', '-ar', '48000', '-ac', '2', '-b:a', '192k',
            '-shortest', paddedPath,
          ])
          concatPaths.push(paddedPath)
        }
      }
    } else {
      for (const clip of clips) concatPaths.push(clip.absPath)
    }

    if (concatPaths.length === 1) {
      await fsp.copyFile(concatPaths[0], baseAnimaticAbs)
    } else {
      const listFile = path.join(tempWorkDir, 'concat.txt')
      const listText = concatPaths.map(p => `file '${p.replace(/'/g, `'\\''`)}'`).join('\n') + '\n'
      await fsp.writeFile(listFile, listText, 'utf8')
      try {
        await runFfmpegArgs(['-y', '-f', 'concat', '-safe', '0', '-i', listFile, '-c', 'copy', '-movflags', '+faststart', baseAnimaticAbs])
      } catch {
        const audioArgs = anyHasAudio
          ? ['-c:a', 'aac', '-ar', '48000', '-ac', '2', '-b:a', '192k']
          : ['-an']
        await runFfmpegArgs([
          '-y', '-f', 'concat', '-safe', '0', '-i', listFile,
          '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-r', '24',
          ...audioArgs,
          '-movflags', '+faststart', baseAnimaticAbs,
        ])
      }
    }

    const totalDurationSec = Number(clips.reduce((sum, c) => sum + c.duration, 0).toFixed(2))
    let hasBgm = false
    let bgmTrackId: number | null = null
    let bgmName: string | null = null

    if (withBgm) {
      let chosenBgm: typeof schema.bgmTracks.$inferSelect | undefined
      if (options?.bgmId && Number.isFinite(Number(options.bgmId))) {
        const [byId] = await db.select().from(schema.bgmTracks).where(eq(schema.bgmTracks.id, Number(options.bgmId)))
        if (byId) chosenBgm = byId
      }
      if (!chosenBgm) {
        const anyBgms = await db.select().from(schema.bgmTracks).orderBy(desc(schema.bgmTracks.id))
        chosenBgm = anyBgms.find(b => {
          const p = resolveLocalMediaAbsPath(b.audioUrl)
          return Boolean(p && fs.existsSync(p))
        })
      }

      const bgmAbs = chosenBgm ? resolveLocalMediaAbsPath(chosenBgm.audioUrl) : null
      if (!chosenBgm || !bgmAbs || !fs.existsSync(bgmAbs)) {
        throw new Error('未找到可用的本地 BGM 音频文件，请先在配乐库生成或上传 BGM，或关闭 --with-bgm')
      }

      const bgmVol = Math.max(0.04, Math.min(0.8, Number(options?.bgmVolume ?? 0.22)))
      const fadeOutStart = Math.max(0, totalDurationSec - 1.2)
      const baseInfo = await probeMediaAudioInfo(baseAnimaticAbs)

      if (baseInfo.hasAudio) {
        // 双轨侧链闪避：白模人声/动作音效触发 sidechaincompress，自动压低 BGM，保持对白清晰
        const filterComplex = [
          `[0:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,asplit=2[voice_sc][voice_mix]`,
          `[1:a]aloop=loop=-1:size=2e+09,atrim=0:${totalDurationSec.toFixed(3)},asetpts=PTS-STARTPTS,aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,volume=${bgmVol.toFixed(3)},afade=t=in:st=0:d=0.6,afade=t=out:st=${fadeOutStart.toFixed(3)}:d=1.2[bgm_raw]`,
          `[bgm_raw][voice_sc]sidechaincompress=threshold=0.035:ratio=6:attack=60:release=500:makeup=1[bgm_ducked]`,
          `[voice_mix][bgm_ducked]amix=inputs=2:duration=first:dropout_transition=0:normalize=0,alimiter=limit=0.95[aout]`,
        ].join(';')
        await runFfmpegArgs([
          '-y',
          '-i', baseAnimaticAbs,
          '-i', bgmAbs,
          '-filter_complex', filterComplex,
          '-map', '0:v:0',
          '-map', '[aout]',
          '-c:v', 'copy',
          '-c:a', 'aac', '-ar', '48000', '-ac', '2', '-b:a', '192k',
          '-movflags', '+faststart',
          outAbs,
        ])
      } else {
        const filterComplex = `[1:a]aloop=loop=-1:size=2e+09,atrim=0:${totalDurationSec.toFixed(3)},asetpts=PTS-STARTPTS,aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,volume=${bgmVol.toFixed(3)},afade=t=in:st=0:d=0.6,afade=t=out:st=${fadeOutStart.toFixed(3)}:d=1.2[aout]`
        await runFfmpegArgs([
          '-y',
          '-i', baseAnimaticAbs,
          '-i', bgmAbs,
          '-filter_complex', filterComplex,
          '-map', '0:v:0',
          '-map', '[aout]',
          '-c:v', 'copy',
          '-c:a', 'aac', '-ar', '48000', '-ac', '2', '-b:a', '192k',
          '-movflags', '+faststart',
          outAbs,
        ])
      }
      hasBgm = true
      bgmTrackId = chosenBgm.id
      bgmName = chosenBgm.title
    }

    latestAnimaticByEpisode.set(episodeId, relUrl)
    return {
      episode_id: episodeId,
      animatic_video_url: relUrl,
      shot_count: clips.length,
      total_duration_sec: totalDurationSec,
      has_audio: anyHasAudio || hasBgm,
      has_bgm: hasBgm,
      bgm_track_id: bgmTrackId,
      bgm_name: bgmName,
    }
  } finally {
    await fsp.rm(tempWorkDir, { recursive: true, force: true }).catch(() => {})
  }
}

async function probeVideoDurationSec(absPath: string): Promise<number | null> {
  const bin = ffprobePath || 'ffprobe'
  return new Promise((resolve) => {
    execFile(
      bin,
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', absPath],
      { timeout: 15_000 },
      (err, stdout) => {
        if (err) {
          resolve(null)
          return
        }
        const sec = Number(String(stdout || '').trim())
        resolve(Number.isFinite(sec) && sec > 0 ? sec : null)
      },
    )
  })
}

export interface ImportClayRenderParams {
  videoBuffer?: Buffer
  videoFilePath?: string | null
  videoFileName?: string | null
  blendBuffer?: Buffer
  blendFilePath?: string | null
  contactSheetFilePath?: string | null
  summary?: string | null
  colorLegend?: Array<{ name: string; color: string; archetype?: 'human' | 'mech' | 'quadruped' | 'vehicle' }> | null
  beats?: ClayBeatSpec[] | null
  sceneJson?: ClayScene | string | null
  autoSyncPrompt?: boolean
  updateDuration?: boolean
}

/**
 * 导入/上传外部制作好的 3D 白模预演视频（MP4/MOV/WEBM）与可选 .blend 工程、复查联排图到指定分镜，
 * 自动探测时长、提取封面帧、记录已完成 sys_task，并按需反写 @白模预演 提示词。
 */
export async function importStoryboardClayRender(
  storyboardId: number,
  params: ImportClayRenderParams,
): Promise<{
  storyboard_id: number
  clay_video_url: string
  poster_url: string | null
  contact_sheet_url: string | null
  blend_url: string | null
  duration_sec: number
  clay_scene: ClayScene
  color_legend: Array<{ name: string; color: string; archetype: string }>
  video_prompt?: string
}> {
  const ctx = await collectClayStoryboardContext(storyboardId)
  const allowedExts = new Set(['.mp4', '.mov', '.webm'])
  let rawVideoBuf: Buffer | null = params.videoBuffer ?? null
  let ext = '.mp4'

  if (rawVideoBuf) {
    const candidateExt = path.extname(String(params.videoFileName || '')).toLowerCase()
    if (candidateExt && allowedExts.has(candidateExt)) ext = candidateExt
  } else if (params.videoFilePath) {
    const absSrc = path.resolve(String(params.videoFilePath))
    if (!fs.existsSync(absSrc) || !fs.statSync(absSrc).isFile()) {
      throw new Error(`白模视频文件不存在：${absSrc}`)
    }
    const candidateExt = path.extname(absSrc).toLowerCase()
    if (!allowedExts.has(candidateExt)) {
      throw new Error(`不支持的白模视频格式 ${candidateExt || '(无后缀)'}，仅支持 .mp4 / .mov / .webm`)
    }
    ext = candidateExt
    rawVideoBuf = await fsp.readFile(absSrc)
  }

  if (!rawVideoBuf || rawVideoBuf.length < 1024) {
    throw new Error('请提供有效的白模预演视频文件（至少 1KB）')
  }

  const idTag = uuid()
  const videosDir = path.join(STORAGE_ROOT, 'videos')
  await fsp.mkdir(videosDir, { recursive: true })
  const outFilename = `clay-${idTag}${ext}`
  const absVideoPath = path.join(videosDir, outFilename)
  const relUrl = `static/videos/${outFilename}`
  await fsp.writeFile(absVideoPath, rawVideoBuf)

  const probedDur = (await probeVideoDurationSec(absVideoPath)) ?? ctx.durationSec
  const roundedDur = Math.max(2, Math.round(probedDur))
  const posterUrl = await extractVideoPoster(absVideoPath).catch(() => null)

  let blendUrl: string | null = null
  let rawBlendBuf: Buffer | null = params.blendBuffer ?? null
  if (!rawBlendBuf && params.blendFilePath) {
    const absBlendSrc = path.resolve(String(params.blendFilePath))
    if (fs.existsSync(absBlendSrc) && fs.statSync(absBlendSrc).isFile()) {
      rawBlendBuf = await fsp.readFile(absBlendSrc)
    }
  }
  if (rawBlendBuf && rawBlendBuf.length > 0) {
    const blendDir = path.join(STORAGE_ROOT, 'clay-projects', `clay-${idTag}`)
    await fsp.mkdir(blendDir, { recursive: true })
    const blendFile = `clay-${idTag}.blend`
    await fsp.writeFile(path.join(blendDir, blendFile), rawBlendBuf)
    blendUrl = `static/clay-projects/clay-${idTag}/${blendFile}`
  }

  let contactSheetUrl: string | null = null
  if (params.contactSheetFilePath) {
    const absSheetSrc = path.resolve(String(params.contactSheetFilePath))
    if (fs.existsSync(absSheetSrc) && fs.statSync(absSheetSrc).isFile()) {
      const sheetExt = path.extname(absSheetSrc).toLowerCase() || '.png'
      const imagesDir = path.join(STORAGE_ROOT, 'images')
      await fsp.mkdir(imagesDir, { recursive: true })
      const sheetName = `clay-sheet-${idTag}${sheetExt}`
      await fsp.copyFile(absSheetSrc, path.join(imagesDir, sheetName))
      contactSheetUrl = `static/images/${sheetName}`
    }
  }

  let scene: ClayScene
  if (params.sceneJson) {
    const parsed = typeof params.sceneJson === 'string' ? JSON.parse(params.sceneJson) : params.sceneJson
    scene = normalizeClayScene(parsed, probedDur, ctx.aspectRatio, ctx.actorHints)
  } else {
    const legendItems = Array.isArray(params.colorLegend) && params.colorLegend.length
      ? params.colorLegend
      : ctx.actorHints.map((h, i) => ({
          name: h.name,
          color: h.color || CLAY_CHARACTER_PALETTE[i % CLAY_CHARACTER_PALETTE.length],
          archetype: h.archetype || 'human',
        }))
    scene = {
      version: 1,
      title: ctx.sb.title || `分镜 #${ctx.sb.storyboardNumber} · 外部白模预演`,
      summary: String(params.summary || ctx.sb.description || ctx.sb.title || '外部 Blender 3D 白模预演').trim(),
      durationSec: Math.round(probedDur * 10) / 10,
      aspectRatio: ctx.aspectRatio,
      skyColor: '#D6DEE8',
      groundColor: '#B9C4D2',
      beats: Array.isArray(params.beats) ? params.beats : [],
      characters: legendItems.map((item, idx) => ({
        id: `char_${idx + 1}`,
        name: String(item.name || `主体${idx + 1}`).trim(),
        color: String(item.color || CLAY_CHARACTER_PALETTE[idx % CLAY_CHARACTER_PALETTE.length]).trim(),
        archetype: item.archetype || 'human',
        height: 1.75,
        radius: 0.25,
        keyframes: [{ t: 0, x: idx * 1.4, y: 0, z: 0, yaw: 0 }],
      })),
      objects: [],
      cameras: [],
    }
  }

  const engineSt = getBlenderEngineStatus()
  scene.meta = {
    ...(scene.meta || {}),
    renderer: 'blender_eevee',
    blenderVersion: engineSt.version || 'Blender 5.x (External)',
    blendUrl,
    contactSheetUrl,
  }

  const ts = now()
  await db.update(schema.storyboards)
    .set({
      clayVideoUrl: relUrl,
      claySceneJson: JSON.stringify(scene, null, 2),
      ...(params.updateDuration !== false ? { duration: roundedDur } : {}),
      updatedAt: ts,
    })
    .where(eq(schema.storyboards.id, storyboardId))

  await db.insert(schema.sysTask).values({
    type: 'clay',
    storyboardId,
    dramaId: ctx.ep?.dramaId ?? ctx.drama?.id ?? null,
    provider: 'upload',
    model: blendUrl ? 'Blender 5.x (.blend Uploaded)' : 'Uploaded Clay MP4',
    stage: 'completed',
    prompt: String(params.summary || ctx.sb.title || ctx.sb.description || '外部上传白模预演').slice(0, 1000),
    status: 'completed',
    localPath: relUrl,
    resultUrl: relUrl,
    createdAt: ts,
    updatedAt: ts,
    completedAt: ts,
  })

  let syncedPrompt: string | undefined
  if (params.autoSyncPrompt === true) {
    const synced = await syncClaySceneToVideoPrompt(storyboardId, { sceneJson: scene })
    syncedPrompt = synced.video_prompt
  }

  return {
    storyboard_id: storyboardId,
    clay_video_url: relUrl,
    poster_url: posterUrl,
    contact_sheet_url: contactSheetUrl,
    blend_url: blendUrl,
    duration_sec: roundedDur,
    clay_scene: scene,
    color_legend: scene.characters.map(c => ({ name: c.name, color: c.color, archetype: c.archetype || 'human' })),
    ...(syncedPrompt ? { video_prompt: syncedPrompt } : {}),
  }
}
