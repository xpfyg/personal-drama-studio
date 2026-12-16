"""
Blender 5.x Whitebox Clay Previsualization Construction Kit (clay_kit.py)
Designed for zero-plugin headless Blender 5.3+ previsualization -> HappyWan AI video generation.

Coordinate Convention (Native Blender Right-Handed Z-Up, meters):
  +X = Right
  +Y = Depth (away from default front camera at -Y)
  +Z = Up (Z = 0 is the ground surface)
"""
from __future__ import annotations

import math
from typing import Dict, Iterable, List, Optional, Sequence, Tuple

import bpy
from mathutils import Euler, Vector

COLLECTION_NAMES = (
    "01_Environment",
    "02_Props",
    "03_Actors",
    "04_FX",
    "05_Cameras",
)

ASPECT_MAP: Dict[str, Tuple[int, int]] = {
    "9:16": (9, 16),
    "16:9": (16, 9),
    "1:1": (1, 1),
    "3:4": (3, 4),
    "4:3": (4, 3),
}


def srgb_to_linear(c: float) -> float:
    c = max(0.0, min(1.0, float(c)))
    return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4


def hex_to_rgba(hex_str: str, alpha: float = 1.0) -> Tuple[float, float, float, float]:
    raw = str(hex_str or "#8894A2").strip().lstrip("#")
    if len(raw) == 3:
        raw = "".join(ch * 2 for ch in raw)
    if len(raw) != 6:
        raw = "8894A2"
    r = srgb_to_linear(int(raw[0:2], 16) / 255.0)
    g = srgb_to_linear(int(raw[2:4], 16) / 255.0)
    b = srgb_to_linear(int(raw[4:6], 16) / 255.0)
    return (r, g, b, float(alpha))


def _get_collection(name: str) -> bpy.types.Collection:
    col = bpy.data.collections.get(name)
    if col is None:
        col = bpy.data.collections.new(name)
        bpy.context.scene.collection.children.link(col)
    return col


def _link_only_to_collection(obj: bpy.types.Object, col_name: str) -> None:
    target = _get_collection(col_name)
    for c in list(obj.users_collection):
        c.objects.unlink(obj)
    if obj.name not in target.objects:
        target.objects.link(obj)


def resolve_resolution(aspect: str = "9:16", base_res: int = 720) -> Tuple[int, int]:
    rw, rh = ASPECT_MAP.get(aspect.strip(), (9, 16))
    if rw <= rh:
        w = int(base_res)
        h = int(round(base_res * (rh / rw)))
    else:
        h = int(base_res)
        w = int(round(base_res * (rw / rh)))
    # Ensure even dimensions for H.264 yuv420p
    w = (w // 2) * 2
    h = (h // 2) * 2
    return w, h


def init_clay_scene(
    fps: int = 24,
    duration_sec: float = 12.0,
    aspect: str = "9:16",
    base_res: int = 720,
    engine: str = "BLENDER_EEVEE",
    sky_top: str = "#223044",
    sky_horizon: str = "#473D40",
    key_rot_deg: Tuple[float, float, float] = (46.0, 12.0, -34.0),
    key_energy: float = 3.2,
    fill_energy: float = 1.15,
    eevee_samples: int = 16,
    still: bool = False,
) -> bpy.types.Scene:
    """Reset the Blender scene and configure studio clay lighting, color management, and collections."""
    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene

    for cname in COLLECTION_NAMES:
        _get_collection(cname)

    w, h = resolve_resolution(aspect, base_res)
    scene.render.resolution_x = w
    scene.render.resolution_y = h
    scene.render.resolution_percentage = 100
    scene.render.fps = int(fps)
    scene.frame_start = 1
    if still or float(duration_sec) <= 0.0:
        scene.frame_end = 1
    else:
        scene.frame_end = max(2, int(round(float(duration_sec) * int(fps))))
    scene.render.image_settings.file_format = "PNG"
    scene.render.image_settings.color_mode = "RGB"

    # Keep clay identity colors vivid and true (avoid AgX pastel desaturation of red/blue/purple)
    scene.view_settings.view_transform = "Standard"
    scene.view_settings.look = "None"
    scene.view_settings.exposure = 0.0

    scene.render.engine = engine
    if engine == "BLENDER_EEVEE":
        if hasattr(scene.eevee, "taa_render_samples"):
            scene.eevee.taa_render_samples = int(eevee_samples)
    elif engine == "BLENDER_WORKBENCH":
        sh = scene.display.shading
        sh.light = "STUDIO"
        sh.color_type = "MATERIAL"
        sh.show_shadows = True
        sh.show_cavity = True
        sh.cavity_type = "BOTH"

    # Clean vertical-gradient World shader
    world = bpy.data.worlds.new("ClayWorld")
    scene.world = world
    if hasattr(world, "use_nodes") and not world.use_nodes:
        world.use_nodes = True
    nt = world.node_tree
    nt.nodes.clear()
    n_out = nt.nodes.new("ShaderNodeOutputWorld")
    n_bg = nt.nodes.new("ShaderNodeBackground")
    n_bg.inputs["Strength"].default_value = 0.95
    n_mix = nt.nodes.new("ShaderNodeMix")
    n_mix.data_type = "RGBA"
    n_mix.inputs[6].default_value = hex_to_rgba(sky_horizon)
    n_mix.inputs[7].default_value = hex_to_rgba(sky_top)
    n_tc = nt.nodes.new("ShaderNodeTexCoord")
    n_sep = nt.nodes.new("ShaderNodeSeparateXYZ")
    n_map = nt.nodes.new("ShaderNodeMapRange")
    n_map.inputs["From Min"].default_value = 0.0
    n_map.inputs["From Max"].default_value = 0.45
    n_map.clamp = True

    nt.links.new(n_tc.outputs["Generated"], n_sep.inputs["Vector"])
    nt.links.new(n_sep.outputs["Z"], n_map.inputs["Value"])
    nt.links.new(n_map.outputs["Result"], n_mix.inputs[0])
    nt.links.new(n_mix.outputs[2], n_bg.inputs["Color"])
    nt.links.new(n_bg.outputs["Background"], n_out.inputs["Surface"])

    # Key directional sun (warm-neutral studio light with shadows)
    key_data = bpy.data.lights.new("Sun_Key", type="SUN")
    key_data.energy = float(key_energy)
    key_data.color = (1.0, 0.92, 0.84)
    key_data.angle = math.radians(4.5)
    key_obj = bpy.data.objects.new("Sun_Key", key_data)
    key_obj.rotation_euler = tuple(math.radians(a) for a in key_rot_deg)
    _link_only_to_collection(key_obj, "01_Environment")

    # Cool opposite fill sun (no double shadow clutter)
    fill_data = bpy.data.lights.new("Sun_Fill", type="SUN")
    fill_data.energy = float(fill_energy)
    fill_data.color = (0.72, 0.84, 1.0)
    fill_data.use_shadow = False
    fill_obj = bpy.data.objects.new("Sun_Fill", fill_data)
    fill_obj.rotation_euler = (math.radians(52.0), math.radians(-10.0), math.radians(135.0))
    _link_only_to_collection(fill_obj, "01_Environment")

    return scene


def make_clay_material(
    name: str,
    hex_color: str,
    roughness: float = 0.72,
    metallic: float = 0.0,
    emission_strength: float = 0.0,
    alpha: float = 1.0,
) -> bpy.types.Material:
    """Create or reuse a clean matte/emissive clay material synced for both EEVEE and Workbench."""
    existing = bpy.data.materials.get(name)
    if existing is not None:
        return existing

    mat = bpy.data.materials.new(name=name)
    if hasattr(mat, "use_nodes") and not mat.use_nodes:
        mat.use_nodes = True
    rgba = hex_to_rgba(hex_color, alpha=alpha)
    mat.diffuse_color = rgba  # Workbench / Solid Viewport parity

    bsdf = mat.node_tree.nodes.get("Principled BSDF")
    if bsdf is not None:
        bsdf.inputs["Base Color"].default_value = rgba
        bsdf.inputs["Roughness"].default_value = float(roughness)
        bsdf.inputs["Metallic"].default_value = float(metallic)
        bsdf.inputs["Alpha"].default_value = float(alpha)
        if emission_strength > 0.0:
            bsdf.inputs["Emission Color"].default_value = rgba
            bsdf.inputs["Emission Strength"].default_value = float(emission_strength)
    if alpha < 0.99 and hasattr(mat, "surface_render_method"):
        mat.surface_render_method = "BLENDED"
    return mat


def _assign_mat(obj: bpy.types.Object, mat: bpy.types.Material) -> None:
    if obj.data.materials:
        obj.data.materials[0] = mat
    else:
        obj.data.materials.append(mat)


def _apply_bevel(obj: bpy.types.Object, width: float) -> None:
    if width <= 0.0:
        return
    mod = obj.modifiers.new(name="ClayBevel", type="BEVEL")
    mod.width = float(width)
    mod.segments = 2
    mod.limit_method = "ANGLE"


def add_empty(
    name: str,
    loc: Sequence[float] = (0.0, 0.0, 0.0),
    rot_deg: Sequence[float] = (0.0, 0.0, 0.0),
    parent: Optional[bpy.types.Object] = None,
    collection: str = "03_Actors",
) -> bpy.types.Object:
    emp = bpy.data.objects.new(name, None)
    emp.empty_display_type = "PLAIN_AXES"
    emp.empty_display_size = 0.5
    emp.location = tuple(loc)
    emp.rotation_euler = tuple(math.radians(a) for a in rot_deg)
    _link_only_to_collection(emp, collection)
    if parent is not None:
        emp.parent = parent
    return emp


def add_box(
    name: str,
    size: Sequence[float] = (1.0, 1.0, 1.0),
    loc: Sequence[float] = (0.0, 0.0, 0.0),
    rot_deg: Sequence[float] = (0.0, 0.0, 0.0),
    hex_color: str = "#7A8594",
    mat: Optional[bpy.types.Material] = None,
    collection: str = "01_Environment",
    base_on_z0: bool = False,
    parent: Optional[bpy.types.Object] = None,
    bevel: float = 0.02,
) -> bpy.types.Object:
    bpy.ops.mesh.primitive_cube_add(size=1.0)
    obj = bpy.context.active_object
    obj.name = name
    sx, sy, sz = float(size[0]), float(size[1]), float(size[2])
    obj.dimensions = (sx, sy, sz)
    bpy.ops.object.transform_apply(location=False, rotation=False, scale=True)
    lx, ly, lz = float(loc[0]), float(loc[1]), float(loc[2])
    if base_on_z0:
        lz += sz * 0.5
    obj.location = (lx, ly, lz)
    obj.rotation_euler = tuple(math.radians(a) for a in rot_deg)
    _link_only_to_collection(obj, collection)
    if parent is not None:
        obj.parent = parent
    m = mat if mat is not None else make_clay_material(f"Mat_{hex_color}", hex_color)
    _assign_mat(obj, m)
    _apply_bevel(obj, bevel)
    return obj


def add_cylinder(
    name: str,
    radius: float = 0.5,
    height: float = 1.0,
    loc: Sequence[float] = (0.0, 0.0, 0.0),
    rot_deg: Sequence[float] = (0.0, 0.0, 0.0),
    hex_color: str = "#7A8594",
    mat: Optional[bpy.types.Material] = None,
    collection: str = "02_Props",
    base_on_z0: bool = False,
    parent: Optional[bpy.types.Object] = None,
    vertices: int = 24,
) -> bpy.types.Object:
    bpy.ops.mesh.primitive_cylinder_add(vertices=vertices, radius=float(radius), depth=float(height))
    obj = bpy.context.active_object
    obj.name = name
    lx, ly, lz = float(loc[0]), float(loc[1]), float(loc[2])
    if base_on_z0:
        lz += float(height) * 0.5
    obj.location = (lx, ly, lz)
    obj.rotation_euler = tuple(math.radians(a) for a in rot_deg)
    _link_only_to_collection(obj, collection)
    if parent is not None:
        obj.parent = parent
    m = mat if mat is not None else make_clay_material(f"Mat_{hex_color}", hex_color)
    _assign_mat(obj, m)
    return obj


def add_sphere(
    name: str,
    radius: float = 0.5,
    loc: Sequence[float] = (0.0, 0.0, 0.0),
    hex_color: str = "#E05252",
    mat: Optional[bpy.types.Material] = None,
    collection: str = "03_Actors",
    parent: Optional[bpy.types.Object] = None,
    segments: int = 24,
    ring_count: int = 16,
) -> bpy.types.Object:
    bpy.ops.mesh.primitive_uv_sphere_add(segments=segments, ring_count=ring_count, radius=float(radius))
    obj = bpy.context.active_object
    obj.name = name
    obj.location = tuple(loc)
    _link_only_to_collection(obj, collection)
    if parent is not None:
        obj.parent = parent
    m = mat if mat is not None else make_clay_material(f"Mat_{hex_color}", hex_color)
    _assign_mat(obj, m)
    bpy.ops.object.shade_smooth()
    return obj


def add_ring(
    name: str,
    radius: float = 5.0,
    thickness: float = 0.45,
    loc: Sequence[float] = (0.0, 0.0, 0.0),
    rot_deg: Sequence[float] = (0.0, 0.0, 0.0),
    hex_color: str = "#F8FAFC",
    emission: float = 2.0,
    collection: str = "04_FX",
) -> bpy.types.Object:
    bpy.ops.mesh.primitive_torus_add(
        major_radius=float(radius),
        minor_radius=float(thickness),
        major_segments=48,
        minor_segments=14,
    )
    obj = bpy.context.active_object
    obj.name = name
    obj.location = tuple(loc)
    obj.rotation_euler = tuple(math.radians(a) for a in rot_deg)
    _link_only_to_collection(obj, collection)
    mat = make_clay_material(f"MatRing_{name}", hex_color, roughness=0.4, emission_strength=emission)
    _assign_mat(obj, mat)
    bpy.ops.object.shade_smooth()
    return obj


def add_ground_and_street(
    size: float = 400.0,
    road_width: float = 30.0,
    ground_hex: str = "#4D5663",
    road_hex: str = "#38414D",
    curb_hex: str = "#636D7A",
    wet_road: bool = False,
) -> Dict[str, bpy.types.Object]:
    """Create a clean Z=0 ground plane, street asphalt strip along X, and raised curbs."""
    m_ground = make_clay_material("Mat_Ground", ground_hex, roughness=0.88)
    m_road = make_clay_material("Mat_Road", road_hex, roughness=0.22 if wet_road else 0.78)
    m_curb = make_clay_material("Mat_Curb", curb_hex, roughness=0.80)

    ground = add_box("Ground_Plane", (size, size, 1.0), (0, 0, -0.5), mat=m_ground, bevel=0.0)
    road = add_box("Street_Road", (size * 0.85, road_width, 0.08), (0, 0, 0.0), mat=m_road, base_on_z0=True, bevel=0.0)
    curb_n = add_box("Curb_North", (size * 0.85, 4.0, 0.35), (0, road_width * 0.5 + 2.0, 0.0), mat=m_curb, base_on_z0=True, bevel=0.02)
    curb_s = add_box("Curb_South", (size * 0.85, 4.0, 0.35), (0, -road_width * 0.5 - 2.0, 0.0), mat=m_curb, base_on_z0=True, bevel=0.02)
    return {"ground": ground, "road": road, "curb_n": curb_n, "curb_s": curb_s}


# ─── HappyWan Standard Whitebox Subject Rigs ──────────────────────────────────


def create_human_pawn(
    name: str,
    color_hex: str = "#E05252",
    height: float = 1.75,
    loc: Sequence[float] = (0.0, 0.0, 0.0),
    yaw_deg: float = 0.0,
) -> bpy.types.Object:
    """
    HappyWan standard human whitebox pawn:
    Spherical head + cylindrical torso in the same solid color, no limbs/facial details,
    parented to a Z=0 ground root Empty (local +X is forward).
    """
    root = add_empty(f"{name}_Root", loc=loc, rot_deg=(0.0, 0.0, yaw_deg), collection="03_Actors")
    mat = make_clay_material(f"Mat_{name}", color_hex, roughness=0.68)
    head_r = height * 0.125
    body_h = height - head_r * 2.15
    body_r = height * 0.145
    add_cylinder(f"{name}_Torso", radius=body_r, height=body_h, loc=(0, 0, body_h * 0.5), mat=mat, parent=root, collection="03_Actors")
    add_sphere(f"{name}_Head", radius=head_r, loc=(0, 0, body_h + head_r * 1.1), mat=mat, parent=root, collection="03_Actors")
    return root


def create_drama_blocking_pawn(
    name: str,
    color_hex: str = "#E05252",
    height: float = 1.75,
    loc: Sequence[float] = (0.0, 0.0, 0.0),
    yaw_deg: float = 0.0,
) -> Dict[str, bpy.types.Object]:
    """
    HappyWan dramatic blocking (文戏占位) pure solid-color pawn (local +X is forward):
    - Strictly pure single-color spherical head + wide-shouldered oval torso (zero limbs/face details)
    - Wide shoulders (Y=0.45m vs X=0.25m) + subtle same-color forward chest/brow orientation facet
      so eye-line & body facing direction are 100% readable in OTS & shot-reverse-shot cuts!
    - Includes a `upper` child Empty so seated-vs-standing height (`z_offset = -0.34` seated -> `0.0` standing)
      can be animated smoothly without sinking below the chair or floor.
    """
    root = add_empty(f"{name}_Root", loc=loc, rot_deg=(0.0, 0.0, yaw_deg), collection="03_Actors")
    upper = add_empty(f"{name}_Upper", loc=(0.0, 0.0, 0.0), parent=root, collection="03_Actors")
    mat = make_clay_material(f"Mat_{name}", color_hex, roughness=0.64)

    head_r = height * 0.122
    torso_h = height * 0.56
    base_h = height - torso_h - head_r * 2.15

    # Lower pedestal cylinder (stays grounded on Z=0 when standing; tucks cleanly into chair when seated)
    base = add_cylinder(f"{name}_Base", radius=0.135, height=max(0.32, base_h + 0.12), loc=(0, 0, max(0.16, (base_h + 0.12) * 0.5)), mat=mat, parent=root, collection="03_Actors", vertices=24)

    # Wide-shouldered oval/rounded torso + subtle same-color front chest lapel ridge (+X forward)
    torso = add_cylinder(f"{name}_Torso", radius=0.22, height=torso_h, loc=(0, 0, base_h + torso_h * 0.5), mat=mat, parent=upper, collection="03_Actors", vertices=28)
    torso.scale = (0.60, 1.02, 1.0)
    bpy.context.view_layer.objects.active = torso
    bpy.ops.object.transform_apply(location=False, rotation=False, scale=True)
    add_box(f"{name}_ChestFront", (0.05, 0.24, torso_h * 0.62), (0.125, 0, base_h + torso_h * 0.56), mat=mat, parent=upper, collection="03_Actors", bevel=0.015)

    # Spherical head + subtle same-color forward visor/brow ridge (+X forward) for clear gaze direction
    head_piv = add_empty(f"{name}_Head", loc=(0, 0, base_h + torso_h + head_r * 1.08), parent=upper, collection="03_Actors")
    add_sphere(f"{name}_HeadSphere", radius=head_r, loc=(0, 0, 0), mat=mat, parent=head_piv, collection="03_Actors", segments=28, ring_count=18)
    add_box(f"{name}_GazeNose", (0.045, 0.055, 0.055), (head_r * 0.92, 0, -0.01), mat=mat, parent=head_piv, collection="03_Actors", bevel=0.012)

    return {"root": root, "upper": upper, "head": head_piv, "base": base}


def create_biped_mech_rig(
    name: str = "Mecha_Blue",
    color_hex: str = "#2F74E0",
    dark_hex: str = "#1B3F78",
    light_hex: str = "#60A5FA",
    eye_hex: str = "#38BDF8",
    height: float = 40.0,
    loc: Sequence[float] = (0.0, 0.0, 0.0),
    yaw_deg: float = 0.0,
) -> Dict[str, bpy.types.Object]:
    """
    Hierarchical articulated bipedal mecha rig (Z-up, local +X is forward, Z=0 ground).
    Returns a dict of named joint Empties so every limb/fist can be keyframed cleanly.
    """
    s = float(height) / 40.0
    m_main = make_clay_material(f"Mat_{name}_Main", color_hex, roughness=0.62)
    m_dark = make_clay_material(f"Mat_{name}_Dark", dark_hex, roughness=0.70)
    m_light = make_clay_material(f"Mat_{name}_Light", light_hex, roughness=0.58)
    m_eye = make_clay_material(f"Mat_{name}_Eye", eye_hex, roughness=0.25, emission_strength=3.2)

    root = add_empty(f"{name}_Root", loc=loc, rot_deg=(0, 0, yaw_deg), collection="03_Actors")
    pelvis = add_empty(f"{name}_Pelvis", loc=(0, 0, 20.8 * s), parent=root, collection="03_Actors")
    add_box(f"{name}_PelvisMesh", (6.2 * s, 9.6 * s, 4.2 * s), (0, 0, 0), mat=m_dark, parent=pelvis, collection="03_Actors", bevel=0.15 * s)

    torso = add_empty(f"{name}_Torso", loc=(0, 0, 2.2 * s), parent=pelvis, collection="03_Actors")
    add_box(f"{name}_ChestMesh", (8.8 * s, 14.8 * s, 11.2 * s), (0, 0, 5.6 * s), mat=m_main, parent=torso, collection="03_Actors", bevel=0.2 * s)
    add_box(f"{name}_Backpack", (4.0 * s, 9.0 * s, 8.4 * s), (-5.6 * s, 0, 6.2 * s), mat=m_dark, parent=torso, collection="03_Actors", bevel=0.15 * s)

    head = add_empty(f"{name}_Head", loc=(1.4 * s, 0, 12.2 * s), parent=torso, collection="03_Actors")
    add_box(f"{name}_HeadMesh", (6.0 * s, 5.4 * s, 3.8 * s), (0, 0, 0), mat=m_light, parent=head, collection="03_Actors", bevel=0.12 * s)
    add_box(f"{name}_VisorEyes", (0.5 * s, 4.2 * s, 1.4 * s), (3.1 * s, 0, 0), mat=m_eye, parent=head, collection="03_Actors", bevel=0.0)

    rig: Dict[str, bpy.types.Object] = {"root": root, "pelvis": pelvis, "torso": torso, "head": head}

    # Legs (local +Y = Left, -Y = Right)
    for prefix, sign in (("l", 1.0), ("r", -1.0)):
        hip = add_empty(f"{name}_{prefix.upper()}_Hip", loc=(0, sign * 3.5 * s, -1.2 * s), parent=pelvis, collection="03_Actors")
        add_box(f"{name}_{prefix.upper()}_Thigh", (5.0 * s, 4.4 * s, 9.4 * s), (0, 0, -4.7 * s), mat=m_main, parent=hip, collection="03_Actors", bevel=0.12 * s)
        knee = add_empty(f"{name}_{prefix.upper()}_Knee", loc=(0, 0, -9.4 * s), parent=hip, collection="03_Actors")
        add_box(f"{name}_{prefix.upper()}_Shin", (5.6 * s, 4.8 * s, 9.4 * s), (0, 0, -4.7 * s), mat=m_dark, parent=knee, collection="03_Actors", bevel=0.12 * s)
        ankle = add_empty(f"{name}_{prefix.upper()}_Ankle", loc=(0, 0, -9.4 * s), parent=knee, collection="03_Actors")
        add_box(f"{name}_{prefix.upper()}_Foot", (8.8 * s, 5.6 * s, 2.2 * s), (1.2 * s, 0, -1.1 * s), mat=m_dark, parent=ankle, collection="03_Actors", bevel=0.1 * s)
        rig[f"{prefix}_hip"] = hip
        rig[f"{prefix}_knee"] = knee
        rig[f"{prefix}_ankle"] = ankle

    # Arms + Articulated Fist Joint
    for prefix, sign in (("l", 1.0), ("r", -1.0)):
        sh = add_empty(f"{name}_{prefix.upper()}_Shoulder", loc=(0, sign * 10.2 * s, 9.2 * s), parent=torso, collection="03_Actors")
        add_box(f"{name}_{prefix.upper()}_Pauldron", (7.2 * s, 5.6 * s, 5.8 * s), (0, sign * 0.4 * s, 0.6 * s), mat=m_light, parent=sh, collection="03_Actors", bevel=0.15 * s)
        add_box(f"{name}_{prefix.upper()}_UpperArm", (4.0 * s, 4.0 * s, 8.8 * s), (0, 0, -4.4 * s), mat=m_dark, parent=sh, collection="03_Actors", bevel=0.1 * s)
        elb = add_empty(f"{name}_{prefix.upper()}_Elbow", loc=(0, 0, -8.8 * s), parent=sh, collection="03_Actors")
        add_box(f"{name}_{prefix.upper()}_Forearm", (4.8 * s, 4.6 * s, 9.2 * s), (0, 0, -4.6 * s), mat=m_main, parent=elb, collection="03_Actors", bevel=0.12 * s)
        hand = add_empty(f"{name}_{prefix.upper()}_Hand", loc=(0, 0, -9.4 * s), parent=elb, collection="03_Actors")
        add_box(f"{name}_{prefix.upper()}_Palm", (2.4 * s, 4.2 * s, 3.4 * s), (0, 0, -1.7 * s), mat=m_main, parent=hand, collection="03_Actors", bevel=0.08 * s)
        fingers = add_empty(f"{name}_{prefix.upper()}_Fingers", loc=(0.4 * s, 0, -3.4 * s), parent=hand, collection="03_Actors")
        for fi, fy in enumerate((-1.4, -0.46, 0.46, 1.4)):
            add_box(f"{name}_{prefix.upper()}_F{fi}", (1.1 * s, 0.8 * s, 3.2 * s), (0, fy * s, -1.6 * s), mat=m_light, parent=fingers, collection="03_Actors", bevel=0.05 * s)
        rig[f"{prefix}_shoulder"] = sh
        rig[f"{prefix}_elbow"] = elb
        rig[f"{prefix}_hand"] = hand
        rig[f"{prefix}_fingers"] = fingers

    return rig


def create_quadruped_beast_rig(
    name: str = "Kaiju_Purple",
    color_hex: str = "#6D28D9",
    dark_hex: str = "#4A1D8E",
    glow_hex: str = "#38BDF8",
    length: float = 64.0,
    loc: Sequence[float] = (0.0, 0.0, 0.0),
    yaw_deg: float = 180.0,
) -> Dict[str, bpy.types.Object]:
    """
    Hierarchical sprawling quadruped crocodilian/leviathan rig (Z-up, local +X is forward, Z=0 ground).
    Strictly quadruped belly-low posture with 4 splayed clawed legs and 5-segment tail.
    """
    s = float(length) / 64.0
    m_main = make_clay_material(f"Mat_{name}_Main", color_hex, roughness=0.68)
    m_dark = make_clay_material(f"Mat_{name}_Dark", dark_hex, roughness=0.74)
    m_glow = make_clay_material(f"Mat_{name}_Glow", glow_hex, roughness=0.25, emission_strength=2.8)
    m_dot = make_clay_material(f"Mat_{name}_Dots", "#F8FAFC", roughness=0.2, emission_strength=3.0)

    root = add_empty(f"{name}_Root", loc=loc, rot_deg=(0, 0, yaw_deg), collection="03_Actors")
    torso = add_empty(f"{name}_Torso", loc=(0, 0, 8.8 * s), parent=root, collection="03_Actors")
    add_box(f"{name}_TorsoMesh", (22.0 * s, 14.5 * s, 10.5 * s), (0, 0, 0), mat=m_main, parent=torso, collection="03_Actors", bevel=0.25 * s)
    # Dorsal ridge plates
    for i in range(6):
        add_box(f"{name}_Ridge_{i}", (2.6 * s, 2.4 * s, 3.4 * s), ((8.5 - i * 3.4) * s, 0, 6.2 * s), mat=m_dark, parent=torso, collection="03_Actors", bevel=0.1 * s)
    # Flank bioluminescent strips
    for side in (-1.0, 1.0):
        for i in range(4):
            add_box(f"{name}_Glow_{side}_{i}", (2.8 * s, 0.7 * s, 1.5 * s), ((6.5 - i * 4.4) * s, side * 7.5 * s, -0.8 * s), mat=m_glow, parent=torso, collection="03_Actors", bevel=0.0)

    neck = add_empty(f"{name}_Neck", loc=(11.0 * s, 0, 0.2 * s), parent=torso, collection="03_Actors")
    add_box(f"{name}_NeckMesh", (7.5 * s, 10.0 * s, 8.2 * s), (3.5 * s, 0, 0), mat=m_main, parent=neck, collection="03_Actors", bevel=0.15 * s)

    head = add_empty(f"{name}_Head", loc=(7.0 * s, 0, 0.0), parent=neck, collection="03_Actors")
    upper_jaw = add_empty(f"{name}_UpperJaw", loc=(0, 0, 0.4 * s), parent=head, collection="03_Actors")
    add_box(f"{name}_Skull", (6.5 * s, 8.4 * s, 3.8 * s), (3.2 * s, 0, 0.6 * s), mat=m_main, parent=upper_jaw, collection="03_Actors", bevel=0.12 * s)
    add_box(f"{name}_Snout", (12.0 * s, 4.4 * s, 2.4 * s), (12.2 * s, 0, 0.0), mat=m_main, parent=upper_jaw, collection="03_Actors", bevel=0.1 * s)
    for i in range(6):
        for side in (-1.0, 1.0):
            add_box(f"{name}_Dot_{side}_{i}", (0.65 * s, 0.55 * s, 0.55 * s), ((5.0 + i * 2.2) * s, side * (3.8 - i * 0.32) * s, 0.3 * s), mat=m_dot, parent=upper_jaw, collection="03_Actors", bevel=0.0)

    lower_jaw = add_empty(f"{name}_LowerJaw", loc=(0, 0, -1.4 * s), parent=head, collection="03_Actors")
    add_box(f"{name}_LowerJawMesh", (16.5 * s, 4.2 * s, 1.8 * s), (8.4 * s, 0, 0.0), mat=m_dark, parent=lower_jaw, collection="03_Actors", bevel=0.08 * s)

    rig: Dict[str, bpy.types.Object] = {
        "root": root,
        "torso": torso,
        "neck": neck,
        "head": head,
        "upper_jaw": upper_jaw,
        "lower_jaw": lower_jaw,
    }

    # 4 Sprawling clawed legs
    leg_defs = (("fl", 7.2, 1.0), ("fr", 7.2, -1.0), ("rl", -7.2, 1.0), ("rr", -7.2, -1.0))
    for key, lx, side in leg_defs:
        leg = add_empty(f"{name}_Leg_{key.upper()}", loc=(lx * s, side * 7.2 * s, -1.8 * s), parent=torso, collection="03_Actors")
        add_box(f"{name}_UpperLeg_{key}", (4.4 * s, 6.2 * s, 4.0 * s), (0, side * 3.0 * s, -1.2 * s), mat=m_dark, parent=leg, collection="03_Actors", bevel=0.1 * s)
        add_box(f"{name}_LowerLeg_{key}", (4.2 * s, 4.2 * s, 6.2 * s), (0.6 * s, side * 5.2 * s, -4.4 * s), mat=m_main, parent=leg, collection="03_Actors", bevel=0.1 * s)
        add_box(f"{name}_Foot_{key}", (6.4 * s, 5.4 * s, 1.8 * s), (1.8 * s, side * 5.2 * s, -6.5 * s), mat=m_dark, parent=leg, collection="03_Actors", bevel=0.08 * s)
        rig[f"{key}_leg"] = leg

    # 5-segment articulated tail
    tail_parent = torso
    tail_segs: List[bpy.types.Object] = []
    seg_len = 5.4 * s
    for i in range(5):
        ox = -11.0 * s if i == 0 else -seg_len
        t_piv = add_empty(f"{name}_Tail_{i}", loc=(ox, 0, -0.6 * s if i == 0 else 0.0), parent=tail_parent, collection="03_Actors")
        taper = 1.0 - i * 0.16
        add_box(f"{name}_TailMesh_{i}", (seg_len * 1.05, 8.8 * taper * s, 6.2 * taper * s), (-seg_len * 0.5, 0, 0), mat=m_main if i % 2 == 0 else m_dark, parent=t_piv, collection="03_Actors", bevel=0.1 * s)
        tail_segs.append(t_piv)
        tail_parent = t_piv
    rig["tail_0"] = tail_segs[0]
    rig["tail_1"] = tail_segs[1]
    rig["tail_2"] = tail_segs[2]
    rig["tail_3"] = tail_segs[3]
    rig["tail_4"] = tail_segs[4]

    return rig


def create_vehicle_prop(
    name: str,
    kind: str = "car",
    color_hex: str = "#6B7684",
    loc: Sequence[float] = (0.0, 0.0, 0.0),
    yaw_deg: float = 0.0,
) -> bpy.types.Object:
    root = add_empty(f"{name}_Root", loc=loc, rot_deg=(0, 0, yaw_deg), collection="02_Props")
    m_body = make_clay_material(f"Mat_{name}", color_hex, roughness=0.65)
    m_dark = make_clay_material(f"Mat_{name}_Dark", "#3B424C", roughness=0.80)
    if kind == "bus":
        add_box(f"{name}_Hull", (11.5, 2.7, 2.8), (0, 0, 1.8), mat=m_body, parent=root, collection="02_Props", bevel=0.08)
        add_box(f"{name}_Chassis", (10.6, 2.5, 0.6), (0, 0, 0.35), mat=m_dark, parent=root, collection="02_Props", bevel=0.03)
    else:
        add_box(f"{name}_Body", (4.6, 1.95, 0.85), (0, 0, 0.58), mat=m_body, parent=root, collection="02_Props", bevel=0.06)
        add_box(f"{name}_Cabin", (2.5, 1.7, 0.65), (-0.25, 0, 1.25), mat=m_dark, parent=root, collection="02_Props", bevel=0.05)
    return root


def create_wuxia_fighter_rig(
    name: str = "Red_Swordsman",
    color_hex: str = "#E05252",
    dark_hex: str = "#B23030",
    height: float = 1.78,
    headgear: str = "topknot",
    loc: Sequence[float] = (0.0, 0.0, 0.0),
    yaw_deg: float = 0.0,
) -> Dict[str, bpy.types.Object]:
    """
    Articulated solid-color Wuxia martial-artist rig (Z-up, local +X is forward, Z=0 ground).
    Preserves HappyWan solid-color spherical head & cohesive identity color while exposing
    full shoulder/elbow/hand, hip/knee/ankle, torso, and flowing coat-tail sash joints.
    """
    s = float(height) / 1.78
    m_main = make_clay_material(f"Mat_{name}_Main", color_hex, roughness=0.64)
    m_dark = make_clay_material(f"Mat_{name}_Dark", dark_hex, roughness=0.72)

    root = add_empty(f"{name}_Root", loc=loc, rot_deg=(0, 0, yaw_deg), collection="03_Actors")
    pelvis = add_empty(f"{name}_Pelvis", loc=(0, 0, 0.92 * s), parent=root, collection="03_Actors")
    add_box(f"{name}_PelvisMesh", (0.22 * s, 0.32 * s, 0.16 * s), (0, 0, 0), mat=m_dark, parent=pelvis, collection="03_Actors", bevel=0.02 * s)

    torso = add_empty(f"{name}_Torso", loc=(0, 0, 0.08 * s), parent=pelvis, collection="03_Actors")
    add_cylinder(f"{name}_Chest", radius=0.175 * s, height=0.50 * s, loc=(0, 0, 0.25 * s), mat=m_main, parent=torso, collection="03_Actors", vertices=20)
    # Flowing rear Wuxia coat-tail / sash
    sash = add_empty(f"{name}_Sash", loc=(-0.12 * s, 0, 0.04 * s), parent=pelvis, collection="03_Actors")
    add_box(f"{name}_SashMesh", (0.07 * s, 0.32 * s, 0.56 * s), (-0.04 * s, 0, -0.28 * s), rot_deg=(0, 14, 0), mat=m_dark, parent=sash, collection="03_Actors", bevel=0.015 * s)

    head = add_empty(f"{name}_Head", loc=(0, 0, 0.58 * s), parent=torso, collection="03_Actors")
    add_sphere(f"{name}_HeadSphere", radius=0.145 * s, loc=(0, 0, 0.08 * s), mat=m_main, parent=head, collection="03_Actors")
    hat_obj = None
    if headgear == "topknot":
        add_cylinder(f"{name}_Topknot", radius=0.048 * s, height=0.09 * s, loc=(-0.02 * s, 0, 0.24 * s), mat=m_dark, parent=head, collection="03_Actors", vertices=14)
    elif headgear == "hat":
        bpy.ops.mesh.primitive_cone_add(vertices=28, radius1=0.36 * s, radius2=0.03 * s, depth=0.18 * s)
        hat_obj = bpy.context.active_object
        hat_obj.name = f"{name}_BambooHat"
        hat_obj.location = (0.0, 0.0, 0.22 * s)
        _link_only_to_collection(hat_obj, "03_Actors")
        hat_obj.parent = head
        _assign_mat(hat_obj, m_dark)

    rig: Dict[str, bpy.types.Object] = {
        "root": root,
        "pelvis": pelvis,
        "torso": torso,
        "sash": sash,
        "head": head,
    }
    if hat_obj is not None:
        rig["hat"] = hat_obj

    # Articulated Legs (local +Y = Left, -Y = Right)
    for prefix, sign in (("l", 1.0), ("r", -1.0)):
        hip = add_empty(f"{name}_{prefix.upper()}_Hip", loc=(0, sign * 0.11 * s, -0.04 * s), parent=pelvis, collection="03_Actors")
        add_cylinder(f"{name}_{prefix.upper()}_Thigh", radius=0.078 * s, height=0.42 * s, loc=(0, 0, -0.21 * s), mat=m_main, parent=hip, collection="03_Actors", vertices=16)
        knee = add_empty(f"{name}_{prefix.upper()}_Knee", loc=(0, 0, -0.42 * s), parent=hip, collection="03_Actors")
        add_cylinder(f"{name}_{prefix.upper()}_Shin", radius=0.066 * s, height=0.40 * s, loc=(0, 0, -0.20 * s), mat=m_dark, parent=knee, collection="03_Actors", vertices=16)
        ankle = add_empty(f"{name}_{prefix.upper()}_Ankle", loc=(0, 0, -0.40 * s), parent=knee, collection="03_Actors")
        add_box(f"{name}_{prefix.upper()}_Foot", (0.22 * s, 0.11 * s, 0.08 * s), (0.04 * s, 0, -0.04 * s), mat=m_dark, parent=ankle, collection="03_Actors", bevel=0.015 * s)
        rig[f"{prefix}_hip"] = hip
        rig[f"{prefix}_knee"] = knee
        rig[f"{prefix}_ankle"] = ankle

    # Articulated Arms
    for prefix, sign in (("l", 1.0), ("r", -1.0)):
        sh = add_empty(f"{name}_{prefix.upper()}_Shoulder", loc=(0, sign * 0.22 * s, 0.45 * s), parent=torso, collection="03_Actors")
        add_cylinder(f"{name}_{prefix.upper()}_UpperArm", radius=0.062 * s, height=0.30 * s, loc=(0, 0, -0.15 * s), mat=m_main, parent=sh, collection="03_Actors", vertices=14)
        elb = add_empty(f"{name}_{prefix.upper()}_Elbow", loc=(0, 0, -0.30 * s), parent=sh, collection="03_Actors")
        add_cylinder(f"{name}_{prefix.upper()}_Forearm", radius=0.056 * s, height=0.28 * s, loc=(0, 0, -0.14 * s), mat=m_main, parent=elb, collection="03_Actors", vertices=14)
        hand = add_empty(f"{name}_{prefix.upper()}_Hand", loc=(0, 0, -0.28 * s), parent=elb, collection="03_Actors")
        add_sphere(f"{name}_{prefix.upper()}_Fist", radius=0.062 * s, loc=(0, 0, -0.04 * s), mat=m_dark, parent=hand, collection="03_Actors", segments=14, ring_count=10)
        rig[f"{prefix}_shoulder"] = sh
        rig[f"{prefix}_elbow"] = elb
        rig[f"{prefix}_hand"] = hand

    return rig


def create_wuxia_sword(
    name: str = "Wuxia_Sword",
    blade_hex: str = "#F1F5F9",
    hilt_hex: str = "#94A3B8",
    length: float = 1.12,
    parent: Optional[bpy.types.Object] = None,
    emission: float = 0.25,
) -> bpy.types.Object:
    """Create a Chinese Jian longsword extending along local +X from the grip origin."""
    root = add_empty(f"{name}_Root", loc=(0, 0, -0.05), parent=parent, collection="02_Props")
    m_blade = make_clay_material(f"Mat_{name}_Blade", blade_hex, roughness=0.25, metallic=0.65, emission_strength=emission)
    m_hilt = make_clay_material(f"Mat_{name}_Hilt", hilt_hex, roughness=0.55, metallic=0.4)
    blade_len = length * 0.82
    add_box(f"{name}_Grip", (0.18, 0.036, 0.036), (-0.06, 0, 0), mat=m_hilt, parent=root, collection="02_Props", bevel=0.005)
    add_box(f"{name}_Guard", (0.04, 0.14, 0.05), (0.04, 0, 0), mat=m_hilt, parent=root, collection="02_Props", bevel=0.006)
    add_box(f"{name}_Blade", (blade_len, 0.042, 0.016), (0.06 + blade_len * 0.5, 0, 0), mat=m_blade, parent=root, collection="02_Props", bevel=0.003)
    return root


def create_wuxia_spear(
    name: str = "Wuxia_Spear",
    shaft_hex: str = "#EAB308",
    tip_hex: str = "#FEF08A",
    length: float = 2.35,
    parent: Optional[bpy.types.Object] = None,
) -> bpy.types.Object:
    """Create a Chinese long spear extending along local +X (centered near 40% back for grip)."""
    root = add_empty(f"{name}_Root", loc=(0, 0, -0.05), parent=parent, collection="02_Props")
    m_shaft = make_clay_material(f"Mat_{name}_Shaft", shaft_hex, roughness=0.45, metallic=0.15)
    m_tip = make_clay_material(f"Mat_{name}_Tip", tip_hex, roughness=0.22, metallic=0.65, emission_strength=0.45)
    m_tassel = make_clay_material(f"Mat_{name}_Tassel", "#F97316", roughness=0.65)
    shaft_len = length * 0.85
    add_cylinder(f"{name}_Shaft", radius=0.024, height=shaft_len, loc=(0.25, 0, 0), rot_deg=(0, 90, 0), mat=m_shaft, parent=root, collection="02_Props", vertices=12)
    tip_x = 0.25 + shaft_len * 0.5
    add_box(f"{name}_Tassel", (0.14, 0.08, 0.08), (tip_x - 0.05, 0, 0), mat=m_tassel, parent=root, collection="02_Props", bevel=0.01)
    add_box(f"{name}_Head", (0.34, 0.068, 0.024), (tip_x + 0.17, 0, 0), mat=m_tip, parent=root, collection="02_Props", bevel=0.005)
    return root


def add_chinese_pavilion(
    name: str = "Wuxia_Pavilion",
    loc: Sequence[float] = (0.0, 9.5, 0.0),
    width: float = 7.6,
    depth: float = 6.0,
    pillar_h: float = 4.6,
) -> bpy.types.Object:
    """Build a stylized two-tier upturned-eave Chinese pavilion for Wuxia scale & silhouette."""
    root = add_empty(f"{name}_Root", loc=loc, collection="01_Environment")
    m_stone = make_clay_material(f"Mat_{name}_Stone", "#5A6472", roughness=0.82)
    m_wood = make_clay_material(f"Mat_{name}_Wood", "#44363A", roughness=0.72)
    m_roof = make_clay_material(f"Mat_{name}_Roof", "#3C4654", roughness=0.68)
    m_lantern = make_clay_material(f"Mat_{name}_Lantern", "#F59E0B", roughness=0.35, emission_strength=2.6)

    # Raised stone platform
    add_box(f"{name}_Base", (width + 1.4, depth + 1.4, 0.55), (0, 0, 0.275), mat=m_stone, parent=root, collection="01_Environment", bevel=0.04)
    # 4 Corner wooden pillars + eaves lanterns
    hw, hd = width * 0.44, depth * 0.42
    for idx, (px, py) in enumerate(((-hw, -hd), (hw, -hd), (-hw, hd), (hw, hd))):
        add_cylinder(f"{name}_Pillar_{idx}", radius=0.22, height=pillar_h, loc=(px, py, 0.55 + pillar_h * 0.5), mat=m_wood, parent=root, collection="01_Environment", vertices=16)
        if py < 0:
            add_sphere(f"{name}_Lantern_{idx}", radius=0.24, loc=(px, py - 0.55, 0.55 + pillar_h - 0.6), mat=m_lantern, parent=root, collection="01_Environment")
    # Tier 1 sweeping roof eaves + upturned corner tips
    z1 = 0.55 + pillar_h
    add_box(f"{name}_Roof1_Main", (width + 2.4, depth + 2.4, 0.55), (0, 0, z1 + 0.25), mat=m_roof, parent=root, collection="01_Environment", bevel=0.06)
    add_box(f"{name}_Roof1_Mid", (width + 1.0, depth + 1.0, 0.85), (0, 0, z1 + 0.90), mat=m_roof, parent=root, collection="01_Environment", bevel=0.06)
    for sx in (-1.0, 1.0):
        add_box(f"{name}_Eave1_{sx}", (1.3, depth + 2.6, 0.22), (sx * (width * 0.5 + 1.45), 0, z1 + 0.48), rot_deg=(0, -sx * 20, 0), mat=m_roof, parent=root, collection="01_Environment", bevel=0.03)
    # Tier 2 upper pavilion roof + finial
    z2 = z1 + 2.35
    add_box(f"{name}_UpperCore", (width * 0.62, depth * 0.58, 1.25), (0, 0, z1 + 1.75), mat=m_wood, parent=root, collection="01_Environment", bevel=0.04)
    add_box(f"{name}_Roof2_Main", (width * 0.88, depth * 0.84, 0.52), (0, 0, z2 + 0.25), mat=m_roof, parent=root, collection="01_Environment", bevel=0.05)
    add_box(f"{name}_Roof2_Top", (width * 0.48, depth * 0.46, 0.72), (0, 0, z2 + 0.82), mat=m_roof, parent=root, collection="01_Environment", bevel=0.05)
    add_cylinder(f"{name}_Finial", radius=0.10, height=0.85, loc=(0, 0, z2 + 1.55), mat=m_roof, parent=root, collection="01_Environment", vertices=12)
    return root


def add_bamboo_stalk(
    name: str,
    loc: Sequence[float],
    height: float = 9.5,
    radius: float = 0.085,
    hex_color: str = "#48685B",
    lean_deg: Tuple[float, float] = (0.0, 0.0),
) -> bpy.types.Object:
    """Add a clean cylindrical bamboo stalk grounded at Z=0."""
    m = make_clay_material(f"Mat_Bamboo_{hex_color}", hex_color, roughness=0.72)
    return add_cylinder(
        name,
        radius=radius,
        height=height,
        loc=(loc[0], loc[1], 0.0),
        rot_deg=(lean_deg[0], lean_deg[1], 0.0),
        mat=m,
        collection="01_Environment",
        base_on_z0=True,
        vertices=12,
    )


# ─── Keyframing & Multi-Camera Cut Helpers ────────────────────────────────────


def sec_to_frame(sec: float, fps: Optional[int] = None) -> int:
    f = int(fps if fps is not None else bpy.context.scene.render.fps)
    return max(1, 1 + int(round(float(sec) * f)))


def key_pose(
    obj: bpy.types.Object,
    sec: float,
    loc: Optional[Sequence[float]] = None,
    rot_deg: Optional[Sequence[float]] = None,
    scale: Optional[Sequence[float]] = None,
    hide: Optional[bool] = None,
) -> int:
    frame = sec_to_frame(sec)
    if loc is not None:
        obj.location = tuple(float(v) for v in loc)
        obj.keyframe_insert(data_path="location", frame=frame)
    if rot_deg is not None:
        obj.rotation_euler = tuple(math.radians(float(a)) for a in rot_deg)
        obj.keyframe_insert(data_path="rotation_euler", frame=frame)
    if scale is not None:
        obj.scale = tuple(float(v) for v in scale)
        obj.keyframe_insert(data_path="scale", frame=frame)
    if hide is not None:
        obj.hide_viewport = bool(hide)
        obj.hide_render = bool(hide)
        obj.keyframe_insert(data_path="hide_viewport", frame=frame)
        obj.keyframe_insert(data_path="hide_render", frame=frame)
    return frame


def add_shot_camera(
    name: str,
    start_sec: float,
    end_sec: float,
    from_pos: Sequence[float],
    to_pos: Sequence[float],
    from_target: Sequence[float],
    to_target: Sequence[float],
    fov_deg: float = 64.0,
    bind_marker: bool = True,
) -> Tuple[bpy.types.Object, bpy.types.Object]:
    """
    Create a TrackTo-aimed camera with exact vertical FOV (ideal for 9:16 & 16:9)
    and bind a Blender Timeline Marker at start_sec for automatic multi-shot cutting.
    """
    cam_data = bpy.data.cameras.new(name)
    cam_data.sensor_fit = "VERTICAL"
    cam_data.angle = math.radians(float(fov_deg))
    cam_data.clip_start = 0.2
    cam_data.clip_end = 1000.0
    cam_obj = bpy.data.objects.new(name, cam_data)
    _link_only_to_collection(cam_obj, "05_Cameras")

    target = add_empty(f"{name}_Target", loc=from_target, collection="05_Cameras")
    con = cam_obj.constraints.new(type="TRACK_TO")
    con.target = target
    con.track_axis = "TRACK_NEGATIVE_Z"
    con.up_axis = "UP_Y"

    key_pose(cam_obj, start_sec, loc=from_pos)
    key_pose(cam_obj, end_sec, loc=to_pos)
    key_pose(target, start_sec, loc=from_target)
    key_pose(target, end_sec, loc=to_target)

    scene = bpy.context.scene
    if scene.camera is None:
        scene.camera = cam_obj
    if bind_marker:
        marker = scene.timeline_markers.new(name=name, frame=sec_to_frame(start_sec))
        marker.camera = cam_obj
    return cam_obj, target


def add_punch_shot_camera(
    name: str,
    start_sec: float,
    end_sec: float,
    from_pos: Sequence[float],
    to_pos: Sequence[float],
    from_target: Sequence[float],
    to_target: Sequence[float],
    punch_at_sec: Optional[float] = None,
    punch_dur_sec: float = 0.85,
    fov_deg: float = 54.0,
    bind_marker: bool = True,
) -> Tuple[bpy.types.Object, bpy.types.Object]:
    """
    Short-drama 'Accent Snap-Push + Hold' (重音急推 + 硬定格) camera:
    - Holds steady at `from_pos` until `punch_at_sec` (default: starts immediately at `start_sec`),
    - Snaps smoothly into `to_pos` within `punch_dur_sec` (default 0.85s, recommended 0.7-1.1s),
    - Locks dead-still at `to_pos` until `end_sec` using AUTO_CLAMPED Bezier handles to prevent
      Blender spline overshoot/bounce during the hold.
    """
    cam_data = bpy.data.cameras.new(name)
    cam_data.sensor_fit = "VERTICAL"
    cam_data.angle = math.radians(float(fov_deg))
    cam_data.clip_start = 0.2
    cam_data.clip_end = 1000.0
    cam_obj = bpy.data.objects.new(name, cam_data)
    _link_only_to_collection(cam_obj, "05_Cameras")

    target = add_empty(f"{name}_Target", loc=from_target, collection="05_Cameras")
    con = cam_obj.constraints.new(type="TRACK_TO")
    con.target = target
    con.track_axis = "TRACK_NEGATIVE_Z"
    con.up_axis = "UP_Y"

    p_start = float(start_sec) if punch_at_sec is None else max(float(start_sec), min(float(punch_at_sec), float(end_sec) - 0.1))
    p_end = min(float(end_sec), p_start + max(0.25, float(punch_dur_sec)))

    key_pose(cam_obj, start_sec, loc=from_pos)
    key_pose(target, start_sec, loc=from_target)
    if p_start > start_sec + 0.04:
        key_pose(cam_obj, p_start, loc=from_pos)
        key_pose(target, p_start, loc=from_target)
    key_pose(cam_obj, p_end, loc=to_pos)
    key_pose(target, p_end, loc=to_target)
    if end_sec > p_end + 0.04:
        key_pose(cam_obj, end_sec, loc=to_pos)
        key_pose(target, end_sec, loc=to_target)

    for animated in (cam_obj, target):
        for fc in _iter_action_fcurves(animated):
            for kp in fc.keyframe_points:
                kp.interpolation = "BEZIER"
                kp.handle_left_type = "AUTO_CLAMPED"
                kp.handle_right_type = "AUTO_CLAMPED"

    scene = bpy.context.scene
    if scene.camera is None:
        scene.camera = cam_obj
    if bind_marker:
        marker = scene.timeline_markers.new(name=name, frame=sec_to_frame(start_sec))
        marker.camera = cam_obj
    return cam_obj, target


def add_single_take_camera(
    name: str,
    keyframes: Sequence[Tuple[float, Sequence[float], Sequence[float]]],
    fov_deg: float = 64.0,
) -> Tuple[bpy.types.Object, bpy.types.Object]:
    """Create a single continuous camera spline from [(sec, pos, target), ...]."""
    cam_data = bpy.data.cameras.new(name)
    cam_data.sensor_fit = "VERTICAL"
    cam_data.angle = math.radians(float(fov_deg))
    cam_data.clip_start = 0.2
    cam_data.clip_end = 1000.0
    cam_obj = bpy.data.objects.new(name, cam_data)
    _link_only_to_collection(cam_obj, "05_Cameras")

    target = add_empty(f"{name}_Target", loc=keyframes[0][2], collection="05_Cameras")
    con = cam_obj.constraints.new(type="TRACK_TO")
    con.target = target
    con.track_axis = "TRACK_NEGATIVE_Z"
    con.up_axis = "UP_Y"

    for sec, pos, tgt in keyframes:
        key_pose(cam_obj, sec, loc=pos)
        key_pose(target, sec, loc=tgt)

    bpy.context.scene.camera = cam_obj
    return cam_obj, target


def _iter_action_fcurves(obj: bpy.types.Object):
    """Yield all F-Curves on obj's action, compatible with both Blender 4.x and Blender 5.x Layered/Slotted Actions."""
    anim = getattr(obj, "animation_data", None)
    action = getattr(anim, "action", None) if anim else None
    if action is None:
        return
    legacy = getattr(action, "fcurves", None)
    if legacy is not None:
        for fc in legacy:
            yield fc
        return
    for layer in getattr(action, "layers", []):
        for strip in getattr(layer, "strips", []):
            for bag in getattr(strip, "channelbags", []):
                for fc in getattr(bag, "fcurves", []):
                    yield fc


def set_constant_hide_keyframes(obj: bpy.types.Object, frame_hide_pairs: Sequence[Tuple[int, bool]]) -> None:
    """Keyframe hide_render & hide_viewport with CONSTANT interpolation across shot cut frames."""
    for frame, is_hidden in frame_hide_pairs:
        obj.hide_render = bool(is_hidden)
        obj.hide_viewport = bool(is_hidden)
        obj.keyframe_insert(data_path="hide_render", frame=int(frame))
        obj.keyframe_insert(data_path="hide_viewport", frame=int(frame))
    for fc in _iter_action_fcurves(obj):
        if fc.data_path in ("hide_render", "hide_viewport"):
            for kp in fc.keyframe_points:
                kp.interpolation = "CONSTANT"


def _clamp_bezier_handles(*objs: bpy.types.Object) -> None:
    """Apply AUTO_CLAMPED Bezier handles across all F-Curves to prevent spline overshoot/bounce."""
    for animated in objs:
        for fc in _iter_action_fcurves(animated):
            for kp in fc.keyframe_points:
                kp.interpolation = "BEZIER"
                kp.handle_left_type = "AUTO_CLAMPED"
                kp.handle_right_type = "AUTO_CLAMPED"


def _create_tracked_camera_rig(
    name: str,
    start_sec: float,
    init_pos: Sequence[float],
    init_target: Sequence[float],
    fov_deg: float = 54.0,
    roll_deg: float = 0.0,
    bind_marker: bool = True,
) -> Tuple[bpy.types.Object, bpy.types.Object, bpy.types.Object]:
    """
    Create a two-tier camera rig:
      Rig_Empty (with TRACK_TO aiming at Target) -> child Camera (with local Z roll_deg for Dutch tilt).
    Keeping roll on the child camera prevents TRACK_TO UP_Y from wiping out Dutch-angle rotation.
    """
    rig = add_empty(f"{name}_Rig", loc=init_pos, collection="05_Cameras")
    target = add_empty(f"{name}_Target", loc=init_target, collection="05_Cameras")
    con = rig.constraints.new(type="TRACK_TO")
    con.target = target
    con.track_axis = "TRACK_NEGATIVE_Z"
    con.up_axis = "UP_Y"

    cam_data = bpy.data.cameras.new(name)
    cam_data.sensor_fit = "VERTICAL"
    cam_data.angle = math.radians(float(fov_deg))
    cam_data.clip_start = 0.2
    cam_data.clip_end = 1000.0
    cam_obj = bpy.data.objects.new(name, cam_data)
    _link_only_to_collection(cam_obj, "05_Cameras")
    cam_obj.parent = rig
    cam_obj.location = (0.0, 0.0, 0.0)
    cam_obj.rotation_euler = (0.0, 0.0, math.radians(float(roll_deg)))

    scene = bpy.context.scene
    if scene.camera is None:
        scene.camera = cam_obj
    if bind_marker:
        marker = scene.timeline_markers.new(name=name, frame=sec_to_frame(start_sec))
        marker.camera = cam_obj
    return rig, cam_obj, target


def add_static_lockoff_camera(
    name: str,
    start_sec: float,
    end_sec: float,
    pos: Sequence[float],
    target: Sequence[float],
    fov_deg: float = 50.0,
    roll_deg: float = 0.0,
    breathing_amp: float = 0.0,
    bind_marker: bool = True,
) -> Tuple[bpy.types.Object, bpy.types.Object]:
    """
    Cold, authoritative static tripod lock-off camera (定机位 / 俯仰权力构图 / 荷兰微斜角).
    Set `roll_deg` (e.g. 4.5 to 7.0) for psychological Dutch tilt; set `breathing_amp` (e.g. 0.015)
    for subtle handheld intimacy without forward pushing.
    """
    rig, cam_obj, tgt = _create_tracked_camera_rig(
        name, start_sec, pos, target, fov_deg=fov_deg, roll_deg=roll_deg, bind_marker=bind_marker
    )
    px, py, pz = float(pos[0]), float(pos[1]), float(pos[2])
    if breathing_amp > 0.0 and (end_sec - start_sec) > 1.2:
        steps = max(3, int(round((end_sec - start_sec) / 1.4)) + 1)
        for i in range(steps):
            t = start_sec + (end_sec - start_sec) * (i / max(1, steps - 1))
            phase = i * math.pi * 0.85
            dx = float(breathing_amp) * 0.6 * math.sin(phase)
            dz = float(breathing_amp) * math.cos(phase)
            key_pose(rig, t, loc=(px + dx, py, pz + dz))
            key_pose(tgt, t, loc=target)
    else:
        key_pose(rig, start_sec, loc=pos)
        key_pose(rig, end_sec, loc=pos)
        key_pose(tgt, start_sec, loc=target)
        key_pose(tgt, end_sec, loc=target)
    _clamp_bezier_handles(rig, tgt)
    return cam_obj, tgt


def add_lateral_dolly_camera(
    name: str,
    start_sec: float,
    end_sec: float,
    from_pos: Sequence[float],
    to_pos: Sequence[float],
    from_target: Sequence[float],
    to_target: Optional[Sequence[float]] = None,
    fov_deg: float = 54.0,
    roll_deg: float = 0.0,
    bind_marker: bool = True,
) -> Tuple[bpy.types.Object, bpy.types.Object]:
    """
    Smooth lateral / diagonal parallax dolly camera (横向视差滑轨 / 前景遮挡揭示).
    Moves parallel to the subject plane to create cinematic depth without repetitive forward push-ins.
    """
    tgt_end = to_target if to_target is not None else from_target
    rig, cam_obj, tgt = _create_tracked_camera_rig(
        name, start_sec, from_pos, from_target, fov_deg=fov_deg, roll_deg=roll_deg, bind_marker=bind_marker
    )
    key_pose(rig, start_sec, loc=from_pos)
    key_pose(rig, end_sec, loc=to_pos)
    key_pose(tgt, start_sec, loc=from_target)
    key_pose(tgt, end_sec, loc=tgt_end)
    _clamp_bezier_handles(rig, tgt)
    return cam_obj, tgt


def add_arc_orbit_camera(
    name: str,
    start_sec: float,
    end_sec: float,
    pivot: Sequence[float],
    radius: float,
    start_angle_deg: float,
    end_angle_deg: float,
    cam_z_start: float = 1.50,
    cam_z_end: Optional[float] = None,
    target_z: float = 1.45,
    fov_deg: float = 50.0,
    roll_deg: float = 0.0,
    samples: int = 12,
    bind_marker: bool = True,
) -> Tuple[bpy.types.Object, bpy.types.Object]:
    """
    True polar orbital arc camera (极坐标圆弧环绕运镜).
    Samples a smooth polar arc around `pivot` at constant `radius` so mid-shot distance never shrinks
    into 9:16 vertical edge-clipping. Angle convention: -90 deg = front (-Y), 0 deg = right (+X).
    """
    cx, cy = float(pivot[0]), float(pivot[1])
    z1 = float(cam_z_start)
    z2 = float(cam_z_end) if cam_z_end is not None else z1
    a0 = math.radians(float(start_angle_deg))
    init_pos = (cx + float(radius) * math.cos(a0), cy + float(radius) * math.sin(a0), z1)
    init_tgt = (cx, cy, float(target_z))
    rig, cam_obj, tgt = _create_tracked_camera_rig(
        name, start_sec, init_pos, init_tgt, fov_deg=fov_deg, roll_deg=roll_deg, bind_marker=bind_marker
    )
    n = max(4, int(samples))
    for i in range(n):
        u = i / float(n - 1)
        u_s = u * u * (3.0 - 2.0 * u)  # smoothstep ease-in-out
        t = start_sec + (end_sec - start_sec) * u
        ang = math.radians(float(start_angle_deg) + (float(end_angle_deg) - float(start_angle_deg)) * u_s)
        cz = z1 + (z2 - z1) * u_s
        px = cx + float(radius) * math.cos(ang)
        py = cy + float(radius) * math.sin(ang)
        key_pose(rig, t, loc=(px, py, cz))
        key_pose(tgt, t, loc=init_tgt)
    _clamp_bezier_handles(rig, tgt)
    return cam_obj, tgt


def add_pull_back_reveal_camera(
    name: str,
    start_sec: float,
    end_sec: float,
    close_pos: Sequence[float],
    wide_pos: Sequence[float],
    close_target: Sequence[float],
    wide_target: Sequence[float],
    pull_at_sec: Optional[float] = None,
    pull_dur_sec: float = 1.8,
    fov_deg: float = 54.0,
    roll_deg: float = 0.0,
    bind_marker: bool = True,
) -> Tuple[bpy.types.Object, bpy.types.Object]:
    """
    Dolly-out reveal / isolation pull-back camera (后拉揭示 / 孤立抽离).
    Holds close framing until `pull_at_sec`, smoothly pulls back over `pull_dur_sec`, then settles steady.
    """
    rig, cam_obj, tgt = _create_tracked_camera_rig(
        name, start_sec, close_pos, close_target, fov_deg=fov_deg, roll_deg=roll_deg, bind_marker=bind_marker
    )
    p_start = float(start_sec) if pull_at_sec is None else max(float(start_sec), min(float(pull_at_sec), float(end_sec) - 0.15))
    p_end = min(float(end_sec), p_start + max(0.3, float(pull_dur_sec)))

    key_pose(rig, start_sec, loc=close_pos)
    key_pose(tgt, start_sec, loc=close_target)
    if p_start > start_sec + 0.04:
        key_pose(rig, p_start, loc=close_pos)
        key_pose(tgt, p_start, loc=close_target)
    key_pose(rig, p_end, loc=wide_pos)
    key_pose(tgt, p_end, loc=wide_target)
    if end_sec > p_end + 0.04:
        key_pose(rig, end_sec, loc=wide_pos)
        key_pose(tgt, end_sec, loc=wide_target)
    _clamp_bezier_handles(rig, tgt)
    return cam_obj, tgt


def add_crane_jib_camera(
    name: str,
    start_sec: float,
    end_sec: float,
    base_xy: Sequence[float],
    z_start: float,
    z_end: float,
    target_start: Sequence[float],
    target_end: Sequence[float],
    end_xy: Optional[Sequence[float]] = None,
    fov_deg: float = 56.0,
    roll_deg: float = 0.0,
    bind_marker: bool = True,
) -> Tuple[bpy.types.Object, bpy.types.Object]:
    """
    Vertical crane / jib reveal camera (垂直摇臂升降俯仰).
    Ideal for low-to-eye power entrances or rising high-angle isolation reveals.
    """
    ex, ey = (float(end_xy[0]), float(end_xy[1])) if end_xy is not None else (float(base_xy[0]), float(base_xy[1]))
    p0 = (float(base_xy[0]), float(base_xy[1]), float(z_start))
    p1 = (ex, ey, float(z_end))
    rig, cam_obj, tgt = _create_tracked_camera_rig(
        name, start_sec, p0, target_start, fov_deg=fov_deg, roll_deg=roll_deg, bind_marker=bind_marker
    )
    key_pose(rig, start_sec, loc=p0)
    key_pose(rig, end_sec, loc=p1)
    key_pose(tgt, start_sec, loc=target_start)
    key_pose(tgt, end_sec, loc=target_end)
    _clamp_bezier_handles(rig, tgt)
    return cam_obj, tgt


def add_follow_track_camera(
    name: str,
    start_sec: float,
    end_sec: float,
    actor_obj: bpy.types.Object,
    world_offset: Sequence[float] = (0.0, -2.2, 1.48),
    target_offset: Sequence[float] = (0.0, 0.0, 1.42),
    fov_deg: float = 54.0,
    roll_deg: float = 0.0,
    samples: int = 12,
    bind_marker: bool = True,
) -> Tuple[bpy.types.Object, bpy.types.Object]:
    """
    Lead / side / tail follow-tracking camera (人物走位定距跟拍).
    Samples `actor_obj` world position across [start_sec, end_sec] so camera motion is motivated
    by the character walking through space rather than pushing in on a static figure.
    """
    scene = bpy.context.scene
    w_off = Vector((float(world_offset[0]), float(world_offset[1]), float(world_offset[2])))
    t_off = Vector((float(target_offset[0]), float(target_offset[1]), float(target_offset[2])))

    scene.frame_set(sec_to_frame(start_sec))
    bpy.context.view_layer.update()
    a0 = actor_obj.matrix_world.translation.copy()
    rig, cam_obj, tgt = _create_tracked_camera_rig(
        name, start_sec, tuple(a0 + w_off), tuple(a0 + t_off), fov_deg=fov_deg, roll_deg=roll_deg, bind_marker=bind_marker
    )
    n = max(4, int(samples))
    for i in range(n):
        u = i / float(n - 1)
        t = start_sec + (end_sec - start_sec) * u
        scene.frame_set(sec_to_frame(t))
        bpy.context.view_layer.update()
        ap = actor_obj.matrix_world.translation.copy()
        key_pose(rig, t, loc=tuple(ap + w_off))
        key_pose(tgt, t, loc=tuple(ap + t_off))
    scene.frame_set(1)
    bpy.context.view_layer.update()
    _clamp_bezier_handles(rig, tgt)
    return cam_obj, tgt


def add_whip_pan_camera(
    name: str,
    start_sec: float,
    end_sec: float,
    pos: Sequence[float],
    from_target: Sequence[float],
    to_target: Sequence[float],
    whip_at_sec: float,
    whip_dur_sec: float = 0.32,
    fov_deg: float = 52.0,
    roll_deg: float = 0.0,
    bind_marker: bool = True,
) -> Tuple[bpy.types.Object, bpy.types.Object]:
    """
    Rapid dramatic whip-pan reaction camera (0.3s 戏剧甩摇反应切).
    Holds `from_target` until `whip_at_sec`, snaps rapidly to `to_target`, and locks dead-still.
    """
    rig, cam_obj, tgt = _create_tracked_camera_rig(
        name, start_sec, pos, from_target, fov_deg=fov_deg, roll_deg=roll_deg, bind_marker=bind_marker
    )
    w_start = max(float(start_sec), min(float(whip_at_sec), float(end_sec) - 0.12))
    w_end = min(float(end_sec), w_start + max(0.18, float(whip_dur_sec)))

    key_pose(rig, start_sec, loc=pos)
    key_pose(rig, end_sec, loc=pos)
    key_pose(tgt, start_sec, loc=from_target)
    if w_start > start_sec + 0.03:
        key_pose(tgt, w_start, loc=from_target)
    key_pose(tgt, w_end, loc=to_target)
    if end_sec > w_end + 0.03:
        key_pose(tgt, end_sec, loc=to_target)
    _clamp_bezier_handles(rig, tgt)
    return cam_obj, tgt


def check_vertical_framing(
    scene: Optional[bpy.types.Scene] = None,
    margin: float = 0.06,
) -> List[Dict[str, object]]:
    """
    Automated 9:16 vertical frustum safety check across all timeline marker cameras.
    Flags shots where (a) zero visible actor roots fall inside the safe box [margin, 1-margin], or
    (b) an actor's head/chest center is half-sliced right on the vertical frame border.
    """
    from bpy_extras.object_utils import world_to_camera_view

    sc = scene if scene is not None else bpy.context.scene
    actors_col = bpy.data.collections.get("03_Actors")
    actor_objs = set(actors_col.objects) if actors_col is not None else set(bpy.data.objects)
    pawns = [
        o for o in actor_objs
        if o.name.endswith("_Root") and o.type == "EMPTY" and o.parent is None and not o.hide_render
    ]
    markers = sorted(sc.timeline_markers, key=lambda m: m.frame)
    issues: List[Dict[str, object]] = []
    if not pawns or not markers:
        return issues

    for idx, m in enumerate(markers):
        cam = m.camera
        if cam is None:
            continue
        f_start = int(m.frame)
        f_end = int(markers[idx + 1].frame - 1) if idx + 1 < len(markers) else int(sc.frame_end)
        sample_frames = sorted(set([
            min(f_end, f_start + 2),
            (f_start + f_end) // 2,
            max(f_start, f_end - 2),
        ]))
        for f in sample_frames:
            sc.frame_set(f)
            bpy.context.view_layer.update()
            safe_count = 0
            border_clipped = []
            for p in pawns:
                pt = p.matrix_world.translation + Vector((0.0, 0.0, 1.32))
                uv = world_to_camera_view(sc, cam, pt)
                if uv.z <= 0.2:
                    continue
                if margin <= uv.x <= (1.0 - margin) and margin <= uv.y <= (1.0 - margin):
                    safe_count += 1
                elif (0.005 <= uv.x < margin or (1.0 - margin) < uv.x <= 0.995) and 0.05 <= uv.y <= 0.95:
                    border_clipped.append({"actor": p.name, "u": round(float(uv.x), 3), "v": round(float(uv.y), 3)})
            if safe_count == 0:
                issues.append({"marker": m.name, "frame": f, "reason": "no_actor_in_safe_frame"})
            elif border_clipped:
                issues.append({"marker": m.name, "frame": f, "reason": "actor_border_clipped", "details": border_clipped})

    sc.frame_set(1)
    bpy.context.view_layer.update()
    return issues


def check_clay_budget(
    scene: Optional[bpy.types.Scene] = None,
    max_meshes: int = 25,
    max_verts: int = 15000,
) -> Dict[str, object]:
    """
    Validate low-poly whitebox modeling budget so agents do not over-model details
    that waste tokens or confuse HappyWan video/blocking reference generation.
    """
    sc = scene or bpy.context.scene
    mesh_objs = [o for o in sc.objects if o.type == "MESH" and not o.hide_render]
    mesh_count = len(mesh_objs)
    vertex_count = sum(len(o.data.vertices) for o in mesh_objs if getattr(o, "data", None))

    warnings: List[Dict[str, object]] = []
    if mesh_count > max_meshes:
        warnings.append({
            "code": "mesh_count_exceeded",
            "message": f"场景网格物体数 {mesh_count} 超出白模预算上限 {max_meshes}，请删减非交互背景细碎体块（细节交给 @场景 参考图）。",
            "actual": mesh_count,
            "limit": max_meshes,
        })
    if vertex_count > max_verts:
        warnings.append({
            "code": "vertex_count_exceeded",
            "message": f"场景总顶点数 {vertex_count} 超出低模预算上限 {max_verts}，请降低分段数或移除高模网格。",
            "actual": vertex_count,
            "limit": max_verts,
        })

    forbidden_mods = []
    for o in mesh_objs:
        for mod in getattr(o, "modifiers", []):
            if mod.type in ("SUBSURF", "MULTIRES", "BOOLEAN"):
                forbidden_mods.append(f"{o.name}:{mod.type}")
    if forbidden_mods:
        warnings.append({
            "code": "forbidden_highpoly_modifier",
            "message": f"检测到禁止的高模/布尔修改器: {', '.join(forbidden_mods[:6])}",
            "items": forbidden_mods,
        })

    tex_mats = []
    for mat in bpy.data.materials:
        if getattr(mat, "use_nodes", False) and getattr(mat, "node_tree", None):
            for node in mat.node_tree.nodes:
                if node.type == "TEX_IMAGE":
                    tex_mats.append(mat.name)
                    break
    if tex_mats:
        warnings.append({
            "code": "forbidden_image_texture",
            "message": f"白模禁止使用图片纹理贴图（仅允许纯色材质）: {', '.join(tex_mats[:6])}",
            "items": tex_mats,
        })

    return {
        "ok": len(warnings) == 0,
        "mesh_count": mesh_count,
        "vertex_count": vertex_count,
        "max_meshes": max_meshes,
        "max_verts": max_verts,
        "warnings": warnings,
    }


def finalize_and_save(blend_path: str) -> None:
    """Save the packed, editable .blend file cleanly."""
    bpy.ops.wm.save_as_mainfile(filepath=blend_path)
