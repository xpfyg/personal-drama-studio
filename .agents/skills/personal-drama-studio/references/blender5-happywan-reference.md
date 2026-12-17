# Blender 5.3 + HappyWan 白模预演技术参考

## 1. Blender 5.3.1 已验证兼容要点
- **渲染引擎**：`BLENDER_EEVEE`（默认推荐：原生 macOS Metal GPU，支持软阴影、自发光眼/火花/冲击波与湿面反光）与 `BLENDER_WORKBENCH`（极速草稿：Studio 光照 + Cavity 轮廓）。
- **视频导出**：Blender 5.x 将视频编码从 `file_format` 拆到了 `image_settings.media_type = 'VIDEO'`；为确保 `yuv420p` 与 `+faststart` 兼容所有浏览器与 HappyWan 网关，`render_blend_previs.py` 统一输出 PNG 帧序列再用本地 `ffmpeg` 编码为 `libx264` MP4。
- **色彩保真**：`init_clay_scene` 固定设置 `scene.view_settings.view_transform = 'Standard'`，并对所有 Hex 颜色执行 IEC 61966-2-1 `srgb_to_linear` 换算，避免 AgX 色彩管理将红/蓝/紫白模主体漂白发灰。
- **多镜头自动切镜**：`ck.add_shot_camera(..., bind_marker=True)` 在 `scene.timeline_markers` 创建对应帧号标记并绑定 `marker.camera`，无论无头渲染还是在 Blender 5.3 界面按空格播放都会自动切镜。

---

## 2. Z 轴向上坐标系与 9:16 竖屏视锥防裁切速算
- Blender 原生坐标系：**`+X` 向右、`+Y` 向深处、`+Z` 向上（`Z = 0` 为地面）**。默认前机位在 `Y < 0`（如 `Y = -50`）朝向 `Y = 0`。
- 当相机 `sensor_fit = 'VERTICAL'`、竖向视场角为 `fov_deg` 时，距目标平面距离 $D$ 处的可见画面尺寸：
  - **9:16 竖屏**（`aspect = 0.5625`）：
    - 可见总高度 $H = 2 D \tan(\text{fov}/2)$
    - 可见总宽度 $W = 0.5625 \cdot H$
    - 例如 `fov_deg = 64°`（$\tan 32^\circ \approx 0.625$）：$H \approx 1.25 D$，$W \approx 0.70 D$。要同框拍下 `30m` 宽的交锋区域，相机距离 $D$ 需 $\ge 46\text{ m}$。
  - **16:9 横屏**（`aspect = 1.7778`）：
    - `fov_deg = 48°` 时 $H \approx 0.89 D$，$W \approx 1.58 D$。

---

## 3. `clay_kit.py` 核心 API 速查

| 函数 | 用途 |
| :--- | :--- |
| `ck.init_clay_scene(fps, duration_sec, aspect, base_res, engine, sky_top, sky_horizon, eevee_samples, still)` | 初始化空场景与光照（`still=True` 仅 1 帧，供单帧白模站位图使用） |
| `ck.make_clay_material(name, hex_color, roughness, metallic, emission_strength, alpha)` | 创建 EEVEE 与 Workbench 颜色一致的纯色/自发光材质 |
| `ck.add_ground_and_street(size, road_width, ground_hex, road_hex, curb_hex, wet_road)` | 创建 `Z=0` 地面、街道与路缘 |
| `ck.add_box(name, size, loc, ..., mat=...)` / `add_cylinder(name, radius, height, loc, ..., mat=...)` | 基础体块（注意 `size`/`radius,height` 在 `loc` 之前，`mat` 为关键字参数） |
| `ck.create_drama_blocking_pawn(name, color_hex, height, loc, yaw_deg)` | 文戏占位纯色人偶（局部 `+X` 为正面朝向；`upper` 在 `Z=0`，胸前手持道具挂 `Z=1.12`） |
| `ck.create_biped_mech_rig` / `create_quadruped_beast_rig` / `create_vehicle_prop` | 机甲、巨兽与载具（`+X` 为车头朝向） |
| `ck.key_pose(obj, sec, loc, rot_deg, scale, hide)` / `set_constant_hide_keyframes` | 按秒插帧与道具瞬时交接显隐 |
| `ck.add_static_lockoff_camera(name, start_sec, end_sec, pos, target, fov_deg, roll_deg, breathing_amp)` | **定机位 / 高低俯仰权力压场 / 荷兰斜角（`roll_deg`）** |
| `ck.add_lateral_dolly_camera(name, start_sec, end_sec, from_pos, to_pos, from_target, to_target, fov_deg, roll_deg)` | **横向/斜向视差滑轨 & 前景遮挡揭示** |
| `ck.add_arc_orbit_camera(name, start_sec, end_sec, pivot, radius, start_angle_deg, end_angle_deg, cam_z_start, cam_z_end, target_z, fov_deg)` | **极坐标慢速圆弧环绕**（`-90°` 为正前 `-Y`，中段不贴脸裁切） |
| `ck.add_pull_back_reveal_camera(name, start_sec, end_sec, close_pos, wide_pos, close_target, wide_target, pull_at_sec, pull_dur_sec, fov_deg)` | **后拉揭示全局 / 虐心孤立抽离** |
| `ck.add_crane_jib_camera(name, start_sec, end_sec, base_xy, z_start, z_end, target_start, target_end, end_xy, fov_deg)` | **垂直摇臂升降俯仰**（低升立威 / 拉高俯拍） |
| `ck.add_follow_track_camera(name, start_sec, end_sec, actor_obj, world_offset, target_offset, fov_deg)` | **人物走位定距前导/侧跟/尾随跟拍** |
| `ck.add_whip_pan_camera(name, start_sec, end_sec, pos, from_target, to_target, whip_at_sec, whip_dur_sec, fov_deg)` | **`0.3s` 快速戏剧甩摇反应切** |
| `ck.add_punch_shot_camera(name, start_sec, end_sec, from_pos, to_pos, from_target, to_target, punch_at_sec, punch_dur_sec, fov_deg)` | **核爆重音急推 + 硬定格**（每 60s 限 `1–2` 次，严禁连用） |
| `ck.check_vertical_framing(scene, margin=0.06)` | **9:16 竖屏视锥自动预检**（捕获出画或左右边缘半裁脸告警） |
| `ck.check_clay_budget(scene, max_meshes=25, max_verts=15000)` | **白模建模精度与预算体检**（捕获超 25 个 Mesh、细分/布尔高模修改器或贴图违规） |

---

## 4. HappyWan 白模生视频极简映射公式

### 4A. 动态白模视频映射（承载动作、运动轨迹、运镜、切镜、空间关系、声音等时序）
使用 `scripts/submit_happywan.py --clay-video ...` 提交 `happywan-prime` 时，不要重复堆砌冗长的 `[0s-...]` 分段剧本，保持极简一对一映射（后端会自动把 `@视频1` → `视频1`、`@图片N` → `图N`）：

```text
参考 @视频1 这个白模视频的主体动作、运动轨迹、运镜、切镜、空间关系等时序信息。
主体1参考 @图片1，对应白模视频中的蓝色双足机甲（补充核心材质与关键特征）。
主体2参考 @图片2，对应白模视频中的紫色四足巨兽（补充核心形态约束，如严禁双足直立）。
场景参考 @图片3，沿用环境氛围与光影，排除参考空镜的固定机位与无关空车。
9:16 竖屏电影写实质感，无字幕、无水印；不要配乐与旁白，保留真实环境音与动作物理音效。
```

### 4B. 静态白模站位图映射（不使用白模视频时，控制人物站位与空间关系）
使用 `scripts/submit_happywan.py --clay-blocking ...`（`@图片1` 为单帧白模站位图）或在工作台用 `pds storyboards upload-blocking` 绑定 `@白模站位图` 后：

```text
9:16 竖屏电影写实短剧。
站位参考 @图片1 白模站位图，仅沿用画面中人物的左右/纵深站位、朝向与空间遮挡关系（红色人体对应 @图片2，蓝色人体对应 @图片3），排除白模的纯色几何外观与材质。
场景参考 @图片4 沿用空间环境与光影。
[0s-5s] 在该站位基础上展开角色自然表演、微表情、运镜与对白台词……
```

---

## 5. 批量渲染前 9:16 竖屏视锥自动预检脚本（2 秒防出画）
`render_blend_previs.py` 渲染单镜时已跨平台自动执行 `ck.check_vertical_framing(scene)`；如需在启动多集 EEVEE GPU 批量渲染前对已有 `.blend` 目录做 CPU 无头批量预检，可将下方 `<BLENDER_BIN>` 替换为本机 Blender 可执行路径（由 `render_blend_previs.py --check` 返回的 `blender_bin`，如 macOS `/Applications/Blender.app/Contents/MacOS/Blender`、Windows `"C:\Program Files\Blender Foundation\Blender 5.3\blender.exe"`）：

```bash
"<BLENDER_BIN>" --background --python-expr '
import bpy, glob, os
from mathutils import Vector
from bpy_extras.object_utils import world_to_camera_view
for bpath in sorted(glob.glob("clay-previs/ep-<epId>/*.blend")):
    bpy.ops.wm.open_mainfile(filepath=bpath)
    scene = bpy.context.scene
    pawns = [o for o in bpy.data.objects if o.name.endswith("_Root") and o.type == "EMPTY" and o.parent is None]
    for m in sorted(scene.timeline_markers, key=lambda m: m.frame):
        scene.frame_set(m.frame + 12)
        cam = m.camera
        if not cam: continue
        vis = sum(1 for p in pawns if not p.hide_render and (
            lambda uv: 0.06 <= uv.x <= 0.94 and 0.06 <= uv.y <= 0.94 and uv.z > 0.2
        )(world_to_camera_view(scene, cam, p.matrix_world.translation + Vector((0, 0, 1.1)))))
        if vis == 0 and pawns:
            print("OFFSCREEN:", os.path.basename(bpath), m.name)
'
```
