---
name: personal-drama-studio
description: >-
  全程接管「拓途短剧工作台」(Tuotu Drama Studio) 的短剧生产、多模态质检与智能精剪 CLI 工作流。
  当用户要求创建/推进短剧剧集、提取角色/场景/道具、设计角色参考音色(TTS)、生成分镜图/视频、
  审片质检(Contact Sheet)、生成真实 AI 配乐(BGM)或渲染精剪成片时触发。
  必须优先使用本地 `./pds ... --json` CLI，绝不使用浏览器点击替代后台流水线操作。
---

# 拓途短剧工作台 Agent 接管手册（`./pds` CLI）

## 核心原则

1. **CLI 优先，零浏览器点击损耗**：所有项目、剧集、资产、音色、分镜、质检、配乐与精剪渲染一律通过仓库根目录 `./pds <cmd> --json` 直连本地后端 (`http://localhost:5679/api/v1/*`)。用户在浏览器打开 `http://localhost:5679` 时仍可实时看到同步的队列与成品。
2. **先体检再干活，按需动态查模型**：接管任何新集前，先运行 `./pds doctor --json` 确认后端在线且 `text / image / video / tts / music` 五类 AI 服务当前默认模型渠道可用（`text / image / video` 通常走企业内部中转「拓途办公」，`tts / music` 可由第三方直连专项承载）。
   - **模型列表会随网关动态变化，严禁写死或猜测模型名**：当 `pds doctor` 报 `ChannelUnavailable` / `UpstreamUnavailable`、任务出现 `503 No available channel` 或上游欠费、或用户询问当前可用模型时，**立即运行 `./pds models` 实时查询并验证可用模型**，再用 `./pds config set-default` 或 `--model` 切换。
   - 若火山方舟等直连服务返回 `ModelNotOpen`，立刻把返回里的 `activation_url` 给用户一键开通，**绝不伪造本地合成音频**。
3. **里程碑卡点策略（Asset Lock Checkpoint）**：
   - **默认模式（非 `--auto`）**：推进完「剧本 → 资产提取 → 角色图/场景图/道具图 → 角色参考音色 → `pds qa assets` 质检拼图」后，先由你用 `read_file` 审阅 `episode_<id>_assets_sheet.jpg` 并修复明显废图，再**停在资产定妆卡点向用户展示定妆结果**，确认主角长相/音色/画风满意后再推进后续烧额度的分镜视频生成。
   - **无人值守模式（用户明确要求全自动）**：直接执行 `./pds pipeline run --episode <id> --auto --json`。

---

## 动态模型发现与切换（应对中转站模型变动）

网关上的可用模型和上游渠道状态会随时增删变化，需要选型或排障时按需实时查询，不依赖固定清单：

```bash
# 1. 实时查询网关当前全部模型，或按类型筛选并做零计费渠道探测（推荐）
./pds models --type video --verify --only-available --json
./pds models --type image --verify --only-available --json

# 2. 文本模型加 --deep 做 1-token 上游探活（可识别上游余额不足/未开通）
./pds models --type text --deep --only-available --json

# 3. 将查到的可用模型一键设为全局默认（自动追加进模型列表并置顶）
./pds config set-default --type video --model <modelId> --json

# 4. 或在单次生图/生视频时临时覆盖模型
./pds shots generate-videos --episode <id> --shots 1 --model <modelId> --wait --json
```

---

## 可开关扩展技能动态发现与按需调用（Pluggable Skills Hub）

工作台内置统一的全局扩展技能库（`skills/library/*`）与 Agent 专属技能开关（与 Web 设置页「Agent 配置 → 全局扩展技能库」实时同步）。**严禁硬编码调用已关闭技能**；在接管剧本改编、电影质感转译、微表情特写表演或分镜提示词精写前，按以下流程动态发现并仅调用当前【已开启】的最合适技能：

```bash
# 1. 仅查询当前已开启的技能清单（含触发词 trigger_words 与参考文档列表 reference_files）
./pds skills list --only-enabled --json
./pds skills list --scope library --only-enabled --json

# 2. 命中场景时，按需读取对应已开启技能的 SKILL.md 正文与具体 references/*.md 规范
./pds skills read library/micro-expression-video-generator --json
./pds skills read library/micro-expression-video-generator --ref references/video-prompt-guardrails.md --json

# 3. 一键导入新的 .zip 技能包，或按用户指令开启/关闭某个技能
./pds skills import --file /abs/path/to/skill.zip --json
./pds skills enable library/film-reference-prompt-writer --json
./pds skills disable library/film-reference-prompt-writer --json
```

---

## 角色音色设计与绑定工作流（Voice Design & Binding SOP）

1. **严格的时序铁律（先绑音色，再拆分镜与提示词）**：
   - 必须在「角色资产提取完成后、分镜拆解（`storyboards decompose`）与视频提示词生成（`storyboards prompts`）之前」完成所有有台词角色的参考音色设计与绑定。
   - 原因：分镜与提示词 Agent 只会为 `has_voice: true` 的角色在对白前写入 `#角色名` 音色引用标签；若角色当时未绑定音色，生成的 `video_prompt` 将不含 `#角色名`，后续视频生成也不会向 Seedance / MiniMax 传递 `reference_audio`。
   - 严禁在 TTS 失败时静默跳过并继续出视频；若 `./pds pipeline run` 返回 `blocked_voice_design`，必须先修复 TTS 渠道或改用可用 TTS 配置（如小米 MiMo `mimo-v2.5-tts-voicedesign` / 火山方舟 Seed Audio 1.5）或本地音频绑定。

2. **时长黄金窗口与语种对齐规范**：
   - **时长规范（`2.5s ~ 4.8s`）**：上游视频模型（Seedance 2.0 / 2.5、MiniMax）要求单条参考音色在 `2–15s`，且**同一分镜多角色同时引用时总时长不得超过 `15s`**。`tts-voice.ts` 会自动将超长样本平滑裁剪至 `4.6s`（确保 3 人同框对白总计 `≤ 13.8s`），并拒绝 `< 2.0s` 的过短样本。
   - **语种与声学一致**：纯英文剧（如 *Twelve Midnights to Ruin You*）必须使用**英文声线描述 + 英文试听台词**；中文剧用中文；严禁带背景音乐或混响（必须为近讲录音棚纯净干声）。

3. **标准音色命令流**：
```bash
# 1. 查看整剧或单集所有角色的音色绑定状态
./pds voice list --drama <dramaId> --json
./pds voice list --episode <episodeId> --json

# 2. 一键为整剧/单集所有缺音色的角色设计并自动绑定（支持多 TTS 配置自动容灾）
./pds voice design --drama <dramaId> --only-missing --json

# 3. 为单个角色定制专属人设描述与试听台词并绑定
./pds voice design --character <charId> --prompt "<声线人设描述>" --text "<3~4.5秒试听台词>" --json

# 4. 直接上传本地现成音频文件（MP3/WAV/M4A/AAC）绑定到角色
./pds voice bind --character <charId> --file /abs/path/to/voice.mp3 --json
```

4. **事后补绑音色后的分镜提示词回填流**：
   - 如果某集已经拆好了分镜、之后才补绑了角色音色，必须强制刷新未出片分镜的 `video_prompt` 以注入 `#角色名` 标签，再执行生视频：
```bash
# 刷新整集全部镜头的 video_prompt（或用 --shots 2,3,4 仅刷新未出片镜头）
./pds storyboards prompts --episode <episodeId> --force --wait --json
./pds storyboards prompts --episode <episodeId> --shots 2,3,4 --wait --json
```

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

### 2. 分镜故事板先行 + 多模态视觉（VLM）精写视频提示词（Phase 3.5 — 必经环节）
- **模型能力感知动态时长**：分镜拆解时自动读取目标视频模型的真实支持区间（Seedance 2.0 / MiniMax H3: `4–15s`；Seedance 2.5: `4–30s` 推荐 `4–18s`；Wan 3.0: `2–30s` 推荐 `3–18s`），按「快切反应 4–6s / 常规叙事 7–10s / 高潮爆发 11–15s+」动态定秒，彻底告别全员 9 秒。
- **先画多格视觉故事板，再看图重写高密度视频提示词，最后带 `@故事板`（参考图 1）生视频**：
```bash
# 1. 拆解分镜（产出动态时长 + 多格故事板 image_prompt + 初版 video_prompt）
./pds storyboards decompose --episode <episodeId> --json

# 2. 批量生成 2~4 格连续视觉故事板图（自动带入场景/角色/道具参考图，成图后自动调用视觉模型看图重写高密度 video_prompt）
./pds shots generate-storyboards --episode <episodeId> --wait --json

# 3. 故事板多模态质检联排图（用 read_file 审阅角色/场景一致性与无气泡纯视觉构图，满意后再烧视频额度）
./pds qa storyboards --episode <episodeId> --json

# 4. 如需单独触发/重跑 VLM 看图精写视频提示词
./pds storyboards rewrite-prompts --episode <episodeId> --shots 1,2 --json
```

### 3. 分镜视频质检（对比联排图 Contact Sheet）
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
# 1. 体检（检查 5 类 AI 服务与当前默认模型渠道状态）
./pds doctor --json

# 1b. 动态查询网关当前可用模型 / 切换默认模型
./pds models --type video --verify --only-available --json
./pds config set-default --type video --model <modelId> --json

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
