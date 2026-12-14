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
| `ck.init_clay_scene(fps, duration_sec, aspect, base_res, engine, ...)` | 初始化空场景、5 个大纲集合、光照与色彩管理 |
| `ck.make_clay_material(name, hex_color, roughness, metallic, emission_strength, alpha)` | 创建 EEVEE 与 Workbench 颜色一致的纯色/自发光材质 |
| `ck.add_ground_and_street(size, road_width, ground_hex, road_hex, curb_hex, wet_road)` | 创建 `Z=0` 地面、街道与路缘 |
| `ck.add_box / add_cylinder / add_sphere / add_ring` | 基础体块与冲击波发光环（支持 `base_on_z0=True`、`bevel`、`parent`） |
| `ck.create_human_pawn(name, color_hex, height, loc, yaw_deg)` | 标准球头柱身人物白模（`Z=0` 根节点） |
| `ck.create_drama_blocking_pawn(name, color_hex, height, loc, yaw_deg)` | 文戏占位纯色人偶（含 `root/upper/head/base` 与前向胸/眉棱，坐姿 `z=-0.34`） |
| `ck.create_biped_mech_rig(name, color_hex, dark_hex, light_hex, eye_hex, height, loc, yaw_deg)` | 分层关节双足机甲（含 `root/pelvis/torso/head/l_shoulder/l_elbow/l_hand/l_fingers/r_*`） |
| `ck.create_quadruped_beast_rig(name, color_hex, dark_hex, glow_hex, length, loc, yaw_deg)` | 分层四足伏地巨兽（含 4 腿、上下颚、5 段尾与发光条/点） |
| `ck.create_vehicle_prop(name, kind, color_hex, loc, yaw_deg)` | 轿车（`car`）或公交（`bus`）尺度参照体块（`+X` 为车头朝向） |
| `ck.key_pose(obj, sec, loc, rot_deg, scale, hide)` | 按秒插入位置/旋转/缩放/显隐关键帧 |
| `ck.set_constant_hide_keyframes(obj, [(frame, bool), ...])` | 阶跃显隐关键帧（道具从桌面切换至 `pawn["upper"]` 手持必用） |
| `ck.add_shot_camera(name, start_sec, end_sec, from_pos, to_pos, from_target, to_target, fov_deg)` | 创建带 `TrackTo` 目标空物体的分镜相机并绑定时间轴切镜 Marker |
| `ck.add_punch_shot_camera(..., punch_at_sec, punch_dur_sec=0.85, fov_deg=54.0)` | 短剧「重音急推 + `AUTO_CLAMPED` 硬定格」分镜相机，替代全程线性慢推 |
| `ck.add_single_take_camera(name, keyframes, fov_deg)` | 创建一镜到底连续运镜相机 |

---

## 4. HappyWan 白模生视频极简映射公式
使用 `scripts/submit_happywan.py` 提交 `happywan-prime` 时，不要重复堆砌冗长的 `[0s-...]` 分段剧本，保持极简一对一映射（后端会自动把 `@视频1` → `视频1`、`@图片N` → `图N`）：

```text
参考 @视频1 这个白模视频的主体动作、运动轨迹、运镜、切镜、空间关系等时序信息。
主体1参考 @图片1，对应白模视频中的蓝色双足机甲（补充核心材质与关键特征）。
主体2参考 @图片2，对应白模视频中的紫色四足巨兽（补充核心形态约束，如严禁双足直立）。
场景参考 @图片3，沿用环境氛围与光影，排除参考空镜的固定机位与无关空车。
9:16 竖屏电影写实质感，无字幕、无水印；不要配乐与旁白，保留真实环境音与动作物理音效。
```

---

## 5. 批量渲染前 9:16 竖屏视锥自动预检脚本（2 秒防出画）
在启动多集 EEVEE GPU 批量渲染前，先在 CPU 无头跑一次 `world_to_camera_view` 预检，立即定位双人同框被左右裁切的机位：

```bash
/Applications/Blender.app/Contents/MacOS/Blender --background --python-expr '
import bpy, glob, os
from mathutils import Vector
from bpy_extras.object_utils import world_to_camera_view
for bpath in sorted(glob.glob("clay-previs/<project>-v1/*.blend")):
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
