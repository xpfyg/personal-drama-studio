---
name: personal-drama-studio
description: >-
  「拓途短剧工作台」(Tuotu Drama Studio) 唯一统一外部 Agent 技能入口，通过本地 `pds ... --json` CLI 接管全部能力：
  (1) 原创 AI 短剧/漫剧全流程制作（剧本策划、资产定妆、角色音色、分镜拆解、SeedAudio 1.5 整集原声先行、3D 空间站位规划与本地 Blender 白模视频/单帧白模站位图、实拍视频生成、多模态审片与快剪成片）；
  (2) 独立「视频翻译与多语种字幕」（`pds translate` 严格逐集串行五步流：① 提取当前集音频 → ② 中转站多模态模型带前序剧集上下文理解剧情/人物/术语 → ③ 总结本集 ≤20 词术语表录入对应集数 → ④ 调用工作台视频译制，遇版权问题立即交由用户决定 → ⑤ 一集一集顺序执行，严禁先全局理解或瞎指挥）；
  (3) 独立「复刻工作室（视频编辑本土化翻拍）」与「独立资产库 + 火山方舟字节私域素材库」（`pds remake` / `pds cast-assets` / `pds cast-assets ark-*`：【最高铁律：① 外部 Agent 只做 CLI 执行，严禁自己拉片/抽帧/看图/手写分镜或提示词；② 严禁 Agent 自行发起任何重新抽卡/批量重抽/自动重绘；③ 渲染质检结果不向外部 Agent 暴露，由 Agent 引导用户去工作台人工审片并自主决定重抽；④ 缺少/失败片段须向用户确认是否补抽，全部片段渲染完成须找用户确认后再执行 `export` 合成最终成片；⑤ 自动化任务中允许外部 Agent 自主上传人物到字节私域素材库并同步至 `Active`（无需确认），但**删除字节云端素材（含 `ark-delete` 与会删旧的 `--replace`）必须先经用户明确确认**】所有音轨译制替换（先用 DramaDub 替换原片为英语人声+原BGM/音效生成英文有声底片）、音画拉片、换装检测、自动选角、三视图入库、同人脸换装、提示词编译、有声参考渲染与导出 100% 交给工作台后端执行；默认 `happywan` + `edit` 视频编辑模式 + `480p` + `editAudioMode: dubbed`（先换英语音轨再带英文有声参考换人物对嘴，0 中文串音且全集锁音色） + `native_all`，防重复入队、禁后台自动重抽、并发 `< 5` 最高 4 路）；
  (4) 独立「多模态音频提取、理解与翻译」（`pds audio` / `pds translate extract-audio` / `understand-audio`，底层封装中转站 `seed-2-2-turbo-261215` 极速精简模式）；
  (5) 单点专项协助（SeedAudio 音频提示词润色，单镜 Blender 白模/站位图渲染，或火山方舟字节私域素材库上传/同步/关联/释额管理）。
metadata:
  skill_version: "2.5.6"
---

# 拓途短剧工作台 · 统一总控路由与导演编排手册（`personal-drama-studio`）

## 核心总控原则

1. **CLI 优先，零浏览器点击损耗**：所有项目、剧集、资产、音色、分镜、质检、配乐、精剪渲染与视频翻译一律通过 `pds <cmd> --json` 直连本地工作台后端，用户在桌面端或浏览器中实时看到同步状态。
   - **跨平台 CLI 路径与动态端口自动发现**：
     - **桌面安装包用户（macOS `.dmg` / Windows `.exe`）**：先启动工作台并在 **`设置 → Agent 配置 → 外部 Agent 接管`** 点击一次「一键安装 / 更新（内置版）」，自动生成免源码、免装 Node.js 的全局 CLI：
       - macOS / Linux：`~/.tuotu-drama/bin/pds <cmd> --json`（已软链 `~/.local/bin/pds`，可直接 `pds`）
       - Windows PowerShell：`& "$env:USERPROFILE\.tuotu-drama\bin\pds.ps1" <cmd> --json`（或 `pds.cmd`）
       - Windows CMD：`"%USERPROFILE%\.tuotu-drama\bin\pds.cmd" <cmd> --json`
     - **源码根目录内**：macOS/Linux 用 `./pds <cmd> --json`，Windows 用 `.\pds.cmd <cmd> --json`。
     - `pds` 自动读取 `~/.tuotu-drama/runtime.json` 发现当前运行中的桌面端随机端口与数据目录（未命中时回退 `http://localhost:5679`）。
2. **意图驱动、渐进式按需加载（不乱读、不跳过）**：
   - 本 Skill 是工作台唯一的外部入口，内部按 `references/` 与 `scripts/` 模块化拆分为专项手册。
   - **先判意图，再读手册**：命中对应分支/阶段时**必须先用 `read_file` 读取目标 `./references/*.md` 正文再执行**；**未命中的无关手册严禁读取**（做原创短剧全程绝不读 `./references/video-translate.md`；做视频翻配只读 `./references/video-translate.md`，绝不读短剧策划、SeedAudio 原声写词或 Blender 3D 建模文档）。
3. **动态查模型，绝不写死模型名**：
   - 开干前用 `pds doctor --json` 检查五类 AI 服务渠道与 `SeedAudio 1.5` 可用状态；遇 `ChannelUnavailable` / `503` 时立刻运行 `pds models --type <t> --verify --only-available --json` 实测切换；遇火山方舟 `ModelNotOpen` 立刻把 `activation_url` 给用户一键开通，**绝不伪造音频**。
4. **两道核心审阅卡点 + 结尾钩子完整性铁律**：
   - 标准短剧生产默认采用 **两道核心人工审阅卡点**（① 资产与分镜定妆确认 → ② 整集音频 + 3D 空间规划 + 白模预演合片审阅 → 实拍视频与精剪成片），兼顾控本与高效；
   - 全集最后 1~2 个压轴结尾钩子镜**严禁加速或盲目裁尾**，拍丢钩子必须重抽直至完整立住。

---

## 顶层意图识别与渐进式加载路由矩阵

### 表 A · 本技能内置专项手册与脚本（位于 `./references/` 与 `./scripts/`，命中才 `read_file` 加载）

| 意图分支 / 触发场景 | 必读内置手册（`read_file`） | 调用时机与严格边界 |
| :--- | :--- | :--- |
| **意图分支 D · 复刻工作室（视频编辑本土化翻拍）与独立资产库**（已有短剧换欧美/海外演员与场景翻拍、先 DramaDub 替换原片英语音轨合成有声底片再拆镜换人物、跨集拉片、自动选角三视图入库、剧情换装、默认 HappyWan + edit + 480p + 英文有声参考） | [`./references/remake-studio.md`](./references/remake-studio.md) | **【死命令：① 只做执行严禁自己拉片；② 严禁私自重抽；③ 不看/不评渲染质检结果，改为引导用户去工作台审片重抽；④ 缺片与全片就绪后均须找用户确认，最终由用户确认后合成成片！】**立即只读本手册并纯用 `pds remake` 驱动后端：❌ 严禁抽帧/看图/用 `ffmpeg`/`pds audio` 拉片、严禁手写分镜或提示词、严禁私自调用 `generate` / `reroll` 或替用户评判质检；✅ 串行跑完 `create → upload-episode → dub（先换英文音轨生成英文有声底片）→ analyze → auto-cast → prepare-assets` 后等用户确认再 `generate --wait`（有声参考换人物对嘴，0 中文串音且全集锁音色）；渲染结束后依据 `render_summary`：有缺失/失败段先找用户确认是否补抽，全部完成先引导用户去 `/remake/<projectId>` 审片（可重抽）并**向用户确认是否合成导出成片**，经确认后执行 `pds remake export` 交付最终成片；**严禁阅读无关的原创短剧 / Blender / SeedAudio 写词文档**。 |
| **意图分支 D+ · 火山方舟（字节）私域素材库上传、关联人物、同步 `Active` 状态与删云释额**（Seedance `asset://` 人物入库、避免 `InputImageSensitiveContentDetected.PrivacyInformation`、管理字节额度占用与删旧重传） | [`./references/volcengine-ark-assets.md`](./references/volcengine-ark-assets.md) | 涉及火山方舟私域素材库时，先 `read_file` 加载本手册并通过 `pds cast-assets ark-*` 执行：**自动化任务中允许外部 Agent 自主执行上传（`ark-upload --wait`）、状态同步（`ark-sync` / `ark-status`）与人物关联（`ark-bind`），无需先向用户确认**；但**任何删除字节云端素材的操作（`ark-delete`、删除素材组、以及会先删掉已有 `Active/Processing` 资产的 `ark-upload --replace`）必须先列出清单并取得用户明确确认后方可执行**；严禁将非 `Active` 资产用于 Seedance 推理。 |
| **意图分支 B · 独立视频翻译配音与多语种出海字幕**（已有短剧/成片翻译为英/西/日/韩等 13 语种、按集独立 ≤20 词术语表、单/双语 MP4 或 SRT/ASS） | [`./references/video-translate.md`](./references/video-translate.md)<br>（按需读 [`./references/audio-understand.md`](./references/audio-understand.md)） | **立即跳转只读本手册并直接开干**！严格按单集 `① 提音频 → ② 带前情多模态理解 → ③ 录本集术语表 → ④ 视频译制（遇版权问题停下让用户决定）→ ⑤ 一集一集顺序做` 执行；**严禁先全局扫描所有剧集，严禁跑原创短剧第 0 步探测或阅读下方原创短剧/SeedAudio 写词/Blender 文档**。 |
| **意图分支 B+ · 独立多模态音频理解与翻译**（外部 Agent 自身无听音能力，需要听懂任意本地视频/音频、逐句转写翻译、自由问答音频或提取本集推荐术语表） | [`./references/audio-understand.md`](./references/audio-understand.md) | 仅需听音/转写/翻译/问答时直接读本手册并调用 `./pds audio ... --json` 或 `./pds translate understand-audio ... --json`。 |
| **意图分支 A · 原创短剧阶段 2.1：整集/分镜音频提示词精写（SeedAudio 1.5）** | [`./references/seed-audio-pe.md`](./references/seed-audio-pe.md)<br>（按需深读 [`./references/seed-audio-sound-writing-guide.md`](./references/seed-audio-sound-writing-guide.md)、[`./references/seed-audio-api-rules.md`](./references/seed-audio-api-rules.md)、[`./references/seed-audio-troubleshooting.md`](./references/seed-audio-troubleshooting.md)） | 资产与分镜定妆完成后、调用 `prelay-audio` / `dub-clay` 之前**必须先读**，统筹编写全集每镜对白表演 + 物理拟音提示词清单 `episode_audio_prompts.json`。 |
| **意图分支 A · 原创短剧阶段 2.2~2.3：全集 3D 空间/站位/运镜规划与 Blender 低模建模** | [`./references/clay-3d-modeling.md`](./references/clay-3d-modeling.md)<br>（多切运镜同步读 [`./references/short-drama-camera-choreography.md`](./references/short-drama-camera-choreography.md)，API 参数速查按需读 [`./references/blender5-happywan-reference.md`](./references/blender5-happywan-reference.md)） | 整集音频生成后、编写任何 `env_*.py` 或 `build_shot_*.py` 之前**必须先读**，配合 `./scripts/render_blend_previs.py` 与 `./scripts/clay_kit.py` 先出《全集 3D 空间站位与运镜规划单》与共享环境底座，再按 `≤ 25 Mesh` 低模预算输出动态有声白模视频或 `--still` 单帧白模站位图。 |
| **意图分支 A · 原创短剧阶段 3.3：成片剪辑台快剪提速与结尾钩子终审** | [`./references/short-drama-fast-edit.md`](./references/short-drama-fast-edit.md) | 实拍分镜视频质检全部通过、执行 `edit analyze` / `edit apply` / `edit render` 之前按需读取。 |
| **意图分支 C · 单点专项直达**（仅要求润色一段 SeedAudio 提示词，或仅要求出单镜/独立 Blender 白模或白模站位图） | 直接只读 [`./references/seed-audio-pe.md`](./references/seed-audio-pe.md) 或 [`./references/clay-3d-modeling.md`](./references/clay-3d-modeling.md) | 无需跑完整短剧 3 阶段流程，直接按对应专项手册与 `./scripts/` 执行交付。 |

### 表 B · 工作台内部可开关技能库（原创短剧分支下先 `./pds skills list --scope library --only-enabled --json` 探测，命中再 `./pds skills read <id> --json` 按需加载）

| 用户意图 / 所选视频模型 / 专项需求 | 工作台技能 ID（仅在 `enabled: true` 时调用） | 按需加载时机 |
| :--- | :--- | :--- |
| **输入小说原文要求改编短剧（大纲/人物/美术/剧本/站位）** | `library/novel-to-drama-production` | 仅当用户提供小说原文并需要从零拆解改编大纲、人物卡与分集剧本时加载。 |
| **指定电影片名 / 剧照迁移影调与视觉 DNA** | `library/film-reference-prompt-writer` | 仅当用户明确要求参考某部电影或剧照的色彩、打光与镜头美学时加载。 |
| **重头哭戏 / 特写细腻微表情演技** | `library/micro-expression-video-generator` | 仅当关键情绪爆发镜或压轴眼神钩子镜需要精修分时微表情表演词时加载。 |
| **阶段 3 · 手写 / 精修 / 重抽分镜 `video_prompt`（含白模映射词）** | `library/happywan-video-prompt`（HappyWan）<br>`library/seedance-2-5-video-prompt`（即梦 2.5）<br>`library/seedance-2-0-video-prompt`（即梦 2.0）<br>`library/wan3-video-prompt`（万相 3.0）<br>`library/minimax-h3-video-prompt`（海螺 H3） | **严格只读当前实际选用的那 1 个视频模型对应的指南**（如 HappyWan 下写 `@白模预演` 或 `@白模站位图` 映射词只读 `library/happywan-video-prompt`），严禁跨模型混读。 |
| **手工修补剧本 / 角色三视图 / 纯空镜 / 白底道具 / 精剪 / 自导入技能** | `script-rewriter`、`extractor`、`prompt-generator/*`、`storyboard-breaker`、`video-editor`、其他自定义 `library/*` | 工作台后端 Agent 会自动注入默认规范；仅当外部 Agent 需手工覆写提示词或命中用户导入技能的 `trigger_words` 时按需 `pds skills read`。 |

---

## 原创短剧主流程（意图分支 A；全程严禁读取 `./references/video-translate.md`）

## 第 0 步 · 开干前必做：意图理解、零计费探测与工作流规划确认

> **强制交互门禁**：收到新短剧/新集创作请求且用户未明确全套流程参数前，**严禁直接烧额度生音频或生视频**。先静默探测，再一次性向用户呈现《本次拟加载手册/技能清单 + 工作流规划》确认。

### 0.1 静默零计费探测（3 条只读命令）
1. `./pds doctor --json` — 探测 `text / image / video / tts / music` 渠道与 `data.seed_audio_1_5.available`。
2. `./pds skills list --scope library --only-enabled --json` — 探测工作台当前开启的扩展技能（确认可挂载的专项技能）。
3. `python3 "<SKILL_DIR>/scripts/render_blend_previs.py" --check`（Windows 用 `python "<SKILL_DIR>\scripts\render_blend_previs.py" --check`）— 探测系统与本机 Blender 5.x 状态。`<SKILL_DIR>` 必须解析为**当前所读取 `SKILL.md` 所在的技能根目录**（例如源码工作区内为 `.agents/skills/personal-drama-studio`，全局安装后为 `~/.agents/skills/personal-drama-studio` 或 `$env:USERPROFILE\.agents\skills\personal-drama-studio`），避免工作区与全局版本错位。

### 0.2 根据用户意图动态规划并向用户发起 1 次简洁确认
优先调用宿主的交互提问工具（无结构化提问工具时用简洁编号选项），确认尚未指定的项（用户首句已明确的不重复追问）：

1. **本次起点与工作流方案**（同步列出本次拟加载的内置手册与工作台技能）：
   - **方案 1（推荐 · 检测到 `SeedAudio 1.5` 可用时首推）：标准整集原声先行 + 3D 规划与 Blender 白模流**
     - 路线：剧本 & 角色/场景/道具/音色 & 分镜【卡点 ① 确认】→ 读 `./references/seed-audio-pe.md` 写词生成整集音频 → 理解音频与分镜做《全集 3D 空间/站位/运镜规划》（同集内动静智能混排：有走位/运镜/多切的镜头出动态白模视频，纯定机位静态对话镜出单帧白模站位图）→ 读 `./references/clay-3d-modeling.md` 输出建模并合成整集有声白模合片【卡点 ② 审片】→ 实拍分镜视频与精剪成片。
   - **方案 2（轻量控站位）：单帧「白模站位图」+ 直出实拍视频流（不使用动态白模视频）**
     - 路线：资产与分镜定妆 → 仅对多人/复杂空间镜用 `./scripts/render_blend_previs.py --still` 秒出单帧白模站位图锁定人物站位与空间关系 → 直接生成实拍视频与精剪。
   - **方案 3（传统直出）：跳过 3D 白模，直接顺序链式生成实拍分镜视频与精剪**。
   - *(若 `blender_installed === false` 且用户选用方案 1 或方案 2，立即按 `"os"` 给出 Windows `winget` / macOS `brew` 安装指引，等装好并通过 `--check` 复检后再继续，**严禁未装 Blender 先跑 `prelay-audio`**。)*
2. **启用 SeedAudio 1.5 时的两项音频参数**：
   - **语速倍率（`--speech-rate`）**：`(推荐) 1.3x 短剧快节奏` / `1.2x 自然轻快` / `1.0x 原速` / `1.4x 高密强冲突`。
   - **是否含原生 BGM**：`(推荐·后续喂 HappyWan 必选) --no-bgm（仅对白 + 物理动作音效）` / `--with-bgm --bgm-style auto|tense|melancholy|warm|kinetic（直出带情绪配乐）`。

---

## 阶段一：剧本、全套资产定妆（含参考音色）与分镜拆解 → 【核心卡点 ①】

1. **剧本与资产提取**：
   - 若用户提供小说原文且工作台已开启 `library/novel-to-drama-production`，先 `./pds skills read library/novel-to-drama-production --json` 规划改编与分集；若指定了电影影调参考，按需读 `library/film-reference-prompt-writer`。
   - 创建剧目/剧集并推进资产提取、角色图（含多造型）、纯空镜场景图、白底道具图（可先 `./pds pipeline run --episode <epId> --until assets --json`）。
2. **先绑音色、再拆分镜（不可违反的时序铁律）**：
   - 必须在分镜拆解之前完成所有有台词角色的参考音色设计与绑定（`2.5s–4.8s` 近讲纯净干声，严禁带 BGM 或混响）：
     ```bash
     ./pds voice list --episode <epId> --json
     ./pds voice design --episode <epId> --only-missing --json
     # 或定制单角音色 / 绑定本地干声：
     ./pds voice design --character <charId> --prompt "<声线人设>" --text "<3~4.5秒台词>" --json
     ./pds voice bind --character <charId> --file /abs/path/to/voice.mp3 --json
     ```
3. **分镜拆解与资产多模态自检**：
   - 执行 `./pds storyboards decompose --episode <epId> --json` 拆出完整分镜段落（默认不批量生故事板图）。
   - 执行 `./pds qa assets --episode <epId> --json`，并对 `data.contact_sheet_path` 调用 **`read_file`** 逐卡核查（角色无畸形、场景空镜**零人物/零路人**、角色音色齐全）；发现废图先定向重抽修复。
4. **【核心审阅卡点 ①】**：向用户展示资产定妆拼图、音色绑定情况与本集分镜清单，**等用户确认满意后再进入阶段二**。

---

## 阶段二（一气呵成）：整集音频 → 全集 3D 规划 → Blender 建模与整集合片 → 【核心卡点 ②】

> 卡点 ① 确认通过后，以下 **2.1 → 2.2 → 2.3** 三步一气呵成自动完成，不在中间反复打断用户，直到合成整集有声白模预演合片后停在卡点 ② 一次性交付审听审看。

### 2.1 按 `references/seed-audio-pe.md` 统筹写词并批量生成整集音频
1. **强制加载内置音频规范**：调用 `read_file` 读取 [`./references/seed-audio-pe.md`](./references/seed-audio-pe.md)（按需深读 `./references/seed-audio-sound-writing-guide.md` 与 `./references/seed-audio-api-rules.md`）。
2. **整集统一编写每镜声音脚本**：通读本集全部分镜对白、情绪起伏与动作拟音，一次性输出整集声音提示词清单 `clay-previs/ep-<epId>/episode_audio_prompts.json`（键为镜号 `"1"`, `"2"`, ...，值为 `{ "prompt": "...", "ref_chars": ["角色A", "角色B"], "tail_pad_sec": 0.6 }`，压轴钩子镜可设 `tail_pad_sec: 2.2`）。
   - **`ref_chars ↔ @音频X` 严格绑定契约**：`ref_chars` 最多 6 人且**仅可填入已完成音色绑定（`has_voice: true`）的本镜发声角色**（严禁混入未绑音色角色，否则会导致后续 `@音频X` 序号整体前移错位）；后端对自定义 `prompt` 原样透传、不做自动替换，因此 `prompt` 正文中必须按 `ref_chars` 数组的 1-based 顺序显式写出 `角色A（@音频1）`、`角色B（@音频2）`。
3. **一条命令批量生成整集独立母带 + 整集连播试听版 + 自动反写分镜秒数**：
   ```bash
   ./pds storyboards prelay-audio --episode <epId> \
     --prompts-file clay-previs/ep-<epId>/episode_audio_prompts.json \
     --speech-rate 1.3 --no-bgm --tail-pad 0.6 \
     --out-dir clay-previs/ep-<epId> --json
   ```
   - 自动落盘：每镜无损 `shot_XX.wav`、`shot_XX_timing.json`（真实 `duration_sec` + 句级 `utterances` 时间戳）、`shot_XX_subtitles.srt`、**整集连播试听版 `episode_audio_preview.wav`** 与 `prelay_manifest.json`，并自动以真实音频时长（含留白）反写更新工作台各分镜 `duration`。

### 2.2 理解整集音频与分镜，产出《全集 3D 空间站位与运镜规划单》
1. **强制加载内置 3D 建模规范**：调用 `read_file` 读取 [`./references/clay-3d-modeling.md`](./references/clay-3d-modeling.md) 及 [`./references/short-drama-camera-choreography.md`](./references/short-drama-camera-choreography.md)。
2. **先审空镜、再统筹规划**：用 `read_file` 审阅本集所有已生成场景空镜图锁定门窗/桌椅左右纵深朝向，结合每镜 `shot_XX_timing.json` 与分镜剧情，在 `clay-previs/ep-<epId>/episode_3d_plan.md` 写出完整规划：
   - **全剧角色与关键道具识别色表**（红/蓝/黄/绿/紫跨镜恒定）；
   - **同场景共享 3D 底座方案**：同一 `scene_id` 抽取统一 `env_<sceneId>.py` 共享房间与桌椅门窗坐标，杜绝跨镜家具瞬移；
   - **逐镜动静智能分流**：有走位/肢体交互/空间运镜/一镜多切 → `dynamic_video`（动态有声白模视频）；纯定机位无走位对话镜 → `still_blocking`（`--still` 单帧白模站位图，防静止白模视频令 HappyWan 实拍人物僵硬）；
   - **对齐句级开口时间戳的运镜与切镜表**：严守防单调配额（急推每 60s 限 1–2 次且禁连用）。

### 2.3 调用 `./scripts/render_blend_previs.py` 输出建模、上传绑定并合成整集预演
1. 按规划先写共享底座 `env_<sceneId>.py`，再写各镜 `build_shot_XX.py`（严格遵守 `≤ 25 Mesh` 低模精度预算与 9:16 视锥预检），分别运行 `python3 "<SKILL_DIR>/scripts/render_blend_previs.py" --audio shot_XX.wav`（动态镜）或 `--still`（静态站位镜），逐镜 `read_file` 复查 `_contact_sheet.png` / `.mp4` / `_blocking.png`。
2. 读取目标视频模型对应的工作台技能（如 `./pds skills read library/happywan-video-prompt --json`），按真实音频与 Blender Marker 时间戳回写各分镜 `video_prompt`（动态镜写 `@白模预演` 极简映射，静态站位镜写 `@白模站位图` 站位映射 + 分时表演词）。
3. 逐镜上传并一键合成整集有声白模预演合片（后端自动无缝拼合动态白模视频镜与带原声的白模站位图镜）：
   ```bash
   # 动态白模镜
   ./pds storyboards upload-clay --episode <epId> --shot 1 \
     --file clay-previs/ep-<epId>/shot_01.mp4 \
     --blend clay-previs/ep-<epId>/shot_01.blend \
     --sheet clay-previs/ep-<epId>/shot_01_contact_sheet.png --json

   # 静态白模站位镜（附 --audio 参与整集合片，但保持 clay_video_url 为空供 HappyWan 仅引用 @白模站位图）
   ./pds storyboards upload-blocking --episode <epId> --shot 2 \
     --file clay-previs/ep-<epId>/shot_02_blocking.png \
     --audio clay-previs/ep-<epId>/shot_02.wav --json

   # 合成整集有声白模预演合片
   ./pds episode merge-clay --episode <epId> [--with-bgm --bgm-id <id> --bgm-volume 0.22] --json
   ```
4. **【核心审阅卡点 ②】**：向用户交付 **整集连播试听音频（`episode_audio_preview.wav`）**、**《全集 3D 空间站位与运镜规划单》摘要** 与 **整集有声白模预演合片**，等用户确认配音节奏、空间站位与运镜满意后再进入阶段三。

---

## 阶段三：实拍分镜视频生成、多模态审片与快剪成片交付

1. **按目标视频模型生成实拍分镜视频**：
   - 如需为重头情绪镜精修微表情，先按需 `./pds skills read library/micro-expression-video-generator --json`；手工改写 `video_prompt` 前务必按当前选用模型读取对应的 `library/<model>-video-prompt`。
   - 顺序链式生成（已绑定 `clay_video_url` 的分镜自动跳过 `@上一镜尾帧` 并启用有声白模声画对齐守卫；仅绑定 `blocking_image` 的分镜自动映射 `@白模站位图` 为参考图）：
     ```bash
     ./pds shots generate-videos --episode <epId> --wait --json
     # 按需定向重抽单镜或关闭尾帧衔接：
     ./pds shots generate-videos --episode <epId> --shots 2,5 --retry-max 2 --wait --json
     ```
2. **分镜视频多模态质检（Contact Sheet）**：
   - 运行 `./pds qa videos --episode <epId> --json`，并对 `data.contact_sheets` 每页调用 **`read_file`** 逐镜核查身份一致性、画面完整性、台词声音与**压轴结尾钩子完整性**。
   - **严禁 Agent 擅自重新抽卡（全工作台统一红线）**：质检发现任何废片、瑕疵或压轴钩子问题时，**严禁外部 Agent 自行循环自动重抽视频**；必须先向用户汇报具体问题镜号、原因与修改建议（例如优先 `./pds edit patch-clip` 零成本裁切，或先改 `video_prompt`），**等用户明确拍板确认要重抽哪几镜后**，才允许按用户指定的精确镜号调用一次 `generate-videos --shots <x,y>`！
3. **成片剪辑台快剪提速与结尾钩子双保险终审**（完整七步法与补丁模板见 [`./references/short-drama-fast-edit.md`](./references/short-drama-fast-edit.md)）：
   - 先运行 `./pds edit analyze --episode <epId> --json`，再通过 `./pds edit apply --episode <epId> --file fast_edit_patch.json --json` 施加黄金前 2 秒、极窄对白气口（`0.08–0.18s`）、J-Cut（`0.22–0.35s`）、2–3 段情绪 BGM + 反转前 `0.35–0.55s` 骤停抽空 + 每 60s 限 1–2 处克制 SFX；**严禁对 `> 1.0s` 完整长段挂 `video_effect: "shake"`**，**压轴结尾钩子镜锁死 `speed: 1.0` 并完整保留 `1.2s–2.5s+` 悬念落幅**。
   - 运行 `./pds edit render --episode <epId> --wait --json` 产出成片后，核验成片末尾钩子完整无损方可交付。

---

## 常用全链路命令速查（原创短剧分支）

```bash
# 0. 开干前零计费探测（模型渠道 / 已开启内部技能 / 动态模型查验）
./pds doctor --json
./pds skills list --scope library --only-enabled --json
./pds models --type video --verify --only-available --json
./pds config set-default --type video --model <modelId> --json

# 1. 阶段一：资产定妆 + 音色绑定 + 分镜拆解 + 资产质检（→ 卡点 ①）
./pds pipeline run --episode <id> --until assets --json
./pds voice design --episode <id> --only-missing --json
./pds storyboards decompose --episode <id> --json
./pds qa assets --episode <id> --json

# 2. 阶段二：整集音频（读 ./references/seed-audio-pe.md）→ 3D 规划与建模（读 ./references/clay-3d-modeling.md）→ 整集合片（→ 卡点 ②）
./pds storyboards prelay-audio --episode <id> --prompts-file clay-previs/ep-<id>/episode_audio_prompts.json --speech-rate 1.3 --no-bgm --tail-pad 0.6 --out-dir clay-previs/ep-<id> --json
./pds storyboards upload-clay --episode <id> --shot 1 --file clay-previs/ep-<id>/shot_01.mp4 --blend clay-previs/ep-<id>/shot_01.blend --sheet clay-previs/ep-<id>/shot_01_contact_sheet.png --json
./pds storyboards upload-blocking --episode <id> --shot 2 --file clay-previs/ep-<id>/shot_02_blocking.png --audio clay-previs/ep-<id>/shot_02.wav --json
./pds episode merge-clay --episode <id> --json

# 3. 阶段三：实拍视频生成 + 质检 + BGM 库 + 精剪成片
./pds cast-assets ark-sync --json && ./pds cast-assets ark-upload <castAssetId> --wait --json   # 跑 Seedance 前按需将人物上传字节并等 Active
./pds shots generate-videos --episode <id> --wait --json
./pds qa videos --episode <id> --json
./pds bgm list --json && ./pds bgm sync-curated --json
./pds edit analyze --episode <id> --json
./pds edit apply --episode <id> --file /abs/path/to/fast_edit_patch.json --json
./pds edit render --episode <id> --wait --json
```
