---
name: personal-drama-studio
description: >-
  全程接管「拓途短剧工作台」(Tuotu Drama Studio) 的短剧生产、多模态质检与智能精剪 CLI 工作流。
  当用户要求创建/推进短剧剧集、提取角色/场景/道具、设计角色参考音色(TTS)、生成白模预演/分镜图/视频、
  审片质检(Contact Sheet)、生成真实 AI 配乐(BGM)或渲染精剪成片时触发。
  开干前必须先探测可用模型与本地 Blender 环境，并与用户进行交互式工作流方案确认（首推 3D 白模预演；
  若检测到火山 SeedAudio 1.5 可用则首推 Pre-lay 原声先行模式，并提前确认语速倍率与是否需要原生 BGM）。
  必须优先使用本地 `./pds ... --json` CLI，绝不使用浏览器点击替代后台流水线操作。
metadata:
  skill_version: "1.6.1"
---

# 拓途短剧工作台 Agent 接管手册（`./pds` CLI）

## 核心原则

1. **CLI 优先，零浏览器点击损耗**：所有项目、剧集、资产、音色、分镜、质检、配乐与精剪渲染一律通过 `pds <cmd> --json` 直连本地工作台后端，用户在桌面端或浏览器中可实时看到同步的队列与成品。
   - **CLI 调用路径与端口自动发现（区分 macOS 与 Windows，支持桌面安装包与源码目录）**：
     - **用户安装桌面版「拓途短剧工作台」（macOS `.dmg` / Windows `.exe`）后**：先启动工作台并在 **`设置 → Agent 配置 → 外部 Agent 接管`** 点击一次 **「一键安装 / 更新（内置版）」**，工作台会自动安装技能并生成免源码、零原生依赖的全局 CLI（即使 Windows 未装 Node.js，也会自动复用工作台内置 Electron 运行时执行）：
       - **macOS / Linux**：`~/.tuotu-drama/bin/pds <cmd> --json`（已自动软链 `~/.local/bin/pds`，可直接运行 `pds`）
       - **Windows（PowerShell 推荐）**：`& "$env:USERPROFILE\.tuotu-drama\bin\pds.ps1" <cmd> --json`（或 `& "$env:USERPROFILE\.tuotu-drama\bin\pds.cmd" <cmd> --json`）
       - **Windows（CMD）**：`"%USERPROFILE%\.tuotu-drama\bin\pds.cmd" <cmd> --json`
       - **Windows（Git Bash）**：`~/.tuotu-drama/bin/pds <cmd> --json`
     - **在工作台源码根目录内**：macOS/Linux 直接执行 `./pds <cmd> --json`，Windows PowerShell/CMD 执行 `.\pds.cmd <cmd> --json`。
     - `pds` 会自动读取 `~/.tuotu-drama/runtime.json`（Windows 为 `%USERPROFILE%\.tuotu-drama\runtime.json`）发现当前运行中的桌面客户端随机端口与数据目录（未命中时回退 `http://localhost:5679`），无需手动指定端口。
2. **开干前先体检 + 交互确认工作流，绝不盲跑烧额度**：接管任何新剧或新集生产前，先执行零计费环境探测（`./pds doctor --json` 与 `render_blend_previs.py --check`），确认 `text / image / video / tts / music` 渠道、**火山 `SeedAudio 1.5` 可用状态（`data.seed_audio_1_5.available`）**以及本机 Blender 安装状态，并按下方 **《开干前必做：交互式短剧工作流与 SeedAudio 1.5 参数确认》** 向用户提供可选工作流方案并确认参数后再动工。
   - **模型列表会随网关动态变化，严禁写死或猜测模型名**：当 `pds doctor` 报 `ChannelUnavailable` / `UpstreamUnavailable`、任务出现 `503 No available channel` 或上游欠费、或用户询问当前可用模型时，**立即运行 `./pds models` 实时查询并验证可用模型**，再用 `./pds config set-default` 或 `--model` 切换。
   - 若火山方舟等直连服务返回 `ModelNotOpen`，立刻把返回里的 `activation_url` 给用户一键开通，**绝不伪造本地合成音频**。
3. **里程碑卡点策略（Asset Lock / Clay Previs Checkpoint）**：
   - **默认交互安全模式（非显式全自动）**：先与用户确认工作流方案、SeedAudio 语速/BGM 参数与本轮交付卡点；推进完资产定妆（角色图/场景图/道具图/角色参考音色）或白模预演合片后，先由你用 `read_file` 自检并修复废图/穿模，再按用户选定的卡点停下展示审阅，确认满意后再继续推进烧额度的实拍分镜视频生成。
   - **无人值守模式（仅当用户明确指令“全自动直出、无需确认”）**：可直接执行 `./pds pipeline run --episode <id> --auto --json`。
4. **成片结尾钩子完整性铁律（对成片结尾绝对负责）**：
   - 短剧单集的留存与追剧转化完全系于片尾悬念钩子（通常为全集最后 1~2 个压轴镜头：反转台词、关键道具/真相揭示、压迫感眼神定格、卡点音效/动作）。
   - **严禁把结尾钩子 Cut 没或削弱**：绝对不允许为了“掐片尾余白 / 去静帧 / 压节奏”而把压轴钩子镜的反转动作、揭秘画面、台词尾字或落幅悬念定格裁掉；如果当前素材没拍出完整钩子，**宁可抽卡重抽，绝不靠一裁了之残缺交片**，详见下方「成片结尾钩子保护与终审铁律」。

---

## 开干前必做：交互式短剧工作流与 SeedAudio 1.5 参数确认（Interactive Pre-flight Confirmation）

> **强制交互门禁**：每当用户要求“制作/推进一集短剧”且尚未明确全部工作流与音频参数时，**严禁跳过询问直接调用生音频或生视频命令**。必须严格按以下 3 步先探测、再交互确认、后执行：

### 第 1 步 · 零计费静默环境探测（提问前先摸清底牌）
在向用户发起提问之前，先静默运行两条只读体检命令（零计费）：
1. **检测工作台模型与 SeedAudio 1.5 可用性**：
   - macOS / Linux：`./pds doctor --json`（或全局 `pds doctor --json`）
   - Windows：`.\pds.cmd doctor --json`（或 `& "$env:USERPROFILE\.tuotu-drama\bin\pds.ps1" doctor --json`）
   - 重点读取 `data.seed_audio_1_5.available`（`true` 表示火山方舟 `doubao-seed-audio-1-5-261128` 已配置且鉴权/开通正常）与 `data.recommended_workflow`。
2. **检测操作系统与本机 Blender 5.x 状态**：
   - macOS：`python3 ~/.agents/skills/blender-clay-render/scripts/render_blend_previs.py --check`（源码目录可用 `.agents/skills/...`）
   - Windows (PowerShell)：`python "$env:USERPROFILE\.agents\skills\blender-clay-render\scripts\render_blend_previs.py" --check`（无 `python` 时用 `py -3`）
   - 重点读取 `"os"`（`"windows"` / `"macos"`）与 `"blender_installed"`。

### 第 2 步 · 向用户展示可选短剧工作流方案并交互确认
优先调用宿主提供的**交互式单选/多选提问工具**（如 `ask_question` / `AskUserQuestion` 等，若当前宿主无结构化提问工具，则用简洁的编号选项卡片向用户提问并暂停等待回复）：

- **分支 A：当检测到 `data.seed_audio_1_5.available === true`（火山 SeedAudio 1.5 可用）→ 首推 Pre-lay 模式**
  1. **`(推荐 / 首推) 方案 1：Pre-lay 原声先行 + 本地 Blender 3D 白模预演工作流`**
     - 流程：剧本 & 角色/场景/道具/音色卡定妆 → **先用 SeedAudio 1.5 生成每镜母带音频（角色对白 + 物理动作音效）与毫秒级字幕时间戳**（`pds storyboards prelay-audio`）→ **再严格基于真实音频时长与台词时间戳用本地 Blender 5.x 渲染有声 3D 白模预演**并上传工作台合片审阅 → 确认白模空间走位与剪辑节奏满意后，再决定是否批量调用视频模型（如 HappyWan）出实拍视频与快剪成片。
     - 优势：声画时长 1:1 咬死零拉伸、配音表演质感远高于视频模型原生配音、大幅降低实拍抽卡返工成本。
  2. **`方案 2：常规本地 Blender 3D 白模预演工作流（暂不用 SeedAudio 原声先行）`**
     - 流程：剧本 & 资产定妆 → 先用本地 Blender 5.x 制作无声（或后续普通 TTS+拟音配声）3D 白模预演锁定空间站位、重音急推运镜与切镜节奏 → 审阅满意后再生成实拍视频。
  3. **`方案 3：传统直出分镜视频工作流（跳过 3D 白模预演）`**
     - 流程：剧本 & 资产/音色卡定妆 → 按需故事板调优 → 直接顺序链式尾帧衔接生成实拍分镜视频（`pds shots generate-videos`）→ 多模态质检与精剪成片。

- **分支 B：当检测到 `data.seed_audio_1_5.available === false`（未配置或未开通 SeedAudio 1.5）→ 首推本地 Blender 白模预演**
  1. **`(推荐 / 首推) 方案 1：本地 Blender 3D 白模预演工作流`**
     - 流程：剧本 & 资产/音色卡定妆 → 先用本地 Blender 5.x 制作 3D 白模预演锁定空间站位、重音急推运镜与切镜节奏（可选在线 TTS+拟音库配声）并上传工作台合片审阅 → 确认白模满意后再生成实拍视频与快剪成片。
     - 同步提示：如果在工作台「AI 服务配置」中配置并开通火山方舟 `SeedAudio 1.5`（`doubao-seed-audio-1-5-261128`），即可升级为效果更佳的 **Pre-lay 原声先行有声白模** 模式（若 `doctor` 返回了 `seed_audio_1_5.activation_url`，一并附上）。
  2. **`方案 2：传统直出分镜视频工作流（跳过 3D 白模预演）`**
     - 流程：剧本 & 资产/音色卡定妆 → 直接顺序链式生成实拍分镜视频 → 多模态质检与精剪成片。

- **本机未安装 Blender 时的前置提醒**：
  - 若 `blender_installed === false`，在推荐白模方案时明确告知当前本机尚未检测到 Blender；一旦用户选择任意白模方案，立刻按 `"os"` 字段给出对应系统的安装指引（Windows 推荐 `winget install -e --id BlenderFoundation.Blender` 或官网 `.msi`；macOS 推荐 `brew install --cask blender` 或官网 `.dmg` 拖入 `/Applications`），**等用户安装完并通过 `--check` 复检后再继续，严禁未装 Blender 就先跑 `prelay-audio` 消耗音频额度**。

### 第 3 步 · 启用 SeedAudio 1.5 前必问的交互参数确认（可与第 2 步合并在同一轮多问题卡片中一次性确认）
只要检测到 `SeedAudio 1.5` 可用（或用户选用了 Pre-lay / `dub-clay` 白模配声），开干前必须与用户确认以下 3 项参数：

1. **SeedAudio 1.5 语速倍率（`--speech-rate`）**：
   - **`(推荐) 1.3x 短剧快节奏语速`**（默认 `--speech-rate 1.3`，对应 `speech_rate = 30`，吐字紧凑利落且物理音效不变调）
   - `1.2x 轻快自然语速`（`--speech-rate 1.2`）
   - `1.0x 原速电影叙事语速`（`--speech-rate 1.0`，适合深沉慢节奏文戏）
   - `1.4x 高密强冲突快语速`（`--speech-rate 1.4`）
2. **SeedAudio 1.5 是否需要原生 BGM（`--no-bgm` vs `--with-bgm`）**：
   - **`(推荐·后续喂给 HappyWan 生实拍视频必选) 不需要原生 BGM（仅角色对白 + 物理动作音效）`**：单镜传 `--no-bgm`，避免视频模型重生成音频时把背景乐与人声频段糊在一起，同时保留后期快剪 J-Cut 与反转前 BGM 骤停抽空自由度（整集白模审片可由 `episode merge-clay --with-bgm` 独立叠侧链配乐，成片由剪辑台独立铺 BGM）。
   - **`需要 SeedAudio 1.5 原生情绪 BGM（--with-bgm）`**：角色对白 + 物理动作拟音 + 随剧情起伏实时谱写的器乐配乐一体直出，适合直接试听有声白模成片氛围。
     - 若用户选择需要 BGM，同步确认配乐情绪预设 `--bgm-style`：`auto 自动按剧情匹配（默认推荐）` / `tense 都市压抑暗流` / `melancholy 暮色伤感离别` / `warm 温暖家常治愈` / `kinetic 高燃紧凑律动` / 用户自定义描述。
3. **本轮推进阶段卡点（防误烧生视频高额算力）**：
   - **`(推荐) 推进到「白模预演合片上传工作台」即暂停，审阅满意后再生成实拍视频`**
   - `先停在「角色/场景/道具/音色资产定妆卡点」确认美术与声线，再制作白模预演`
   - `白模预演完成后直接全流程继续生成实拍视频与快剪成片`

> **免重复打扰规则**：如果用户在首条指令中已经明确指定了某几项偏好（例如“用 Pre-lay 做第 9 集白模，不生视频”），无需重复追问已明确项，**仅针对尚未声明的关键项（如 SeedAudio 1.5 语速倍率、是否需要原生 BGM）发起简洁确认**；仅当用户明确表示“全部按默认直接跑、不用再问”时，才直接采用默认推荐组合（`Pre-lay` + `--speech-rate 1.3` + `--no-bgm` + 停在白模合片审片）执行。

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

### 2. 分镜拆解、顺序链式视频生成与按需故事板调优
- **模型能力感知动态时长**：分镜拆解时自动读取目标视频模型的真实支持区间（Seedance 2.0 / MiniMax H3: `4–15s`；Seedance 2.5: `4–30s` 推荐 `4–18s`；Wan 3.0: `2–30s` 推荐 `3–18s`），按「快切反应 4–6s / 常规叙事 7–10s / 高潮爆发 11–15s+」动态定秒，彻底告别全员 9 秒。
- **叙事故事板与故事板提示词默认不生成（按需调优工具）**：
  - `storyboards decompose` 与 `pipeline run` **默认不生成** `image_prompt`、`blocking_prompt` 及叙事故事板图，直接专注高精度 `video_prompt` 与资产绑定，避免无谓的生图耗时与额度消耗。
  - 当某镜头需要精细调优构图、人物关系或复杂走位时，才按需触发 **图1 电影多格叙事分镜故事板** 或 **图2《场景与走位设计》站位骨架故事板**。
  - 按需生成故事板时，后端会自动将**上一镜头的尾帧（`prevTailFrameUrl`）作为参考图 1**，并叠加**当前镜全量绑定多参**（场景空镜 + 所有绑定角色定妆/造型图 + 绑定道具图 + 站位骨架图 + 额外参考图，最多 8 张），默认不覆写已有 `video_prompt`（仅显式传 `--rewrite-prompt` 时才 VLM 看图精写）。
- **同集默认「顺序链式视频生成」+ 前镜尾帧自动衔接下一镜提示词上下文**：
  - `shots generate-videos` 默认走 `mode=sequential`（按镜号串行生成），上一镜视频落盘后自动提取高清结尾帧 `_tail.jpg`（写入 `last_frame_image`），自动将前镜落幅姿态/左右站位/视线/光影衔接注入下一镜 `video_prompt` 上下文并作为 `@上一镜尾帧` 参考图传入（如需并发赶工可显式传 `--concurrent`）。
```bash
# 1. 拆解分镜（产出动态时长 + 资产绑定 + 高密度 video_prompt，默认不生成故事板提示词）
./pds storyboards decompose --episode <episodeId> --json

# 2. 默认顺序链式生成整集视频（自动提取上一镜结尾帧衔接到下一镜提示词上下文与 @上一镜尾帧 参考图）
./pds shots generate-videos --episode <episodeId> --wait --json

# 3.（按需调优）仅对需要精调构图的单镜生成图1 叙事故事板（自动参考上一镜尾帧 + 全量绑定多参）
./pds shots generate-storyboards --episode <episodeId> --shots 2,5 --wait --json

# 3b.（按需调优）对复杂群戏镜生成图2《场景与走位设计》站位骨架图，或按需查看故事板质检图
./pds shots generate-blocking --episode <episodeId> --shots 2,5 --wait --json
./pds qa storyboards --episode <episodeId> --shots 2,5 --json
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
    4. **压轴结尾钩子完整性专项核查（必检）**：对最后 1~2 个压轴镜头，必须对照剧本结尾钩子逐帧核查反转动作、关键特写/揭示物、台词尾字与落幅悬念余韵是否完整拍出；必要时直接对最后一镜的 `abs_video_path` 调用 `read_file` 看原片确认。

---

## 外部 Agent 专属：SeedAudio 原声先行 → 本地 Blender 白模 → 上传工作台 SOP

个人工作台已移除全部手动白模渲染入口，工作台内置助手也不生成白模；**所有 3D 白模预演均由外部 AI Agent 制作并上传绑定到工作台**，严格执行 **「环境预检 → 音频先行（Audio-First Pre-lay）→ 本地 Blender 白模 → 上传工作台」** 闭环：

0. **第 0 步 · 跨平台（Windows / macOS）Blender 强制预检（调 SeedAudio 前必跑，防白烧音频额度）**：
   - 开始制作白模前，先运行一次 `--check` 探测操作系统、本机 Blender、FFmpeg 与工作台运行状态：
     - **macOS**：`python3 ~/.agents/skills/blender-clay-render/scripts/render_blend_previs.py --check`（源码目录可用 `.agents/skills/...`）
     - **Windows (PowerShell)**：`python "$env:USERPROFILE\.agents\skills\blender-clay-render\scripts\render_blend_previs.py" --check`（无 `python` 时用 `py -3`）
   - 若返回 `blender_installed: false`，**立刻停止（严禁先跑 `prelay-audio` 消耗音频额度）**，按返回的 `"os"` 字段向用户给出对应系统的安装指引：
     - **Windows 用户**：
       1. 推荐 Win10/Win11 一键安装：`winget install -e --id BlenderFoundation.Blender`
       2. 或前往 https://www.blender.org/download/ 下载 **Windows Installer (`.msi`)**，保持默认安装到 `C:\Program Files\Blender Foundation\Blender 5.x\`（脚本自动扫描，无需配环境变量；便携 `.zip` 可设 `BLENDER_BIN=D:\path\to\blender.exe`）。
     - **macOS 用户**：
       1. 推荐 Homebrew 一键安装：`brew install --cask blender`
       2. 或前往 https://www.blender.org/download/ 下载 **macOS (`.dmg`)**（按 Apple Silicon / Intel 选择），将 `Blender.app` 拖入 `/Applications` 目录。
   - 用户安装完成后重新运行 `--check` 确认 `blender_installed: true` 再进入第 1 步。

1. **第 1 步 · SeedAudio 1.5 原声先行（先出母带 WAV 与毫秒级字幕时间戳）**：
   - **先确认交互参数**：按上方《开干前必做》确保已向用户确认 **语速倍率（默认 `1.3x`）** 与 **是否包含 SeedAudio 原生 BGM（`--no-bgm` vs `--with-bgm --bgm-style ...`）**；
   - 加载 `seed-audio-1-5-pe` 技能，为目标分镜编写自然写实的对白 + 物理拟音提示词；
   - 按用户确认的参数执行：
     - 喂给 HappyWan 生视频推荐无 BGM（`--no-bgm`，仅对白 + 动作音效，防人声糊化）；
     - 希望直接试听带情绪配乐的白模成片氛围时加 `--with-bgm --bgm-style auto|warm|tense|melancholy|kinetic|<自定义>`；
     - 默认使用 `1.3x` 短剧语速（`--speech-rate 1.3`，对应 `audio_config.speech_rate = 30`），运行：
     ```bash
     ./pds storyboards prelay-audio --episode <epId> [--shot <shotNum>] \
       [--mode seed_audio] [--speech-rate 1.3] \
       [--no-bgm | --with-bgm --bgm-style auto|warm|tense|melancholy|kinetic|<自定义>] \
       [--ref-chars "角色A,角色B"] [--prompt-file /abs/path/prompt.txt] \
       --out-dir clay-previs/<project>-v1 --json
     ```
   - 一步落盘 `shot_XX.wav`（48kHz 立体声零拉伸母带）、`shot_XX_subtitles.srt/.jsonl` 与 `shot_XX_timing.json`（含精确 `duration_sec` 与句级 `utterances` 起止时间）。
2. **第 2 步 · 依真实音频时长与字幕时间戳制作本地 Blender 5.x 白模**：
   - 加载 `blender-clay-render` 技能及 `references/short-drama-camera-choreography.md`，先 `read_file` 审阅本集空镜参考图锁定画面左右/纵深朝向（严禁镜像反轴）；
   - 将每条 Blender 场景的总时长直接设为 `shot_XX_timing.json` 的真实 `duration_sec`（结尾可留 `0.5s–0.8s` 余韵定格，压轴钩子镜留 `2.0s–2.7s`），**严禁全片千篇一律滥用 `add_punch_shot_camera` 急推**：每 60 秒成片最多仅在 `1–2` 处核爆反转点使用急推（且严禁连续两切连用），其余切镜按剧情节奏综合编排 `add_static_lockoff_camera`（定机位/俯仰权力反差/荷兰斜角）、`add_lateral_dolly_camera`（横向视差滑轨）、`add_arc_orbit_camera`（极坐标慢速圆弧环绕）、`add_crane_jib_camera`（升降摇臂）、`add_pull_back_reveal_camera`（后拉揭示）与 `add_follow_track_camera`（人物走位定距跟拍），并在脚本末尾运行 `ck.check_vertical_framing(scene)` 校验 9:16 竖屏防出画；
   - 通过 `render_blend_previs.py --audio shot_XX.wav` 一步完成 EEVEE 渲染与无损音频合流（零 `atempo` 拉伸），并用 `read_file` 审阅 `_contact_sheet.png` 与成片 `.mp4`：
     ```bash
     python3 .agents/skills/blender-clay-render/scripts/render_blend_previs.py \
       --script clay-previs/<project>-v1/build_shot_01.py \
       --audio clay-previs/<project>-v1/shot_01.wav \
       --out-dir clay-previs/<project>-v1 --name shot_01 --engine BLENDER_EEVEE
     ```
3. **第 3 步 · 上传绑定工作台与整集预演合片**：
   - 将分镜 `video_prompt` 开头写明 `参考 @白模预演 的主体动作、运动轨迹、运镜、切镜与空间关系。`，方位统一写 **`画面左侧 / 画面右侧`**，切镜时间戳与 Blender Marker 严格 `1:1` 对齐，并通过 `./pds storyboards upload-clay` 上传绑定 `.mp4` / `.blend` / `_contact_sheet.png`；
   - 绑定了 `clay_video_url` 的分镜在生成视频时会自动跳过 `@上一镜尾帧` 注入，后端检测到有声白模时会自动注入声画对齐守卫并补齐绑定角色的纯净参考音色卡（`voice_audio_url`）：
     ```bash
     ./pds storyboards upload-clay --episode <epId> --shot <shotNum> \
       --file clay-previs/<project>-v1/shot_01.mp4 \
       --blend clay-previs/<project>-v1/shot_01.blend \
       --sheet clay-previs/<project>-v1/shot_01_contact_sheet.png --json

     # 合成整集白模预演合片（若单镜已含 SeedAudio 原生 BGM 则勿重复加 --with-bgm；若单镜为干声可加 --with-bgm 叠加审片侧链配乐）
     ./pds episode merge-clay --episode <epId> [--with-bgm --bgm-id <id> --bgm-volume 0.22] --json
     ```
   - 如对已上传白模仅需更换音轨/切换有无 BGM，可按需运行 `./pds storyboards dub-clay --episode <epId> [--shot <shotNum>] [--with-bgm --bgm-style ...] [--speech-rate 1.3] --json`。

---

## 短剧快节奏双层提速 SOP（生成层配比 + 成片剪辑台 `./pds edit apply`）

为兼顾 **竖屏短剧凌厉节奏（ASL `2.0s–3.5s`）** 与 **HappyWan 多切镜口型稳定性**，采用双层提速架构（完整成片精剪七步法与 JSON 模板见 [references/short-drama-fast-edit.md](./references/short-drama-fast-edit.md)）：
1. **生成层（白模 & 分镜拆解）**：
   - 单条白模/视频时长收紧至 **`12s–16s`**（每集 `6–7` 条、总长 `70s–80s`），单条内切 **`4–5` 刀**（以**同轴跳切**、**重音急推 + 定格**、**反应/道具切**为主），每切首尾留 `0.2s` 防串音余量。
2. **成片剪辑台二次提速层（成片渲染前必做）**：
   - 先跑 `./pds edit analyze --episode <epId> --json` 获取各镜 `vocal_bursts`、`freeze_windows`、`internal_scene_cuts` 与首尾静默建议，再用 `./pds edit apply --file fast_edit_patch.json` 一次性施加短剧快剪七件套：
     - **黄金前 2 秒 + 极窄对白气口**：第 1 镜直切起势静帧（或用 `clip_sequence` 做 2s Cold Open 倒叙前置）；快节奏交锋入点紧贴首字前 **`0.08–0.18s`**、出点紧贴尾字后 **`0.12–0.22s`**（`speed: 1.0`）；纯动作过场镜可设 `speed: 1.08 ~ 1.20`；
     - **长镜拆镜挖水 + 插切反应（`clip_sequence`）**：按 `internal_scene_cuts` 将同一 HappyWan 长镜拆段挖除中间空走步/废画面，或在长台词间插切对手反应镜；
     - **后期二次运镜（`keyframes`）**：对静态/偏远画面零重抽补做**同轴跳切特写（`scale: 1.28`）**或**三段式重音急推 + 定格（`1.0 → 1.26`）**；
     - **J-Cut / L-Cut 声画分离**：对话接力设 `audio_lead_in_sec: 0.22 ~ 0.35` 抢拍；删尾段崩帧保留连续人声设 `audio_tail_out_sec: 0.40 ~ 1.50`；
     - **声音工程抽空卡点（重音克制配额）**：`2–3` 段情绪 BGM + `enable_ducking: true` + `loudnorm: true`，反转/金句前 `0.35–0.55s` **BGM 骤停抽空**再砸高燃曲；`sfx_segments` 重音/呼啸每 60 秒最多 `1–2` 处（仅落在真正反转爆点，**严禁在每个常规切镜点堆叠 Whoosh/Boom**）；
     - **硬切为主与微特效拆段作用域红线**：同场对峙坚持 `transition_in: "cut"`，左右反轴用 `mirror: true`；**严禁对 `> 1.0s` 的完整多切长片段挂载 `video_effect: "shake"`**（豪门/文戏默认 `"video_effect": "none"`；仅巴掌/拍桌/撞击瞬间允许用 `clip_sequence` 拆出 `0.35s–0.65s` 独立窗口加微震，并在后续子片段显式设 `"video_effect": "none"` 覆盖旧值）；
     - **压轴结尾钩子铁律**：全集最后 1~2 镜压轴钩子**严禁加速（锁死 `speed: 1.0`）且严禁裁短悬念定格余韵**；若原素材收尾过急，用 `freeze_tail_sec: 1.0 ~ 1.8` 克隆末帧定格延展。

```bash
./pds edit analyze --episode <epId> --json
./pds edit apply --episode <epId> --file /abs/path/to/fast_edit_patch.json --json
./pds edit render --episode <epId> --wait --json
```

---

## 废片处置、成本熔断与成片结尾钩子铁律（Salvage-First & Ending Hook Integrity）

1. **中间普通镜头优先零成本剪辑抢救（`salvageable_by_trim`）**：
   - 对非压轴的中间普通镜头，若瑕疵仅出现在片头起势静止、片尾静止呆滞、片尾 1 秒人物崩坏或末尾闪切，**绝不花钱重抽视频**，直接用 `pds edit patch-clip` 裁掉坏段：
     ```bash
     ./pds edit patch-clip --episode <id> --shot <shotNumber> --trim-in <sec> --trim-out <sec> --json
     ```
2. **必须重抽时先改词再重抽**：
   - 遇到整段换脸、台词静音、严重畸形或空镜乱入人物，先诊断死因并用 `./pds storyboards update <storyboardId> --video-prompt "..."` 补强约束词，再定向重抽单镜：
     ```bash
     ./pds shots generate-videos --episode <id> --shots <shotNumber> --retry-max 2 --wait --json
     ```
3. **严格遵守常规镜头重试上限熔断**：
   - **单张图片最多重抽 3 次**（`--retry-max 3`），**普通单条视频最多重抽 2 次**（`--retry-max 2`）。
   - 触发 `circuit_broken` 时停止自动重抽并向用户汇报失败原因与候选方案，未经用户同意不随意传 `--force`（片尾压轴钩子镜见下方第 4 条专项规则）。
4. **成片结尾钩子保护与终审铁律（对成片结尾绝对负责）**：
   - **禁止对压轴钩子镜盲目裁尾**：全集最后一镜（及承载结尾反转的倒数第二镜）严禁套用常规“台词说完 `0.5s` 即切”或“无对白空镜强压时长”。台词落音后的 `1.2s–2.5s+` 悬念眼神、微表情反应、关键道具揭示或定格留白是核心戏剧钩子，绝非 AI 废死帧；必须保持 `speed = 1.0` 并完整保留至钩子落幅结束。
   - **素材拍丢钩子必须抽卡重抽，绝不残缺凑合交片**：若压轴镜头未拍出剧本设计的结尾钩子动作/揭示物、反转台词被截断、或后半段崩坏导致一旦 `trim-out` 就会把钩子切没，**严禁用 `edit patch-clip` 一裁了之凑合渲染**！必须先补强该镜 `video_prompt`（必要时按需为该镜生成故事板锁定构图），再定向重抽：
     ```bash
     ./pds shots generate-videos --episode <id> --shots <lastShotNumber> --wait --json
     ```
     若常规 2 次重抽内仍未完整拍出结尾钩子，在调优提示词或用 `./pds models --type video --verify --only-available --json` 切换更稳视频模型后，可显式补抽（或向用户汇报候选方案请求确认），**直到结尾钩子完整立住为止**。
   - **成片渲染前后的「片尾钩子双保险终审」**：
     1. `./pds edit analyze` 后、`./pds edit render` 前，必须检查时间线最后一镜的 `in_sec / out_sec`；若发现自动出点把钩子余韵切短，立即用 `./pds edit patch-clip --episode <id> --shot <lastShotNumber> --trim-out <fullOrHookEndSec> --json` 恢复完整钩子区间；
     2. `./pds edit render --wait` 产出最终成片 MP4 后，**必须核验成片末尾**（对照剧本结尾钩子检查成片末尾画面与音频，必要时用 `read_file` 复核成片/尾镜），确认结尾钩子 100% 完整体现、未被提前硬切或淡黑转场吞掉，方可交付。

---

## 常用全链路命令速查

```bash
# 1. 开干前体检（检测 5 类 AI 服务、SeedAudio 1.5 可用性与推荐工作流）
./pds doctor --json

# 1b. 动态查询网关当前可用模型 / 切换默认模型
./pds models --type video --verify --only-available --json
./pds config set-default --type video --model <modelId> --json

# 2. 一键推进到资产定妆卡点（默认安全模式）
./pds pipeline run --episode <id> --until assets --json

# 2b. 首推 Pre-lay 白模预演流（需先交互确认语速与是否含 BGM，并通过 Blender --check；严格遵守 blender-clay-render 低模精度预算 ≤25 Mesh）
./pds storyboards prelay-audio --episode <id> --speech-rate 1.3 --no-bgm --out-dir clay-previs/ep-<id> --json
./pds storyboards upload-clay --episode <id> --shot 1 --file clay-previs/ep-<id>/shot_01.mp4 --blend clay-previs/ep-<id>/shot_01.blend --sheet clay-previs/ep-<id>/shot_01_contact_sheet.png --json
./pds episode merge-clay --episode <id> --json

# 2c. 不使用白模视频时：用单帧「白模站位图」（render_blend_previs.py --still）锁定人物站位与空间关系并绑定分镜（供 @白模站位图 引用）
./pds storyboards upload-blocking --episode <id> --shot 1 --file clay-previs/ep-<id>/shot_01_blocking.png --json

# 3. 资产/白模确认后，推进完分镜、顺序链式视频、质检、剪辑抢救与成片渲染（默认不批量生故事板；需要时加 --with-storyboards）
./pds pipeline run --episode <id> --until final --json

# 3b. 单集视频生成控制（默认顺序链式；并发或关闭前镜尾帧衔接可显式传参）
./pds shots generate-videos --episode <id> --wait --json
./pds shots generate-videos --episode <id> --shots 2,5 --no-chain-tail --wait --json

# 3c. 按需为指定镜头生成图1 叙事故事板（默认携带上一镜尾帧+多参，不覆写 video_prompt；需精写词加 --rewrite-prompt）
./pds shots generate-storyboards --episode <id> --shots 2,5 --wait --json

# 4. 配乐库管理：一键同步 60 首短剧精选纯音乐 / 导入本地汽水音频 / 真实 AI 配乐生成
./pds bgm list --json
./pds bgm sync-curated --json
./pds bgm import --file /abs/path/to/qishui_bgm.mp3 --mood conflict_tension --tags "豪门对峙,压迫" --json
./pds bgm import --dir /abs/path/to/qishui_exports --json
./pds bgm generate --mood dark_suspense --prompt "霓虹雨夜大提琴与低频脉冲" --duration 40 --json

# 5. 智能分析时间线 -> 微调单镜裁切 -> 渲染成片
./pds edit analyze --episode <id> --json
./pds edit patch-clip --episode <id> --shot 3 --trim-in 0.2 --trim-out 4.3 --json
./pds edit render --episode <id> --wait --json

# 6. 独立视频翻译与多语种出海字幕（详见专属技能 `video-translate`）
./pds translate models --json
./pds translate glossary --project <id> --add "林风=Ethan,苏晚=Elena" --json
./pds translate run --file /abs/path/to/ep1.mp4 --lang en,es --channel direct --erase off --subtitle-mode target_only --out-dir ./translated_out --json
```

---

## 独立视频翻译与多语种出海字幕工作流（`./pds translate`）

当用户的目标不是从零制作新短剧，而是将**已有短剧/电商/口播视频翻译配音为英/西/日/韩等 13 语种并配单语/双语字幕**时，请直接按 `video-translate` 技能规范通过 `./pds translate ... --json` 执行（支持 SeedAudio 1.5 官方直连/中转站双线路完整原片直传不切断、翻配前向用户确认当前剧集人名替换并录入「全剧术语表」、按需检测并擦除原片硬字幕，以及 MP4 + SRT/ASS 一键导出）。
