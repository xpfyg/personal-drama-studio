---
name: blender-clay-render
description: >-
  Zero-plugin local Blender 5.x headless whitebox previsualization (.blend + MP4) and
  HappyWan AI video generation workflow. Use when the user asks to create editable .blend
  clay/whitebox previsualization scenes, render 3D previs videos with local Blender,
  re-render a manually edited .blend file, or drive HappyWan (happywan-prime) video
  generation directly from a Blender whitebox video, including fast-paced 9:16 vertical
  short-drama blocking (accent snap-push + hold, axial punch-in cuts) and uploading/merging
  clay previs into Tuotu Drama Studio via `./pds storyboards upload-clay`.
metadata:
  skill_version: "1.4.0"
---

# Blender Clay Render · 本地零插件白模预演与 HappyWan 成片工作流（macOS / Windows 跨平台）

本 Skill 通过命令行无头直连本机 **Blender 5.x**（自动探测 macOS `/Applications/Blender.app`、Windows `C:\Program Files\Blender Foundation\Blender 5.x\blender.exe` 及系统 `PATH`），零插件产出 **真正可双击编辑的 `.blend` 三维工程**、**GPU 渲染有声白模 `.mp4` 视频**与**复查接触表**，并可直接对接本地 **HappyWan（`happywan-prime`）** 或上传绑定「拓途短剧工作台」。

完整 API 参数、Z 轴向上视锥计算与 HappyWan 映射模板见 [blender5-happywan-reference.md](./references/blender5-happywan-reference.md)。

---

## 核心定位：服务 HappyWan 的双参考模式（严禁偏离职责）

白模**绝不是最终美术资产**——真实的人物五官、发丝服装、建筑装修、材质纹理与电影光影全部由 HappyWan 的 **角色图（`@角色名`）+ 场景空镜图（`@场景名`）+ 道具图（`@道具名`）** 提供。白模仅承担以下两种控制职责：

| 交付形态 | 触发方式 | 唯一职责 | 适用场景 |
| :--- | :--- | :--- | :--- |
| **动态「白模视频」（MP4）** | 默认模式 → `@白模预演` / `@视频1` | 提供 **动作、运动轨迹、运镜、切镜、空间关系、声音（Pre-lay 对白+物理拟音）** 等完整时序信息 | 含人物走位/交互、空间运镜、一镜多切、或需咬合 Pre-lay 原声时序的镜头 |
| **静态「白模站位图」（单帧 PNG）** | `--still` 单帧模式 → `@白模站位图` / `@站位骨架` | **不使用白模视频时**，仅用 1 张白模静帧精准控制画面中的 **人物左右/纵深站位、朝向、坐站高低差与空间遮挡关系** | 定机位对白、静态构图对峙、或只需锁定开场站位而将微表情与自然表演交给 HappyWan 自由生成的镜头 |

---

## 建模精度与 Token 预算铁律（严禁高模自由发挥）

> **核心警告**：过度精细的白模不仅**浪费数千 Token 与大量渲染时间**，多余的几何棱线与装饰体块还会**误导 HappyWan 将粗糙白模结构照搬进实拍画面**。所有 `build_scene.py` 必须严格遵守以下硬上限（`render_blend_previs.py` 会在渲染时自动运行 `ck.check_clay_budget(scene)` 核查）：

1. **代码行数与网格物体数硬上限（Token & Complexity Budget）**：
   - **静态「白模站位图」脚本**：严格 **`≤ 60 行`** Python 代码（`ck.init_clay_scene(..., still=True)` + 地面 + 1~3 个交互体块 + 角色棋子 + 1 台静机相机，单帧渲染 `< 1 秒`）。
   - **动态「白模视频」脚本**：常规文戏/对手戏 **`≤ 120 行`**，复杂多切动作戏 **`≤ 180 行`**；严禁编写数百行程序化精细建模代码。
   - **全场景 Mesh 网格总数上限**：**`≤ 25 个`**（常规镜头 **`8 ~ 15 个`** 足够），全场景总顶点数 **`≤ 15,000`**。
2. **主体两级精度（强制复用 `clay_kit.py`，严禁手搓人体/五官/服饰）**：
   - **L1 极简棋子档（默认，覆盖 90% 白模站位图与文戏/走位视频）**：强制调用 `ck.create_drama_blocking_pawn`（或 `ck.create_human_pawn`）——纯色球头 + 宽肩椭柱躯干 + 同色朝向棱，**零四肢、零手指、零五官、零头发服装**（坐姿仅需设置 `pawn["upper"].location.z = -0.34`）。
   - **L2 关节体块档（仅限核心叙事依赖大幅度肢体交互的动态视频，如挥剑、掌掴、搏斗、机甲/巨兽交锋）**：直接调用 `ck.create_wuxia_fighter_rig`、`ck.create_biped_mech_rig`、`ck.create_quadruped_beast_rig`、`ck.create_vehicle_prop`，**严禁手搓手指指节、五官肌肉或衣褶**。
3. **场景与道具“仅建交互大体块”铁律（1~3 原语/件）**：
   - **必建项**：`Z = 0` 地面 + **与人物发生物理遮挡、坐靠、通行、碰撞**的核心体块（桌子 = **1~2 个 Box**；椅子/沙发 = **座垫 + 靠背共 2 个 Box**；门 = **门框 + 门板**；墙/立柱 = **单块 Box / Cylinder**）。
   - **关键叙事道具**：仅建**被手持、递交、投掷或特写锁定运动轨迹**的道具，每件最多 **`1 ~ 2` 个原语**（合同/黑卡/手机 = **1 个纯色薄 Box**；酒杯/瓶 = **1 个小 Cylinder**），绝不刻画文字或表面纹理。
   - **严禁建模清单（全部交给 `@场景` 空镜参考图）**：**禁止**用 `for` 循环堆砌栏杆、台阶、砖瓦、百叶窗叶片、书架书本、树叶或人群阵列（楼梯统一用 **1 个斜坡 Box**，围栏用 **1 个半高薄 Box**，远景建筑每栋 **1 个 Box**）；**禁止**建挂画、吊灯造型、花瓶花瓣、窗格雕花与桌面杂物。
4. **细分与材质红线**：
   - **严禁**添加 `SUBSURF`（细分曲面）、`MULTIRES`、`BOOLEAN`（布尔挖洞）、雕刻或任何图片/噪波纹理贴图；
   - 统一使用 `ck.make_clay_material` 纯色材质并沿用 `clay_kit.py` 默认低分段（圆柱 `12~24` 边、球体 `24×16`、倒角 `segments=2`）。

---

## 核心白模规范

- **主体配色编码**：不同主体使用高区分度纯色（红 `#E05252`、蓝 `#2F74E0`、紫 `#6D28D9`、黄 `#EAB308`、绿 `#22C55E`），同一主体跨切镜保持同色；背景建筑与路面使用低饱和灰蓝辅助色。
- **形态规范**：
  - 文戏人物优先采用 **`ck.create_drama_blocking_pawn`**（宽肩椭柱 + 同色前胸/眉棱朝向提示，含 `root / upper / head` 子级，坐姿 `z = -0.34`），不加面部细节，靠位移、转向与朝向棱清晰表达正反打视线；
  - 机甲 / 巨兽 / 载具采用分层父子关节体块（`ck.create_biped_mech_rig`、`ck.create_quadruped_beast_rig`、`ck.create_vehicle_prop`），让用户在 Blender 中可直接选中任意关节或肢体调关键帧。
- **坐标系与色彩**：严格使用 Blender 原生 **右手 Z 轴向上（`Z = 0` 地面、`+X` 向右、`+Y` 纵深）**；`init_clay_scene` 默认锁定 `view_transform = 'Standard'` 与 IEC sRGB→Linear 换算，确保主体识别色鲜明不发灰。
- **物理空间与防穿帮铁律**：
  1. **先审空镜朝向再搭 3D 场景**：构建场景前必须先 `read_file` 审阅已生成的场景纯空镜参考图（确认零人物，记录窗/桌/门/车头/摊位的画面左右与纵深方位），Blender 3D 场景朝向必须与空镜严格同向，严禁镜像 180° 打架。
  2. **随身与交接道具父子挂载铁律（严禁世界坐标飞移）**：任何手持、怀揣、递交道具必须 `parent = pawn["upper"]`；桌面↔手部或双人交接使用 `ck.set_constant_hide_keyframes(obj, [(1, False), (f_grab, True)])` 瞬时切换，严禁在人物走位时对道具做世界坐标线性插值导致“道具悬空飞越”（仅纸飞机等脱手飞行物在脱手帧之后才切换独立世界轨迹）。
  3. **9:16 竖屏双人防裁切**：`9:16` 水平视宽仅为竖向的 `0.5625` 倍；双人横向间距 `> 1.2m` 时严禁近距正面平拍，必须采用 **3/4 斜角过肩纵深构图** 或拉远 `D >= 3.4m`（`fov_deg = 56°–60°`），批量渲染前务必运行参考文档中的 `world_to_camera_view` 视锥预检。

---

## 竖屏短剧全场景 × 多节奏镜头语言规范（告别单一急推与线性慢推）

完整四档节奏表、八大高频场景调度母版与 HappyWan 运镜词典见 [short-drama-camera-choreography.md](./references/short-drama-camera-choreography.md)。编写任何 `build_shot_XX.py` 前必须遵守以下防单调硬性配额：

- **短剧 × HappyWan 黄金切镜配比（音频先行优先）**：
  - 对白戏/剧情短剧优先采用 **SeedAudio 原声先行（Audio-First Pre-lay）**：先调用 `./pds storyboards prelay-audio --speech-rate 1.3 --out-dir ...`（用户可选 `--no-bgm` 或 `--with-bgm`）拿到 `shot_XX.wav` 与 `shot_XX_timing.json` 真实时长与逐句时间戳，再让 Blender 场景时长与切镜点 `1:1` 跟随音频（HappyWan 支持最高 `45s` 长镜，常规 `12s–18s` 含 `3–4` 刀），彻底告别后期 `atempo` 拉伸变调。
  - 每个子切镜首尾保留约 `0.2s` 安全余量，避免 `< 1.5s` 超碎切镜导致 HappyWan 口型串镜。
- **严禁满屏滥用急推（急推配额铁律）**：
  - `ck.add_punch_shot_camera(...)`（重音急推 + 定格）是**核爆级视觉重音**，**每 60 秒成片最多使用 1–2 次**（占总切镜 `≤ 15%`），**严禁连续两个子切镜连用急推**！
  - 任意包含 `3–4` 个子切镜的 `12–18s` 长镜内部，必须至少包含 **1 个稳态定机位（`ck.add_static_lockoff_camera`）** + **1 种非前推空间运镜**（`add_lateral_dolly_camera` 横向视差滑轨 / `add_arc_orbit_camera` 极坐标圆弧环绕 / `add_crane_jib_camera` 垂直升降摇臂 / `add_pull_back_reveal_camera` 后拉揭示 / `add_follow_track_camera` 人物走位跟拍 / `add_whip_pan_camera` 快速甩摇）。
- **按四档剧情节奏匹配镜头呼吸**：
  - **蓄压期（Tier 1）**：冷峻定机位 / 前景遮挡极缓横移 / `4°–6°` 荷兰微斜角；
  - **高频交锋（Tier 2）**：靠**景别硬切 + 高低俯仰权力反差**（高位者微仰 `z=1.35m` 稳拍 vs 失态者微俯 `z=1.72m`）与人物走位跟拍提速，而非靠镜头前推；
  - **反转核爆（Tier 3）**：贴桌面道具跟滑 / 后拉揭示 + 全片唯一授权的 1 次 `add_punch_shot_camera` 或 `add_whip_pan_camera`；
  - **暧昧与片尾悬念钩子（Tier 4）**：`add_arc_orbit_camera` 慢速极坐标圆弧带动背景流光 → 切入**纯定机位大特写**锁死 `2.0s–3.0s` 眼神呼吸。
- **内置 9:16 防出画预检**：每个 `build_shot_XX.py` 末尾调用 `issues = ck.check_vertical_framing(scene)`，确认无角色被竖屏左右边缘裁切后再正式 GPU 渲染。

---

## 闭环工作流

### 第零步：跨平台（Windows / macOS）Blender 环境预检（必做）
**在调用 SeedAudio 消耗音频额度或编写任何 `build_scene.py` 之前**，先运行 `--check` 探测本机系统、Blender、FFmpeg 与工作台状态：

```bash
# macOS / Linux（全局安装目录或工作区 .agents/skills/）
python3 ~/.agents/skills/blender-clay-render/scripts/render_blend_previs.py --check
```
```powershell
# Windows (PowerShell；若未配置 python 命令可改用 py -3)
python "$env:USERPROFILE\.agents\skills\blender-clay-render\scripts\render_blend_previs.py" --check
```

若返回 `blender_installed: false`，**必须立即暂停并按返回的 `"os"` 字段向用户提供对应安装指引**：
- **Windows 用户安装指引**：
  - 方式一（Win10/Win11 推荐命令行一键安装）：`winget install -e --id BlenderFoundation.Blender`
  - 方式二（官网安装包）：前往 https://www.blender.org/download/ 下载 **Windows Installer (`.msi`)**，保持默认路径安装到 `C:\Program Files\Blender Foundation\Blender 5.x\`（`render_blend_previs.py` 会自动探测最高版本，无需配置环境变量；便携版 `.zip` 可设 `BLENDER_BIN=D:\path\to\blender.exe`）。
- **macOS 用户安装指引**：
  - 方式一（推荐 Homebrew 一键安装）：`brew install --cask blender`
  - 方式二（官网安装包）：前往 https://www.blender.org/download/ 下载 **macOS (`.dmg`)**（Apple Silicon / Intel），将 `Blender.app` 拖入 `/Applications` 目录。

### 第一步：SeedAudio 原声先行（有台词短剧必做）与分镜拆解
1. 若对接拓途工作台且分镜含对白/拟音，先用 `seed-audio-1-5-pe` 写好声音脚本（由用户选择是否加 `--with-bgm` 原生配乐，默认 `1.3x` 语速），运行：
   ```bash
   ./pds storyboards prelay-audio --episode <epId> [--shot <shotNum>] \
     --speech-rate 1.3 [--with-bgm --bgm-style auto] \
     --out-dir clay-previs/<project>-v1 --json
   ```
   获取 `shot_XX.wav` 与 `shot_XX_timing.json`（真实 `duration_sec` 与 `utterances` 时间戳），再以音频时间戳精确决定 Blender 帧数与切镜点。
2. 明确画幅（`9:16` / `16:9`）、总时长（秒）、帧率（默认 `24` 或 `30` fps）、单镜连续或多分镜切点。
3. 为每个主体分配唯一纯色编码，并按 `9:16` / `16:9` 竖向视场角（`sensor_fit = 'VERTICAL'`）核对机位距离，避免主体被左右边缘裁切或穿模。
4. 新建版本目录（如 `clay-previs/<project>-v1/`），保留历史版本不覆盖。

### 第二步：编写 `build_scene.py` 并无头产出 `.blend` + 有声 `.mp4` + 复查表
编写 `build_scene.py`（直接 `import clay_kit as ck`，由运行脚本自动注入 `scripts/` 路径），调用 `ck.init_clay_scene(..., eevee_samples=8)`、构建环境/主体/关键帧动画与镜头（多镜固定/平滑切镜用 `ck.add_shot_camera`，短剧重音急推+定格用 `ck.add_punch_shot_camera`，一镜到底用 `ck.add_single_take_camera`），然后选用本机含 `PIL` 的 Python 3（如 `python3`）运行（传入 `--audio shot_XX.wav` 可一步无损合流 SeedAudio 母带音频）：

```bash
python3 \
  ~/.agents/skills/blender-clay-render/scripts/render_blend_previs.py \
  --script clay-previs/<project>-v1/build_scene.py \
  --audio clay-previs/<project>-v1/shot_01.wav \
  --out-dir clay-previs/<project>-v1 \
  --name <project>_v1 \
  --engine BLENDER_EEVEE
```

- 追求极速草稿预览可传 `--engine BLENDER_WORKBENCH`；
- 产出文件：`<name>.blend`（可直接在 Blender 5.3 打开编辑）、`<name>.mp4`（H.264 `yuv420p`）、`<name>_contact_sheet.png`（时间戳复查网格）。

> **模式 B（不使用白模视频，仅出单帧「白模站位图」控制人物站位与空间关系）：**
> 编写 `≤ 60 行` 极简脚本（`ck.init_clay_scene(..., still=True)`），加 `--still` 一秒直出单帧 PNG + `.blend`（无需 FFmpeg 编码与 Contact Sheet）：
> ```bash
> python3 \
>   ~/.agents/skills/blender-clay-render/scripts/render_blend_previs.py \
>   --script clay-previs/<project>-v1/build_blocking.py \
>   --still \
>   --out-dir clay-previs/<project>-v1 \
>   --name shot_01 \
>   --engine BLENDER_EEVEE
> ```
> 产出 `shot_01_blocking.png` 与 `shot_01.blend`，立即 `read_file` 复查站位、朝向与 9:16 防裁切后即可绑定工作台或提交 HappyWan。

### 第三步：多模态视觉复查（必做）
1. 立即用 `read_file` 查看 `<name>_contact_sheet.png` 与 `<name>.mp4`。
2. 逐项核查：主体是否出画裁切、落地是否贴合 `Z=0`、有无穿模重叠、动作因果与切镜轴线是否连贯、纯色身份是否一眼可辨。
3. 若发现问题，修改 `build_scene.py` 重跑 `render_blend_previs.py` 并再次 `read_file` 确认。

> **用户手动在 Blender 5.3 修改 `.blend` 后重渲染：**
> ```bash
> python3 \
>   ~/.agents/skills/blender-clay-render/scripts/render_blend_previs.py \
>   --blend clay-previs/<project>-v1/<project>_v1.blend \
>   --out-mp4 clay-previs/<project>-v1/<project>_v1_edited.mp4
> ```

### 第四步：用白模视频或白模站位图驱动 HappyWan（`happywan-prime`）生成成片
- **方式 4A（使用动态白模视频）**：采用极简颜色形态映射提示词（`@视频1` 对应白模视频，`@图片1/@图片2/...` 对应资产参考图），调用：

```bash
python3 \
  ~/.agents/skills/blender-clay-render/scripts/submit_happywan.py \
  --clay-video clay-previs/<project>-v1/<project>_v1.mp4 \
  --ref-image /abs/path/to/subject1.jpeg \
  --ref-image /abs/path/to/subject2.jpeg \
  --ref-image /abs/path/to/scene.jpeg \
  --duration 15 \
  --aspect-ratio 9:16 \
  --resolution 720P \
  --model happywan-prime \
  --prompt "参考 @视频1 这个白模视频的主体动作、运动轨迹、运镜、切镜、空间关系等时序信息。
主体1参考 @图片1，对应白模视频中的蓝色双足机甲
主体2参考 @图片2，对应白模视频中的紫色四足巨兽
场景参考 @图片3，沿用环境氛围与材质，排除参考空镜的固定机位。" \
  --out clay-previs/<project>-v1/happywan_<project>_v1.mp4
```

- **方式 4B（不使用白模视频，使用单帧「白模站位图」控制站位与空间关系）**：用 `--clay-blocking` 将白模站位图作为 `@图片1` 传入，并在提示词中明确只沿用站位与空间关系、排除白模几何色块外观：

```bash
python3 \
  ~/.agents/skills/blender-clay-render/scripts/submit_happywan.py \
  --clay-blocking clay-previs/<project>-v1/shot_01_blocking.png \
  --ref-image /abs/path/to/char_a.jpeg \
  --ref-image /abs/path/to/char_b.jpeg \
  --ref-image /abs/path/to/scene.jpeg \
  --duration 10 \
  --aspect-ratio 9:16 \
  --resolution 720P \
  --model happywan-prime \
  --prompt "9:16 竖屏电影写实短剧。站位参考 @图片1 白模站位图，仅沿用画面中人物的左右/纵深站位、朝向与空间遮挡关系（图中红色人体对应 @图片2，蓝色人体对应 @图片3），排除白模的纯色几何外观与材质；场景参考 @图片4 沿用环境与光影。随后按正常分镜节奏展开角色自然表演、运镜与对白。" \
  --out clay-previs/<project>-v1/happywan_shot_01.mp4
```

- `submit_happywan.py` 会自动把本地白模 MP4 暂存至 `data/static/videos/`（触发本地后端阿里云 OSS 中转），仅提交一次任务并轮询至成片下载落盘；
- 生成完成后务必用 `read_file` 终审成片 MP4，再向用户交付成片与 `.blend` 工程链接。

### 第五步（对接拓途工作台）：上传绑定分镜并合成整集白模动态分镜
用户安装并启动桌面版「拓途短剧工作台」后，在 **`设置 → Agent 配置 → 外部 Agent 接管`** 点一次「一键安装 / 更新」即可生成全局 `pds` CLI（自动读取 `runtime.json` 发现随机端口）。逐镜审阅 `_contact_sheet.png` 与有声 `.mp4` 通过后直接上传并合片：

```bash
# macOS / Linux（源码目录可用 ./pds；桌面版全局用 ~/.tuotu-drama/bin/pds）
~/.tuotu-drama/bin/pds storyboards upload-clay --episode <epId> --shot <shotNum> \
  --file clay-previs/<project>-v1/<shot>.mp4 \
  --blend clay-previs/<project>-v1/<shot>.blend \
  --sheet clay-previs/<project>-v1/<shot>_contact_sheet.png --json

~/.tuotu-drama/bin/pds episode merge-clay --episode <epId> --json

# 若不使用白模视频，仅上传单帧「白模站位图」绑定到分镜（供 @白模站位图 引用）：
~/.tuotu-drama/bin/pds storyboards upload-blocking --episode <epId> --shot <shotNum> \
  --file clay-previs/<project>-v1/<shot>_blocking.png --json
```
```powershell
# Windows PowerShell（源码目录可用 .\pds.cmd；桌面版全局用 pds.ps1 或 pds.cmd）
& "$env:USERPROFILE\.tuotu-drama\bin\pds.ps1" storyboards upload-clay --episode <epId> --shot <shotNum> `
  --file clay-previs/<project>-v1/<shot>.mp4 `
  --blend clay-previs/<project>-v1/<shot>.blend `
  --sheet clay-previs/<project>-v1/<shot>_contact_sheet.png --json

& "$env:USERPROFILE\.tuotu-drama\bin\pds.ps1" episode merge-clay --episode <epId> --json

# 单帧「白模站位图」上传绑定：
& "$env:USERPROFILE\.tuotu-drama\bin\pds.ps1" storyboards upload-blocking --episode <epId> --shot <shotNum> `
  --file clay-previs/<project>-v1/<shot>_blocking.png --json
```
