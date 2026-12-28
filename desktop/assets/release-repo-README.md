<div align="center">
  <img src="./assets/logo.svg" alt="拓途短剧工作台 Logo" width="84" height="84" />
  <h1>拓途短剧工作台（Tuotu Drama Studio）</h1>
  <p><strong>一站式 AI 短剧 / 漫剧制作、3D 白模预演、全屏多轨智能精剪与短剧出海多语种译制桌面工作台</strong></p>

  <p>
    <a href="https://github.com/xpfyg/tuotu-drama-releases/releases/latest">
      <img src="https://img.shields.io/github/v/release/xpfyg/tuotu-drama-releases?label=%E6%9C%80%E6%96%B0%E7%89%88%E6%9C%AC&color=4F46E5&style=flat-square" alt="Latest Release" />
    </a>
    <a href="https://tuotu.traesite.cn/">
      <img src="https://img.shields.io/badge/%E5%9B%BD%E5%86%85%E5%8A%A0%E9%80%9F%E9%95%9C%E5%83%8F-tuotu.traesite.cn-F59E0B?style=flat-square" alt="国内高速下载镜像" />
    </a>
    <img src="https://img.shields.io/badge/Platform-macOS%20(arm64%20%2F%20x64)%20%7C%20Windows%20x64-06B6D4?style=flat-square" alt="Platform" />
    <img src="https://img.shields.io/badge/Engine-SeedAudio%201.5%20%C2%B7%20Blender%203D%20Previs%20%C2%B7%20FFmpeg%20NLE-7C3AED?style=flat-square" alt="Core Engine" />
    <img src="https://img.shields.io/badge/Agent%20Skills-Claude%20Code%20%C2%B7%20Codex%20%C2%B7%20Cursor%20%C2%B7%20Antigravity-10B981?style=flat-square" alt="Agent Skills" />
  </p>

  <p>
    <a href="https://tuotu.traesite.cn/">⚡ 国内加速镜像</a> ·
    <a href="#-最新版桌面客户端下载">📥 客户端下载</a> ·
    <a href="#-全链路双引擎工作流">🧭 全链路工作流</a> ·
    <a href="#-核心功能全景展示">🎬 核心功能展示</a> ·
    <a href="#-3-分钟快速上手">🚀 快速上手</a> ·
    <a href="#-外部-ai-agent-技能agentsskills与-pds-cli">🤖 外部 Agent 接管</a> ·
    <a href="#-安装更新与常见问题">❓ 安装与 FAQ</a>
  </p>
</div>

<p align="center">
  <img src="./assets/01-home-gallery.png" alt="拓途短剧工作台首页与创意画廊" width="100%" />
</p>

> 本仓库用于托管 **拓途短剧工作台** 官方桌面版安装包（Windows / macOS）、应用内自动更新清单（`latest.json`）、AI 去字幕独立绿色引擎插件以及面向外部 AI Agent 的官方技能包（`.agents/skills`），不包含项目源码。

---

## 📥 最新版桌面客户端下载

> [!TIP]
> **⚡ 国内高速下载镜像站（推荐国内网络免代理直连）**：[**https://tuotu.traesite.cn/**](https://tuotu.traesite.cn/)
> 聚合多条国内高速加速线路，支持一键切换下载 **最新版桌面客户端安装包（macOS / Windows）**、**`.agents/skills` 外部 Agent 技能包** 与 **DSH 原生媒体插件**。

| 平台 | 架构 | 国内高速镜像（推荐） | GitHub 官方直链 |
| --- | --- | --- | --- |
| **macOS** | Apple Silicon（M1 / M2 / M3 / M4） | [⚡ 国内加速下载](https://tuotu.traesite.cn/) | [⬇️ 下载 TuotuDrama-macos-arm64.dmg](https://github.com/xpfyg/tuotu-drama-releases/releases/latest/download/TuotuDrama-macos-arm64.dmg) |
| **macOS** | Intel（x64） | [⚡ 国内加速下载](https://tuotu.traesite.cn/) | [⬇️ 下载 TuotuDrama-macos-x64.dmg](https://github.com/xpfyg/tuotu-drama-releases/releases/latest/download/TuotuDrama-macos-x64.dmg) |
| **Windows** | 64-bit（NSIS 安装包） | [⚡ 国内加速下载](https://tuotu.traesite.cn/) | [⬇️ 下载 TuotuDrama-windows-x64-setup.exe](https://github.com/xpfyg/tuotu-drama-releases/releases/latest/download/TuotuDrama-windows-x64-setup.exe) |

- 国内多线路加速镜像站：[**https://tuotu.traesite.cn/**](https://tuotu.traesite.cn/)
- 全部历史版本、更新清单与校验文件：[GitHub Releases](https://github.com/xpfyg/tuotu-drama-releases/releases)
- **AI 去字幕独立绿色引擎包（路线 B · ONNX 免装 Python 插件）**：无需手动下载或配置 Python，在桌面端「视频翻译与字幕」面板点击一键安装即可走国内高速镜像自动下载就绪。

---

## 🧭 全链路双引擎工作流

拓途短剧工作台将 **原创 AI 短剧/漫剧生产** 与 **已有短剧出海译制/视觉替换** 整合于同一本地桌面端，数据与素材完全留存本机，并原生支持 AI Agent 自动化接管：

```mermaid
flowchart LR
  subgraph E1["引擎一：原创 AI 短剧 / 漫剧制作与智能精剪"]
    A1["小说 / 原始剧本"] --> A2["AI 剧本改写与屏蔽词过滤"]
    A2 --> A3["角色多造型 / 空景 / 道具定妆 + 跨剧音色库"]
    A3 --> A4["SeedAudio 1.5 原声先行 + Blender 3D 白模预演"]
    A4 --> A5["链式尾帧分镜生视频 + 三层多模态审片质检"]
    A5 --> A6["AI 智能精剪 / 全屏多轨剪辑台导出 (MP4 / SRT / 剪映草稿)"]
  end

  subgraph E2["引擎二：替换工作室 & 短剧出海多语种译制"]
    B1["已有短剧 / 口播原片直传"] --> B2["SeedAudio 1.5 13语种原声克隆 (保留BGM/音效)"]
    B2 --> B3["全剧术语表统一译名 + 双路线无痕去硬字幕 (3秒预览)"]
    B3 --> B4["单/双语字幕烧录成片 MP4 & SRT/ASS 导出"]
    B1 --> B5["HappyWan 智能切镜：换人 / 换装 / 换商品视觉替换"]
  end
```

---

## 🎬 核心功能全景展示

### 1. 多风格创意画廊与跨语种剧目管理

- **多画风与多画幅统一管理**：内置都市真人、海外欧美真人短剧、3D 漫剧、美式漫画、日系二次元等多种视觉预设，全面支持 `9:16` 竖屏短剧与 `16:9` 横屏剧集。
- **界面语言与短剧产出语种解耦**：工作台界面可保持中文，同时直接生产纯英文等海外语种剧本、角色设定与配音成片，方便国内团队制作北美/出海短剧。
- **版本快照与本地存储管理**：所有 SQLite 项目数据、生成素材与历史版本均保存在本机数据目录，支持剧集快照一键回滚与自定义数据目录无损迁移。

![创意画廊与项目管理](./assets/01-home-gallery.png)

---

### 2. AI 剧本改写、角色多造型定妆与跨剧音色库

- **专业短剧编剧 Agent**：内置 `script_rewriter` 与 `extractor` Agent，自动强化开篇强钩子与集末悬念，支持自定义屏蔽词过滤，自动拆解并提取全集角色、纯净空景与白底道具。
- **同一角色多套造型（Stylings）**：单个主角支持维护多套服装与状态定妆卡（如「默认造型」「面试正装」「招聘会求职衬衫」），三视图定妆保持跨镜面部与服饰高度一致。
- **角色参考音色与全局音色库**：支持 AI 音色设计、本地干声上传，以及跨剧复用的全局音色库一键绑定，确保角色声线全剧稳定统一。

![资产制作、多造型定妆与角色参考音色](./assets/02-script-assets.png)

---

### 3. Pre-lay 原声先行、3D 白模预演与链式分镜生视频

- **可视化 `@` 多参绑定与尾帧衔接**：在分镜视频提示词中直接输入 `@角色 / @场景 / @道具 / @白模预演` 绑定参考素材；开启「衔接前镜尾帧」后按顺序链式生视频，显著降低切镜跳戏。
- **独创 Pre-lay 有声 3D 白模预演工作流**：支持先用 **SeedAudio 1.5** 生成角色对白与物理动作音效母带及毫秒级时间戳，再驱动本地 **Blender 5.x** 生成有声 3D 白模预演，提前锁定人物站位、重音急推运镜与剪辑节奏；审阅满意后再投入算力生成实拍视频，大幅节省抽卡返工成本。
- **三层多模态审片质检**：支持按需绘制叙事故事板/站位骨架图，并可一键导出高清资产/分镜/视频对比联排图（Contact Sheet）辅助人工或 Agent 快速排雷。

![分镜拆解、3D 白模预演与多模态链式视频生成](./assets/03-storyboard-clay-video.png)

---

### 4. AI 智能精剪与全屏剪映式多轨在线剪辑台

- **AI 智能精剪成片**：内置 `video_editor` Agent 与三层审片探针，自动识别静帧与废片、智能掐头去尾、变速卡点并严格保护片尾悬念钩子。
- **剪映级全屏多轨在线剪辑台**：
  - `V1` 视频轨实时渲染 **Web Audio 音频波形**，支持拖拽边缘精确裁切、按 `B` 键分割、磁吸对齐、关键帧与多种转场；
  - `SUB` 字幕轨支持双击在线精修，内置 **短剧逐词高光卡拉OK**、**短剧漫影厚描边** 等多套爆款字幕预设；
  - `BGM` 与 `SFX` 音轨内置情绪配乐库与拟音库，支持 **人声侧链自动闪避（Ducking）** 与 **成片响度标准化（-16 LUFS）**。
- **多格式成片交付**：一键渲染烧录成片 MP4，同时支持导出外挂 SRT/ASS 字幕与 **剪映专业版草稿包**。

![拓途短剧全屏多轨在线剪辑台](./assets/04-nle-timeline.png)

---

### 5. 短剧出海利器：13 语种原声克隆视频翻译、全剧术语表与双路线无痕去字幕

- **整片直传免切镜、免传字幕（双引擎可选）**：底层支持火山方舟 **SeedAudio 1.5**（官方直连 / 中转站，支持 **英、西、日、韩、印尼、泰、越、葡、法、德、阿、俄、中** 13 语种）与中转站 **DramaDub 4090D 英语译制专线**（`dramadub`，仅英语 `EN`，内置 MelBand-RoFormer 人声伴奏分离与多角色声纹克隆，≤300MB 免公网中转直传），完整保留原片 BGM 与环境动作音效。
- **按集独立术语表 + 多模态前情上下文继承（跨集人名零漂移）**：内置中转站多模态音频理解（`seed-2-2-turbo-261215` 极速精简模式），按集顺序提取音频并自动携带前序剧集剧情、人物与已定译名上下文生成每集专属 `≤ 20` 词专名术语表（例如 `独狼 → Lone Wolf`、`孙员外 → Mr. Grant`），兼顾单集术语配额与全剧一致性。
- **可选双路线无痕硬字幕擦除 + 3 秒对比预览**：
  - 支持按 `260–3400Hz` 人声波段自动抽帧检测原片硬字幕位置；
  - 提供 **路线 A · 笔画无痕**（免安装、极速擦除）与 **路线 B · AI 高清**（免装 Python 独立绿色 ONNX 引擎：`PP-OCRv4_det` + 光流时空对齐 `STTN`，专攻复杂纹理与动态运镜背景）；
  - 导出整集前支持 **一键生成 3 秒擦除前后对比预览**，确认无痕后再批量烧录单语/双语短剧字幕并导出 MP4 / SRT / ASS。

![独立视频翻译、全剧术语表与双路线无痕去字幕](./assets/05-video-translate.png)

---

### 6. 复刻工作室（视频编辑本土化翻拍）& 独立演员/场景/道具资产库

- **全模态跨集拉片导演记忆（4 款导演模型可选）**：支持 `Seed 2.2 Turbo`、`Coze 2.2 Turbo`、`Qwen 3.8 Omni Flash`、`Qwen 3.5 Omni Plus` 音画联合拉片，按集串行沉淀全剧主线、角色多造型、场景母版、道具演进与逐集衔接判定（`无缝承接 / 跳切 / 闪回`），并支持细粒度单句对白避让切段与反应镜闭嘴保护。
- **独立跨剧资产库（`/assets`）与 1:1 参考槽位编辑台**：内置独立演员多造型/场景/道具/样音资产库，一键批量导入本地参考图目录并跨剧复用；分段编辑工作台顶部按 1:1 映射展示所有 `@图片N / @视频1 / @音频N` 素材槽位，支持悬停高亮联动与全屏高清灯箱放大核验，一键导出整集分镜提示词总表（`prompts.md`）。
- **默认开箱即用与受控并发直出（绝不自动降级/重抽）**：默认 **`HappyWan Edit` + 视频编辑模式（`edit`，说话段直接改语与重绘嘴型、免挂载音色参考） + `480p`（原片输入自动转 480p） + 全程原生语音与 BGM（`native_all`）**，亦支持自由切换 `HappyWan Prime` 与 `Seedance 2.6 Flash / 2.6 / 2.5 / 2.0` 全系模型（切换模式即时重编译全剧提示词）；内置防重复入队锁、禁用后台自动重抽与 `< 5` 路（1～4 路）受控并发提交，配合语音 WER 听审 + 视觉 6 格对比质检与一键整集导出。

---

### 7. 替换工作室：全模态参考分镜复刻 · 换人 · 换装 · 换商品

- **智能切镜与多策略分段**：自动检测镜头切换，支持「逐镜头精细切分」与「同场景合并长段」，并在时间轴上可视化微调切点。
- **跨集角色与商品资产共享**：一次框选识别角色、服装或电商商品，全剧多集自动复用；生成后内置 **原片 vs 替换版双画面同步对比播放器**，逐段验收采用后无缝拼回原片音轨导出。

![替换工作室：智能切镜与原片替换版双画面对比](./assets/06-replace-studio.png)

---

### 8. 内置全局导演助手、可插拔技能库与外部 AI Agent 全程接管

- **内置全局导演助手 & 可定制 Prompt**：工作台内置 5 大专业 Agent（剧本改写、角色场景提取、分镜拆解、提示词、智能精剪师）及可右侧停靠分屏的全局导演助手，所有 System Prompt 与全局扩展技能库（支持 `.zip` 一键导入、自由开关）均可在设置页可视化编辑。
- **无缝对接外部主流 AI Agent**：一键将工作台 `.agents/skills` 与全局免源码 `pds` CLI 同步到本机已安装的 **Claude Code、OpenAI Codex、Cursor、Antigravity、Gemini CLI、Windsurf、Trae、OpenCode、Roo Code** 等工具，让外部 Agent 自动发现本地端口，全程代工短剧生产与视频出海译制。

![外部 AI Agent 一键接管与技能管理](./assets/07-agent-skills.png)

---

## 🚀 3 分钟快速上手

1. **安装桌面客户端**：在上方下载对应系统安装包；macOS 拖入「应用程序」后若首次打开提示已损坏，双击 DMG 内的 `如提示已损坏请双击我.command` 即可一键放行。
2. **配置 AI 模型渠道**：打开工作台进入 **`设置 → AI 服务`**，填入文本、图像、视频及音频（如火山方舟 SeedAudio 1.5 或兼容中转站）的 API Key 并点击测试连通。
3. **选择你的创作模式**：
   - **制作原创短剧 / 漫剧**：首页点击 **「新建项目」** → 输入小说或创意 → 依次推进 `剧本改写 → 资产定妆与音色 → 分镜/白模/视频 → 在线多轨剪辑台导出`。
   - **已有短剧出海翻译 / 换人换装**：首页点击 **「替换工作室」** → 新建「视频翻译与字幕」或「视觉替换」项目 → 上传原片即可一键自动处理与导出。
4. **进阶自动化**：如需让外部 AI Agent 自动跑全流程，进入 **`设置 → Agent 配置 → 外部 Agent 接管`** 点击一次 **「一键安装 / 更新（内置版）」** 即可在终端或 Agent 对话中直接下达制片指令。

---

## 🤖 外部 AI Agent 技能（`.agents/skills`）与 `pds` CLI

如果你使用 **Claude Code、OpenAI Codex、Cursor、Antigravity、DeepSeek Harness（DSH）、Gemini CLI、Windsurf、Trae、GitHub Copilot、OpenCode、Roo Code、OpenClaw** 等外部 AI Agent，可以将本仓库的 `.agents/skills` 安装到本地，让外部 Agent 直接接管拓途短剧工作台的剧本、资产、音色、分镜、白模预演、视频翻译与精剪成片全流程。

### 方式一：在桌面工作台内一键安装与更新（推荐，免装 Node.js）

1. 打开已安装的 **拓途短剧工作台** 桌面客户端；
2. 进入 **`设置 → Agent 配置 → 外部 Agent 接管`**；
3. 自动勾选本机已检测到的外部 Agent，点击：
   - **「一键安装 / 更新（内置版）」**：离线直接将当前客户端内置的 `.agents/skills` 与全局 `pds` CLI 同步到所有已勾选的外部 Agent；
   - **「从官方仓库拉取最新」**：在线从本仓库 `main` 分支拉取最新 `.agents/skills` 并同步更新。
4. 安装完成后，外部 Agent 调用全局 `pds`（macOS/Linux：`~/.tuotu-drama/bin/pds` 或 `~/.local/bin/pds`；Windows：`%USERPROFILE%\.tuotu-drama\bin\pds.cmd` / `pds.ps1`）会自动读取 `~/.tuotu-drama/runtime.json`，无缝连接当前运行中的桌面端随机端口与用户数据目录（无系统 Node.js 时会自动借用客户端内置运行时执行）。

### 方式二：使用 `npx skills` 命令行安装与更新

如果你的电脑已安装 Node.js，也可以直接通过标准 Agent Skills CLI 从本仓库一键安装或更新：

```bash
# 全局一键安装工作台统一技能包（自动识别本机 Claude Code / Codex / Cursor / Antigravity 等）
npx skills add xpfyg/tuotu-drama-releases -g -y

# 或显式指定技能名安装
npx skills add xpfyg/tuotu-drama-releases --skill personal-drama-studio -g -y

# 后续一键更新至最新版本
npx skills update -y
```

> **提示**：
> - 国内网络若直连 GitHub 执行 `npx skills` 较慢，可直接前往国内加速镜像站 [**https://tuotu.traesite.cn/#plugin**](https://tuotu.traesite.cn/#plugin) 获取多线路镜像 `git clone` 命令或下载 `.agents/skills` 技能包整仓 ZIP。
> - 使用 `npx skills` 或镜像克隆安装技能后，如需外部 Agent 通过 `pds` CLI 驱动桌面安装包，请在桌面端 `设置 → Agent 配置 → 外部 Agent 接管` 点击一次 **「一键安装 / 更新」** 以生成全局 `pds` 可执行包装脚本，并保持拓途短剧工作台处于运行状态。

### 常用 `pds` CLI 命令速览

```bash
# 1. 零计费环境体检（检查工作台连通性、模型渠道与 SeedAudio 1.5 可用状态）
pds doctor --json

# 2. 实时探测网关当前可用视频/图像模型
pds models --type video --verify --only-available --json

# 3. 短剧出海一键多语种原声克隆译制（自动保留原片 BGM/音效，支持全剧术语表与可选去硬字幕）
pds translate run --file "/path/to/ep1.mp4" --lang en,es --erase off --json

# 4. 复刻工作室 & 独立资产库（批量导入资产、全模态跨集拉片与 1:1 槽位提示词导出）
pds cast-assets import-dir --dir "/path/to/cast_assets" --json
pds remake models --json
pds remake analyze --project 1 --episode 1 --director-model seed-2-2-turbo-261215 --json
pds remake prompts --project 1 --episode 1 --out ./ep01_prompts.md --json
```

### 技能包结构一览（单包渐进式披露）

本仓库 `.agents/skills` 采用**单一主技能包 `personal-drama-studio`**，随每次新版本发布自动同步更新；Agent 根据用户意图按需读取内部 `references/` 与 `scripts/`，做原创短剧与做视频翻译互不干扰、零冗余上下文：

| 入口 / 内置模块 | 路径 | 用途说明 |
| --- | --- | --- |
| **统一主技能入口** | `personal-drama-studio/SKILL.md` | 轻量意图路由与总控编排：自动区分「原创短剧全流程 / 独立视频翻译出海 / 单点专项任务」，两道核心人工审阅卡点（① 资产与分镜定妆 → ② 整集音频 + 3D 规划 + 白模合片 → 实拍成片） |
| **整集音频提示词规范** | `references/seed-audio-pe.md`（及 `seed-audio-*.md`） | SeedAudio 1.5 整集/分镜音频、对白表演、物理拟音、配乐与分轨提示词优化规范 |
| **3D 空间规划与本地白模建模** | `references/clay-3d-modeling.md` + `scripts/` | 基于整集音频与分镜输出《全集 3D 空间/站位/运镜规划单》（同场景共享底座、动静智能分流），由本地 Blender 5.x 按低模精度预算（`≤25 Mesh`）输出有声白模视频或 `--still` 单帧白模站位图 |
| **成片快剪 NLE 规范** | `references/short-drama-fast-edit.md` | 短剧剪辑台极窄气口、J-Cut、情绪 BGM 抽空与结尾钩子保护规范 |
| **复刻工作室与独立资产库** | `references/remake-studio.md` | 接管 `pds remake` 与 `pds cast-assets` CLI：批量管理独立演员/场景/道具/样音资产库、4 款全模态拉片导演模型按集串行建立跨集导演记忆、1:1 参考槽位分镜提示词编排导出、严禁自动降级与未授权生视频控本护栏 |
| **独立视频翻译与多语种字幕** | `references/video-translate.md` | 接管工作台 `pds translate` CLI：SeedAudio 1.5 官方直连/中转站双线路原片直传克隆配音、13 语种出海译制、全剧术语表人名确认、双路线可选硬字幕无痕擦除（路线 A 笔画无痕 / 路线 B 免 Python 独立 ONNX 引擎）与单/双语 MP4 及 SRT/ASS 导出 |

---

## ❓ 安装、更新与常见问题

- **macOS 首次打开提示「已损坏，无法打开」**：将 `TuotuDrama.app` 拖入「应用程序」后，双击 DMG 窗口内的 `如提示已损坏请双击我.command`，或在终端执行：
  ```bash
  xattr -cr /Applications/TuotuDrama.app
  ```
  仅首次安装需要执行一次，后续应用内自动更新不受影响。
- **应用内一键更新会丢失数据吗？**：不会。点击工作台右上角 **「更新」** 按钮（或进入 `设置 → 关于更新`）可自动下载并安装新版本；所有剧目数据库、生成素材与模型配置均保存在系统用户数据目录（或你自定义的存储路径），升级全程无损保留。
- **Windows 安装目录包含中文路径可以运行吗？**：支持。桌面端内置 ASCII 运行时缓存机制，即使安装目录或 Windows 用户名含中文也可稳定运行，原生内置 `ffmpeg` / `ffprobe` 无需额外配置环境变量。
