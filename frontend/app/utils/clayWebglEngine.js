/**
 * Frontend WebGL2 Clay Previs Engine (ES module mirror of backend clay-webgl-engine.ts)
 * Renders live 60fps interactive 3D clay scenes inside the Studio Clay Modal.
 */

function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v) }
function lerp(a, b, t) { return a + (b - a) * t }
function smoothstep(t) { const x = clamp(t, 0, 1); return x * x * (3 - 2 * x) }
function lerpAngle(a, b, t) {
  let diff = ((b - a + Math.PI) % (Math.PI * 2)) - Math.PI
  if (diff < -Math.PI) diff += Math.PI * 2
  return a + diff * t
}
function hexToRgb01(hex, fallback) {
  const raw = String(hex || '').trim().replace(/^#/, '')
  if (/^[0-9a-fA-F]{6}$/.test(raw)) {
    return [parseInt(raw.slice(0, 2), 16) / 255, parseInt(raw.slice(2, 4), 16) / 255, parseInt(raw.slice(4, 6), 16) / 255]
  }
  if (/^[0-9a-fA-F]{3}$/.test(raw)) {
    return [parseInt(raw[0] + raw[0], 16) / 255, parseInt(raw[1] + raw[1], 16) / 255, parseInt(raw[2] + raw[2], 16) / 255]
  }
  return fallback || [0.72, 0.76, 0.82]
}
function tint01(rgb, f) { return [clamp(rgb[0] * f, 0, 1), clamp(rgb[1] * f, 0, 1), clamp(rgb[2] * f, 0, 1)] }

function mat4Identity() { const m = new Float32Array(16); m[0] = m[5] = m[10] = m[15] = 1; return m }
function mat4Mul(a, b) {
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
function mat4Translate(x, y, z) { const m = mat4Identity(); m[12] = x; m[13] = y; m[14] = z; return m }
function mat4Scale(x, y, z) { const m = mat4Identity(); m[0] = x; m[5] = y; m[10] = z; return m }
function mat4RotX(r) { const m = mat4Identity(), c = Math.cos(r), s = Math.sin(r); m[5] = c; m[6] = s; m[9] = -s; m[10] = c; return m }
function mat4RotY(r) { const m = mat4Identity(), c = Math.cos(r), s = Math.sin(r); m[0] = c; m[2] = -s; m[8] = s; m[10] = c; return m }
function mat4RotZ(r) { const m = mat4Identity(), c = Math.cos(r), s = Math.sin(r); m[0] = c; m[1] = s; m[4] = -s; m[5] = c; return m }
function mat4Perspective(fovRad, aspect, near, far) {
  const f = 1.0 / Math.tan(fovRad * 0.5), nf = 1.0 / (near - far), m = new Float32Array(16)
  m[0] = f / aspect; m[5] = f; m[10] = (far + near) * nf; m[11] = -1; m[14] = (2 * far * near) * nf
  return m
}
function mat4Ortho(l, r, b, t, n, f) {
  const m = new Float32Array(16)
  m[0] = 2 / (r - l); m[5] = 2 / (t - b); m[10] = -2 / (f - n)
  m[12] = -(r + l) / (r - l); m[13] = -(t + b) / (t - b); m[14] = -(f + n) / (f - n); m[15] = 1
  return m
}
function mat4LookAt(eye, target, up) {
  let zx = eye[0] - target[0], zy = eye[1] - target[1], zz = eye[2] - target[2]
  const zLen = Math.hypot(zx, zy, zz) || 1; zx /= zLen; zy /= zLen; zz /= zLen
  let xx = up[1] * zz - up[2] * zy, xy = up[2] * zx - up[0] * zz, xz = up[0] * zy - up[1] * zx
  const xLen = Math.hypot(xx, xy, xz) || 1; xx /= xLen; xy /= xLen; xz /= xLen
  const yx = zy * xz - zz * xy, yy = zz * xx - zx * xz, yz = zx * xy - zy * xx
  const m = new Float32Array(16)
  m[0] = xx; m[1] = yx; m[2] = zx; m[4] = xy; m[5] = yy; m[6] = zy; m[8] = xz; m[9] = yz; m[10] = zz
  m[12] = -(xx * eye[0] + xy * eye[1] + xz * eye[2])
  m[13] = -(yx * eye[0] + yy * eye[1] + yz * eye[2])
  m[14] = -(zx * eye[0] + zy * eye[1] + zz * eye[2]); m[15] = 1
  return m
}

function createUnitBox() {
  const faces = [
    { n: [0, 0, 1], v: [[-0.5, -0.5, 0.5], [0.5, -0.5, 0.5], [0.5, 0.5, 0.5], [-0.5, 0.5, 0.5]] },
    { n: [0, 0, -1], v: [[0.5, -0.5, -0.5], [-0.5, -0.5, -0.5], [-0.5, 0.5, -0.5], [0.5, 0.5, -0.5]] },
    { n: [1, 0, 0], v: [[0.5, -0.5, 0.5], [0.5, -0.5, -0.5], [0.5, 0.5, -0.5], [0.5, 0.5, 0.5]] },
    { n: [-1, 0, 0], v: [[-0.5, -0.5, -0.5], [-0.5, -0.5, 0.5], [-0.5, 0.5, 0.5], [-0.5, 0.5, -0.5]] },
    { n: [0, 1, 0], v: [[-0.5, 0.5, 0.5], [0.5, 0.5, 0.5], [0.5, 0.5, -0.5], [-0.5, 0.5, -0.5]] },
    { n: [0, -1, 0], v: [[-0.5, -0.5, -0.5], [0.5, -0.5, -0.5], [0.5, -0.5, 0.5], [-0.5, -0.5, 0.5]] },
  ]
  const pos = [], norm = []
  for (const f of faces) {
    for (const i of [0, 1, 2, 0, 2, 3]) { pos.push(...f.v[i]); norm.push(...f.n) }
  }
  return { pos: new Float32Array(pos), norm: new Float32Array(norm), count: pos.length / 3 }
}

function createUnitSphere(st = 16, sl = 24) {
  const pos = [], norm = []
  const pt = (phi, th) => {
    const sp = Math.sin(phi), cp = Math.cos(phi), ct = Math.cos(th), st2 = Math.sin(th)
    return [0.5 * sp * ct, 0.5 * cp, 0.5 * sp * st2, sp * ct, cp, sp * st2]
  }
  const pushV = (p) => { pos.push(p[0], p[1], p[2]); norm.push(p[3], p[4], p[5]) }
  for (let i = 0; i < st; i++) {
    const phi0 = (i / st) * Math.PI, phi1 = ((i + 1) / st) * Math.PI
    for (let j = 0; j < sl; j++) {
      const th0 = (j / sl) * Math.PI * 2, th1 = ((j + 1) / sl) * Math.PI * 2
      const p00 = pt(phi0, th0), p10 = pt(phi1, th0), p11 = pt(phi1, th1), p01 = pt(phi0, th1)
      if (i > 0) { pushV(p00); pushV(p01); pushV(p10) }
      if (i < st - 1) { pushV(p10); pushV(p01); pushV(p11) }
    }
  }
  return { pos: new Float32Array(pos), norm: new Float32Array(norm), count: pos.length / 3 }
}

function createUnitCylinder(segs = 24) {
  const pos = [], norm = []
  const pushTri = (a, b, c, na, nb, nc) => { pos.push(...a, ...b, ...c); norm.push(...na, ...nb, ...nc) }
  for (let i = 0; i < segs; i++) {
    const a0 = (i / segs) * Math.PI * 2, a1 = ((i + 1) / segs) * Math.PI * 2
    const c0 = Math.cos(a0), s0 = Math.sin(a0), c1 = Math.cos(a1), s1 = Math.sin(a1)
    const b0 = [c0 * 0.5, -0.5, s0 * 0.5], b1 = [c1 * 0.5, -0.5, s1 * 0.5]
    const t0 = [c0 * 0.5, 0.5, s0 * 0.5], t1 = [c1 * 0.5, 0.5, s1 * 0.5]
    const n0 = [c0, 0, s0], n1 = [c1, 0, s1]
    pushTri(b0, t1, t0, n0, n1, n0)
    pushTri(b0, b1, t1, n0, n1, n1)
    pushTri([0, 0.5, 0], t1, t0, [0, 1, 0], [0, 1, 0], [0, 1, 0])
    pushTri([0, -0.5, 0], b0, b1, [0, -1, 0], [0, -1, 0], [0, -1, 0])
  }
  return { pos: new Float32Array(pos), norm: new Float32Array(norm), count: pos.length / 3 }
}

function createUnitRing(segs = 48) {
  const pos = [], norm = [], innerR = 0.80, outerR = 1.0, h = 0.5
  const pushTri = (a, b, c, n) => { pos.push(...a, ...b, ...c); norm.push(...n, ...n, ...n) }
  for (let i = 0; i < segs; i++) {
    const a0 = (i / segs) * Math.PI * 2, a1 = ((i + 1) / segs) * Math.PI * 2
    const c0 = Math.cos(a0), s0 = Math.sin(a0), c1 = Math.cos(a1), s1 = Math.sin(a1)
    const it0 = [c0 * innerR, h, s0 * innerR], it1 = [c1 * innerR, h, s1 * innerR]
    const ot0 = [c0 * outerR, h, s0 * outerR], ot1 = [c1 * outerR, h, s1 * outerR]
    const ob0 = [c0 * outerR, -h, s0 * outerR], ob1 = [c1 * outerR, -h, s1 * outerR]
    pushTri(it0, ot1, ot0, [0, 1, 0]); pushTri(it0, it1, ot1, [0, 1, 0])
    const nm = [(c0 + c1) * 0.5, 0, (s0 + s1) * 0.5]
    pushTri(ob0, ot0, ot1, nm); pushTri(ob0, ot1, ob1, nm)
  }
  return { pos: new Float32Array(pos), norm: new Float32Array(norm), count: pos.length / 3 }
}

const MECH_POSE_TABLE = {
  neutral: { lArm: [-0.28, 0.14, -0.52], rArm: [-0.28, -0.14, -0.52], torsoPitch: 0.04, crouch: 0.05, stanceWide: 0.12 },
  charge:  { lArm: [-0.55, 0.16, -0.82], rArm: [0.35, -0.16, -0.72], torsoPitch: 0.20, crouch: 0.08, stanceWide: 0.00 },
  brace:   { lArm: [-1.22, -0.42, -1.32], rArm: [-1.14, 0.42, -1.32], torsoPitch: -0.08, crouch: 0.38, stanceWide: 0.55 },
  grapple: { lArm: [-1.38, 0.12, -0.42], rArm: [-1.38, -0.12, -0.42], torsoPitch: 0.24, crouch: 0.45, stanceWide: 0.52 },
  punch:   { lArm: [-0.45, 0.24, -0.95], rArm: [-1.52, -0.10, -0.18], torsoPitch: 0.22, crouch: 0.28, stanceWide: 0.45 },
  throw:   { lArm: [-1.85, 0.22, -0.28], rArm: [-2.35, -0.22, -0.22], torsoPitch: 0.16, crouch: 0.22, stanceWide: 0.58 },
}

function resolvePoseVec(kf) {
  const base = MECH_POSE_TABLE[kf.armPose || 'neutral'] || MECH_POSE_TABLE.neutral
  return {
    lArm: Array.isArray(kf.lArm) && kf.lArm.length === 3 ? kf.lArm : base.lArm,
    rArm: Array.isArray(kf.rArm) && kf.rArm.length === 3 ? kf.rArm : base.rArm,
    torsoPitch: typeof kf.torsoPitch === 'number' ? kf.torsoPitch : (typeof kf.pitch === 'number' && kf.pitch !== 0 ? kf.pitch : base.torsoPitch),
    torsoYaw: typeof kf.torsoYaw === 'number' ? kf.torsoYaw : 0,
    crouch: typeof kf.crouch === 'number' ? kf.crouch : base.crouch,
    stanceWide: typeof kf.stanceWide === 'number' ? kf.stanceWide : base.stanceWide,
  }
}

function sampleKeyframes(kfs, t) {
  const def = {
    x: 0, y: 0, z: 0, yaw: 0, pitch: 0, roll: 0, scale: 1,
    tailYaw: 0, jawOpen: 0, walkPhase: 0, airborne: false,
    lArm: MECH_POSE_TABLE.neutral.lArm, rArm: MECH_POSE_TABLE.neutral.rArm,
    torsoPitch: 0.04, torsoYaw: 0, crouch: 0.05, stanceWide: 0.12, speed: 0,
  }
  if (!kfs || !kfs.length) return def
  const sorted = [...kfs].sort((a, b) => (a.t || 0) - (b.t || 0))
  let accPhase = 0
  const phases = [typeof sorted[0].walkPhase === 'number' ? sorted[0].walkPhase : 0]
  for (let p = 1; p < sorted.length; p++) {
    const prev = sorted[p - 1], cur = sorted[p]
    accPhase = typeof cur.walkPhase === 'number'
      ? cur.walkPhase
      : accPhase + Math.hypot((cur.x || 0) - (prev.x || 0), (cur.z || 0) - (prev.z || 0)) * 0.42
    phases.push(accPhase)
  }
  const single = (k, idx) => {
    const pv = resolvePoseVec(k)
    return {
      x: k.x || 0, y: k.y || 0, z: k.z || 0, yaw: k.yaw || 0, pitch: k.pitch || 0, roll: k.roll || 0,
      scale: typeof k.scale === 'number' ? k.scale : 1, tailYaw: k.tailYaw || 0, jawOpen: k.jawOpen || 0,
      walkPhase: phases[idx], airborne: Boolean(k.airborne || (k.y || 0) > 1.2), ...pv, speed: 0,
    }
  }
  if (t <= (sorted[0].t || 0)) return single(sorted[0], 0)
  const lastIdx = sorted.length - 1
  if (t >= (sorted[lastIdx].t || 0)) return single(sorted[lastIdx], lastIdx)
  for (let i = 0; i < lastIdx; i++) {
    const a = sorted[i], b = sorted[i + 1]
    if (t >= (a.t || 0) && t <= (b.t || 0)) {
      const span = Math.max(1e-4, (b.t || 0) - (a.t || 0))
      const u = smoothstep((t - (a.t || 0)) / span)
      const pa = resolvePoseVec(a), pb = resolvePoseVec(b)
      const dist = Math.hypot((b.x || 0) - (a.x || 0), (b.z || 0) - (a.z || 0))
      const yInterp = lerp(a.y || 0, b.y || 0, u)
      return {
        x: lerp(a.x || 0, b.x || 0, u), y: yInterp, z: lerp(a.z || 0, b.z || 0, u),
        yaw: lerpAngle(a.yaw || 0, b.yaw || 0, u), pitch: lerp(a.pitch || 0, b.pitch || 0, u), roll: lerp(a.roll || 0, b.roll || 0, u),
        scale: lerp(typeof a.scale === 'number' ? a.scale : 1, typeof b.scale === 'number' ? b.scale : 1, u),
        tailYaw: lerp(a.tailYaw || 0, b.tailYaw || 0, u), jawOpen: lerp(a.jawOpen || 0, b.jawOpen || 0, u),
        walkPhase: lerp(phases[i], phases[i + 1], u),
        airborne: Boolean((u < 0.5 ? a.airborne : b.airborne) || yInterp > 1.2),
        lArm: [lerp(pa.lArm[0], pb.lArm[0], u), lerp(pa.lArm[1], pb.lArm[1], u), lerp(pa.lArm[2], pb.lArm[2], u)],
        rArm: [lerp(pa.rArm[0], pb.rArm[0], u), lerp(pa.rArm[1], pb.rArm[1], u), lerp(pa.rArm[2], pb.rArm[2], u)],
        torsoPitch: lerp(pa.torsoPitch, pb.torsoPitch, u), torsoYaw: lerp(pa.torsoYaw, pb.torsoYaw, u),
        crouch: lerp(pa.crouch, pb.crouch, u), stanceWide: lerp(pa.stanceWide, pb.stanceWide, u),
        speed: dist / span,
      }
    }
  }
  return single(sorted[lastIdx], lastIdx)
}

export function estimateSceneExtent(scene) {
  let maxC = 14
  for (const ch of (scene?.characters || [])) {
    maxC = Math.max(maxC, (ch.height || 2) * 2.4, (ch.length || 2) * 2.0)
    for (const k of (ch.keyframes || [])) maxC = Math.max(maxC, Math.abs(k.x || 0) + 12, Math.abs(k.z || 0) + 12)
  }
  for (const o of (scene?.objects || [])) {
    const sz = o.size || [2, 2, 2]
    for (const k of (o.keyframes || [])) maxC = Math.max(maxC, Math.abs(k.x || 0) + sz[0], Math.abs(k.z || 0) + sz[2])
  }
  for (const cm of (scene?.cameras || [])) {
    if (cm.fromPos) maxC = Math.max(maxC, Math.abs(cm.fromPos[0]) + 10, Math.abs(cm.fromPos[2]) + 10)
    if (cm.toPos) maxC = Math.max(maxC, Math.abs(cm.toPos[0]) + 10, Math.abs(cm.toPos[2]) + 10)
  }
  return clamp(maxC, 16, 180)
}

function buildDrawList(scene, t) {
  const items = []
  const extent = estimateSceneExtent(scene)
  const groundRgb = hexToRgb01(scene.groundColor, [0.74, 0.78, 0.82])
  const roadRgb = tint01(groundRgb, 0.91)
  const curbRgb = tint01(groundRgb, 1.05)

  const pushGeo = (geo, mat, sx, sy, sz, color, unlit = false, castShadow = true) => {
    items.push({ geo, model: mat4Mul(mat, mat4Scale(sx, sy, sz)), color, unlit, castShadow })
  }

  const groundSpan = Math.max(120, extent * 5.0)
  pushGeo('box', mat4Translate(0, -1.0, 0), groundSpan, 2.0, groundSpan, groundRgb, false, false)
  if (extent >= 28) {
    const roadW = clamp(extent * 0.48, 16, 36)
    pushGeo('box', mat4Translate(0, 0.03, 0), groundSpan * 0.8, 0.06, roadW, roadRgb, false, false)
    pushGeo('box', mat4Translate(0, 0.18, -roadW * 0.56), groundSpan * 0.8, 0.36, 3.6, curbRgb, false, true)
    pushGeo('box', mat4Translate(0, 0.18, roadW * 0.56), groundSpan * 0.8, 0.36, 3.6, curbRgb, false, true)
  }

  const actorMatrices = {}
  for (const ch of (scene.characters || [])) {
    const st = sampleKeyframes(ch.keyframes, t)
    if (st.scale <= 0.01) continue
    const arch = ch.archetype || 'human'
    const baseRgb = hexToRgb01(ch.color, [0.85, 0.30, 0.28])
    const darkRgb = tint01(baseRgb, 0.80)
    const lightRgb = tint01(baseRgb, 1.15)
    const h = clamp(ch.height || (arch === 'mech' ? 18 : arch === 'quadruped' ? 9 : arch === 'vehicle' ? 3.2 : 1.72), 0.4, 160) * st.scale

    if (arch === 'mech') {
      const unit = h / 40.0
      const phase = st.walkPhase * (1.0 / Math.max(0.35, unit * 0.85))
      const walkWeight = clamp(1.0 - st.stanceWide * 1.4, 0, 1) * (st.speed > 0.15 ? 1 : 0)
      const lStride = Math.sin(phase) * 0.46 * walkWeight
      const rStride = -Math.sin(phase) * 0.46 * walkWeight
      const lKnee = Math.max(0, -Math.cos(phase)) * 0.40 * walkWeight + st.crouch * 0.58
      const rKnee = Math.max(0, Math.cos(phase)) * 0.40 * walkWeight + st.crouch * 0.58
      const thighLen = 9.6 * unit, shinLen = 9.6 * unit, footH = 2.4 * unit
      const lVert = thighLen * Math.cos(lStride - st.crouch * 0.30) + shinLen * Math.cos(lStride - st.crouch * 0.30 + lKnee) + footH
      const rVert = thighLen * Math.cos(rStride - st.crouch * 0.30) + shinLen * Math.cos(rStride - st.crouch * 0.30 + rKnee) + footH
      const hipY = Math.max(0, st.y) + Math.max(lVert, rVert)
      const pelvisM = mat4Mul(mat4Mul(mat4Translate(st.x, 0, st.z), mat4RotY(st.yaw)), mat4Translate(0, hipY, 0))
      actorMatrices[ch.id] = { mat: pelvisM, height: h }
      pushGeo('box', pelvisM, 9.6 * unit, 4.2 * unit, 6.2 * unit, darkRgb)
      for (const lg of [{ side: -1, hipPitch: lStride - st.crouch * 0.30, knee: lKnee }, { side: 1, hipPitch: rStride - st.crouch * 0.30, knee: rKnee }]) {
        const thighPiv = mat4Mul(mat4Mul(pelvisM, mat4Translate(lg.side * (3.3 + st.stanceWide * 1.7) * unit, -1.2 * unit, lg.side * st.stanceWide * 1.4 * unit)), mat4RotX(lg.hipPitch))
        pushGeo('box', mat4Mul(thighPiv, mat4Translate(0, -thighLen * 0.5, 0)), 4.4 * unit, thighLen, 4.8 * unit, baseRgb)
        const kneePiv = mat4Mul(mat4Mul(thighPiv, mat4Translate(0, -thighLen, 0)), mat4RotX(lg.knee))
        pushGeo('box', mat4Mul(kneePiv, mat4Translate(0, -shinLen * 0.5, 0)), 4.9 * unit, shinLen, 5.6 * unit, darkRgb)
        const anklePiv = mat4Mul(mat4Mul(kneePiv, mat4Translate(0, -shinLen, 0)), mat4RotX(-(lg.hipPitch + lg.knee)))
        pushGeo('box', mat4Mul(anklePiv, mat4Translate(0, -footH * 0.5, 1.2 * unit)), 5.6 * unit, footH, 8.6 * unit, darkRgb)
      }
      let torsoM = mat4Mul(pelvisM, mat4Translate(0, 2.2 * unit, 0))
      torsoM = mat4Mul(mat4Mul(mat4Mul(torsoM, mat4RotY(st.torsoYaw)), mat4RotX(st.torsoPitch)), mat4RotZ(st.roll))
      pushGeo('box', mat4Mul(torsoM, mat4Translate(0, 5.8 * unit, 0)), 14.8 * unit, 11.4 * unit, 8.6 * unit, baseRgb)
      pushGeo('box', mat4Mul(torsoM, mat4Translate(0, 6.2 * unit, -5.6 * unit)), 8.6 * unit, 8.4 * unit, 4.0 * unit, darkRgb)
      pushGeo('box', mat4Mul(torsoM, mat4Translate(0, 13.8 * unit, 0.5 * unit)), 4.8 * unit, 4.5 * unit, 5.2 * unit, lightRgb)
      pushGeo('box', mat4Mul(torsoM, mat4Translate(0, 14.0 * unit, 3.2 * unit)), 3.9 * unit, 1.3 * unit, 0.7 * unit, [0.76, 0.90, 1.0], true, false)
      for (const arm of [{ side: -1, cfg: st.lArm }, { side: 1, cfg: st.rArm }]) {
        let sh = mat4Mul(torsoM, mat4Translate(arm.side * 9.8 * unit, 9.5 * unit, 0))
        pushGeo('box', mat4Mul(sh, mat4Translate(0, 0.4 * unit, 0)), 5.4 * unit, 5.4 * unit, 7.2 * unit, lightRgb)
        sh = mat4Mul(mat4Mul(sh, mat4RotX(arm.cfg[0])), mat4RotZ(arm.cfg[1]))
        pushGeo('box', mat4Mul(sh, mat4Translate(0, -4.4 * unit, 0)), 3.8 * unit, 8.8 * unit, 3.8 * unit, darkRgb)
        const elb = mat4Mul(mat4Mul(sh, mat4Translate(0, -8.8 * unit, 0)), mat4RotX(arm.cfg[2]))
        pushGeo('box', mat4Mul(elb, mat4Translate(0, -4.6 * unit, 0)), 4.4 * unit, 9.2 * unit, 4.6 * unit, baseRgb)
        pushGeo('box', mat4Mul(elb, mat4Translate(0, -10.2 * unit, 0.3 * unit)), 4.8 * unit, 4.2 * unit, 5.0 * unit, darkRgb)
      }
    } else if (arch === 'quadruped') {
      const qLen = clamp(ch.length || h * 3.4, 1.4, 200) * st.scale
      const qWid = clamp(ch.width || h * 0.92, 0.6, 80) * st.scale
      const bodyLen = qLen * 0.36, bodyH = h * 0.56
      const sideFactor = clamp(Math.abs(Math.sin(st.roll)), 0, 1)
      const standCenterY = h * 0.56, sideCenterY = qWid * 0.54
      const bobY = st.airborne ? 0 : Math.abs(Math.sin(st.walkPhase)) * (h * 0.035) * (1 - sideFactor) * (st.speed > 0.1 ? 1 : 0)
      const centerY = Math.max(0, st.y) + lerp(standCenterY, sideCenterY, sideFactor) + bobY
      let qRoot = mat4Mul(mat4Mul(mat4Mul(mat4Translate(st.x, centerY, st.z), mat4RotY(st.yaw)), mat4RotZ(st.roll)), mat4RotX(st.pitch))
      actorMatrices[ch.id] = { mat: qRoot, height: h }
      pushGeo('box', qRoot, qWid, bodyH, bodyLen, baseRgb)
      pushGeo('box', mat4Mul(qRoot, mat4Translate(0, bodyH * 0.14, bodyLen * 0.28)), qWid * 1.05, bodyH * 0.92, bodyLen * 0.46, baseRgb)
      for (let fi = 0; fi < 5; fi++) {
        const fz = bodyLen * 0.35 - fi * (bodyLen * 0.18), fh = h * (0.20 - Math.abs(fi - 1.6) * 0.028)
        pushGeo('box', mat4Mul(qRoot, mat4Translate(0, bodyH * 0.5 + fh * 0.42, fz)), qWid * 0.21, fh, bodyLen * 0.11, darkRgb)
      }
      const neckLen = qLen * 0.15, headLen = qLen * 0.19
      const neckM = mat4Mul(mat4Mul(qRoot, mat4Translate(0, bodyH * 0.24, bodyLen * 0.5 + neckLen * 0.38)), mat4RotX(-0.14))
      pushGeo('box', neckM, qWid * 0.68, bodyH * 0.64, neckLen, baseRgb)
      const headPiv = mat4Mul(neckM, mat4Translate(0, bodyH * 0.08, neckLen * 0.52))
      const jawAngle = clamp(st.jawOpen, 0, 1) * 0.52
      const upperJaw = mat4Mul(headPiv, mat4RotX(-jawAngle * 0.34))
      pushGeo('box', mat4Mul(upperJaw, mat4Translate(0, bodyH * 0.13, headLen * 0.42)), qWid * 0.62, bodyH * 0.38, headLen, baseRgb)
      pushGeo('box', mat4Mul(upperJaw, mat4Translate(-qWid * 0.32, bodyH * 0.20, headLen * 0.30)), qWid * 0.05, bodyH * 0.09, headLen * 0.24, lightRgb, false, false)
      pushGeo('box', mat4Mul(upperJaw, mat4Translate(qWid * 0.32, bodyH * 0.20, headLen * 0.30)), qWid * 0.05, bodyH * 0.09, headLen * 0.24, lightRgb, false, false)
      const lowerJaw = mat4Mul(headPiv, mat4RotX(jawAngle))
      pushGeo('box', mat4Mul(lowerJaw, mat4Translate(0, -bodyH * 0.13, headLen * 0.36)), qWid * 0.52, bodyH * 0.22, headLen * 0.86, darkRgb)
      const swingAmp = (st.airborne || sideFactor > 0.55 || st.speed < 0.1) ? 0.12 : 0.42
      const qLegA = standCenterY * 0.52, qLegB = standCenterY * 0.48
      for (const lm of [
        { x: -qWid * 0.60, z: bodyLen * 0.32, w: qWid * 0.32, sw: Math.sin(st.walkPhase) * swingAmp },
        { x: qWid * 0.60, z: bodyLen * 0.32, w: qWid * 0.32, sw: -Math.sin(st.walkPhase) * swingAmp },
        { x: -qWid * 0.62, z: -bodyLen * 0.32, w: qWid * 0.38, sw: -Math.sin(st.walkPhase) * swingAmp },
        { x: qWid * 0.62, z: -bodyLen * 0.32, w: qWid * 0.38, sw: Math.sin(st.walkPhase) * swingAmp },
      ]) {
        const hip = mat4Mul(mat4Mul(qRoot, mat4Translate(lm.x, -bodyH * 0.14, lm.z)), mat4RotX(lm.sw))
        pushGeo('box', mat4Mul(hip, mat4Translate(0, -qLegA * 0.5, 0)), lm.w, qLegA, lm.w * 1.12, darkRgb)
        const knee = mat4Mul(mat4Mul(hip, mat4Translate(0, -qLegA, 0)), mat4RotX(-lm.sw * 0.65))
        pushGeo('box', mat4Mul(knee, mat4Translate(0, -qLegB * 0.5, lm.w * 0.12)), lm.w * 0.88, qLegB, lm.w * 1.05, baseRgb)
        pushGeo('box', mat4Mul(knee, mat4Translate(0, -qLegB + h * 0.05, lm.w * 0.38)), lm.w * 1.12, h * 0.12, lm.w * 1.45, darkRgb)
      }
      let tailPiv = mat4Mul(qRoot, mat4Translate(0, -bodyH * 0.05, -bodyLen * 0.49))
      const segLen = (qLen * 0.42) / 4.0
      for (let ti = 0; ti < 4; ti++) {
        tailPiv = mat4Mul(mat4Mul(tailPiv, mat4RotY(st.tailYaw * (0.40 + ti * 0.16))), mat4RotX(0.06 - ti * 0.02))
        const taper = 1.0 - ti * 0.21
        pushGeo('box', mat4Mul(tailPiv, mat4Translate(0, 0, -segLen * 0.5)), qWid * 0.56 * taper, bodyH * 0.50 * taper, segLen * 1.06, ti % 2 === 0 ? baseRgb : darkRgb)
        if (ti < 3) pushGeo('box', mat4Mul(tailPiv, mat4Translate(0, bodyH * 0.28 * taper, -segLen * 0.5)), qWid * 0.13 * taper, h * 0.10 * taper, segLen * 0.30, darkRgb)
        tailPiv = mat4Mul(tailPiv, mat4Translate(0, 0, -segLen))
      }
    } else if (arch === 'vehicle') {
      const vLen = clamp(ch.length || h * 2.8, 1.4, 120) * st.scale
      const vWid = clamp(ch.width || h * 0.9, 0.7, 50) * st.scale
      const vRoot = mat4Mul(mat4Mul(mat4Mul(mat4Translate(st.x, Math.max(0, st.y), st.z), mat4RotY(st.yaw)), mat4RotX(st.pitch)), mat4RotZ(st.roll))
      actorMatrices[ch.id] = { mat: vRoot, height: h }
      pushGeo('box', mat4Mul(vRoot, mat4Translate(0, h * 0.34, 0)), vWid, h * 0.48, vLen, baseRgb)
      pushGeo('box', mat4Mul(vRoot, mat4Translate(0, h * 0.72, -vLen * 0.06)), vWid * 0.86, h * 0.34, vLen * 0.54, lightRgb)
      pushGeo('box', mat4Mul(vRoot, mat4Translate(0, h * 0.70, vLen * 0.22)), vWid * 0.82, h * 0.22, vLen * 0.06, darkRgb, false, false)
      const wOffX = vWid * 0.46, wOffZ = vLen * 0.32, wR = h * 0.22
      for (const [wx, wz] of [[-wOffX, wOffZ], [wOffX, wOffZ], [-wOffX, -wOffZ], [wOffX, -wOffZ]]) {
        pushGeo('box', mat4Mul(vRoot, mat4Translate(wx, wR, wz)), vWid * 0.16, wR * 2, wR * 2, darkRgb)
      }
    } else {
      const rad = clamp(ch.radius || Math.min(0.45, h * 0.14), 0.12, 20) * st.scale
      const torsoH = h * 0.70, headD = rad * 1.90
      const hRoot = mat4Mul(mat4Mul(mat4Translate(st.x, Math.max(0, st.y), st.z), mat4RotY(st.yaw)), mat4RotX(st.pitch + clamp(st.speed * 0.035, 0, 0.08)))
      actorMatrices[ch.id] = { mat: hRoot, height: h }
      pushGeo('cylinder', mat4Mul(hRoot, mat4Translate(0, torsoH * 0.5, 0)), rad * 2.0, torsoH, rad * 2.0, baseRgb)
      pushGeo('sphere', mat4Mul(hRoot, mat4Translate(0, torsoH + headD * 0.54, 0)), headD, headD, headD, baseRgb)
    }
  }

  for (const obj of (scene.objects || [])) {
    const ost = sampleKeyframes(obj.keyframes, t)
    if (ost.scale <= 0.01) continue
    const sx = clamp((obj.size?.[0] ?? 1) * ost.scale, 0.05, 220)
    const sy = clamp((obj.size?.[1] ?? 1) * ost.scale, 0.05, 220)
    const sz = clamp((obj.size?.[2] ?? 1) * ost.scale, 0.05, 220)
    const oRgb = hexToRgb01(obj.color, [0.60, 0.65, 0.72])
    let om
    if (obj.attachTo && actorMatrices[obj.attachTo]) {
      const host = actorMatrices[obj.attachTo]
      const off = obj.attachOffset || [0.35, host.height * 0.55, 0.35]
      om = mat4Mul(host.mat, mat4Translate(off[0], off[1], off[2]))
    } else {
      om = mat4Mul(mat4Mul(mat4Mul(mat4Translate(ost.x, ost.y, ost.z), mat4RotY(ost.yaw)), mat4RotX(ost.pitch)), mat4RotZ(ost.roll))
    }
    if (obj.shape === 'ring') {
      const r = Math.max(sx, sz) * 0.5
      pushGeo('ring', mat4Translate(ost.x, Math.max(0.25, ost.y || 0.25), ost.z), r, Math.max(0.18, sy), r, oRgb, true, false)
    } else if (obj.shape === 'cylinder') {
      const cd = Math.max(sx, sz)
      pushGeo('cylinder', mat4Mul(om, mat4Translate(0, sy * 0.5, 0)), cd, sy, cd, oRgb)
    } else if (obj.shape === 'sphere') {
      const sd = Math.max(sx, sy, sz)
      pushGeo('sphere', mat4Mul(om, mat4Translate(0, sd * 0.5, 0)), sd, sd, sd, oRgb)
    } else {
      pushGeo('box', mat4Mul(om, mat4Translate(0, sy * 0.5, 0)), sx, sy, sz, oRgb)
      if (sy >= 26 && Math.abs(ost.pitch) < 0.05 && Math.abs(ost.roll) < 0.05 && !obj.attachTo) {
        pushGeo('box', mat4Mul(om, mat4Translate(0, sy + 1.8, 0)), sx * 0.72, 3.6, sz * 0.72, tint01(oRgb, 0.93))
      }
    }
  }
  return { items, extent }
}

export function evaluateClayCamera(scene, t, overrideCam) {
  if (overrideCam) return overrideCam
  const cams = scene?.cameras || []
  let cut = cams[cams.length - 1]
  for (const c of cams) { if (t >= c.startSec && t < c.endSec) { cut = c; break } }
  if (!cut) return { pos: [0, 3.2, 8.0], lookAt: [0, 1.2, 0], fov: 48, shotLabel: '默认机位' }
  const u = smoothstep((t - cut.startSec) / Math.max(1e-4, cut.endSec - cut.startSec))
  return {
    shotLabel: cut.label || cut.id || `镜头 ${cams.indexOf(cut) + 1}`,
    pos: [lerp(cut.fromPos[0], cut.toPos[0], u), lerp(cut.fromPos[1], cut.toPos[1], u), lerp(cut.fromPos[2], cut.toPos[2], u)],
    lookAt: [lerp(cut.fromLookAt[0], cut.toLookAt[0], u), lerp(cut.fromLookAt[1], cut.toLookAt[1], u), lerp(cut.fromLookAt[2], cut.toLookAt[2], u)],
    fov: clamp(cut.fov || 48, 22, 80),
  }
}

const SHADOW_VS = `#version 300 es
layout(location=0) in vec3 aPos;
uniform mat4 uLightVP; uniform mat4 uModel;
void main(){ gl_Position = uLightVP * uModel * vec4(aPos, 1.0); }`
const SHADOW_FS = `#version 300 es
precision highp float; void main(){}`
const MAIN_VS = `#version 300 es
layout(location=0) in vec3 aPos; layout(location=1) in vec3 aNorm;
uniform mat4 uViewProj; uniform mat4 uLightVP; uniform mat4 uModel;
out vec3 vWorldPos; out vec3 vWorldNorm; out vec4 vLightSpace;
void main(){
  vec4 wp = uModel * vec4(aPos, 1.0);
  vWorldPos = wp.xyz; vWorldNorm = normalize(mat3(uModel) * aNorm);
  vLightSpace = uLightVP * wp; gl_Position = uViewProj * wp;
}`
const MAIN_FS = `#version 300 es
precision highp float;
in vec3 vWorldPos; in vec3 vWorldNorm; in vec4 vLightSpace;
uniform vec3 uColor; uniform float uUnlit; uniform vec3 uCamPos; uniform vec3 uFogColor;
uniform float uFogStart; uniform float uFogEnd; uniform vec3 uLightDir; uniform sampler2D uShadowMap;
out vec4 fragColor;
float calcShadow(vec4 lsPos, vec3 N, vec3 L){
  vec3 proj = lsPos.xyz / lsPos.w * 0.5 + 0.5;
  if(proj.x<0.01||proj.x>0.99||proj.y<0.01||proj.y>0.99||proj.z>1.0) return 1.0;
  float ndl = max(dot(N, L), 0.0);
  float bias = max(0.0020 * (1.0 - ndl), 0.0008);
  vec2 texel = vec2(1.0 / 2048.0);
  float lit = 0.0;
  for(int x=-1;x<=1;x++){ for(int y=-1;y<=1;y++){
    float d = texture(uShadowMap, proj.xy + vec2(float(x), float(y)) * texel).r;
    lit += (proj.z - bias <= d) ? 1.0 : 0.0;
  }}
  return lit / 9.0;
}
void main(){
  vec3 N = normalize(vWorldNorm); vec3 L = normalize(uLightDir);
  vec3 fillDir = normalize(vec3(0.62, 0.38, -0.46));
  vec3 col = uColor;
  if(uUnlit < 0.5){
    float ndl = max(dot(N, L), 0.0); float fill = max(dot(N, fillDir), 0.0);
    float hemi = N.y * 0.5 + 0.5;
    vec3 ambient = mix(vec3(0.48, 0.52, 0.58), vec3(0.78, 0.84, 0.90), hemi);
    float sh = calcShadow(vLightSpace, N, L);
    col = uColor * (ambient * 0.62 + vec3(0.98, 0.96, 0.93) * (ndl * 0.58 * mix(0.32, 1.0, sh)) + vec3(0.78, 0.85, 0.94) * (fill * 0.16));
    col *= mix(0.88, 1.0, smoothstep(0.0, 2.0, vWorldPos.y));
  }
  float dist = length(vWorldPos - uCamPos);
  float fog = clamp((dist - uFogStart) / max(10.0, uFogEnd - uFogStart), 0.0, 0.68);
  col = pow(clamp(mix(col, uFogColor, fog), 0.0, 1.0), vec3(0.95));
  fragColor = vec4(col, 1.0);
}`
const SKY_VS = `#version 300 es
out vec2 vUv;
void main(){ vec2 p[3] = vec2[3](vec2(-1.0,-1.0), vec2(3.0,-1.0), vec2(-1.0,3.0)); vUv = p[gl_VertexID]*0.5+0.5; gl_Position = vec4(p[gl_VertexID],0.9999,1.0); }`
const SKY_FS = `#version 300 es
precision highp float; in vec2 vUv; uniform vec3 uSkyTop; uniform vec3 uSkyHorizon; out vec4 fragColor;
void main(){ fragColor = vec4(mix(uSkyHorizon, uSkyTop, smoothstep(0.18, 0.95, vUv.y)), 1.0); }`

function compile(gl, type, src) {
  const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s)
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) || 'shader error')
  return s
}
function link(gl, vs, fs) {
  const p = gl.createProgram(); gl.attachShader(p, compile(gl, gl.VERTEX_SHADER, vs)); gl.attachShader(p, compile(gl, gl.FRAGMENT_SHADER, fs)); gl.linkProgram(p)
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p) || 'link error')
  return p
}

export class ClayWebGLRenderer {
  constructor(canvas) {
    this.canvas = canvas
    const gl = canvas.getContext('webgl2', { antialias: true, alpha: false, depth: true, preserveDrawingBuffer: false })
    if (!gl) throw new Error('WebGL2 unavailable')
    this.gl = gl
    this.shadowProg = link(gl, SHADOW_VS, SHADOW_FS)
    this.mainProg = link(gl, MAIN_VS, MAIN_FS)
    this.skyProg = link(gl, SKY_VS, SKY_FS)
    this.meshes = {
      box: this._upload(createUnitBox()),
      sphere: this._upload(createUnitSphere()),
      cylinder: this._upload(createUnitCylinder()),
      ring: this._upload(createUnitRing()),
    }
    this.skyVao = gl.createVertexArray()
    this.shadowSize = 2048
    this.shadowTex = gl.createTexture()
    gl.bindTexture(gl.TEXTURE_2D, this.shadowTex)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.DEPTH_COMPONENT24, this.shadowSize, this.shadowSize, 0, gl.DEPTH_COMPONENT, gl.UNSIGNED_INT, null)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    this.shadowFbo = gl.createFramebuffer()
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.shadowFbo)
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, this.shadowTex, 0)
    gl.drawBuffers([gl.NONE]); gl.readBuffer(gl.NONE)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    const l = Math.hypot(-0.45, 0.85, 0.52)
    this.lightDir = [-0.45 / l, 0.85 / l, 0.52 / l]
  }
  _upload(geo) {
    const gl = this.gl, vao = gl.createVertexArray()
    gl.bindVertexArray(vao)
    const pb = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, pb); gl.bufferData(gl.ARRAY_BUFFER, geo.pos, gl.STATIC_DRAW)
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0)
    const nb = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, nb); gl.bufferData(gl.ARRAY_BUFFER, geo.norm, gl.STATIC_DRAW)
    gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 0, 0)
    gl.bindVertexArray(null)
    return { vao, count: geo.count }
  }
  render(scene, t, overrideCam) {
    const gl = this.gl
    const { items, extent } = buildDrawList(scene, t)
    const cam = evaluateClayCamera(scene, t, overrideCam)
    const skyTop = hexToRgb01(scene.skyColor, [0.83, 0.88, 0.93])
    const skyHorizon = [clamp(skyTop[0] + 0.08, 0, 1), clamp(skyTop[1] + 0.06, 0, 1), clamp(skyTop[2] + 0.04, 0, 1)]
    const shadowSpan = clamp(extent * 1.15, 16, 145), lightDist = shadowSpan * 1.45
    const lightVP = mat4Mul(
      mat4Ortho(-shadowSpan, shadowSpan, -shadowSpan * 0.85, shadowSpan * 0.95, 2.0, lightDist * 2.8),
      mat4LookAt(this.lightDir.map(v => v * lightDist), [0, extent * 0.12, 0], [0, 1, 0]),
    )
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.shadowFbo)
    gl.viewport(0, 0, this.shadowSize, this.shadowSize)
    gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LESS); gl.enable(gl.CULL_FACE); gl.cullFace(gl.BACK)
    gl.enable(gl.POLYGON_OFFSET_FILL); gl.polygonOffset(2.5, 4.0); gl.clear(gl.DEPTH_BUFFER_BIT)
    gl.useProgram(this.shadowProg)
    gl.uniformMatrix4fv(gl.getUniformLocation(this.shadowProg, 'uLightVP'), false, lightVP)
    const uMs = gl.getUniformLocation(this.shadowProg, 'uModel')
    for (const it of items) {
      if (!it.castShadow) continue
      const m = this.meshes[it.geo]; gl.bindVertexArray(m.vao); gl.uniformMatrix4fv(uMs, false, it.model); gl.drawArrays(gl.TRIANGLES, 0, m.count)
    }
    gl.disable(gl.POLYGON_OFFSET_FILL)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.viewport(0, 0, this.canvas.width, this.canvas.height)
    gl.clearColor(skyHorizon[0], skyHorizon[1], skyHorizon[2], 1.0)
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)
    gl.disable(gl.DEPTH_TEST); gl.disable(gl.CULL_FACE); gl.useProgram(this.skyProg)
    gl.uniform3fv(gl.getUniformLocation(this.skyProg, 'uSkyTop'), skyTop)
    gl.uniform3fv(gl.getUniformLocation(this.skyProg, 'uSkyHorizon'), skyHorizon)
    gl.bindVertexArray(this.skyVao); gl.drawArrays(gl.TRIANGLES, 0, 3)
    gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LESS); gl.enable(gl.CULL_FACE); gl.cullFace(gl.BACK)
    const aspect = this.canvas.width / Math.max(1, this.canvas.height)
    const proj = mat4Perspective((cam.fov * Math.PI) / 180, aspect, clamp(extent * 0.015, 0.25, 2.0), Math.max(260, extent * 8.0))
    const viewProj = mat4Mul(proj, mat4LookAt(cam.pos, cam.lookAt, [0, 1, 0]))
    gl.useProgram(this.mainProg)
    gl.uniformMatrix4fv(gl.getUniformLocation(this.mainProg, 'uViewProj'), false, viewProj)
    gl.uniformMatrix4fv(gl.getUniformLocation(this.mainProg, 'uLightVP'), false, lightVP)
    gl.uniform3fv(gl.getUniformLocation(this.mainProg, 'uCamPos'), cam.pos)
    gl.uniform3fv(gl.getUniformLocation(this.mainProg, 'uFogColor'), skyHorizon)
    gl.uniform1f(gl.getUniformLocation(this.mainProg, 'uFogStart'), Math.max(45, extent * 1.45))
    gl.uniform1f(gl.getUniformLocation(this.mainProg, 'uFogEnd'), Math.max(160, extent * 4.5))
    gl.uniform3fv(gl.getUniformLocation(this.mainProg, 'uLightDir'), this.lightDir)
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.shadowTex)
    gl.uniform1i(gl.getUniformLocation(this.mainProg, 'uShadowMap'), 0)
    const uM = gl.getUniformLocation(this.mainProg, 'uModel'), uC = gl.getUniformLocation(this.mainProg, 'uColor'), uU = gl.getUniformLocation(this.mainProg, 'uUnlit')
    for (const it of items) {
      const m = this.meshes[it.geo]; gl.bindVertexArray(m.vao)
      gl.uniformMatrix4fv(uM, false, it.model); gl.uniform3fv(uC, it.color); gl.uniform1f(uU, it.unlit ? 1.0 : 0.0)
      gl.drawArrays(gl.TRIANGLES, 0, m.count)
    }
    gl.bindVertexArray(null)
    return cam
  }
  dispose() {
    const gl = this.gl
    try { gl.deleteFramebuffer(this.shadowFbo); gl.deleteTexture(this.shadowTex) } catch {}
  }
}
