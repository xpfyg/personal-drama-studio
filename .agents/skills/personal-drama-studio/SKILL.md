---
name: personal-drama-studio
description: >-
  全程接管「个人短剧工作台」(Personal Drama Studio) 的短剧生产、多模态质检与智能精剪 CLI 工作流。
  当用户要求创建/推进短剧剧集、提取角色/场景/道具、设计角色参考音色(TTS)、生成分镜图/视频、
  审片质检(Contact Sheet)、生成真实 AI 配乐(BGM)或渲染精剪成片时触发。
  必须优先使用本地 `./pds ... --json` CLI，绝不使用浏览器点击替代后台流水线操作。
---

# 个人短剧工作台 Agent 接管手册（`./pds` CLI）

## 核心原则

1. **CLI 优先，零浏览器点击损耗**：所有项目、剧集、资产、音色、分镜、质检、配乐与精剪渲染一律通过仓库根目录 `./pds <cmd> --json` 直连本地后端 (`http://localhost:5679/api/v1/*`)。用户在浏览器打开 `http://localhost:5679` 时仍可实时看到同步的队列与成品。
2. **先体检再干活**：接管任何新集前，先运行 `./pds doctor --json` 确认后端在线且 `text / image / video / tts / music` 五类 AI 服务均可用。若火山方舟返回 `ModelNotOpen`，立刻把返回里的 `activation_url` 给用户一键开通，**绝不伪造本地合成音频**。
3. **里程碑卡点策略（Asset Lock Checkpoint）**：
   - **默认模式（非 `--auto`）**：推进完「剧本 → 资产提取 → 角色图/场景图/道具图 → 角色参考音色 → `pds qa assets` 质检拼图」后，先由你用 `read_file` 审阅 `episode_<id>_assets_sheet.jpg` 并修复明显废图，再**停在资产定妆卡点向用户展示定妆结果**，确认主角长相/音色/画风满意后再推进后续烧额度的分镜视频生成。
   - **无人值守模式（用户明确要求全自动）**：直接执行 `./pds pipeline run --episode <id> --auto --json`。

---

## 三层多模态质检 SOP（替代看网页缩略图）

### 1. 资产定妆质检（人物图 / 场景空镜 / 角色音色）
```bash
./pds qa assets --episode <episodeId> --json
```
- 先看 JSON 中的 Tier-1 硬指标（分辨率、画幅、方差防黑屏/白屏、音色时长与有效人声占比）。
- 立刻对 `data.contact_sheet_path`（`data/static/qa/episode_<id>_assets_sheet.jpg`）调用 **`read_file`**，逐卡核查：
  - **角色图**：是否符合画风预设、五官是否协调、有无多手指/畸形肢体、背景是否干净。
  - **场景空镜**：重点排查**是否误画入路人或主角**（空镜混入人物会导致后续视频人物重影）。
  - **角色音色**：若某角色未绑定音色，执行 `./pds voice design --character <charId> --json`；必要时直接 `read_file` 原音频试听。

### 2. 分镜视频质检（对比联排图 Contact Sheet）
```bash
./pds qa videos --episode <episodeId> --json
```
- 先读 `data.summary` 与每镜的 Tier-1 探针结果（`verdict`、`vocal_bursts`、`freeze_windows`、`recommended_trim`）。
- 立刻对 `data.contact_sheets` 中的每一页（每页最多 5 镜，2444px 超清宽幅）依次调用 **`read_file`**：
  - **左侧金框 Cell 0** 是该镜头绑定的角色/首帧基准图；**右侧 Cell 1~6** 是视频 `0% / 20% / 40% / 60% / 80% / 100%` 关键帧。
  - 核查要点：
    1. **身份一致性**：中途是否换脸、换装、性别漂移？
    2. **画面完整性**：肢体/物体是否融化穿模、是否出现乱码伪字幕？
    3. **台词与声音**：有台词的镜头是否出现 `missing_vocal`？重点高潮镜可直接 `read_file` 对应的 `abs_video_path` 复核原片。

---

## 废片处置与成本熔断铁律（Salvage-First, Capped-Retry）

1. **优先零成本剪辑抢救（`salvageable_by_trim`）**：
   - 若瑕疵仅出现在片头起势静止、片尾静止呆滞、片尾 1 秒人物崩坏或末尾闪切，**绝不花钱重抽视频**！
   - 直接用 `pds edit patch-clip` 裁掉坏段：
     ```bash
     ./pds edit patch-clip --episode <id> --shot <shotNumber> --trim-in <sec> --trim-out <sec> --json
     ```
2. **必须重抽时先改词再重抽**：
   - 遇到整段换脸、台词静音、严重畸形或空镜乱入人物，先诊断死因并用 `./pds storyboards update <storyboardId> --video-prompt "..."` 补强约束词，再定向重抽单镜：
     ```bash
     ./pds shots generate-videos --episode <id> --shots <shotNumber> --retry-max 2 --wait --json
     ```
3. **严格遵守重试上限熔断**：
   - **单张图片最多重抽 3 次**（`--retry-max 3`），**单条视频最多重抽 2 次**（`--retry-max 2`）。
   - 触发 `circuit_broken` 时必须停止自动重抽并向用户汇报失败原因与候选方案，未经用户同意严禁传 `--force`。

---

## 常用全链路命令速查

```bash
# 1. 体检（检查 5 类 AI 服务与开通状态）
./pds doctor --json

# 2. 一键推进到资产定妆卡点（默认安全模式）
./pds pipeline run --episode <id> --until assets --json

# 3. 资产确认后，推进完分镜、视频、质检、剪辑抢救与成片渲染
./pds pipeline run --episode <id> --until final --json

# 4. 单独生成真实 AI 情绪配乐（无本地合成兜底）
./pds bgm generate --mood dark_suspense --prompt "霓虹雨夜大提琴与低频脉冲" --duration 40 --json

# 5. 智能分析时间线 -> 微调单镜裁切 -> 渲染成片
./pds edit analyze --episode <id> --json
./pds edit patch-clip --episode <id> --shot 3 --trim-in 0.2 --trim-out 4.3 --json
./pds edit render --episode <id> --wait --json
```
