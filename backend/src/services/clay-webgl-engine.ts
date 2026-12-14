/**
 * Shared WebGL2 Whitebox Clay Engine & Standalone Editable Project Exporter
 *
 * - Consumes the Studio's `ClayScene` schema (version: 1) directly.
 * - Zero external dependencies: runs identically in Headless Chrome/Edge WebGL2
 *   and in offline `index.html` editable projects.
 */
import fsp from 'node:fs/promises'
import path from 'node:path'

export const CLAY_WEBGL2_ENGINE_JS = `/* HappyWan Clay Render · Studio WebGL2 Engine (Zero-Dependency) */
(function (globalScope) {
  'use strict';

  function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }
  function lerp(a, b, t) { return a + (b - a) * t; }
  function smoothstep(t) {
    var x = clamp(t, 0, 1);
    return x * x * (3 - 2 * x);
  }
  function lerpAngle(a, b, t) {
    var diff = ((b - a + Math.PI) % (Math.PI * 2)) - Math.PI;
    if (diff < -Math.PI) diff += Math.PI * 2;
    return a + diff * t;
  }
  function hexToRgb01(hex, fallback) {
    var raw = String(hex || '').trim().replace(/^#/, '');
    if (/^[0-9a-fA-F]{6}$/.test(raw)) {
      return [
        parseInt(raw.slice(0, 2), 16) / 255,
        parseInt(raw.slice(2, 4), 16) / 255,
        parseInt(raw.slice(4, 6), 16) / 255,
      ];
    }
    if (/^[0-9a-fA-F]{3}$/.test(raw)) {
      return [
        parseInt(raw[0] + raw[0], 16) / 255,
        parseInt(raw[1] + raw[1], 16) / 255,
        parseInt(raw[2] + raw[2], 16) / 255,
      ];
    }
    return fallback || [0.72, 0.76, 0.82];
  }
  function tint01(rgb, factor) {
    return [
      clamp(rgb[0] * factor, 0, 1),
      clamp(rgb[1] * factor, 0, 1),
      clamp(rgb[2] * factor, 0, 1),
    ];
  }

  // ─── Column-Major 4x4 Matrix Math ────────────────────────────────────
  function mat4Identity() {
    var m = new Float32Array(16);
    m[0] = m[5] = m[10] = m[15] = 1;
    return m;
  }
  function mat4Mul(a, b) {
    var out = new Float32Array(16);
    for (var c = 0; c < 4; c++) {
      var b0 = b[c * 4], b1 = b[c * 4 + 1], b2 = b[c * 4 + 2], b3 = b[c * 4 + 3];
      out[c * 4]     = a[0] * b0 + a[4] * b1 + a[8]  * b2 + a[12] * b3;
      out[c * 4 + 1] = a[1] * b0 + a[5] * b1 + a[9]  * b2 + a[13] * b3;
      out[c * 4 + 2] = a[2] * b0 + a[6] * b1 + a[10] * b2 + a[14] * b3;
      out[c * 4 + 3] = a[3] * b0 + a[7] * b1 + a[11] * b2 + a[15] * b3;
    }
    return out;
  }
  function mat4Translate(x, y, z) {
    var m = mat4Identity();
    m[12] = x; m[13] = y; m[14] = z;
    return m;
  }
  function mat4Scale(x, y, z) {
    var m = mat4Identity();
    m[0] = x; m[5] = y; m[10] = z;
    return m;
  }
  function mat4RotX(rad) {
    var m = mat4Identity(), c = Math.cos(rad), s = Math.sin(rad);
    m[5] = c; m[6] = s; m[9] = -s; m[10] = c;
    return m;
  }
  function mat4RotY(rad) {
    var m = mat4Identity(), c = Math.cos(rad), s = Math.sin(rad);
    m[0] = c; m[2] = -s; m[8] = s; m[10] = c;
    return m;
  }
  function mat4RotZ(rad) {
    var m = mat4Identity(), c = Math.cos(rad), s = Math.sin(rad);
    m[0] = c; m[1] = s; m[4] = -s; m[5] = c;
    return m;
  }
  function mat4Perspective(fovRad, aspect, near, far) {
    var f = 1.0 / Math.tan(fovRad * 0.5);
    var nf = 1.0 / (near - far);
    var m = new Float32Array(16);
    m[0] = f / aspect;
    m[5] = f;
    m[10] = (far + near) * nf;
    m[11] = -1;
    m[14] = (2 * far * near) * nf;
    return m;
  }
  function mat4Ortho(l, r, b, t, n, f) {
    var m = new Float32Array(16);
    m[0] = 2 / (r - l);
    m[5] = 2 / (t - b);
    m[10] = -2 / (f - n);
    m[12] = -(r + l) / (r - l);
    m[13] = -(t + b) / (t - b);
    m[14] = -(f + n) / (f - n);
    m[15] = 1;
    return m;
  }
  function mat4LookAt(eye, target, up) {
    var zx = eye[0] - target[0], zy = eye[1] - target[1], zz = eye[2] - target[2];
    var zLen = Math.hypot(zx, zy, zz) || 1;
    zx /= zLen; zy /= zLen; zz /= zLen;
    var xx = up[1] * zz - up[2] * zy;
    var xy = up[2] * zx - up[0] * zz;
    var xz = up[0] * zy - up[1] * zx;
    var xLen = Math.hypot(xx, xy, xz) || 1;
    xx /= xLen; xy /= xLen; xz /= xLen;
    var yx = zy * xz - zz * xy;
    var yy = zz * xx - zx * xz;
    var yz = zx * xy - zy * xx;
    var m = new Float32Array(16);
    m[0] = xx; m[1] = yx; m[2] = zx; m[3] = 0;
    m[4] = xy; m[5] = yy; m[6] = zy; m[7] = 0;
    m[8] = xz; m[9] = yz; m[10] = zz; m[11] = 0;
    m[12] = -(xx * eye[0] + xy * eye[1] + xz * eye[2]);
    m[13] = -(yx * eye[0] + yy * eye[1] + yz * eye[2]);
    m[14] = -(zx * eye[0] + zy * eye[1] + zz * eye[2]);
    m[15] = 1;
    return m;
  }

  // ─── Unit Geometries (box, sphere, cylinder, ring) ───────────────────
  function createUnitBoxGeometry() {
    var faces = [
      { n: [0, 0, 1],  v: [[-0.5,-0.5, 0.5], [ 0.5,-0.5, 0.5], [ 0.5, 0.5, 0.5], [-0.5, 0.5, 0.5]] },
      { n: [0, 0,-1],  v: [[ 0.5,-0.5,-0.5], [-0.5,-0.5,-0.5], [-0.5, 0.5,-0.5], [ 0.5, 0.5,-0.5]] },
      { n: [1, 0, 0],  v: [[ 0.5,-0.5, 0.5], [ 0.5,-0.5,-0.5], [ 0.5, 0.5,-0.5], [ 0.5, 0.5, 0.5]] },
      { n: [-1,0, 0],  v: [[-0.5,-0.5,-0.5], [-0.5,-0.5, 0.5], [-0.5, 0.5, 0.5], [-0.5, 0.5,-0.5]] },
      { n: [0, 1, 0],  v: [[-0.5, 0.5, 0.5], [ 0.5, 0.5, 0.5], [ 0.5, 0.5,-0.5], [-0.5, 0.5,-0.5]] },
      { n: [0,-1, 0],  v: [[-0.5,-0.5,-0.5], [ 0.5,-0.5,-0.5], [ 0.5,-0.5, 0.5], [-0.5,-0.5, 0.5]] },
    ];
    var pos = [], norm = [];
    var idx = [0, 1, 2, 0, 2, 3];
    for (var fi = 0; fi < faces.length; fi++) {
      var f = faces[fi];
      for (var ii = 0; ii < idx.length; ii++) {
        var vi = idx[ii];
        pos.push(f.v[vi][0], f.v[vi][1], f.v[vi][2]);
        norm.push(f.n[0], f.n[1], f.n[2]);
      }
    }
    return { pos: new Float32Array(pos), norm: new Float32Array(norm), count: pos.length / 3 };
  }

  function createUnitSphereGeometry(stacks, slices) {
    var st = stacks || 16, sl = slices || 24;
    var pos = [], norm = [];
    function pt(phi, th) {
      var sp = Math.sin(phi), cp = Math.cos(phi), ct = Math.cos(th), st2 = Math.sin(th);
      return [0.5 * sp * ct, 0.5 * cp, 0.5 * sp * st2, sp * ct, cp, sp * st2];
    }
    function pushV(p) {
      pos.push(p[0], p[1], p[2]);
      norm.push(p[3], p[4], p[5]);
    }
    for (var i = 0; i < st; i++) {
      var phi0 = (i / st) * Math.PI, phi1 = ((i + 1) / st) * Math.PI;
      for (var j = 0; j < sl; j++) {
        var th0 = (j / sl) * Math.PI * 2, th1 = ((j + 1) / sl) * Math.PI * 2;
        var p00 = pt(phi0, th0), p10 = pt(phi1, th0), p11 = pt(phi1, th1), p01 = pt(phi0, th1);
        if (i > 0) { pushV(p00); pushV(p01); pushV(p10); }
        if (i < st - 1) { pushV(p10); pushV(p01); pushV(p11); }
      }
    }
    return { pos: new Float32Array(pos), norm: new Float32Array(norm), count: pos.length / 3 };
  }

  function createUnitCylinderGeometry(segments) {
    var segs = segments || 24;
    var pos = [], norm = [];
    function pushTri(a, b, c, na, nb, nc) {
      pos.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
      norm.push(na[0], na[1], na[2], nb[0], nb[1], nb[2], nc[0], nc[1], nc[2]);
    }
    for (var i = 0; i < segs; i++) {
      var a0 = (i / segs) * Math.PI * 2, a1 = ((i + 1) / segs) * Math.PI * 2;
      var c0 = Math.cos(a0), s0 = Math.sin(a0), c1 = Math.cos(a1), s1 = Math.sin(a1);
      var b0 = [c0 * 0.5, -0.5, s0 * 0.5], b1 = [c1 * 0.5, -0.5, s1 * 0.5];
      var t0 = [c0 * 0.5,  0.5, s0 * 0.5], t1 = [c1 * 0.5,  0.5, s1 * 0.5];
      var n0 = [c0, 0, s0], n1 = [c1, 0, s1];
      pushTri(b0, t1, t0, n0, n1, n0);
      pushTri(b0, b1, t1, n0, n1, n1);
      pushTri([0, 0.5, 0], t1, t0, [0, 1, 0], [0, 1, 0], [0, 1, 0]);
      pushTri([0, -0.5, 0], b0, b1, [0, -1, 0], [0, -1, 0], [0, -1, 0]);
    }
    return { pos: new Float32Array(pos), norm: new Float32Array(norm), count: pos.length / 3 };
  }

  function createUnitRingGeometry(segments) {
    var segs = segments || 48;
    var pos = [], norm = [];
    var innerR = 0.80, outerR = 1.0, h = 0.5;
    function pushTri(a, b, c, n) {
      pos.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
      norm.push(n[0], n[1], n[2], n[0], n[1], n[2], n[0], n[1], n[2]);
    }
    for (var i = 0; i < segs; i++) {
      var a0 = (i / segs) * Math.PI * 2, a1 = ((i + 1) / segs) * Math.PI * 2;
      var c0 = Math.cos(a0), s0 = Math.sin(a0), c1 = Math.cos(a1), s1 = Math.sin(a1);
      var it0 = [c0 * innerR, h, s0 * innerR], it1 = [c1 * innerR, h, s1 * innerR];
      var ot0 = [c0 * outerR, h, s0 * outerR], ot1 = [c1 * outerR, h, s1 * outerR];
      var ob0 = [c0 * outerR, -h, s0 * outerR], ob1 = [c1 * outerR, -h, s1 * outerR];
      pushTri(it0, ot1, ot0, [0, 1, 0]);
      pushTri(it0, it1, ot1, [0, 1, 0]);
      var nm = [(c0 + c1) * 0.5, 0, (s0 + s1) * 0.5];
      pushTri(ob0, ot0, ot1, nm);
      pushTri(ob0, ot1, ob1, nm);
    }
    return { pos: new Float32Array(pos), norm: new Float32Array(norm), count: pos.length / 3 };
  }

  // ─── Continuous Pose Vectors for Mecha Arm Poses ─────────────────────
  var MECH_POSE_TABLE = {
    neutral: { lArm: [-0.28,  0.14, -0.52], rArm: [-0.28, -0.14, -0.52], torsoPitch: 0.04, crouch: 0.05, stanceWide: 0.12 },
    charge:  { lArm: [-0.55,  0.16, -0.82], rArm: [ 0.35, -0.16, -0.72], torsoPitch: 0.20, crouch: 0.08, stanceWide: 0.00 },
    brace:   { lArm: [-1.22, -0.42, -1.32], rArm: [-1.14,  0.42, -1.32], torsoPitch: -0.08, crouch: 0.38, stanceWide: 0.55 },
    grapple: { lArm: [-1.38,  0.12, -0.42], rArm: [-1.38, -0.12, -0.42], torsoPitch: 0.24, crouch: 0.45, stanceWide: 0.52 },
    punch:   { lArm: [-0.45,  0.24, -0.95], rArm: [-1.52, -0.10, -0.18], torsoPitch: 0.22, crouch: 0.28, stanceWide: 0.45 },
    throw:   { lArm: [-1.85,  0.22, -0.28], rArm: [-2.35, -0.22, -0.22], torsoPitch: 0.16, crouch: 0.22, stanceWide: 0.58 },
  };

  function resolvePoseVec(kf) {
    var base = MECH_POSE_TABLE[kf.armPose || 'neutral'] || MECH_POSE_TABLE.neutral;
    return {
      lArm: Array.isArray(kf.lArm) && kf.lArm.length === 3 ? kf.lArm : base.lArm,
      rArm: Array.isArray(kf.rArm) && kf.rArm.length === 3 ? kf.rArm : base.rArm,
      torsoPitch: typeof kf.torsoPitch === 'number' ? kf.torsoPitch : (typeof kf.pitch === 'number' && kf.pitch !== 0 ? kf.pitch : base.torsoPitch),
      torsoYaw: typeof kf.torsoYaw === 'number' ? kf.torsoYaw : 0,
      crouch: typeof kf.crouch === 'number' ? kf.crouch : base.crouch,
      stanceWide: typeof kf.stanceWide === 'number' ? kf.stanceWide : base.stanceWide,
    };
  }

  function sampleKeyframes(kfs, t) {
    var def = {
      x: 0, y: 0, z: 0, yaw: 0, pitch: 0, roll: 0, scale: 1,
      tailYaw: 0, jawOpen: 0, walkPhase: 0, airborne: false,
      lArm: MECH_POSE_TABLE.neutral.lArm, rArm: MECH_POSE_TABLE.neutral.rArm,
      torsoPitch: 0.04, torsoYaw: 0, crouch: 0.05, stanceWide: 0.12,
      speed: 0,
    };
    if (!kfs || !kfs.length) return def;
    var sorted = kfs.slice().sort(function (a, b) { return (a.t || 0) - (b.t || 0); });
    // Pre-integrate travel distance for automatic walkPhase when not explicitly provided
    var accPhase = 0;
    var phases = [typeof sorted[0].walkPhase === 'number' ? sorted[0].walkPhase : 0];
    for (var p = 1; p < sorted.length; p++) {
      var prev = sorted[p - 1], cur = sorted[p];
      if (typeof cur.walkPhase === 'number') {
        accPhase = cur.walkPhase;
      } else {
        var d = Math.hypot((cur.x || 0) - (prev.x || 0), (cur.z || 0) - (prev.z || 0));
        accPhase += d * 0.42;
      }
      phases.push(accPhase);
    }
    function buildSingle(k, idx) {
      var pv = resolvePoseVec(k);
      return {
        x: k.x || 0, y: k.y || 0, z: k.z || 0,
        yaw: k.yaw || 0, pitch: k.pitch || 0, roll: k.roll || 0,
        scale: typeof k.scale === 'number' ? k.scale : 1,
        tailYaw: k.tailYaw || 0, jawOpen: k.jawOpen || 0,
        walkPhase: phases[idx],
        airborne: Boolean(k.airborne || (k.y || 0) > 1.2),
        lArm: pv.lArm, rArm: pv.rArm,
        torsoPitch: pv.torsoPitch, torsoYaw: pv.torsoYaw,
        crouch: pv.crouch, stanceWide: pv.stanceWide,
        speed: 0,
      };
    }
    if (t <= (sorted[0].t || 0)) return buildSingle(sorted[0], 0);
    var lastIdx = sorted.length - 1;
    if (t >= (sorted[lastIdx].t || 0)) return buildSingle(sorted[lastIdx], lastIdx);
    for (var i = 0; i < lastIdx; i++) {
      var a = sorted[i], b = sorted[i + 1];
      if (t >= (a.t || 0) && t <= (b.t || 0)) {
        var span = Math.max(1e-4, (b.t || 0) - (a.t || 0));
        var u = smoothstep((t - (a.t || 0)) / span);
        var pa = resolvePoseVec(a), pb = resolvePoseVec(b);
        var dist = Math.hypot((b.x || 0) - (a.x || 0), (b.z || 0) - (a.z || 0));
        var yInterp = lerp(a.y || 0, b.y || 0, u);
        return {
          x: lerp(a.x || 0, b.x || 0, u),
          y: yInterp,
          z: lerp(a.z || 0, b.z || 0, u),
          yaw: lerpAngle(a.yaw || 0, b.yaw || 0, u),
          pitch: lerp(a.pitch || 0, b.pitch || 0, u),
          roll: lerp(a.roll || 0, b.roll || 0, u),
          scale: lerp(typeof a.scale === 'number' ? a.scale : 1, typeof b.scale === 'number' ? b.scale : 1, u),
          tailYaw: lerp(a.tailYaw || 0, b.tailYaw || 0, u),
          jawOpen: lerp(a.jawOpen || 0, b.jawOpen || 0, u),
          walkPhase: lerp(phases[i], phases[i + 1], u),
          airborne: Boolean((u < 0.5 ? a.airborne : b.airborne) || yInterp > 1.2),
          lArm: [lerp(pa.lArm[0], pb.lArm[0], u), lerp(pa.lArm[1], pb.lArm[1], u), lerp(pa.lArm[2], pb.lArm[2], u)],
          rArm: [lerp(pa.rArm[0], pb.rArm[0], u), lerp(pa.rArm[1], pb.rArm[1], u), lerp(pa.rArm[2], pb.rArm[2], u)],
          torsoPitch: lerp(pa.torsoPitch, pb.torsoPitch, u),
          torsoYaw: lerp(pa.torsoYaw, pb.torsoYaw, u),
          crouch: lerp(pa.crouch, pb.crouch, u),
          stanceWide: lerp(pa.stanceWide, pb.stanceWide, u),
          speed: dist / span,
        };
      }
    }
    return buildSingle(sorted[lastIdx], lastIdx);
  }

  function estimateSceneExtent(scene) {
    var maxC = 14;
    var chars = scene.characters || [];
    for (var i = 0; i < chars.length; i++) {
      var ch = chars[i];
      maxC = Math.max(maxC, (ch.height || 2) * 2.4, (ch.length || 2) * 2.0);
      var kfs = ch.keyframes || [];
      for (var j = 0; j < kfs.length; j++) {
        maxC = Math.max(maxC, Math.abs(kfs[j].x || 0) + 12, Math.abs(kfs[j].z || 0) + 12);
      }
    }
    var objs = scene.objects || [];
    for (var oi = 0; oi < objs.length; oi++) {
      var o = objs[oi];
      var sz = o.size || [2, 2, 2];
      var okfs = o.keyframes || [];
      for (var oj = 0; oj < okfs.length; oj++) {
        maxC = Math.max(maxC, Math.abs(okfs[oj].x || 0) + sz[0], Math.abs(okfs[oj].z || 0) + sz[2]);
      }
    }
    var cams = scene.cameras || [];
    for (var ci = 0; ci < cams.length; ci++) {
      var cm = cams[ci];
      if (cm.fromPos) maxC = Math.max(maxC, Math.abs(cm.fromPos[0]) + 10, Math.abs(cm.fromPos[2]) + 10);
      if (cm.toPos) maxC = Math.max(maxC, Math.abs(cm.toPos[0]) + 10, Math.abs(cm.toPos[2]) + 10);
    }
    return clamp(maxC, 16, 180);
  }

  // ─── Scene Draw List Builder (Hierarchical 4x4 Rigs) ─────────────────
  function buildDrawList(scene, t) {
    var items = [];
    var extent = estimateSceneExtent(scene);
    var groundRgb = hexToRgb01(scene.groundColor, [0.74, 0.78, 0.82]);
    var roadRgb = tint01(groundRgb, 0.91);
    var curbRgb = tint01(groundRgb, 1.05);

    function pushGeo(geo, mat, sx, sy, sz, color, unlit, castShadow) {
      items.push({
        geo: geo,
        model: mat4Mul(mat, mat4Scale(sx, sy, sz)),
        color: color,
        unlit: Boolean(unlit),
        castShadow: castShadow !== false,
      });
    }

    // 1. Matte Studio Ground Plane (+ subtle avenue strip for large scenes)
    var groundSpan = Math.max(120, extent * 5.0);
    pushGeo('box', mat4Translate(0, -1.0, 0), groundSpan, 2.0, groundSpan, groundRgb, false, false);
    if (extent >= 28) {
      var roadW = clamp(extent * 0.48, 16, 36);
      pushGeo('box', mat4Translate(0, 0.03, 0), groundSpan * 0.8, 0.06, roadW, roadRgb, false, false);
      pushGeo('box', mat4Translate(0, 0.18, -roadW * 0.56), groundSpan * 0.8, 0.36, 3.6, curbRgb, false, true);
      pushGeo('box', mat4Translate(0, 0.18,  roadW * 0.56), groundSpan * 0.8, 0.36, 3.6, curbRgb, false, true);
    }

    // 2. Multi-Archetype Characters
    var actorMatrices = {};
    var chars = scene.characters || [];
    for (var ci = 0; ci < chars.length; ci++) {
      var ch = chars[ci];
      var st = sampleKeyframes(ch.keyframes, t);
      if (st.scale <= 0.01) continue;
      var arch = ch.archetype || 'human';
      var baseRgb = hexToRgb01(ch.color, [0.85, 0.30, 0.28]);
      var darkRgb = tint01(baseRgb, 0.80);
      var lightRgb = tint01(baseRgb, 1.15);

      var h = clamp(ch.height || (arch === 'mech' ? 18 : arch === 'quadruped' ? 9 : arch === 'vehicle' ? 3.2 : 1.72), 0.4, 160) * st.scale;

      if (arch === 'mech') {
        var unit = h / 40.0;
        var phase = st.walkPhase * (1.0 / Math.max(0.35, unit * 0.85));
        var walkWeight = clamp(1.0 - st.stanceWide * 1.4, 0.0, 1.0) * (st.speed > 0.15 ? 1.0 : 0.0);
        var lStride = Math.sin(phase) * 0.46 * walkWeight;
        var rStride = -Math.sin(phase) * 0.46 * walkWeight;
        var lKnee = Math.max(0, -Math.cos(phase)) * 0.40 * walkWeight + st.crouch * 0.58;
        var rKnee = Math.max(0,  Math.cos(phase)) * 0.40 * walkWeight + st.crouch * 0.58;

        var thighLen = 9.6 * unit, shinLen = 9.6 * unit, footH = 2.4 * unit;
        var lVert = thighLen * Math.cos(lStride - st.crouch * 0.30) + shinLen * Math.cos(lStride - st.crouch * 0.30 + lKnee) + footH;
        var rVert = thighLen * Math.cos(rStride - st.crouch * 0.30) + shinLen * Math.cos(rStride - st.crouch * 0.30 + rKnee) + footH;
        var hipY = Math.max(0, st.y) + Math.max(lVert, rVert);

        var root = mat4Mul(mat4Translate(st.x, 0, st.z), mat4RotY(st.yaw));
        var pelvisM = mat4Mul(root, mat4Translate(0, hipY, 0));
        actorMatrices[ch.id] = { mat: pelvisM, height: h };

        // Pelvis
        pushGeo('box', pelvisM, 9.6 * unit, 4.2 * unit, 6.2 * unit, darkRgb, false, true);

        // Grounded Hierarchical Legs
        var legs = [
          { side: -1, hipPitch: lStride - st.crouch * 0.30, knee: lKnee },
          { side:  1, hipPitch: rStride - st.crouch * 0.30, knee: rKnee },
        ];
        for (var li = 0; li < legs.length; li++) {
          var lg = legs[li];
          var hipOffX = lg.side * (3.3 + st.stanceWide * 1.7) * unit;
          var hipOffZ = lg.side * st.stanceWide * 1.4 * unit;
          var thighPiv = mat4Mul(mat4Mul(pelvisM, mat4Translate(hipOffX, -1.2 * unit, hipOffZ)), mat4RotX(lg.hipPitch));
          pushGeo('box', mat4Mul(thighPiv, mat4Translate(0, -thighLen * 0.5, 0)), 4.4 * unit, thighLen, 4.8 * unit, baseRgb, false, true);
          var kneePiv = mat4Mul(mat4Mul(thighPiv, mat4Translate(0, -thighLen, 0)), mat4RotX(lg.knee));
          pushGeo('box', mat4Mul(kneePiv, mat4Translate(0, -shinLen * 0.5, 0)), 4.9 * unit, shinLen, 5.6 * unit, darkRgb, false, true);
          var anklePiv = mat4Mul(mat4Mul(kneePiv, mat4Translate(0, -shinLen, 0)), mat4RotX(-(lg.hipPitch + lg.knee)));
          pushGeo('box', mat4Mul(anklePiv, mat4Translate(0, -footH * 0.5, 1.2 * unit)), 5.6 * unit, footH, 8.6 * unit, darkRgb, false, true);
        }

        // Upper Torso + Thruster + Wedge Head + Bright Visor
        var torsoM = mat4Mul(pelvisM, mat4Translate(0, 2.2 * unit, 0));
        torsoM = mat4Mul(torsoM, mat4RotY(st.torsoYaw));
        torsoM = mat4Mul(torsoM, mat4RotX(st.torsoPitch));
        torsoM = mat4Mul(torsoM, mat4RotZ(st.roll));
        pushGeo('box', mat4Mul(torsoM, mat4Translate(0, 5.8 * unit, 0)), 14.8 * unit, 11.4 * unit, 8.6 * unit, baseRgb, false, true);
        pushGeo('box', mat4Mul(torsoM, mat4Translate(0, 6.2 * unit, -5.6 * unit)), 8.6 * unit, 8.4 * unit, 4.0 * unit, darkRgb, false, true);
        pushGeo('box', mat4Mul(torsoM, mat4Translate(0, 13.8 * unit, 0.5 * unit)), 4.8 * unit, 4.5 * unit, 5.2 * unit, lightRgb, false, true);
        pushGeo('box', mat4Mul(torsoM, mat4Translate(0, 14.0 * unit, 3.2 * unit)), 3.9 * unit, 1.3 * unit, 0.7 * unit, [0.76, 0.90, 1.0], true, false);

        // Articulated Arms
        var arms = [{ side: -1, cfg: st.lArm }, { side: 1, cfg: st.rArm }];
        for (var ai = 0; ai < arms.length; ai++) {
          var arm = arms[ai];
          var sh = mat4Mul(torsoM, mat4Translate(arm.side * 9.8 * unit, 9.5 * unit, 0));
          pushGeo('box', mat4Mul(sh, mat4Translate(0, 0.4 * unit, 0)), 5.4 * unit, 5.4 * unit, 7.2 * unit, lightRgb, false, true);
          sh = mat4Mul(mat4Mul(sh, mat4RotX(arm.cfg[0])), mat4RotZ(arm.cfg[1]));
          pushGeo('box', mat4Mul(sh, mat4Translate(0, -4.4 * unit, 0)), 3.8 * unit, 8.8 * unit, 3.8 * unit, darkRgb, false, true);
          var elb = mat4Mul(mat4Mul(sh, mat4Translate(0, -8.8 * unit, 0)), mat4RotX(arm.cfg[2]));
          pushGeo('box', mat4Mul(elb, mat4Translate(0, -4.6 * unit, 0)), 4.4 * unit, 9.2 * unit, 4.6 * unit, baseRgb, false, true);
          pushGeo('box', mat4Mul(elb, mat4Translate(0, -10.2 * unit, 0.3 * unit)), 4.8 * unit, 4.2 * unit, 5.0 * unit, darkRgb, false, true);
        }
      } else if (arch === 'quadruped') {
        var qLen = clamp(ch.length || h * 3.4, 1.4, 200) * st.scale;
        var qWid = clamp(ch.width || h * 0.92, 0.6, 80) * st.scale;
        var bodyLen = qLen * 0.36;
        var bodyH = h * 0.56;
        var sideFactor = clamp(Math.abs(Math.sin(st.roll)), 0, 1);
        var standCenterY = h * 0.56;
        var sideCenterY = qWid * 0.54;
        var bobY = st.airborne ? 0 : Math.abs(Math.sin(st.walkPhase)) * (h * 0.035) * (1.0 - sideFactor) * (st.speed > 0.1 ? 1 : 0);
        var centerY = Math.max(0, st.y) + lerp(standCenterY, sideCenterY, sideFactor) + bobY;

        var qRoot = mat4Translate(st.x, centerY, st.z);
        qRoot = mat4Mul(qRoot, mat4RotY(st.yaw));
        qRoot = mat4Mul(qRoot, mat4RotZ(st.roll));
        qRoot = mat4Mul(qRoot, mat4RotX(st.pitch));
        actorMatrices[ch.id] = { mat: qRoot, height: h };

        // Main Torso + Chest Hump
        pushGeo('box', qRoot, qWid, bodyH, bodyLen, baseRgb, false, true);
        pushGeo('box', mat4Mul(qRoot, mat4Translate(0, bodyH * 0.14, bodyLen * 0.28)), qWid * 1.05, bodyH * 0.92, bodyLen * 0.46, baseRgb, false, true);

        // 5 Dorsal Spine Plates
        for (var fi = 0; fi < 5; fi++) {
          var fz = bodyLen * 0.35 - fi * (bodyLen * 0.18);
          var fh = h * (0.20 - Math.abs(fi - 1.6) * 0.028);
          pushGeo('box', mat4Mul(qRoot, mat4Translate(0, bodyH * 0.5 + fh * 0.42, fz)), qWid * 0.21, fh, bodyLen * 0.11, darkRgb, false, true);
        }

        // Neck + Skull + Hinged Jaw (+Z forward)
        var neckLen = qLen * 0.15;
        var neckM = mat4Mul(mat4Mul(qRoot, mat4Translate(0, bodyH * 0.24, bodyLen * 0.5 + neckLen * 0.38)), mat4RotX(-0.14));
        pushGeo('box', neckM, qWid * 0.68, bodyH * 0.64, neckLen, baseRgb, false, true);

        var headLen = qLen * 0.19;
        var headPiv = mat4Mul(neckM, mat4Translate(0, bodyH * 0.08, neckLen * 0.52));
        var jawAngle = clamp(st.jawOpen, 0, 1) * 0.52;
        var upperJaw = mat4Mul(headPiv, mat4RotX(-jawAngle * 0.34));
        pushGeo('box', mat4Mul(upperJaw, mat4Translate(0, bodyH * 0.13, headLen * 0.42)), qWid * 0.62, bodyH * 0.38, headLen, baseRgb, false, true);
        pushGeo('box', mat4Mul(upperJaw, mat4Translate(-qWid * 0.32, bodyH * 0.20, headLen * 0.30)), qWid * 0.05, bodyH * 0.09, headLen * 0.24, lightRgb, false, false);
        pushGeo('box', mat4Mul(upperJaw, mat4Translate( qWid * 0.32, bodyH * 0.20, headLen * 0.30)), qWid * 0.05, bodyH * 0.09, headLen * 0.24, lightRgb, false, false);
        var lowerJaw = mat4Mul(headPiv, mat4RotX(jawAngle));
        pushGeo('box', mat4Mul(lowerJaw, mat4Translate(0, -bodyH * 0.13, headLen * 0.36)), qWid * 0.52, bodyH * 0.22, headLen * 0.86, darkRgb, false, true);

        // 4 Articulated Limbs + Grounded Feet
        var swingAmp = (st.airborne || sideFactor > 0.55 || st.speed < 0.1) ? 0.12 : 0.42;
        var qLegA = standCenterY * 0.52, qLegB = standCenterY * 0.48;
        var qLimbs = [
          { x: -qWid * 0.60, z:  bodyLen * 0.32, w: qWid * 0.32, sw:  Math.sin(st.walkPhase) * swingAmp },
          { x:  qWid * 0.60, z:  bodyLen * 0.32, w: qWid * 0.32, sw: -Math.sin(st.walkPhase) * swingAmp },
          { x: -qWid * 0.62, z: -bodyLen * 0.32, w: qWid * 0.38, sw: -Math.sin(st.walkPhase) * swingAmp },
          { x:  qWid * 0.62, z: -bodyLen * 0.32, w: qWid * 0.38, sw:  Math.sin(st.walkPhase) * swingAmp },
        ];
        for (var qli = 0; qli < qLimbs.length; qli++) {
          var lm = qLimbs[qli];
          var hip = mat4Mul(mat4Mul(qRoot, mat4Translate(lm.x, -bodyH * 0.14, lm.z)), mat4RotX(lm.sw));
          pushGeo('box', mat4Mul(hip, mat4Translate(0, -qLegA * 0.5, 0)), lm.w, qLegA, lm.w * 1.12, darkRgb, false, true);
          var knee = mat4Mul(mat4Mul(hip, mat4Translate(0, -qLegA, 0)), mat4RotX(-lm.sw * 0.65));
          pushGeo('box', mat4Mul(knee, mat4Translate(0, -qLegB * 0.5, lm.w * 0.12)), lm.w * 0.88, qLegB, lm.w * 1.05, baseRgb, false, true);
          pushGeo('box', mat4Mul(knee, mat4Translate(0, -qLegB + h * 0.05, lm.w * 0.38)), lm.w * 1.12, h * 0.12, lm.w * 1.45, darkRgb, false, true);
        }

        // 4-Segment Cascading Whip Tail (-Z backward)
        var tailPiv = mat4Mul(qRoot, mat4Translate(0, -bodyH * 0.05, -bodyLen * 0.49));
        var segLen = (qLen * 0.42) / 4.0;
        for (var ti = 0; ti < 4; ti++) {
          var segYaw = st.tailYaw * (0.40 + ti * 0.16);
          tailPiv = mat4Mul(mat4Mul(tailPiv, mat4RotY(segYaw)), mat4RotX(0.06 - ti * 0.02));
          var taper = 1.0 - ti * 0.21;
          pushGeo('box', mat4Mul(tailPiv, mat4Translate(0, 0, -segLen * 0.5)), qWid * 0.56 * taper, bodyH * 0.50 * taper, segLen * 1.06, ti % 2 === 0 ? baseRgb : darkRgb, false, true);
          if (ti < 3) {
            pushGeo('box', mat4Mul(tailPiv, mat4Translate(0, bodyH * 0.28 * taper, -segLen * 0.5)), qWid * 0.13 * taper, h * 0.10 * taper, segLen * 0.30, darkRgb, false, true);
          }
          tailPiv = mat4Mul(tailPiv, mat4Translate(0, 0, -segLen));
        }
      } else if (arch === 'vehicle') {
        var vLen = clamp(ch.length || h * 2.8, 1.4, 120) * st.scale;
        var vWid = clamp(ch.width || h * 0.9, 0.7, 50) * st.scale;
        var vRoot = mat4Translate(st.x, Math.max(0, st.y), st.z);
        vRoot = mat4Mul(mat4Mul(mat4Mul(vRoot, mat4RotY(st.yaw)), mat4RotX(st.pitch)), mat4RotZ(st.roll));
        actorMatrices[ch.id] = { mat: vRoot, height: h };
        pushGeo('box', mat4Mul(vRoot, mat4Translate(0, h * 0.34, 0)), vWid, h * 0.48, vLen, baseRgb, false, true);
        pushGeo('box', mat4Mul(vRoot, mat4Translate(0, h * 0.72, -vLen * 0.06)), vWid * 0.86, h * 0.34, vLen * 0.54, lightRgb, false, true);
        pushGeo('box', mat4Mul(vRoot, mat4Translate(0, h * 0.70, vLen * 0.22)), vWid * 0.82, h * 0.22, vLen * 0.06, darkRgb, false, false);
        var wOffX = vWid * 0.46, wOffZ = vLen * 0.32, wR = h * 0.22;
        var wheels = [[-wOffX, wOffZ], [wOffX, wOffZ], [-wOffX, -wOffZ], [wOffX, -wOffZ]];
        for (var wi = 0; wi < wheels.length; wi++) {
          pushGeo('box', mat4Mul(vRoot, mat4Translate(wheels[wi][0], wR, wheels[wi][1])), vWid * 0.16, wR * 2, wR * 2, darkRgb, false, true);
        }
      } else {
        // Strict SKILL.md Human Whitebox: smooth sphere head + smooth cylinder torso, identical color, zero limbs/facial features
        var rad = clamp(ch.radius || Math.min(0.45, h * 0.14), 0.12, 20) * st.scale;
        var torsoH = h * 0.70;
        var headD = rad * 1.90;
        var walkLean = clamp(st.speed * 0.035, 0, 0.08);
        var hRoot = mat4Translate(st.x, Math.max(0, st.y), st.z);
        hRoot = mat4Mul(mat4Mul(hRoot, mat4RotY(st.yaw)), mat4RotX(st.pitch + walkLean));
        actorMatrices[ch.id] = { mat: hRoot, height: h };
        pushGeo('cylinder', mat4Mul(hRoot, mat4Translate(0, torsoH * 0.5, 0)), rad * 2.0, torsoH, rad * 2.0, baseRgb, false, true);
        pushGeo('sphere', mat4Mul(hRoot, mat4Translate(0, torsoH + headD * 0.54, 0)), headD, headD, headD, baseRgb, false, true);
      }
    }

    // 3. Environment Objects, Doors, Breakable Blocks & Shockwave Rings
    var objs = scene.objects || [];
    for (var oi = 0; oi < objs.length; oi++) {
      var obj = objs[oi];
      var ost = sampleKeyframes(obj.keyframes, t);
      if (ost.scale <= 0.01) continue;
      var sx = clamp((obj.size ? obj.size[0] : 1) * ost.scale, 0.05, 220);
      var sy = clamp((obj.size ? obj.size[1] : 1) * ost.scale, 0.05, 220);
      var sz = clamp((obj.size ? obj.size[2] : 1) * ost.scale, 0.05, 220);
      var oRgb = hexToRgb01(obj.color, [0.60, 0.65, 0.72]);
      var om;
      if (obj.attachTo && actorMatrices[obj.attachTo]) {
        var host = actorMatrices[obj.attachTo];
        var off = obj.attachOffset || [0.35, host.height * 0.55, 0.35];
        om = mat4Mul(host.mat, mat4Translate(off[0], off[1], off[2]));
      } else {
        om = mat4Translate(ost.x, ost.y, ost.z);
        om = mat4Mul(mat4Mul(mat4Mul(om, mat4RotY(ost.yaw)), mat4RotX(ost.pitch)), mat4RotZ(ost.roll));
      }

      if (obj.shape === 'ring') {
        var radius = Math.max(sx, sz) * 0.5;
        var ringY = Math.max(0.25, ost.y || 0.25);
        var rm = mat4Translate(ost.x, ringY, ost.z);
        pushGeo('ring', rm, radius, Math.max(0.18, sy), radius, oRgb, true, false);
      } else if (obj.shape === 'cylinder') {
        var cd = Math.max(sx, sz);
        pushGeo('cylinder', mat4Mul(om, mat4Translate(0, sy * 0.5, 0)), cd, sy, cd, oRgb, false, true);
      } else if (obj.shape === 'sphere') {
        var sd = Math.max(sx, sy, sz);
        pushGeo('sphere', mat4Mul(om, mat4Translate(0, sd * 0.5, 0)), sd, sd, sd, oRgb, false, true);
      } else {
        pushGeo('box', mat4Mul(om, mat4Translate(0, sy * 0.5, 0)), sx, sy, sz, oRgb, false, true);
        if (sy >= 26 && Math.abs(ost.pitch) < 0.05 && Math.abs(ost.roll) < 0.05 && !obj.attachTo) {
          pushGeo('box', mat4Mul(om, mat4Translate(0, sy + 1.8, 0)), sx * 0.72, 3.6, sz * 0.72, tint01(oRgb, 0.93), false, true);
        }
      }
    }

    return { items: items, extent: extent };
  }

  function evaluateCamera(scene, t, overrideCam) {
    if (overrideCam) return overrideCam;
    var cams = scene.cameras || [];
    var cut = cams[cams.length - 1];
    for (var i = 0; i < cams.length; i++) {
      if (t >= cams[i].startSec && t < cams[i].endSec) { cut = cams[i]; break; }
    }
    if (!cut) {
      return { pos: [0, 3.2, 8.0], lookAt: [0, 1.2, 0], fov: 48, shotId: 'Camera_01' };
    }
    var span = Math.max(1e-4, cut.endSec - cut.startSec);
    var u = smoothstep((t - cut.startSec) / span);
    return {
      shotId: cut.id || ('Shot_' + (cams.indexOf(cut) + 1)),
      shotLabel: cut.label || cut.id || ('镜头 ' + (cams.indexOf(cut) + 1)),
      pos: [
        lerp(cut.fromPos[0], cut.toPos[0], u),
        lerp(cut.fromPos[1], cut.toPos[1], u),
        lerp(cut.fromPos[2], cut.toPos[2], u),
      ],
      lookAt: [
        lerp(cut.fromLookAt[0], cut.toLookAt[0], u),
        lerp(cut.fromLookAt[1], cut.toLookAt[1], u),
        lerp(cut.fromLookAt[2], cut.toLookAt[2], u),
      ],
      fov: clamp(cut.fov || 48, 22, 80),
    };
  }

  // ─── WebGL2 Shaders ──────────────────────────────────────────────────
  var SHADOW_VS = '#version 300 es\\n' +
    'layout(location=0) in vec3 aPos;\\n' +
    'uniform mat4 uLightVP;\\n' +
    'uniform mat4 uModel;\\n' +
    'void main(){ gl_Position = uLightVP * uModel * vec4(aPos, 1.0); }';
  var SHADOW_FS = '#version 300 es\\nprecision highp float;\\nvoid main(){}';

  var MAIN_VS = '#version 300 es\\n' +
    'layout(location=0) in vec3 aPos;\\n' +
    'layout(location=1) in vec3 aNorm;\\n' +
    'uniform mat4 uViewProj;\\n' +
    'uniform mat4 uLightVP;\\n' +
    'uniform mat4 uModel;\\n' +
    'out vec3 vWorldPos;\\n' +
    'out vec3 vWorldNorm;\\n' +
    'out vec4 vLightSpace;\\n' +
    'void main(){\\n' +
    '  vec4 wp = uModel * vec4(aPos, 1.0);\\n' +
    '  vWorldPos = wp.xyz;\\n' +
    '  vWorldNorm = normalize(mat3(uModel) * aNorm);\\n' +
    '  vLightSpace = uLightVP * wp;\\n' +
    '  gl_Position = uViewProj * wp;\\n' +
    '}';

  var MAIN_FS = '#version 300 es\\n' +
    'precision highp float;\\n' +
    'in vec3 vWorldPos;\\n' +
    'in vec3 vWorldNorm;\\n' +
    'in vec4 vLightSpace;\\n' +
    'uniform vec3 uColor;\\n' +
    'uniform float uUnlit;\\n' +
    'uniform vec3 uCamPos;\\n' +
    'uniform vec3 uFogColor;\\n' +
    'uniform float uFogStart;\\n' +
    'uniform float uFogEnd;\\n' +
    'uniform vec3 uLightDir;\\n' +
    'uniform sampler2D uShadowMap;\\n' +
    'out vec4 fragColor;\\n' +
    'float calcShadow(vec4 lsPos, vec3 N, vec3 L){\\n' +
    '  vec3 proj = lsPos.xyz / lsPos.w * 0.5 + 0.5;\\n' +
    '  if(proj.x<0.01||proj.x>0.99||proj.y<0.01||proj.y>0.99||proj.z>1.0) return 1.0;\\n' +
    '  float ndl = max(dot(N, L), 0.0);\\n' +
    '  float bias = max(0.0020 * (1.0 - ndl), 0.0008);\\n' +
    '  vec2 texel = vec2(1.0 / 2048.0);\\n' +
    '  float lit = 0.0;\\n' +
    '  for(int x=-1;x<=1;x++){\\n' +
    '    for(int y=-1;y<=1;y++){\\n' +
    '      float d = texture(uShadowMap, proj.xy + vec2(float(x), float(y)) * texel).r;\\n' +
    '      lit += (proj.z - bias <= d) ? 1.0 : 0.0;\\n' +
    '    }\\n' +
    '  }\\n' +
    '  return lit / 9.0;\\n' +
    '}\\n' +
    'void main(){\\n' +
    '  vec3 N = normalize(vWorldNorm);\\n' +
    '  vec3 L = normalize(uLightDir);\\n' +
    '  vec3 fillDir = normalize(vec3(0.62, 0.38, -0.46));\\n' +
    '  vec3 col = uColor;\\n' +
    '  if(uUnlit < 0.5){\\n' +
    '    float ndl = max(dot(N, L), 0.0);\\n' +
    '    float fill = max(dot(N, fillDir), 0.0);\\n' +
    '    float hemi = N.y * 0.5 + 0.5;\\n' +
    '    vec3 ambient = mix(vec3(0.48, 0.52, 0.58), vec3(0.78, 0.84, 0.90), hemi);\\n' +
    '    float sh = calcShadow(vLightSpace, N, L);\\n' +
    '    vec3 lightSum = ambient * 0.62 + vec3(0.98, 0.96, 0.93) * (ndl * 0.58 * mix(0.32, 1.0, sh)) + vec3(0.78, 0.85, 0.94) * (fill * 0.16);\\n' +
    '    col = uColor * lightSum;\\n' +
    '    float gAo = smoothstep(0.0, 2.0, vWorldPos.y);\\n' +
    '    col *= mix(0.88, 1.0, gAo);\\n' +
    '  }\\n' +
    '  float dist = length(vWorldPos - uCamPos);\\n' +
    '  float fog = clamp((dist - uFogStart) / max(10.0, uFogEnd - uFogStart), 0.0, 0.68);\\n' +
    '  col = mix(col, uFogColor, fog);\\n' +
    '  col = pow(clamp(col, 0.0, 1.0), vec3(0.95));\\n' +
    '  fragColor = vec4(col, 1.0);\\n' +
    '}';

  var SKY_VS = '#version 300 es\\n' +
    'out vec2 vUv;\\n' +
    'void main(){\\n' +
    '  vec2 p[3] = vec2[3](vec2(-1.0,-1.0), vec2(3.0,-1.0), vec2(-1.0,3.0));\\n' +
    '  vUv = p[gl_VertexID] * 0.5 + 0.5;\\n' +
    '  gl_Position = vec4(p[gl_VertexID], 0.9999, 1.0);\\n' +
    '}';
  var SKY_FS = '#version 300 es\\n' +
    'precision highp float;\\n' +
    'in vec2 vUv;\\n' +
    'uniform vec3 uSkyTop;\\n' +
    'uniform vec3 uSkyHorizon;\\n' +
    'out vec4 fragColor;\\n' +
    'void main(){\\n' +
    '  float t = smoothstep(0.18, 0.95, vUv.y);\\n' +
    '  fragColor = vec4(mix(uSkyHorizon, uSkyTop, t), 1.0);\\n' +
    '}';

  function compileShader(gl, type, src) {
    var sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      throw new Error('Shader compile error: ' + gl.getShaderInfoLog(sh));
    }
    return sh;
  }
  function createProgram(gl, vs, fs) {
    var p = gl.createProgram();
    gl.attachShader(p, compileShader(gl, gl.VERTEX_SHADER, vs));
    gl.attachShader(p, compileShader(gl, gl.FRAGMENT_SHADER, fs));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
      throw new Error('Program link error: ' + gl.getProgramInfoLog(p));
    }
    return p;
  }

  function ClayRenderer(canvas) {
    this.canvas = canvas;
    var gl = canvas.getContext('webgl2', { antialias: true, alpha: false, depth: true, preserveDrawingBuffer: true });
    if (!gl) throw new Error('WebGL2 unavailable');
    this.gl = gl;
    this.shadowProg = createProgram(gl, SHADOW_VS, SHADOW_FS);
    this.mainProg = createProgram(gl, MAIN_VS, MAIN_FS);
    this.skyProg = createProgram(gl, SKY_VS, SKY_FS);
    this.meshes = {
      box: this._uploadMesh(createUnitBoxGeometry()),
      sphere: this._uploadMesh(createUnitSphereGeometry(16, 24)),
      cylinder: this._uploadMesh(createUnitCylinderGeometry(24)),
      ring: this._uploadMesh(createUnitRingGeometry(48)),
    };
    this.skyVao = gl.createVertexArray();
    this.shadowSize = 2048;
    this.shadowTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.shadowTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.DEPTH_COMPONENT24, this.shadowSize, this.shadowSize, 0, gl.DEPTH_COMPONENT, gl.UNSIGNED_INT, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.shadowFbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.shadowFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, this.shadowTex, 0);
    gl.drawBuffers([gl.NONE]);
    gl.readBuffer(gl.NONE);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    var ld = [-0.45, 0.85, 0.52];
    var lLen = Math.hypot(ld[0], ld[1], ld[2]);
    this.lightDir = [ld[0] / lLen, ld[1] / lLen, ld[2] / lLen];
  }

  ClayRenderer.prototype._uploadMesh = function (geo) {
    var gl = this.gl;
    var vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    var pb = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, pb);
    gl.bufferData(gl.ARRAY_BUFFER, geo.pos, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
    var nb = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, nb);
    gl.bufferData(gl.ARRAY_BUFFER, geo.norm, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);
    return { vao: vao, count: geo.count };
  };

  ClayRenderer.prototype.render = function (scene, t, overrideCam) {
    var gl = this.gl;
    var built = buildDrawList(scene, t);
    var items = built.items;
    var extent = built.extent;
    var cam = evaluateCamera(scene, t, overrideCam);

    var skyTop = hexToRgb01(scene.skyColor, [0.83, 0.88, 0.93]);
    var skyHorizon = [
      clamp(skyTop[0] + 0.08, 0, 1),
      clamp(skyTop[1] + 0.06, 0, 1),
      clamp(skyTop[2] + 0.04, 0, 1),
    ];

    // Dynamic orthographic light frustum scaled to scene extent
    var shadowSpan = clamp(extent * 1.15, 16, 145);
    var lightDist = shadowSpan * 1.45;
    var lightPos = [this.lightDir[0] * lightDist, this.lightDir[1] * lightDist, this.lightDir[2] * lightDist];
    var lightView = mat4LookAt(lightPos, [0, extent * 0.12, 0], [0, 1, 0]);
    var lightProj = mat4Ortho(-shadowSpan, shadowSpan, -shadowSpan * 0.85, shadowSpan * 0.95, 2.0, lightDist * 2.8);
    var lightVP = mat4Mul(lightProj, lightView);

    // Pass 1: Shadow Depth Map
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.shadowFbo);
    gl.viewport(0, 0, this.shadowSize, this.shadowSize);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LESS);
    gl.enable(gl.CULL_FACE);
    gl.cullFace(gl.BACK);
    gl.enable(gl.POLYGON_OFFSET_FILL);
    gl.polygonOffset(2.5, 4.0);
    gl.clear(gl.DEPTH_BUFFER_BIT);

    gl.useProgram(this.shadowProg);
    var uLightVP_s = gl.getUniformLocation(this.shadowProg, 'uLightVP');
    var uModel_s = gl.getUniformLocation(this.shadowProg, 'uModel');
    gl.uniformMatrix4fv(uLightVP_s, false, lightVP);
    for (var si = 0; si < items.length; si++) {
      var sit = items[si];
      if (!sit.castShadow) continue;
      var sm = this.meshes[sit.geo];
      gl.bindVertexArray(sm.vao);
      gl.uniformMatrix4fv(uModel_s, false, sit.model);
      gl.drawArrays(gl.TRIANGLES, 0, sm.count);
    }
    gl.disable(gl.POLYGON_OFFSET_FILL);

    // Pass 2: Main Clay Beauty Pass
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.clearColor(skyHorizon[0], skyHorizon[1], skyHorizon[2], 1.0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.useProgram(this.skyProg);
    gl.uniform3fv(gl.getUniformLocation(this.skyProg, 'uSkyTop'), skyTop);
    gl.uniform3fv(gl.getUniformLocation(this.skyProg, 'uSkyHorizon'), skyHorizon);
    gl.bindVertexArray(this.skyVao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LESS);
    gl.enable(gl.CULL_FACE);
    gl.cullFace(gl.BACK);

    var aspect = this.canvas.width / Math.max(1, this.canvas.height);
    var near = clamp(extent * 0.015, 0.25, 2.0);
    var far = Math.max(260, extent * 8.0);
    var proj = mat4Perspective((cam.fov * Math.PI) / 180, aspect, near, far);
    var view = mat4LookAt(cam.pos, cam.lookAt, [0, 1, 0]);
    var viewProj = mat4Mul(proj, view);

    gl.useProgram(this.mainProg);
    gl.uniformMatrix4fv(gl.getUniformLocation(this.mainProg, 'uViewProj'), false, viewProj);
    gl.uniformMatrix4fv(gl.getUniformLocation(this.mainProg, 'uLightVP'), false, lightVP);
    gl.uniform3fv(gl.getUniformLocation(this.mainProg, 'uCamPos'), cam.pos);
    gl.uniform3fv(gl.getUniformLocation(this.mainProg, 'uFogColor'), skyHorizon);
    gl.uniform1f(gl.getUniformLocation(this.mainProg, 'uFogStart'), Math.max(45, extent * 1.45));
    gl.uniform1f(gl.getUniformLocation(this.mainProg, 'uFogEnd'), Math.max(160, extent * 4.5));
    gl.uniform3fv(gl.getUniformLocation(this.mainProg, 'uLightDir'), this.lightDir);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.shadowTex);
    gl.uniform1i(gl.getUniformLocation(this.mainProg, 'uShadowMap'), 0);

    var uModel = gl.getUniformLocation(this.mainProg, 'uModel');
    var uColor = gl.getUniformLocation(this.mainProg, 'uColor');
    var uUnlit = gl.getUniformLocation(this.mainProg, 'uUnlit');
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      var mesh = this.meshes[it.geo];
      gl.bindVertexArray(mesh.vao);
      gl.uniformMatrix4fv(uModel, false, it.model);
      gl.uniform3fv(uColor, it.color);
      gl.uniform1f(uUnlit, it.unlit ? 1.0 : 0.0);
      gl.drawArrays(gl.TRIANGLES, 0, mesh.count);
    }
    gl.bindVertexArray(null);
    return cam;
  };

  globalScope.ClayWebGLEngine = {
    ClayRenderer: ClayRenderer,
    evaluateCamera: evaluateCamera,
    sampleKeyframes: sampleKeyframes,
    estimateSceneExtent: estimateSceneExtent,
  };
})(typeof window !== 'undefined' ? window : globalThis);
`

export function buildEditableClayStudioHtml(title: string, width: number, height: number): string {
  const safeTitle = String(title || 'HappyWan 白模预演可编辑工程').replace(/[<>]/g, '')
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${safeTitle}</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Segoe UI", sans-serif; background: #141922; color: #e5ebf3; height: 100vh; overflow: hidden; display: flex; }
    .main { flex: 1; display: flex; flex-direction: column; min-width: 0; }
    .stage-wrap { flex: 1; display: flex; align-items: center; justify-content: center; padding: 16px; background: #0e131b; min-height: 0; }
    #clay-canvas { max-width: 100%; max-height: 100%; aspect-ratio: ${width} / ${height}; background: #dce6f0; border-radius: 8px; box-shadow: 0 12px 36px rgba(0,0,0,0.45); display: block; cursor: grab; }
    #clay-canvas:active { cursor: grabbing; }
    .transport { padding: 12px 16px; background: #1b2230; border-top: 1px solid #2b3547; display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
    button { background: #2c384e; color: #eef3fa; border: 1px solid #3d4d68; border-radius: 6px; padding: 6px 12px; font-size: 13px; cursor: pointer; }
    button:hover { background: #374660; }
    button.primary { background: #2f74e0; border-color: #3f84ef; }
    button.active { background: #d9483b; border-color: #ef5a4d; }
    input[type="range"] { flex: 1; min-width: 160px; accent-color: #3b82f6; }
    .time-readout { font-variant-numeric: tabular-nums; font-size: 13px; color: #a9b8ce; min-width: 96px; }
    .shot-badge { font-size: 12px; color: #9dc2ff; background: rgba(47,116,224,0.16); border: 1px solid rgba(47,116,224,0.35); padding: 4px 10px; border-radius: 999px; }
    .sidebar { width: 380px; background: #181f2b; border-left: 1px solid #2b3547; display: flex; flex-direction: column; padding: 14px; gap: 10px; }
    .sidebar h2 { font-size: 15px; font-weight: 600; }
    .legend { display: flex; gap: 8px; flex-wrap: wrap; font-size: 12px; color: #c6d2e2; }
    .dot { display: inline-block; width: 10px; height: 10px; border-radius: 3px; margin-right: 4px; vertical-align: middle; }
    .shot-buttons { display: flex; gap: 6px; flex-wrap: wrap; }
    .shot-buttons button { font-size: 12px; padding: 4px 8px; }
    textarea#json-editor { flex: 1; width: 100%; background: #0f141d; color: #cfe0f5; border: 1px solid #2e3b50; border-radius: 6px; padding: 10px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; line-height: 1.45; resize: none; }
    .editor-actions { display: flex; gap: 8px; }
    .status-msg { font-size: 12px; color: #8ee0a8; min-height: 16px; }
    .status-msg.err { color: #ff8e86; }
  </style>
</head>
<body>
  <div class="main">
    <div class="stage-wrap">
      <canvas id="clay-canvas" width="${width}" height="${height}"></canvas>
    </div>
    <div class="transport">
      <button id="btn-play" class="primary">暂停</button>
      <button id="btn-reset">回到 0s</button>
      <input id="scrubber" type="range" min="0" max="12" step="0.01" value="0" />
      <span class="time-readout" id="time-readout">0.00s / 12.00s</span>
      <span class="shot-badge" id="shot-badge">镜头 1</span>
      <button id="btn-orbit">镜头：导演机位</button>
    </div>
  </div>
  <aside class="sidebar">
    <h2>${safeTitle}</h2>
    <div class="legend" id="legend"></div>
    <div class="shot-buttons" id="shot-buttons"></div>
    <textarea id="json-editor" spellcheck="false"></textarea>
    <div class="editor-actions">
      <button id="btn-apply" class="primary">应用 JSON 修改</button>
      <button id="btn-download">导出 scene.json</button>
    </div>
    <div class="status-msg" id="status-msg"></div>
  </aside>
  <script src="scene_data.js"></script>
  <script src="scene_engine.js"></script>
  <script>
    (function () {
      var canvas = document.getElementById('clay-canvas');
      var renderer = new window.ClayWebGLEngine.ClayRenderer(canvas);
      var scene = JSON.parse(JSON.stringify(window.CLAY_SCENE_DATA));
      var currentTime = 0, playing = true, lastTs = performance.now();
      var freeOrbit = false, orbitYaw = 0.22, orbitPitch = 0.28;
      var ext = window.ClayWebGLEngine.estimateSceneExtent(scene);
      var orbitDist = Math.max(12, ext * 1.45);
      var orbitTarget = [0, Math.max(1.5, ext * 0.16), 0];

      var scrubber = document.getElementById('scrubber');
      var timeReadout = document.getElementById('time-readout');
      var shotBadge = document.getElementById('shot-badge');
      var btnPlay = document.getElementById('btn-play');
      var btnReset = document.getElementById('btn-reset');
      var btnOrbit = document.getElementById('btn-orbit');
      var editor = document.getElementById('json-editor');
      var statusMsg = document.getElementById('status-msg');
      var shotButtons = document.getElementById('shot-buttons');
      var legendEl = document.getElementById('legend');

      function refreshUI() {
        scrubber.max = String(scene.durationSec || 8);
        editor.value = JSON.stringify(scene, null, 2);
        legendEl.innerHTML = '';
        (scene.characters || []).forEach(function (c) {
          var sp = document.createElement('span');
          sp.innerHTML = '<i class="dot" style="background:' + c.color + '"></i>' + c.name;
          legendEl.appendChild(sp);
        });
        shotButtons.innerHTML = '';
        (scene.cameras || []).forEach(function (s, idx) {
          var b = document.createElement('button');
          b.textContent = (s.label || ('镜头 ' + (idx + 1))) + ' (' + s.startSec + 's)';
          b.onclick = function () {
            freeOrbit = false; btnOrbit.classList.remove('active'); btnOrbit.textContent = '镜头：导演机位';
            currentTime = s.startSec + 0.01;
          };
          shotButtons.appendChild(b);
        });
      }
      refreshUI();

      btnPlay.onclick = function () { playing = !playing; btnPlay.textContent = playing ? '暂停' : '播放'; lastTs = performance.now(); };
      btnReset.onclick = function () { currentTime = 0; };
      btnOrbit.onclick = function () {
        freeOrbit = !freeOrbit;
        btnOrbit.classList.toggle('active', freeOrbit);
        btnOrbit.textContent = freeOrbit ? '镜头：自由检查 (拖拽)' : '镜头：导演机位';
      };
      scrubber.oninput = function () { currentTime = parseFloat(scrubber.value) || 0; playing = false; btnPlay.textContent = '播放'; };

      var dragging = false, lastX = 0, lastY = 0;
      canvas.addEventListener('pointerdown', function (e) { if (!freeOrbit) return; dragging = true; lastX = e.clientX; lastY = e.clientY; canvas.setPointerCapture(e.pointerId); });
      canvas.addEventListener('pointermove', function (e) { if (!dragging) return; orbitYaw -= (e.clientX - lastX) * 0.007; orbitPitch = Math.max(0.05, Math.min(1.25, orbitPitch + (e.clientY - lastY) * 0.006)); lastX = e.clientX; lastY = e.clientY; });
      canvas.addEventListener('pointerup', function () { dragging = false; });
      canvas.addEventListener('wheel', function (e) { if (!freeOrbit) return; e.preventDefault(); orbitDist = Math.max(4, Math.min(240, orbitDist + e.deltaY * 0.05)); }, { passive: false });

      document.getElementById('btn-apply').onclick = function () {
        try {
          scene = JSON.parse(editor.value);
          refreshUI();
          statusMsg.className = 'status-msg';
          statusMsg.textContent = '已应用场景修改，可实时预览或导出 JSON。';
        } catch (err) {
          statusMsg.className = 'status-msg err';
          statusMsg.textContent = 'JSON 语法错误：' + err.message;
        }
      };
      document.getElementById('btn-download').onclick = function () {
        var blob = new Blob([JSON.stringify(scene, null, 2)], { type: 'application/json' });
        var a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'scene.json'; a.click(); URL.revokeObjectURL(a.href);
      };

      function tick(now) {
        var dt = Math.min(0.1, (now - lastTs) / 1000);
        lastTs = now;
        var dur = scene.durationSec || 8;
        if (playing) { currentTime += dt; if (currentTime > dur) currentTime = 0; }
        var overrideCam = null;
        if (freeOrbit) {
          var cx = orbitTarget[0] + Math.sin(orbitYaw) * Math.cos(orbitPitch) * orbitDist;
          var cy = orbitTarget[1] + Math.sin(orbitPitch) * orbitDist;
          var cz = orbitTarget[2] + Math.cos(orbitYaw) * Math.cos(orbitPitch) * orbitDist;
          overrideCam = { pos: [cx, cy, cz], lookAt: orbitTarget, fov: 48, shotLabel: '自由检查机位' };
        }
        var cam = renderer.render(scene, currentTime, overrideCam);
        scrubber.value = currentTime.toFixed(2);
        timeReadout.textContent = currentTime.toFixed(2) + 's / ' + dur.toFixed(2) + 's';
        shotBadge.textContent = cam.shotLabel || cam.shotId || '';
        requestAnimationFrame(tick);
      }
      requestAnimationFrame(tick);
    })();
  </script>
</body>
</html>`
}

export async function writeEditableClayProject(
  projectDir: string,
  scene: { title?: string; [key: string]: any },
  width: number,
  height: number,
): Promise<string> {
  await fsp.mkdir(projectDir, { recursive: true })
  const jsonText = JSON.stringify(scene, null, 2)
  await Promise.all([
    fsp.writeFile(path.join(projectDir, 'scene.json'), jsonText, 'utf8'),
    fsp.writeFile(
      path.join(projectDir, 'scene_data.js'),
      `window.CLAY_SCENE_DATA = ${jsonText};\n`,
      'utf8',
    ),
    fsp.writeFile(path.join(projectDir, 'scene_engine.js'), CLAY_WEBGL2_ENGINE_JS, 'utf8'),
    fsp.writeFile(
      path.join(projectDir, 'index.html'),
      buildEditableClayStudioHtml(scene.title || 'HappyWan 白模预演工程', width, height),
      'utf8',
    ),
  ])
  return path.join(projectDir, 'index.html')
}
