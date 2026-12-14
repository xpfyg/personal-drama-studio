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
  skill_version: "1.2.0"
---

# Blender Clay Render · 本地零插件白模预演与 HappyWan 成片工作流（macOS / Windows 跨平台）

本 Skill 通过命令行无头直连本机 **Blender 5.x**（自动探测 macOS `/Applications/Blender.app`、Windows `C:\Program Files\Blender Foundation\Blender 5.x\blender.exe` 及系统 `PATH`），零插件产出 **真正可双击编辑的 `.blend` 三维工程**、**GPU 渲染有声白模 `.mp4` 视频**与**复查接触表**，并可直接对接本地 **HappyWan（`happywan-prime`）** 或上传绑定「拓途短剧工作台」。

完整 API 参数、Z 轴向上视锥计算与 HappyWan 映射模板见 [blender5-happywan-reference.md](./references/blender5-happywan-reference.md)。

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

## 竖屏短剧快节奏镜头语言规范（告别线性慢推）

- **短剧 × HappyWan 黄金切镜配比（音频先行优先）**：
  - 对白戏/剧情短剧优先采用 **SeedAudio 原声先行（Audio-First Pre-lay）**：先调用 `./pds storyboards prelay-audio --speech-rate 1.3 --out-dir ...`（用户可选 `--no-bgm` 或 `--with-bgm`）拿到 `shot_XX.wav` 与 `shot_XX_timing.json` 真实时长与逐句时间戳，再让 Blender 场景时长与切镜点 `1:1` 跟随音频（HappyWan 支持最高 `45s` 长镜，常规 `15s–25s` 含 `4–5` 刀，平均单切 `ASL = 2.2s–4.0s`），彻底告别后期 `atempo` 拉伸变调。
  - 每个子切镜首尾保留约 `0.2s` 安全余量，既保持凌厉节奏，又避免 `< 1.5s` 超碎切镜导致 HappyWan 口型串镜。
- **运镜改“全程线性慢推”为“重音急推 + 定格”**：
  - 严禁 `start_sec → end_sec` 全程 `8–10s` 匀速微移 `20cm`。
  - 统一使用 **`ck.add_punch_shot_camera(...)`**：常规对话稳住机位，卡在反转词/刺痛词重音时刻于 **`0.7s–1.1s` 内快推至近景/特写并立即硬定格**（自动锁定 `AUTO_CLAMPED` 手柄防贝塞尔曲线过冲回弹）。
- **同轴跳切 + 反应/道具重音切**：
  - **同轴跳切（Axial Punch-in）**：同一机位轴线内从中景直接硬切到大特写（景别跳两档），情绪冲击力强且背景方向不变，HappyWan 参考白模生成空间一致性最高。
  - **话音未落切反应 / 道具特写**：狠话尾字直接切对手 `1.5s–2.0s` 反应镜，或切 `1.2s–1.8s` 关键道具特写（如攥紧的拳、亮起的弹窗、递出的账本/纸飞机）。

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

### 第四步：用白模视频驱动 HappyWan（`happywan-prime`）生成成片
当用户要求“参考这个白模生成视频”时，采用极简颜色形态映射提示词（`@视频1` 对应白模视频，`@图片1/@图片2/...` 对应资产参考图），调用：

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
```
```powershell
# Windows PowerShell（源码目录可用 .\pds.cmd；桌面版全局用 pds.ps1 或 pds.cmd）
& "$env:USERPROFILE\.tuotu-drama\bin\pds.ps1" storyboards upload-clay --episode <epId> --shot <shotNum> `
  --file clay-previs/<project>-v1/<shot>.mp4 `
  --blend clay-previs/<project>-v1/<shot>.blend `
  --sheet clay-previs/<project>-v1/<shot>_contact_sheet.png --json

& "$env:USERPROFILE\.tuotu-drama\bin\pds.ps1" episode merge-clay --episode <epId> --json
```
