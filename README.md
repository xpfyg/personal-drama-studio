# 拓途短剧工作台（Tuotu Drama Studio）

一站式 AI 短剧 / 漫剧制作与智能精剪工作台。全 TypeScript 技术栈，完整覆盖：

**剧本改写 → 角色/场景/道具资产提取与多造型生图 → 角色参考音色绑定 → 分镜拆解与多模态视频生成 → AI 智能精剪（三层审片探针、掐头去尾、变速、精准字幕烧录、情绪配乐与人声闪避）→ 全屏在线多轨剪辑台 & 成片导出**。

---

## 桌面客户端下载

桌面版安装包（Windows / macOS）托管于公开分发仓库（源码保持私有）：

- **最新版本下载页**：https://github.com/xpfyg/tuotu-drama-releases/releases/latest
- **macOS (Apple Silicon)**：https://github.com/xpfyg/tuotu-drama-releases/releases/latest/download/TuotuDrama-macos-arm64.dmg
- **macOS (Intel)**：https://github.com/xpfyg/tuotu-drama-releases/releases/latest/download/TuotuDrama-macos-x64.dmg
- **Windows (64-bit)**：https://github.com/xpfyg/tuotu-drama-releases/releases/latest/download/TuotuDrama-windows-x64-setup.exe

---

## 技术栈

- **后端 (`backend/`)**：Node.js + Hono + Drizzle ORM (SQLite) + Mastra AI Agents（5 个内置 Agent：`script_rewriter`、`extractor`、`storyboard_breaker`、`prompt_generator`、`video_editor`）+ FFmpeg NLE 精剪渲染管线
- **前端 (`frontend/`)**：Nuxt 3 + Vue 3 + TypeScript（SPA，内置全屏多轨在线剪辑台、Web Audio 实时波形渲染、双缓冲预监与实时字幕/BGM 闪避试听）
- **桌面端 (`desktop/`)**：Electron + esbuild + electron-builder

---

## 本地开发

```bash
# 1. 启动后端（热重载，默认端口 5679）
npm run dev:backend

# 2. 启动前端开发服务（端口 3013，代理 /api 与 /static 到 5679）
npm run dev:frontend

# 3. 构建静态前端（由后端 5679 同源托管）
npm run build:frontend
```

## 测试与类型检查

```bash
# 后端类型检查与测试
cd backend && npm run typecheck && npm test

# 前端测试
cd frontend && npm test
```
