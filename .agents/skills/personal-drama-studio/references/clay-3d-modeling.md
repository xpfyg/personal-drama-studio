# Blender Clay Render · 统一 3D 空间规划与本地 Blender 白模建模工作流（macOS / Windows 跨平台）

本 Skill 是拓途短剧工作台唯一的 **3D 空间/站位/运镜规划 + 本地 Blender 5.x 无头低模白模建模与渲染** 规范（已完整吸收原 `happywan-clay-render` 的空间布局、色彩编码、事件调度与四维复查方法论）。自动探测 macOS `/Applications/Blender.app`、Windows `C:\Program Files\Blender Foundation\Blender 5.x\blender.exe` 及系统 `PATH`，零插件产出 **可双击编辑的 `.blend` 工程**、**有声白模 `.mp4` / 单帧白模站位图 `.png`** 与**复查接触表**。

完整 API 参数、Z 轴向上视锥计算与 HappyWan 映射模板见 [blender5-happywan-reference.md](./blender5-happywan-reference.md)；全场景多节奏运镜配额见 [short-drama-camera-choreography.md](./short-drama-camera-choreography.md)。

---

## 核心定位：服务 HappyWan 的双参考模式（严禁偏离职责）

白模**绝不是最终美术资产**——真实的人物五官、发丝服装、建筑装修、材质纹理与电影光影全部由 HappyWan 的 **角色图（`@角色名`）+ 场景空镜图（`@场景名`）+ 道具图（`@道具名`）** 提供。白模仅承担以下两种控制职责，且**同一集内支持按镜头动静智能混排**：

| 交付形态 | 触发方式 | 唯一职责 | 适用镜头 |
| :--- | :--- | :--- | :--- |
| **动态「白模视频」（MP4）** | 默认模式 → `@白模预演` / `@视频1` | 提供 **动作、运动轨迹、运镜、切镜、空间关系、声音（Pre-lay 对白+物理拟音）** 等完整时序信息 | 含人物走位移动、肢体交互、道具交接、空间运镜（横移/环绕/摇臂/跟拍/急推）或一镜多切的镜头 |
| **静态「白模站位图」（单帧 PNG）** | `--still` 单帧模式 → `@白模站位图` / `@站位骨架` | **不使用白模视频时**，仅用 1 张白模静帧精准控制画面中的 **人物左右/纵深站位、朝向、坐站高低差与空间遮挡关系** | 纯定机位、无人物位移、靠眼神微表情对白的镜头（避免把完全静止的白模视频喂给 HappyWan 导致实拍演员僵硬；整集 `merge-clay` 合片时工作台仍会自动用站位图配该镜原声拼入整集预演供连播审听） |

---

## 建模精度与 Token 预算铁律（严禁高模自由发挥）

> **核心警告**：过度精细的白模不仅**浪费数千 Token 与大量渲染时间**，多余的几何棱线与装饰体块还会**误导 HappyWan 将粗糙白模结构照搬进实拍画面**。所有 `env_*.py` 与 `build_shot_*.py` 必须严格遵守以下硬上限（`render_blend_previs.py` 渲染时会自动执行 `ck.check_clay_budget(scene)` 体检并告警）：

1. **代码行数与网格物体数硬上限（Token & Complexity Budget）**：
   - **静态「白模站位图」脚本**：严格 **`≤ 60 行`** Python 代码（`ck.init_clay_scene(..., still=True)` + 共享环境或 1~3 个交互体块 + 角色棋子 + 1 台静机相机，单帧渲染 `< 1 秒`）。
   - **动态「白模视频」脚本**：常规文戏/对手戏 **`≤ 120 行`**，复杂多切动作戏 **`≤ 180 行`**；严禁编写数百行程序化精细建模代码。
   - **全场景 Mesh 网格总数上限**：**`≤ 25 个`**（常规镜头 **`8 ~ 15 个`** 足够），全场景总顶点数 **`≤ 15,000`**。
2. **主体两级精度（强制复用 `clay_kit.py`，严禁手搓人体/五官/服饰）**：
   - **L1 极简棋子档（默认，覆盖 90% 站位图与文戏/走位视频）**：强制调用 `ck.create_drama_blocking_pawn`（或 `ck.create_human_pawn`）——纯色球头 + 宽肩椭柱躯干 + 同色朝向棱，**零四肢、零手指、零五官、零头发服装**（坐姿仅需设置 `pawn["upper"].location.z = -0.34`）。
   - **L2 关节体块档（仅限核心叙事依赖大幅度肢体交互的动态视频，如挥剑、掌掴、搏斗、机甲/巨兽交锋）**：直接调用 `ck.create_wuxia_fighter_rig`、`ck.create_biped_mech_rig`、`ck.create_quadruped_beast_rig`、`ck.create_vehicle_prop`，**严禁手搓手指指节、五官肌肉或衣褶**。
3. **场景与道具“仅建交互大体块”铁律（1~3 原语/件）**：
   - **必建项**：`Z = 0` 地面 + **与人物发生物理遮挡、坐靠、通行、碰撞**的核心体块（桌子 = **1~2 个 Box**；椅子/沙发 = **座垫 + 靠背共 2 个 Box**；门 = **门框 + 门板**；墙/立柱 = **单块 Box / Cylinder**）。
   - **关键叙事道具**：仅建**被手持、递交、投掷或特写锁定运动轨迹**的道具，每件最多 **`1 ~ 2` 个原语**（合同/黑卡/手机 = **1 个纯色薄 Box**；酒杯/瓶 = **1 个小 Cylinder**），绝不刻画文字或表面纹理。
   - **严禁建模清单（全部交给 `@场景` 空镜参考图）**：**禁止**用 `for` 循环堆砌栏杆、台阶、砖瓦、百叶窗叶片、书架书本、树叶或人群阵列（楼梯统一用 **1 个斜坡 Box**，围栏用 **1 个半高薄 Box**，远景建筑每栋 **1 个 Box**）；**禁止**建挂画、吊灯造型、花瓶花瓣、窗格雕花与桌面杂物。
4. **细分与材质红线**：
   - **严禁**添加 `SUBSURF`（细分曲面）、`MULTIRES`、`BOOLEAN`（布尔挖洞）、雕刻或任何图片/噪波纹理贴图；
   - 统一使用 `ck.make_clay_material` 纯色材质并沿用 `clay_kit.py` 默认低分段（圆柱 `12~24` 边、球体 `24×16`、倒角 `segments=2`）；隐藏轨迹线、坐标轴、相机框和编辑控件。

---

## 物理空间、色彩编码与运镜铁律

- **全剧确定性身份配色**：不同主体使用高区分度纯色（红 `#E05252`、蓝 `#2F74E0`、黄 `#EAB308`、绿 `#22C55E`、紫 `#6D28D9`），同一主体头身同色、跨镜头跨集严格一致；背景、地面与家具使用少量低饱和协调灰蓝辅助色，道具交接后保持原色。
- **坐标系与色彩管理**：严格使用 Blender 原生 **右手 Z 轴向上（`Z = 0` 地面、`+X` 向右、`+Y` 纵深）**；`init_clay_scene` 锁定 `view_transform = 'Standard'` 与 IEC sRGB→Linear 换算，确保识别色鲜明不发灰。
- **三大防穿帮铁律**：
  1. **先审空镜朝向再搭 3D 底座**：构建场景前必须先 `read_file` 审阅本集所有已生成的场景纯空镜参考图（记录窗/桌/门/车头/摊位的画面左右与纵深方位），Blender 3D 场景朝向必须与空镜严格同向，严禁 180° 镜像打架。
  2. **随身与交接道具父子挂载铁律（严禁世界坐标飞移）**：任何手持、怀揣、递交道具必须 `parent = pawn["upper"]`；桌面↔手部或双人交接使用 `ck.set_constant_hide_keyframes(obj, [(1, False), (f_grab, True)])` 瞬时切换，严禁在人物走位时对道具做世界坐标线性插值。
  3. **9:16 竖屏双人防裁切**：`9:16` 水平视宽仅为竖向的 `0.5625` 倍；双人横向间距 `> 1.2m` 时严禁近距正面平拍，必须采用 **3/4 斜角过肩纵深构图** 或拉远 `D >= 3.4m`（`fov_deg = 56°–60°`）；每个 `build_shot_XX.py` 末尾务必调用 `issues = ck.check_vertical_framing(scene)` 预检。
- **防单调多运镜配额（详见 `./short-drama-camera-choreography.md`）**：
  - `ck.add_punch_shot_camera`（核爆重音急推 + 定格）**每 60 秒成片最多使用 1–2 次**（占总切镜 `≤ 15%`），**严禁连续两个子切镜连用急推**；
  - 任意包含 `3–4` 个子切镜的 `12–18s` 长镜内部，必须至少包含 **≥ 1 个稳态定机位（`add_static_lockoff_camera`）** + **≥ 1 种非前推空间运镜**（`add_lateral_dolly_camera` 横向视差 / `add_arc_orbit_camera` 极坐标圆弧 / `add_crane_jib_camera` 升降摇臂 / `add_pull_back_reveal_camera` 后拉揭示 / `add_follow_track_camera` 走位跟拍 / `add_whip_pan_camera` 快速甩摇）。

---

## 四步闭环工作流（整集音频 → 3D 规划 → 共享底座建模 → 复查与上传）

### 第零步：跨平台（Windows / macOS）Blender 环境预检（必做）
在消耗音频额度或编写任何脚本前，先运行 `--check` 探测本机系统、Blender、FFmpeg 与工作台状态。下文 `<SKILL_DIR>` 一律解析为**当前所加载 `SKILL.md` 所在的技能根目录**（源码仓库内为 `.agents/skills/personal-drama-studio`，全局安装路径为 `~/.agents/skills/personal-drama-studio`，Windows 全局为 `$env:USERPROFILE\.agents\skills\personal-drama-studio`），优先调用 `<SKILL_DIR>/scripts/render_blend_previs.py` 避免工作区与全局版本错位：

```bash
# macOS / Linux（优先用当前 <SKILL_DIR>；全局安装版为 ~/.agents/skills/personal-drama-studio/scripts/render_blend_previs.py）
python3 "<SKILL_DIR>/scripts/render_blend_previs.py" --check
```
```powershell
# Windows (PowerShell；无 python 时改用 py -3)
python "<SKILL_DIR>\scripts\render_blend_previs.py" --check
```

若返回 `blender_installed: false`，**立即暂停**并按返回的 `"os"` 字段给出安装指引（Windows：`winget install -e --id BlenderFoundation.Blender` 或官网 `.msi` 默认路径；macOS：`brew install --cask blender` 或官网 `.dmg` 拖入 `/Applications`），等用户装好并通过 `--check` 复检后再继续。

---

### 第一步：理解整集音频时间戳与分镜，先输出《全集 3D 空间站位与运镜规划单》

在写任何 Blender 代码之前，读取整集预录音频的 `prelay_manifest.json`、各镜 `shot_XX_timing.json`（真实 `duration_sec` 与句级 `utterances` 时间戳）、分镜剧本及本集所有场景空镜图，在 `clay-previs/ep-<epId>/episode_3d_plan.md` 输出结构化规划单，必须包含以下 4 项：

1. **全剧角色与关键道具识别色注册表**：固定每位角色/核心道具的纯色 Hex，全集所有镜头严格复用。
2. **同场景共享 3D 空间底座设计（`env_<sceneId>.py`）**：
   - 按 `scene_id` 归组，列出每个场景与空镜图对齐后的固定坐标系（地面、门窗、桌椅、通道位置），确保同场景多镜家具坐标 `100%` 一致不瞬移。
3. **逐镜动静智能分流表（`dynamic_video` vs `still_blocking`）**：
   - 有走位移动、肢体动作、道具交接、空间运镜或一镜多切 → 标为 `dynamic_video`（输出有声白模 MP4）；
   - 纯定机位、无位移、靠眼神微表情对白 → 标为 `still_blocking`（输出 `--still` 单帧白模站位图 PNG）。
4. **音频时间戳 → 动作与运镜对照表**：
   - 每镜总时长 = `shot_XX_timing.json` 真实 `duration_sec` + 必要尾韵留白（常规镜 `+0.5~0.8s`，压轴钩子镜 `+2.0~2.7s`）；
   - 将每句台词/拟音起止秒数映射为具体的人物走位关键帧、切镜 Marker（每个子切镜首尾留 `0.2s` 防串音余量，避免 `< 1.5s` 超碎切镜）与运镜原语，核对全集急推次数 `≤ 1~2` 次。

---

### 第二步：按规划编写共享底座与单镜脚本，无头渲染白模

1. **先写同场景共享环境模块 `clay-previs/ep-<epId>/env_<sceneId>.py`**（如 `def build_env(scene): ...`），仅建核心交互/遮挡大体块（`≤ 12` 个基础原语）。
2. **再写各镜脚本 `build_shot_XX.py`**（直接 `import clay_kit as ck` 与 `from env_<sceneId> import build_env`），末尾调用 `ck.check_vertical_framing(scene)` 与 `ck.check_clay_budget(scene)`，按分流模式渲染：

- **模式 A · 动态有声白模视频（`dynamic_video` 镜）**：
  ```bash
  python3 "<SKILL_DIR>/scripts/render_blend_previs.py" \
    --script clay-previs/ep-<epId>/build_shot_01.py \
    --audio clay-previs/ep-<epId>/shot_01.wav \
    --out-dir clay-previs/ep-<epId> \
    --name shot_01 \
    --engine BLENDER_EEVEE
  ```
  - 产出 `shot_01.blend`、`shot_01.mp4`（无损合流 48kHz 音频）、`shot_01_contact_sheet.png`；极速草稿可传 `--engine BLENDER_WORKBENCH`。
  - 用户在 Blender 手动改完 `.blend` 后重渲染：`render_blend_previs.py --blend shot_01.blend --audio shot_01.wav --out-mp4 shot_01_edited.mp4`。

- **模式 B · 单帧白模站位图（`still_blocking` 镜，或整集轻量站位图模式）**：
  编写 `≤ 60 行` 极简脚本（`ck.init_clay_scene(..., still=True)`），加 `--still` 一秒直出单帧 PNG + `.blend`：
  ```bash
  python3 "<SKILL_DIR>/scripts/render_blend_previs.py" \
    --script clay-previs/ep-<epId>/build_shot_02.py \
    --still \
    --out-dir clay-previs/ep-<epId> \
    --name shot_02 \
    --engine BLENDER_EEVEE
  ```
  - 产出 `shot_02_blocking.png` 与 `shot_02.blend`（无需 FFmpeg 编码与 Contact Sheet）。

---

### 第三步：多模态四维视听复查（必做）

对每镜产出的 `_contact_sheet.png` + `.mp4`（或 `_blocking.png`）调用 `read_file` 逐项核查：
1. **内容与预算达标**：主体数量、关键事件与脚本一致；`budget.ok == true`（未超 `25` 个 Mesh、无高模修改器/贴图告警）。
2. **空间与动作清楚**：角色站位、视线朝向、道具归属与镜头意图一眼可辨，无穿模悬空，9:16 边缘无半裁脸。
3. **跨镜状态连贯**：同场景不同镜头的家具门窗坐标与朝向完全一致，人物身份纯色跨镜不漂移。
4. **交付完整**：视频时长与音频对齐无提前截断；若发现问题，修改脚本重跑并再次 `read_file` 复查。

---

### 第四步：上传绑定工作台、反写提示词并合成整集预演（或直连 HappyWan）

#### 4A. 对接拓途短剧工作台（推荐）
将复查通过的各镜按模式上传绑定，并按真实音频与切镜 Marker 同步更新分镜 `video_prompt`（动态镜走 `@白模预演`，静态站位镜走 `@白模站位图`），最后一键合成整集有声白模预演合片（**支持动静混排自动拼合**）：

```bash
# macOS / Linux（源码目录可用 ./pds；桌面版全局用 ~/.tuotu-drama/bin/pds）
# 1. 动态白模视频上传（自动按真实白模时长更新分镜 duration）
~/.tuotu-drama/bin/pds storyboards upload-clay --episode <epId> --shot 1 \
  --file clay-previs/ep-<epId>/shot_01.mp4 \
  --blend clay-previs/ep-<epId>/shot_01.blend \
  --sheet clay-previs/ep-<epId>/shot_01_contact_sheet.png --json

# 2. 单帧白模站位图上传（附带 --audio 时可无损参与整集预演合片，但绝不写入 clay_video_url，保持 HappyWan 仅引用 @白模站位图）
~/.tuotu-drama/bin/pds storyboards upload-blocking --episode <epId> --shot 2 \
  --file clay-previs/ep-<epId>/shot_02_blocking.png \
  --audio clay-previs/ep-<epId>/shot_02.wav --json

# 3. 合成整集有声白模预演合片（自动无缝串接动态白模镜与带原声的白模站位镜）
~/.tuotu-drama/bin/pds episode merge-clay --episode <epId> --json
```
```powershell
# Windows PowerShell（源码目录可用 .\pds.cmd；桌面版全局用 pds.ps1 或 pds.cmd）
& "$env:USERPROFILE\.tuotu-drama\bin\pds.ps1" storyboards upload-clay --episode <epId> --shot 1 `
  --file clay-previs/ep-<epId>/shot_01.mp4 `
  --blend clay-previs/ep-<epId>/shot_01.blend `
  --sheet clay-previs/ep-<epId>/shot_01_contact_sheet.png --json

& "$env:USERPROFILE\.tuotu-drama\bin\pds.ps1" storyboards upload-blocking --episode <epId> --shot 2 `
  --file clay-previs/ep-<epId>/shot_02_blocking.png `
  --audio clay-previs/ep-<epId>/shot_02.wav --json

& "$env:USERPROFILE\.tuotu-drama\bin\pds.ps1" episode merge-clay --episode <epId> --json
```

#### 4B. 独立直连 HappyWan（`happywan-prime`）生成成片
- **动态白模视频模式**：`submit_happywan.py --clay-video shot_01.mp4 --ref-image char1.jpg --ref-image scene.jpg --prompt "参考 @视频1 这个白模视频的主体动作、运动轨迹、运镜、切镜、空间关系等时序信息。..."`
- **单帧白模站位图模式**：`submit_happywan.py --clay-blocking shot_02_blocking.png --ref-image char1.jpg --ref-image char2.jpg --ref-image scene.jpg --prompt "9:16 竖屏电影写实短剧。站位参考 @图片1 白模站位图，仅沿用画面中人物的左右/纵深站位、朝向与空间遮挡关系（图中红色人体对应 @图片2，蓝色人体对应 @图片3），排除白模的纯色几何外观与材质；场景参考 @图片4 ..."`
