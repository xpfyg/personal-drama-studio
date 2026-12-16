# 拓途短剧工作台（Tuotu Drama Studio）

一站式 AI 短剧 / 漫剧制作与智能精剪桌面工作台。本仓库用于托管官方桌面版安装包（Windows / macOS）、应用内自动更新清单（`latest.json`）以及面向外部 AI Agent 的官方技能包（`.agents/skills`），不包含项目源码。

## 最新版直接下载

| 平台 | 架构 | 永久直链 |
| --- | --- | --- |
| macOS | Apple Silicon (M1 / M2 / M3 / M4) | [下载 TuotuDrama-macos-arm64.dmg](https://github.com/xpfyg/tuotu-drama-releases/releases/latest/download/TuotuDrama-macos-arm64.dmg) |
| macOS | Intel (x64) | [下载 TuotuDrama-macos-x64.dmg](https://github.com/xpfyg/tuotu-drama-releases/releases/latest/download/TuotuDrama-macos-x64.dmg) |
| Windows | 64-bit (NSIS 安装包) | [下载 TuotuDrama-windows-x64-setup.exe](https://github.com/xpfyg/tuotu-drama-releases/releases/latest/download/TuotuDrama-windows-x64-setup.exe) |

- 全部历史版本与校验文件：[GitHub Releases](https://github.com/xpfyg/tuotu-drama-releases/releases)

## 安装与更新说明

- **macOS 首次打开提示「已损坏」**：将 `TuotuDrama.app` 拖入「应用程序」后，双击 DMG 窗口内的 `如提示已损坏请双击我.command`，或在终端执行：
  ```bash
  xattr -cr /Applications/TuotuDrama.app
  ```
  仅首次安装需要执行一次，后续应用内自动更新不受影响。
- **应用内一键更新**：安装完成后，可随时点击工作台右上角的 **「更新」** 按钮（或进入 `设置 → 关于更新`）检查并自动下载安装新版本；项目数据与模型配置保存在系统用户数据目录，升级不会丢失数据。

---

## 外部 AI Agent 技能（`.agents/skills`）安装与更新

如果你使用 **Claude Code、OpenAI Codex、Cursor、Antigravity、Gemini CLI、Windsurf、Trae、GitHub Copilot、OpenCode、Roo Code、OpenClaw** 等外部 AI Agent，可以将本仓库的 `.agents/skills` 安装到本地，让外部 Agent 直接接管拓途短剧工作台的剧本、资产、音色、分镜、白模预演与精剪成片全流程。

### 方式一：在桌面工作台内一键安装与更新（推荐，免装 Node.js）

1. 打开已安装的 **拓途短剧工作台** 桌面客户端；
2. 进入 **`设置 → Agent 配置 → 外部 Agent 接管`**；
3. 自动勾选本机已检测到的外部 Agent，点击：
   - **「一键安装 / 更新（内置版）」**：离线直接将当前客户端内置的 `.agents/skills` 与全局 `pds` CLI 同步到所有已勾选的外部 Agent；
   - **「从官方仓库拉取最新」**：在线从本仓库 `main` 分支拉取最新 `.agents/skills` 并同步更新。
4. 安装完成后，外部 Agent 调用全局 `pds`（macOS/Linux: `~/.tuotu-drama/bin/pds` 或 `~/.local/bin/pds`；Windows: `%USERPROFILE%\.tuotu-drama\bin\pds.cmd`）会自动读取 `~/.tuotu-drama/runtime.json`，无缝连接当前运行中的桌面端随机端口与用户数据目录（无系统 Node.js 时会自动借用客户端内置运行时执行）。

### 方式二：使用 `npx skills` 命令行安装与更新

如果你的电脑已安装 Node.js，也可以直接通过标准 Agent Skills CLI 从本仓库一键安装或更新：

```bash
# 全局一键安装全部工作台技能（自动识别本机 Claude Code / Codex / Cursor / Antigravity 等）
npx skills add xpfyg/tuotu-drama-releases -g -y

# 仅安装指定技能（例如工作台全流程接管技能）
npx skills add xpfyg/tuotu-drama-releases --skill personal-drama-studio -g -y

# 后续一键更新至最新版本
npx skills update -y
```

> **提示**：使用 `npx skills` 安装技能后，如需外部 Agent 通过 `pds` CLI 驱动桌面安装包，请在桌面端 `设置 → Agent 配置 → 外部 Agent 接管` 点击一次 **「一键安装 / 更新」** 以生成全局 `pds` 可执行包装脚本，并保持拓途短剧工作台处于运行状态。

### 包含技能一览

本仓库 `.agents/skills` 会随每次新版本发布自动同步更新：

| 技能 ID | 用途说明 |
| --- | --- |
| `personal-drama-studio` | 全程接管「拓途短剧工作台」短剧生产、资产定妆、角色音色绑定、分镜/视频生成、Contact Sheet 质检、BGM 配乐与 FFmpeg 精剪成片 CLI 工作流 |
| `video-translate` | 接管「拓途短剧工作台」独立视频翻译与多语种字幕 CLI 工作流（`./pds translate`）：SeedAudio 1.5 官方直连/中转站双线路原片直传克隆配音、13 语种出海译制、全剧术语表人名确认、双路线可选硬字幕无痕擦除（路线 A 笔画无痕 / 路线 B 免 Python 独立 ONNX 引擎）与单/双语 MP4 及 SRT/ASS 导出 |
| `blender-clay-render` | 外部 Agent 专属：先调 SeedAudio 1.5 原声先行（`./pds storyboards prelay-audio`），再直连本地 Blender 5.x 无头构建可编辑 `.blend` 3D 白模预演、一步合流有声 MP4 与复查接触表并上传工作台 |
| `happywan-clay-render` | 面向视频生成的白模预演（Clay Render）色彩编码、空间布局、运动事件与镜头设计规范 |
| `seed-audio-1-5-pe` | SeedAudio 1.5 音频/配音/音效/分轨提示词优化规范 |
