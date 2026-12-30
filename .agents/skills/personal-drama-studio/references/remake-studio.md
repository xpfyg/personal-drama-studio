# 拓途短剧工作台 · 复刻工作室与独立资产库严格执行手册（`pds remake` / `pds cast-assets`）

本手册接管工作台内独立的 **「复刻工作室（Remake Studio · 视频编辑本土化翻拍）」**（`/remake`）与 **「独立资产库（Cast Assets Library）」**（`/assets`）。

---

## ⚠️ 最高死命令（第 0 条，违反即判失职）：外部 Agent 只做执行，严禁自己拉片！

> **所有音画拉片、对白听写、智能切镜、服装变化检测、跨集导演记忆、自动选角、三视图参考图生图入库、同人脸剧情换装、场景/道具母版生成、1:1 参考槽位提示词编译、并发渲染与混合导出，100% 由工作台后端内置引擎完成！**
>
> **外部 Agent（DSH / Codex / Claude Code / Cursor / Antigravity 等）在复刻工作室中的唯一职责 = 极简 CLI 执行器（按顺序调用 `pds remake ... --json`，直接透传返回结果给用户）！**

### 绝对禁止事项（零容忍）
1. ❌ **严禁自己拉片 / 预分析视频**：绝不允许外部 Agent 自己跑 `ffmpeg`、`ffprobe`、Python/Shell 脚本去抽视频帧、做 3×3 拼图、切音频或探查画面。
2. ❌ **严禁自己看图拆镜或另起炉灶听写**：绝不允许外部 Agent 调用 `read_file` 看原片截图自己写分镜表、绝不允许对复刻视频先调 `pds audio` 自己听写剧情、绝不允许自己手写角色表/服装表/场景表或另写 Markdown 拆解报告。
3. ❌ **严禁替工作台手写或大改分镜提示词**：绝不允许在 `pds remake analyze` 之后自己逐段复盘再批量写 `prompt_override` 覆盖工作台编译好的 1:1 槽位提示词（**仅在用户明确点名修改某一段某句话时**才允许调 `update-segment`）。
4. ❌ **严禁 Agent 自行发起任何视频生成、批量重抽或单段重新抽卡（零容忍红线！）**：
   - 准备阶段**必须停在 `prepare-assets` 完成后**向用户汇报统计与工作台链接 `/remake/<projectId>`，等用户批准再开始渲染。
   - **严禁自作主张重新抽卡（`pds remake generate` / `pds remake reroll`）**：无论遇到个别分段渲染失败、缺失片段、切换了项目参数、还是刚执行完 `recompile` / `auto-cast` / `update-segment`，**外部 Agent 都必须立刻停下并向用户汇报结果，绝对禁止自己发起重抽或批量补抽**！
   - 只有在**用户本轮对话明确点名要求**（例如「开始渲染第 1 集」、「补抽第 3、7 段」或「把第 2 集第 3 段重抽一次」）时，才允许严格按用户指定的精确集数/段号执行**一次**；严禁擅自扩大范围顺带把整集或其他分段一起重抽！
   - 如用户要求立即停止正在排队或渲染中的任务，直接调用 `pds remake stop-renders --project <projectId> --episode <epId> --json`。
5. ❌ **不获取、不转述、不评判渲染质检结果，改为引导用户到工作台审片并自主重抽**：
   - `pds remake` CLI 已主动屏蔽一切 `visual_qa` / `audio_qa` / `retryHint` 等渲染质检结果，仅向外部 Agent 返回分段渲染进度摘要 `render_summary`。
   - 外部 Agent **绝不允许**自行抽帧看图、听视频音频或试图绕过 CLI 去读取质检分数替用户下结论；正确做法是**清晰汇报已完成/缺失段号，并主动引导用户打开工作台 `/remake/<projectId>` 亲自审片，由用户自己在工作台重抽（或点名段号让 Agent 重抽）**。
6. ✅ **闭环最终必须合成成片，且「缺片补抽」与「全片合成」两道确认缺一不可**：
   - 渲染完成后若 `render_summary.missing_segment_indices` 非空，必须先列出缺失/失败段号与原因，**向用户确认**是否补抽缺失片段；
   - 全部片段均渲染完成（`render_summary.all_segments_ready === true`）后，**严禁未经用户确认就擅自执行 `export`**！必须先引导用户去工作台审片重抽，并**明确向用户确认是否合成导出最终成片**；待用户确认后立即执行 `pds remake export` 交付最终成片 MP4 + SRT + 资产包 ZIP，完成全流程闭环！

---

## 一、纯执行标准流水线（每集固定按顺序调 CLI，绝不多事！）

> **默认配置已由工作台后端锁死，创建项目时无需画蛇添足乱改参数**：
> - 视频模型：`happywan`（绝不自动降级）
> - 生成模式：`edit`（视频编辑模式，**免挂载 `@音频N` 样音槽位**）
> - 编辑输入音轨：`editAudioMode: dubbed`（**默认推荐 · 先换音轨再换人**：先调 DramaDub 把原片中文人声替换为固定角色音色的英语人声 + 保留原片 BGM 与物理音效，直接合成替换原片音轨生成「英文有声底片 `source_dubbed.mp4`」，再拆镜切出每段 480p 英文有声参考切片 `segXX_dubbed.mp4` 喂给 HappyWan 换人物对嘴——0 中文串音、全集锁音色、原片 BGM/音效全保留！非英语或尚未译制时自动安全退回静音 `-an`，绝不偷偷喂中文原声）
> - 分辨率：`480p`（参考输入自动转 480p）
> - 音轨策略：`native_all`（顺着英文有声底片精准对嘴并保留原片 BGM 与音效；如需无损回贴原始 DramaDub 母带也可切 `external_dub_all`）
> - 并发上限：`4` 路（严格 `< 5`，已有渲染队列分段自动跳过不重复扣费，**已禁用后台自动重抽**）

### Step 0（仅首次）：查询已有项目或新建复刻项目

```bash
# 查看是否已有同名项目（已有直接复用 projectId，不要重复新建）
pds remake list --json

# 若尚未建项目，直接按默认配置创建（仅在用户明确指定语种/风格/模型/术语表时附带对应参数）
pds remake create \
  --title "<剧名>" \
  [--lang "English"] \
  [--locale "欧美写实电影质感短剧"] \
  [--glossary "中文名A=EnglishA\n中文名B=EnglishB"] \
  --json
```

### Step 1 → Step 4（每集严格串行：第 1 集跑完 1→4 再跑第 2 集！）

> **严禁并发同时对多集跑 `analyze`**！必须按第 1 集 → 第 2 集 → 第 3 集串行执行，让工作台后端自动继承前序集的跨集导演记忆、首尾帧衔接判定与角色多造型服装变化记录。
> **核心顺序铁律（英语翻拍）：先用 `dub` 替换原片英文音轨合成英文有声底片（`source_dubbed.mp4`），再基于「英文音轨 + 原片画面」跑 `analyze` 拆镜！**
> - 项目级 `glossary_text` 术语表会自动双通道传入 DramaDub（`metadata.glossary` + `prompt`），请务必在 Step 0 建项目（或 `pds remake update --glossary`）先配好人名与专有名词术语表再跑 `dub`；
> - 若漏跑 `dub`，`analyze` 在英语项目且音频服务可用时也会自动先执行 `dub`；若遇版权受限错误立刻停下交由用户决定。

```bash
# Step 1. 上传本集原片视频（直接传用户给的本地 mp4 路径）
pds remake upload-episode \
  --project <projectId> \
  --file "/abs/path/to/ep01.mp4" \
  --episode-no 1 \
  --title "第 1 集" \
  --json

# Step 2.（英语项目必跑 · 先合成替换原片音轨）调用 DramaDub（自动携带项目术语表）将中文人声替换为克隆锁死音色的英语人声 + 保留原片 BGM/音效，
# 并立即合成整集英文有声底片（source_dubbed.mp4）与精准对齐英文字幕
pds remake dub \
  --project <projectId> \
  --episode <epId> \
  --json

# Step 3. 基于「英文音轨 + 原片画面」执行全模态拉片拆镜（Pass 1 & Pass 2 均同步听取英文音轨并逐字保留台词不改词；自动切出每段 480p 英文有声参考切片 segXX_dubbed.mp4、检测服装变化、更新跨集导演记忆并编译有声对嘴提示词）
pds remake analyze \
  --project <projectId> \
  --episode <epId> \
  [--director-model "seed-2-2-turbo-261215"] \
  --json

# Step 4a. 交给工作台后端执行一键自动选角（有合适风格现成角色自动复用不撞脸；无合适角色自动参考图生图生成三视图入库；同人脸自动补齐各场剧情换装写入全剧资产）
pds remake auto-cast \
  --project <projectId> \
  --episode <epId> \
  --json

# Step 4b. 交给工作台后端一键补齐本集缺失场景母版与道具卡，并重编译全集 1:1 槽位提示词
pds remake prepare-assets \
  --project <projectId> \
  --episode <epId> \
  --json
```

### 停步汇报（卡点 ①）
完成本集 `Step 1 → Step 4` 后，**直接汇总 CLI 返回的 JSON 统计**（是否已合成英文有声底片 `source_dubbed.mp4`、切分段数、复用/新建造型数、自动选角匹配/新生成三视图数、场景/道具补齐数），告诉用户在工作台页面 **`/remake/<projectId>`** 试听英文有声底片并查看资产与分段提示词，等待用户确认后再决定是否进入 Step 5 渲染。

---

### Step 5 · 受控渲染 → 缺失/审片重抽人工确认 → 确认后合成导出最终成片

> **三道强约束**：
> 1. **渲染前必经授权**：未经用户明确授权要渲染的精确集数或段号，**绝对禁止调用 `generate` 或 `reroll`**；
> 2. **渲染后不读质检、不私自重抽，只看 `render_summary` 引导用户决策**：
>    - 若 `render_summary.missing_segment_indices` / `failed_segments` 非空：**列出缺失或失败段号及报错原因，向用户确认**是否补渲染缺失片段（用户同意后按 `--segment-indices 3,7` 或 `--segments <id1,id2>` 精准补抽，严禁整集重跑）；
>    - 若 `render_summary.all_segments_ready === true`：**汇报全部 `N/N` 个片段已渲染完成，引导用户打开工作台 `/remake/<projectId>` 亲自审片并按需重抽不满意片段（或点名段号让 Agent 重抽），同时明确请用户确认「是否现在为您合成导出最终成片（以及是否需要硬压字幕）」**；
> 3. **用户确认后再合成成片**：严禁在 `all_segments_ready` 后静默直接跑 `export`；**一旦用户确认可以合成**，必须立即执行 `pds remake export` 把最终成片 MP4、SRT 与资产包 ZIP 合成并交付给用户！

```bash
# 5.1 受控并发提交视频生成（默认 happywan + edit + 480p + 译制英文有声底片参考 segXX_dubbed.mp4 + 4 路并发 < 5；已有排队/渲染中分段自动跳过不重复提交，无后台自动重抽；返回不含质检字段，附带 render_summary）
pds remake generate \
  --project <projectId> \
  --episode <epId> \
  [--segment-indices 3,7 | --segments <segId1,segId2>] \
  [--concurrency 4] \
  --wait \
  --json

# 5.2 立即停止某集全部排队/渲染中的抽卡任务（尚未提交上游的排队任务会直接移出队列不再扣费）
pds remake stop-renders \
  --project <projectId> \
  --episode <epId> \
  --json

# 5.3 仅当用户本轮明确点名重抽某一段时调用单段重抽（严禁自行决定重抽或顺带扩大到其他分段）
pds remake reroll \
  --project <projectId> \
  --segment <segId> \
  --episode <epId> \
  [--prompt-append "<用户指定的修改意见>"] \
  --wait \
  --json

# 5.4 【卡点：全部片段渲染完成且用户明确确认可以合成后执行！】合成导出最终成片 MP4 + SRT + 资产包 ZIP
pds remake export \
  --project <projectId> \
  --episode <epId> \
  [--burn-subtitles] \
  --out "./remake_out/ep01_remake.mp4" \
  --srt-out "./remake_out/ep01_remake.srt" \
  --bundle-out "./remake_out/ep01_bundle.zip" \
  --json
```

---

## 二、附录：仅在用户明确指定时才按需执行的辅助命令（勿自行主动发起）

### A. 用户主动提供了本地演员/场景/道具图目录要入库，或管理火山方舟（字节）私域素材库（`pds cast-assets`）

```bash
pds cast-assets list [--role "女主"] [--series "欧美"] [--q "Ava"] --json
pds cast-assets import-dir --dir "/abs/path/to/assets_dir" [--metadata "/abs/path/meta.json"] [--force] --json
pds cast-assets create --file "/abs/path/to/actor.png" --name "角色名" --role "女主" --gender "女" --series "剧名" --appearance "..." --outfit "..." --json

# 火山方舟私域素材库（仅 Active 可供 Seedance 以 asset:// 引用；详读 ./volcengine-ark-assets.md）
pds cast-assets ark-config --json
pds cast-assets ark-list --json
pds cast-assets ark-sync [--group <groupId>] --json
pds cast-assets ark-upload <castAssetId> [--group <groupId>] [--replace] [--wait] --json
pds cast-assets ark-status <arkAssetId> --json
pds cast-assets ark-bind <arkAssetId> (--cast-asset <castAssetId> | --unbind) --json
pds cast-assets ark-delete <arkAssetId> --json
```

> **字节素材库自动化权限与 Seedance 风控边界**：
> - **自动化上传免确认、删除必确认**：当自动化任务使用 Seedance 模型且出场人物尚未入字节库时，允许外部 Agent **自主调用 `ark-upload <castAssetId> --wait` 上传并同步至 `Active`（无需提前找用户确认）**；但**删除字节云端素材（`ark-delete` 或会删除已有 `Active/Processing` 资产的 `--replace`）必须先经用户明确确认**（遇额度满时先列出云端列表由用户决定删哪几个）。
> - **真人实拍视频限制**：若复刻的是**真人实拍原片视频**，Seedance 2.x 会拦截含真人脸的输入视频（`InputVideoSensitiveContentDetected.PrivacyInformation`），请保持默认 `happywan` / `happywan-prime` 或切为无原片视频的 `reference` 模式；3D/漫剧原片使用 Seedance 时，先将出场角色/造型上传字节并等变为 `Active`（后端按路径与 SHA-256 跨目录自动替换为 `asset://`）。

### B. 用户明确点名修改项目设置、手动替换某个资产或微调某一段

```bash
# 查看可用拉片导演模型与视频编辑模型
pds remake models --json

# 修改项目模型 / 生成模式 / 编辑参考音轨模式(dubbed|silent|source) / 分辨率 / 音轨策略 / 并发上限（1..4）
pds remake update --project <projectId> [--video-model happywan] [--reference-mode edit|reference] [--edit-audio dubbed|silent|source] [--resolution 480p|720p|1080p] [--audio-strategy native_all|hybrid_native_spoken|external_dub_all] [--concurrency 1..4] --json

# 单角色强制重新生成三视图并入库
pds remake auto-cast --project <projectId> --character <charId> --force-generate --json

# 手动替换指定角色 / 造型 / 场景 / 道具资产
pds remake bind-character --project <projectId> --character <charId> --asset <castAssetId> --json
pds remake bind-look --project <projectId> --character <charId> --look-id "<lookId>" [--asset <aid> | --file <imgPath>] --json
pds remake bind-scene --project <projectId> --scene <sceneId> [--asset <aid> | --file <imgPath> | --generate] --json
pds remake bind-prop --project <projectId> --prop <propId> [--asset <aid> | --file <imgPath> | --generate] --json

# 用户明确要求挂载原片去人声 BGM 轨 / 外部字幕 / 外部译制轨（默认 native_all 暂不用外部译制轨）
pds remake upload-audio --project <projectId> --episode <epId> [--bgm "/abs/path/bgm.mp3"] [--srt "/abs/path/ep01.srt"] [--dub "/abs/path/dub.mp3"] --json

# 用户明确要求微调某一段或导出提示词 Markdown 文件
pds remake update-segment --project <projectId> --segment <segId> [--audio-mode native_spoken|external_dub_os] [--reference-mode edit|reference] [--primary-scene <sceneId>] [--prompt-override "..."] --json
pds remake recompile --project <projectId> --episode <epId> --json
pds remake prompts --project <projectId> --episode <epId> --out "./ep01_prompts.md" --json
pds remake memory --project <projectId> --out "./remake_director_memory.json" --json

# Take 采纳 / 音轨切换（注：渲染质检结果不对外部 Agent 展示，请引导用户在工作台审片并自主决定重抽）
pds remake adopt-take --take <takeId> --json
pds remake audio-choice --take <takeId> --choice native --json
```
