"""
Headless Blender 5.x EEVEE Whitebox Scene Driver (scene_from_json_driver.py)
Invoked by Tuotu Drama Studio backend (`blender-clay-engine.ts`):
  Blender -b --factory-startup -P scene_from_json_driver.py -- <driver_args.json>

Features:
- Deterministic right-handed Y-up (+Z South) -> Blender Z-up (-Y South) transform
- Rich clay_kit.py rigs: Drama Blocking Pawns (standing/seated/prone), Articulated Bipedal Mechs,
  Sprawling Quadruped Leviathans, Vehicles, Beveled Architecture & Emissive Practical Lights
- Per-Cut Wild-Wall Occlusion Culling (Hollywood wild-wall removal: never films wall backs!)
- Saves editable .blend project file + renders BLENDER_EEVEE PNG frame sequence
"""
from __future__ import annotations

import json
import math
import os
import sys
from typing import Any, Dict, List, Optional, Sequence, Tuple

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if SCRIPT_DIR not in sys.path:
    sys.path.insert(0, SCRIPT_DIR)

import bpy
import clay_kit as ck


def _clamp(v: float, lo: float, hi: float) -> float:
    return lo if v < lo else (hi if v > hi else v)


def _lerp(a: float, b: float, t: float) -> float:
    return a + (b - a) * t


def _to_b_pos(x: float, y: float, z: float) -> Tuple[float, float, float]:
    """Convert ClayScene (X right, Y up, Z south) -> Blender (X right, Y north, Z up)."""
    return (float(x), -float(z), float(y))


def _actor_yaw_deg(yaw_rad: float) -> float:
    """Convert ClayScene yaw (0 = +Z south, +pi/2 = +X right) -> clay_kit local +X forward yaw."""
    return math.degrees(float(yaw_rad)) - 90.0


def _obj_yaw_deg(yaw_rad: float) -> float:
    """Convert ClayScene object yaw around +Y -> Blender yaw around +Z."""
    return math.degrees(float(yaw_rad))


def _sample_keyframes(kfs: List[Dict[str, Any]], t: float) -> Dict[str, float]:
    if not kfs:
        return {"x": 0.0, "y": 0.0, "z": 0.0, "yaw": 0.0, "pitch": 0.0, "roll": 0.0, "scale": 1.0}
    if len(kfs) == 1 or t <= float(kfs[0].get("t", 0.0)):
        k = kfs[0]
        return {
            "x": float(k.get("x", 0.0)),
            "y": float(k.get("y", 0.0)),
            "z": float(k.get("z", 0.0)),
            "yaw": float(k.get("yaw", 0.0)),
            "pitch": float(k.get("pitch", 0.0)),
            "roll": float(k.get("roll", 0.0)),
            "scale": float(k.get("scale", 1.0)),
        }
    if t >= float(kfs[-1].get("t", 0.0)):
        k = kfs[-1]
        return {
            "x": float(k.get("x", 0.0)),
            "y": float(k.get("y", 0.0)),
            "z": float(k.get("z", 0.0)),
            "yaw": float(k.get("yaw", 0.0)),
            "pitch": float(k.get("pitch", 0.0)),
            "roll": float(k.get("roll", 0.0)),
            "scale": float(k.get("scale", 1.0)),
        }
    for i in range(len(kfs) - 1):
        a, b = kfs[i], kfs[i + 1]
        ta, tb = float(a.get("t", 0.0)), float(b.get("t", 0.0))
        if ta <= t <= tb:
            u = (t - ta) / max(1e-4, tb - ta)
            return {
                "x": _lerp(float(a.get("x", 0.0)), float(b.get("x", 0.0)), u),
                "y": _lerp(float(a.get("y", 0.0)), float(b.get("y", 0.0)), u),
                "z": _lerp(float(a.get("z", 0.0)), float(b.get("z", 0.0)), u),
                "yaw": _lerp(float(a.get("yaw", 0.0)), float(b.get("yaw", 0.0)), u),
                "pitch": _lerp(float(a.get("pitch", 0.0)), float(b.get("pitch", 0.0)), u),
                "roll": _lerp(float(a.get("roll", 0.0)), float(b.get("roll", 0.0)), u),
                "scale": _lerp(float(a.get("scale", 1.0)), float(b.get("scale", 1.0)), u),
            }
    return _sample_keyframes([kfs[-1]], t)


def _darken_hex(hex_str: str, factor: float = 0.68) -> str:
    raw = str(hex_str or "#64748B").strip().lstrip("#")
    if len(raw) == 3:
        raw = "".join(c * 2 for c in raw)
    if len(raw) != 6:
        return "#475569"
    r = int(_clamp(int(raw[0:2], 16) * factor, 0, 255))
    g = int(_clamp(int(raw[2:4], 16) * factor, 0, 255))
    b = int(_clamp(int(raw[4:6], 16) * factor, 0, 255))
    return f"#{r:02X}{g:02X}{b:02X}"


def _lighten_hex(hex_str: str, factor: float = 1.24) -> str:
    raw = str(hex_str or "#64748B").strip().lstrip("#")
    if len(raw) == 3:
        raw = "".join(c * 2 for c in raw)
    if len(raw) != 6:
        return "#94A3B8"
    r = int(_clamp(int(raw[0:2], 16) * factor, 0, 255))
    g = int(_clamp(int(raw[2:4], 16) * factor, 0, 255))
    b = int(_clamp(int(raw[4:6], 16) * factor, 0, 255))
    return f"#{r:02X}{g:02X}{b:02X}"


def _segment_intersects_aabb(
    p0: Tuple[float, float, float],
    p1: Tuple[float, float, float],
    bmin: Tuple[float, float, float],
    bmax: Tuple[float, float, float],
) -> Optional[Tuple[float, float]]:
    """Slab ray-AABB intersection on segment P0 -> P1. Returns (t_enter, t_exit) in [0, 1] or None."""
    tmin, tmax = 0.0, 1.0
    for axis in range(3):
        d = p1[axis] - p0[axis]
        if abs(d) < 1e-6:
            if p0[axis] < bmin[axis] or p0[axis] > bmax[axis]:
                return None
        else:
            inv_d = 1.0 / d
            t1 = (bmin[axis] - p0[axis]) * inv_d
            t2 = (bmax[axis] - p0[axis]) * inv_d
            if t1 > t2:
                t1, t2 = t2, t1
            tmin = max(tmin, t1)
            tmax = min(tmax, t2)
            if tmin > tmax:
                return None
    return (tmin, tmax)


def _compute_rotated_box_aabb(
    center: Tuple[float, float, float],
    dims: Tuple[float, float, float],
    yaw_deg: float,
    pad: float = 0.16,
) -> Tuple[Tuple[float, float, float], Tuple[float, float, float]]:
    rad = math.radians(yaw_deg)
    c, s = abs(math.cos(rad)), abs(math.sin(rad))
    hx = (dims[0] * c + dims[1] * s) * 0.5 + pad
    hy = (dims[0] * s + dims[1] * c) * 0.5 + pad
    hz = dims[2] * 0.5 + pad
    return (
        (center[0] - hx, center[1] - hy, center[2] - hz),
        (center[0] + hx, center[1] + hy, center[2] + hz),
    )


def _apply_mech_arm_pose(rig: Dict[str, bpy.types.Object], sec: float, arm_pose: str) -> None:
    pose = str(arm_pose or "neutral").lower()
    if pose == "charge":
        l_sh, r_sh = (0, -42, 12), (0, -42, -12)
        l_el, r_el = (0, -48, 0), (0, -48, 0)
        fist = 45
    elif pose == "brace":
        l_sh, r_sh = (16, -68, -28), (-16, -68, 28)
        l_el, r_el = (0, -82, 0), (0, -82, 0)
        fist = 70
    elif pose == "grapple":
        l_sh, r_sh = (10, -76, -16), (-10, -76, 16)
        l_el, r_el = (0, -44, 0), (0, -44, 0)
        fist = 55
    elif pose == "punch":
        l_sh, r_sh = (0, -28, 10), (0, -92, -6)
        l_el, r_el = (0, -60, 0), (0, -14, 0)
        fist = 85
    elif pose == "throw":
        l_sh, r_sh = (14, -108, -12), (-14, -108, 12)
        l_el, r_el = (0, -32, 0), (0, -32, 0)
        fist = 35
    else:
        l_sh, r_sh = (0, -16, 6), (0, -16, -6)
        l_el, r_el = (0, -24, 0), (0, -24, 0)
        fist = 25

    ck.key_pose(rig["l_shoulder"], sec, rot_deg=l_sh)
    ck.key_pose(rig["r_shoulder"], sec, rot_deg=r_sh)
    ck.key_pose(rig["l_elbow"], sec, rot_deg=l_el)
    ck.key_pose(rig["r_elbow"], sec, rot_deg=r_el)
    ck.key_pose(rig["l_fingers"], sec, rot_deg=(0, -fist, 0))
    ck.key_pose(rig["r_fingers"], sec, rot_deg=(0, -fist, 0))


def _estimate_extent(scene_data: Dict[str, Any]) -> float:
    max_r = 10.0
    for ch in scene_data.get("characters", []):
        h = float(ch.get("height") or 1.75)
        max_r = max(max_r, h * 1.5)
        for kf in ch.get("keyframes", []):
            max_r = max(max_r, math.hypot(float(kf.get("x", 0.0)), float(kf.get("z", 0.0))) + h)
    for obj in scene_data.get("objects", []):
        sz = obj.get("size") or [1, 1, 1]
        span = max(float(sz[0]), float(sz[1]), float(sz[2]))
        for kf in obj.get("keyframes", []):
            max_r = max(max_r, math.hypot(float(kf.get("x", 0.0)), float(kf.get("z", 0.0))) + span * 0.6)
    return _clamp(max_r, 12.0, 260.0)


def _is_emissive_object(name: str, shape: str) -> float:
    if shape == "ring":
        return 2.4
    low = str(name or "").lower()
    if any(k in low for k in ("灯", "窗", "屏", "雷达", "警报", "光带", "lamp", "light", "window", "screen", "radar", "monitor", "glow", "alarm", "led")):
        return 1.65
    return 0.0


def build_and_render(cfg: Dict[str, Any]) -> None:
    with open(cfg["scene_json_path"], "r", encoding="utf-8") as f:
        scene_data = json.load(f)

    duration_sec = _clamp(float(scene_data.get("durationSec") or 8.0), 2.0, 45.0)
    fps = int(_clamp(int(cfg.get("fps") or 24), 12, 30))
    aspect = str(scene_data.get("aspectRatio") or "9:16").strip()
    eevee_samples = int(_clamp(int(cfg.get("eevee_samples") or 8), 4, 32))

    sky_horizon = str(scene_data.get("skyColor") or "#94A7BA")
    sky_top = _darken_hex(sky_horizon, 0.76)
    ground_hex = str(scene_data.get("groundColor") or "#828D9B")

    ck.init_clay_scene(
        fps=fps,
        duration_sec=duration_sec,
        aspect=aspect,
        base_res=720,
        engine="BLENDER_EEVEE",
        sky_top=sky_top,
        sky_horizon=sky_horizon,
        key_rot_deg=(48.0, 14.0, -30.0),
        key_energy=2.85,
        fill_energy=1.35,
        eevee_samples=eevee_samples,
    )

    extent = _estimate_extent(scene_data)
    ground_size = max(120.0, extent * 5.0)
    m_ground = ck.make_clay_material("Mat_StudioGround", ground_hex, roughness=0.82)
    ck.add_box("Studio_Ground", (ground_size, ground_size, 1.0), (0.0, 0.0, -0.5), mat=m_ground, bevel=0.0)

    # 1. Build Characters & Animate Keyframes
    actor_attach_hosts: Dict[str, Tuple[bpy.types.Object, float]] = {}
    actors_meta: List[Dict[str, Any]] = []

    for c_idx, ch in enumerate(scene_data.get("characters", [])):
        cid = str(ch.get("id") or f"actor_{c_idx + 1}")
        cname = str(ch.get("name") or cid)
        color = str(ch.get("color") or "#E05252")
        arch = str(ch.get("archetype") or "human").lower()
        kfs = sorted(ch.get("keyframes") or [{"t": 0.0, "x": 0.0, "y": 0.0, "z": 0.0}], key=lambda k: float(k.get("t", 0.0)))
        k0 = kfs[0]
        p0 = _to_b_pos(k0.get("x", 0.0), k0.get("y", 0.0), k0.get("z", 0.0))
        y0 = _actor_yaw_deg(k0.get("yaw", 0.0))

        if arch == "mech":
            h = _clamp(float(ch.get("height") or 36.0), 4.0, 120.0)
            rig = ck.create_biped_mech_rig(
                name=f"Mech_{c_idx}_{cid}",
                color_hex=color,
                dark_hex=_darken_hex(color, 0.62),
                light_hex=_lighten_hex(color, 1.25),
                eye_hex="#38BDF8",
                height=h,
                loc=p0,
                yaw_deg=y0,
            )
            actor_attach_hosts[cid] = (rig["torso"], h)
            for kf in kfs:
                t = float(kf.get("t", 0.0))
                bp = _to_b_pos(kf.get("x", 0.0), max(0.0, float(kf.get("y", 0.0))), kf.get("z", 0.0))
                byaw = _actor_yaw_deg(kf.get("yaw", 0.0))
                sc = max(0.001, float(kf.get("scale", 1.0)))
                ck.key_pose(rig["root"], t, loc=bp, rot_deg=(0.0, 0.0, byaw), scale=(sc, sc, sc))
                wp = float(kf.get("walkPhase", 0.0))
                stride = math.sin(wp * 2.2) * 22.0
                ck.key_pose(rig["l_hip"], t, rot_deg=(0.0, stride, 0.0))
                ck.key_pose(rig["r_hip"], t, rot_deg=(0.0, -stride, 0.0))
                ck.key_pose(rig["l_knee"], t, rot_deg=(0.0, max(0.0, -stride * 0.9), 0.0))
                ck.key_pose(rig["r_knee"], t, rot_deg=(0.0, max(0.0, stride * 0.9), 0.0))
                torso_pitch = math.degrees(float(kf.get("torsoPitch", kf.get("pitch", 0.0))))
                ck.key_pose(rig["torso"], t, rot_deg=(0.0, _clamp(torso_pitch, -30.0, 35.0), 0.0))
                _apply_mech_arm_pose(rig, t, str(kf.get("armPose") or "neutral"))
            actors_meta.append({"id": cid, "height": h, "keyframes": kfs})

        elif arch == "quadruped":
            h = _clamp(float(ch.get("height") or 9.0), 1.5, 50.0)
            length = _clamp(float(ch.get("length") or h * 3.8), 4.0, 180.0)
            rig = ck.create_quadruped_beast_rig(
                name=f"Beast_{c_idx}_{cid}",
                color_hex=color,
                dark_hex=_darken_hex(color, 0.65),
                glow_hex="#38BDF8",
                length=length,
                loc=p0,
                yaw_deg=y0,
            )
            actor_attach_hosts[cid] = (rig["torso"], h)
            s = length / 64.0
            for kf in kfs:
                t = float(kf.get("t", 0.0))
                bp = _to_b_pos(kf.get("x", 0.0), max(0.0, float(kf.get("y", 0.0))), kf.get("z", 0.0))
                byaw = _actor_yaw_deg(kf.get("yaw", 0.0))
                sc = max(0.001, float(kf.get("scale", 1.0)))
                ck.key_pose(rig["root"], t, loc=bp, rot_deg=(0.0, 0.0, byaw), scale=(sc, sc, sc))
                roll_deg = math.degrees(float(kf.get("roll", 0.0)))
                pitch_deg = math.degrees(float(kf.get("pitch", 0.0)))
                lift_z = 8.8 * s + abs(math.sin(math.radians(roll_deg))) * 2.2 * s
                ck.key_pose(rig["torso"], t, loc=(0.0, 0.0, lift_z), rot_deg=(roll_deg, pitch_deg, 0.0))
                jaw = _clamp(float(kf.get("jawOpen", 0.15)), 0.0, 1.0)
                ck.key_pose(rig["upper_jaw"], t, rot_deg=(0.0, -14.0 * jaw, 0.0))
                ck.key_pose(rig["lower_jaw"], t, rot_deg=(0.0, 26.0 * jaw, 0.0))
                tail_deg = math.degrees(float(kf.get("tailYaw", 0.0))) * 0.45
                for ti in range(5):
                    ck.key_pose(rig[f"tail_{ti}"], t, rot_deg=(0.0, 0.0, _clamp(tail_deg * (0.7 + ti * 0.25), -38.0, 38.0)))
                wp = float(kf.get("walkPhase", 0.0))
                crawl = math.sin(wp * 2.4) * 18.0
                ck.key_pose(rig["fl_leg"], t, rot_deg=(0.0, crawl, 0.0))
                ck.key_pose(rig["rr_leg"], t, rot_deg=(0.0, crawl, 0.0))
                ck.key_pose(rig["fr_leg"], t, rot_deg=(0.0, -crawl, 0.0))
                ck.key_pose(rig["rl_leg"], t, rot_deg=(0.0, -crawl, 0.0))
            actors_meta.append({"id": cid, "height": h, "keyframes": kfs})

        elif arch == "vehicle":
            h = _clamp(float(ch.get("height") or 2.2), 1.0, 12.0)
            length = _clamp(float(ch.get("length") or 4.8), 2.5, 22.0)
            v_root = ck.create_vehicle_prop(
                name=f"Veh_{c_idx}_{cid}",
                kind="bus" if length >= 7.5 else "car",
                color_hex=color,
                loc=p0,
                yaw_deg=y0,
            )
            actor_attach_hosts[cid] = (v_root, h)
            for kf in kfs:
                t = float(kf.get("t", 0.0))
                bp = _to_b_pos(kf.get("x", 0.0), max(0.0, float(kf.get("y", 0.0))), kf.get("z", 0.0))
                byaw = _actor_yaw_deg(kf.get("yaw", 0.0))
                ck.key_pose(v_root, t, loc=bp, rot_deg=(math.degrees(float(kf.get("roll", 0.0))), math.degrees(float(kf.get("pitch", 0.0))), byaw))
            actors_meta.append({"id": cid, "height": h, "keyframes": kfs})

        else:
            # Human Drama Blocking Pawn (standing / seated / lying-prone)
            h = _clamp(float(ch.get("height") or 1.75), 0.9, 2.5)
            pawn = ck.create_drama_blocking_pawn(
                name=f"Char_{c_idx}_{cid}",
                color_hex=color,
                height=h,
                loc=(p0[0], p0[1], 0.0),
                yaw_deg=y0,
            )
            actor_attach_hosts[cid] = (pawn["upper"], h)
            for kf in kfs:
                t = float(kf.get("t", 0.0))
                cy = float(kf.get("y", 0.0))
                bp = _to_b_pos(kf.get("x", 0.0), 0.0, kf.get("z", 0.0))
                byaw = _actor_yaw_deg(kf.get("yaw", 0.0))
                pitch_rad = float(kf.get("pitch", 0.0))
                roll_rad = float(kf.get("roll", 0.0))
                crouch = float(kf.get("crouch", 0.0))
                sc = max(0.001, float(kf.get("scale", 1.0)))

                is_lying = abs(pitch_rad) > 0.65 or abs(roll_rad) > 0.65
                is_seated = (not is_lying) and (crouch >= 0.30 or (0.20 <= cy <= 0.62))

                if is_lying:
                    # Clean horizontal prone/supine posture resting on bed/floor at z = max(0.32, cy)
                    ck.key_pose(pawn["root"], t, loc=(bp[0], bp[1], max(0.28, cy)), rot_deg=(0.0, 0.0, byaw), scale=(sc, sc, sc))
                    ck.key_pose(pawn["base"], t, scale=(0.001, 0.001, 0.001))
                    ck.key_pose(
                        pawn["upper"],
                        t,
                        loc=(-h * 0.28, 0.0, 0.14),
                        rot_deg=(math.degrees(roll_rad), math.degrees(pitch_rad), 0.0),
                    )
                elif is_seated:
                    seat_drop = -0.34 * _clamp(crouch if crouch > 0.1 else 1.0, 0.5, 1.0)
                    ck.key_pose(pawn["root"], t, loc=(bp[0], bp[1], 0.0), rot_deg=(0.0, 0.0, byaw), scale=(sc, sc, sc))
                    ck.key_pose(pawn["base"], t, scale=(1.0, 1.0, 0.62))
                    ck.key_pose(pawn["upper"], t, loc=(0.0, 0.0, seat_drop), rot_deg=(0.0, math.degrees(pitch_rad) * 0.5, 0.0))
                else:
                    ck.key_pose(pawn["root"], t, loc=(bp[0], bp[1], max(0.0, cy)), rot_deg=(0.0, 0.0, byaw), scale=(sc, sc, sc))
                    ck.key_pose(pawn["base"], t, scale=(1.0, 1.0, 1.0))
                    ck.key_pose(pawn["upper"], t, loc=(0.0, 0.0, 0.0), rot_deg=(0.0, math.degrees(pitch_rad) * 0.5, 0.0))
            actors_meta.append({"id": cid, "height": h, "keyframes": kfs})

    # 2. Build Environment Architecture, Props & FX Rings
    wall_candidates: List[Dict[str, Any]] = []
    for o_idx, obj in enumerate(scene_data.get("objects", [])):
        oid = str(obj.get("id") or f"obj_{o_idx + 1}")
        oname = str(obj.get("name") or oid)
        shape = str(obj.get("shape") or "box").lower()
        color = str(obj.get("color") or "#7B8694")
        raw_size = obj.get("size") or [1.0, 1.0, 1.0]
        sx = _clamp(float(raw_size[0]), 0.04, 240.0)
        sy_h = _clamp(float(raw_size[1]), 0.04, 240.0)  # height in ClayScene (+Y)
        sz_d = _clamp(float(raw_size[2]), 0.04, 240.0)  # depth in ClayScene (+Z -> Blender Y)
        kfs = sorted(obj.get("keyframes") or [{"t": 0.0, "x": 0.0, "y": 0.0, "z": 0.0}], key=lambda k: float(k.get("t", 0.0)))
        attach_to = obj.get("attachTo")
        attach_off = obj.get("attachOffset")
        emission = _is_emissive_object(oname, shape)
        col_name = "04_FX" if shape == "ring" else ("02_Props" if (attach_to or len(kfs) > 1 or max(sx, sy_h, sz_d) < 1.4) else "01_Environment")
        mat = ck.make_clay_material(
            f"MatObj_{o_idx}_{oid}",
            color,
            roughness=0.35 if emission > 0 else 0.74,
            emission_strength=emission,
        )

        if shape == "ring":
            radius = max(sx, sz_d) * 0.5
            k0 = kfs[0]
            b_obj = ck.add_ring(
                name=f"Ring_{o_idx}_{oid}",
                radius=max(0.25, radius),
                thickness=max(0.08, min(0.8, sy_h * 0.5)),
                loc=_to_b_pos(k0.get("x", 0.0), max(0.25, float(k0.get("y", 0.35))), k0.get("z", 0.0)),
                hex_color=color,
                emission=2.4,
                collection="04_FX",
            )
            for kf in kfs:
                t = float(kf.get("t", 0.0))
                sc = max(0.001, float(kf.get("scale", 1.0)))
                ck.key_pose(
                    b_obj,
                    t,
                    loc=_to_b_pos(kf.get("x", 0.0), max(0.25, float(kf.get("y", 0.35))), kf.get("z", 0.0)),
                    scale=(sc, sc, sc),
                )
            continue

        parent_obj = None
        if attach_to and str(attach_to) in actor_attach_hosts:
            parent_obj, _ = actor_attach_hosts[str(attach_to)]

        bevel_w = 0.0 if max(sx, sy_h, sz_d) > 40.0 else min(0.03, min(sx, sy_h, sz_d) * 0.12)
        if shape == "cylinder":
            b_obj = ck.add_cylinder(
                name=f"Obj_{o_idx}_{oid}",
                radius=max(sx, sz_d) * 0.5,
                height=sy_h,
                loc=(0.0, 0.0, 0.0),
                mat=mat,
                parent=parent_obj,
                collection=col_name,
            )
        elif shape == "sphere":
            r = max(sx, sy_h, sz_d) * 0.5
            b_obj = ck.add_sphere(
                name=f"Obj_{o_idx}_{oid}",
                radius=r,
                loc=(0.0, 0.0, 0.0),
                mat=mat,
                parent=parent_obj,
                collection=col_name,
            )
        else:
            b_obj = ck.add_box(
                name=f"Obj_{o_idx}_{oid}",
                size=(sx, sz_d, sy_h),
                loc=(0.0, 0.0, 0.0),
                mat=mat,
                parent=parent_obj,
                collection=col_name,
                bevel=bevel_w,
            )

        if parent_obj is not None:
            off = attach_off or [0.32, 0.95, 0.12]
            b_obj.location = (float(off[0]), -float(off[2]), float(off[1]))
            continue

        for kf in kfs:
            t = float(kf.get("t", 0.0))
            sc = max(0.001, float(kf.get("scale", 1.0)))
            cy = float(kf.get("y", 0.0))
            center_z = cy + (sy_h * sc) * 0.5 if shape != "sphere" else cy + (max(sx, sy_h, sz_d) * sc) * 0.5
            bx, by, _ = _to_b_pos(kf.get("x", 0.0), 0.0, kf.get("z", 0.0))
            rot_deg = (
                math.degrees(float(kf.get("pitch", 0.0))),
                math.degrees(float(kf.get("roll", 0.0))),
                _obj_yaw_deg(kf.get("yaw", 0.0)),
            )
            ck.key_pose(b_obj, t, loc=(bx, by, center_z), rot_deg=rot_deg, scale=(sc, sc, sc))

        # Register static wall / tall partition boxes for Per-Cut Wild-Wall Occlusion Culling
        if shape == "box" and len(kfs) == 1 and sy_h >= 1.4 and max(sx, sz_d) >= 1.8 and min(sx, sz_d) <= 2.8:
            k0 = kfs[0]
            bx, by, _ = _to_b_pos(k0.get("x", 0.0), 0.0, k0.get("z", 0.0))
            cz = float(k0.get("y", 0.0)) + sy_h * 0.5
            yaw_d = _obj_yaw_deg(k0.get("yaw", 0.0))
            bmin, bmax = _compute_rotated_box_aabb((bx, by, cz), (sx, sz_d, sy_h), yaw_d, pad=0.16)
            wall_candidates.append({"obj": b_obj, "name": oname, "bmin": bmin, "bmax": bmax})

    # 3. Build Multi-Cut Cameras with Timeline Markers
    cameras = scene_data.get("cameras") or [{
        "id": "Shot_01",
        "startSec": 0.0,
        "endSec": duration_sec,
        "fromPos": [0.0, 2.2, 6.2],
        "toPos": [0.0, 2.0, 5.2],
        "fromLookAt": [0.0, 1.15, 0.0],
        "toLookAt": [0.0, 1.15, 0.0],
        "fov": 50.0,
    }]

    cam_cuts_meta: List[Dict[str, Any]] = []
    for idx, cam in enumerate(cameras):
        s_sec = _clamp(float(cam.get("startSec", 0.0)), 0.0, duration_sec)
        e_sec = _clamp(float(cam.get("endSec", duration_sec)), s_sec + 0.1, duration_sec)
        fp = cam.get("fromPos") or [0.0, 2.2, 6.2]
        tp = cam.get("toPos") or fp
        fl = cam.get("fromLookAt") or [0.0, 1.15, 0.0]
        tl = cam.get("toLookAt") or fl
        b_fp = _to_b_pos(fp[0], fp[1], fp[2])
        b_tp = _to_b_pos(tp[0], tp[1], tp[2])
        b_fl = _to_b_pos(fl[0], fl[1], fl[2])
        b_tl = _to_b_pos(tl[0], tl[1], tl[2])
        fov = _clamp(float(cam.get("fov") or 50.0), 26.0, 74.0)
        shot_name = f"Shot_{idx + 1:02d}"
        ck.add_shot_camera(
            shot_name,
            s_sec,
            e_sec,
            from_pos=b_fp,
            to_pos=b_tp,
            from_target=b_fl,
            to_target=b_tl,
            fov_deg=fov,
            bind_marker=True,
        )
        cam_cuts_meta.append({
            "name": shot_name,
            "start_sec": s_sec,
            "end_sec": e_sec,
            "start_frame": ck.sec_to_frame(s_sec, fps),
            "fp": b_fp,
            "tp": b_tp,
            "fl": b_fl,
            "tl": b_tl,
        })

    # 4. Deterministic Per-Cut Wild-Wall Occlusion Culling (Hollywood Wild-Wall Removal)
    if wall_candidates and cam_cuts_meta:
        for wc in wall_candidates:
            frame_states: List[Tuple[int, bool]] = []
            any_hidden = False
            for cut in cam_cuts_meta:
                blocked = False
                for si in range(5):
                    u = si / 4.0
                    t_s = _lerp(cut["start_sec"], cut["end_sec"], u)
                    cpos = (_lerp(cut["fp"][0], cut["tp"][0], u), _lerp(cut["fp"][1], cut["tp"][1], u), _lerp(cut["fp"][2], cut["tp"][2], u))
                    ctgt = (_lerp(cut["fl"][0], cut["tl"][0], u), _lerp(cut["fl"][1], cut["tl"][1], u), _lerp(cut["fl"][2], cut["tl"][2], u))
                    # Check camera -> lookAt sightline
                    hit = _segment_intersects_aabb(cpos, ctgt, wc["bmin"], wc["bmax"])
                    if hit is not None and hit[0] < 0.90 and hit[1] > 0.01:
                        blocked = True
                        break
                    # Check camera -> active actors within view cone
                    vx, vy, vz = ctgt[0] - cpos[0], ctgt[1] - cpos[1], ctgt[2] - cpos[2]
                    vlen = math.sqrt(vx * vx + vy * vy + vz * vz) or 1.0
                    vdir = (vx / vlen, vy / vlen, vz / vlen)
                    for am in actors_meta:
                        ak = _sample_keyframes(am["keyframes"], t_s)
                        if ak["scale"] <= 0.05:
                            continue
                        apos = _to_b_pos(ak["x"], ak["y"] + am["height"] * 0.68, ak["z"])
                        ax, ay, az = apos[0] - cpos[0], apos[1] - cpos[1], apos[2] - cpos[2]
                        alen = math.sqrt(ax * ax + ay * ay + az * az) or 1.0
                        dot = (ax * vdir[0] + ay * vdir[1] + az * vdir[2]) / alen
                        if dot > 0.72:  # within ~44 deg of camera aim
                            ahit = _segment_intersects_aabb(cpos, apos, wc["bmin"], wc["bmax"])
                            if ahit is not None and ahit[0] < 0.90 and ahit[1] > 0.01:
                                blocked = True
                                break
                    if blocked:
                        break
                if blocked:
                    any_hidden = True
                frame_states.append((cut["start_frame"], blocked))
            if any_hidden:
                ck.set_constant_hide_keyframes(wc["obj"], frame_states)

    # 5. Save Editable .blend & Render BLENDER_EEVEE PNG Sequence
    blend_out = cfg["blend_out_path"]
    frames_dir = cfg["frames_dir"]
    os.makedirs(os.path.dirname(os.path.abspath(blend_out)), exist_ok=True)
    os.makedirs(frames_dir, exist_ok=True)
    bpy.ops.wm.save_as_mainfile(filepath=blend_out)

    s = bpy.context.scene
    s.render.image_settings.file_format = "PNG"
    s.render.image_settings.color_mode = "RGB"
    s.render.filepath = os.path.join(frames_dir, "frame_")
    bpy.ops.render.render(animation=True)

    meta = {
        "width": s.render.resolution_x,
        "height": s.render.resolution_y,
        "fps": s.render.fps,
        "frame_start": s.frame_start,
        "frame_end": s.frame_end,
        "engine": s.render.engine,
        "blend_path": blend_out,
        "culled_walls": len([w for w in wall_candidates if w["obj"].animation_data]),
    }
    with open(os.path.join(frames_dir, "_render_meta.json"), "w", encoding="utf-8") as f:
        json.dump(meta, f)


def main() -> None:
    argv = sys.argv
    if "--" not in argv:
        raise RuntimeError("Missing '-- <driver_args.json>' argument")
    args_path = argv[argv.index("--") + 1]
    with open(args_path, "r", encoding="utf-8") as f:
        cfg = json.load(f)
    build_and_render(cfg)


if __name__ == "__main__":
    main()
