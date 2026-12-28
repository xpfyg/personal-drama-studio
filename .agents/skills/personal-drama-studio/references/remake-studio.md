# 拓途短剧工作台 · 复刻工作室与独立资产库严格执行手册（`pds remake` / `pds cast-assets`）

本手册接管工作台内独立的 **「复刻工作室（Remake Studio · 视频编辑本土化翻拍）」**（`/remake`）与 **「独立资产库（Cast Assets Library）」**（`/assets`）。
适用于将已有短剧原片按集拉片、建立跨集导演记忆（人物多造型 / 场景母版 / 核心道具演进 / 跨集衔接判定）、绑定外部欧美/海外演员定妆与纯净样音、编译高密度 1:1 参考槽位分镜视频编辑提示词，并在用户确认后按所选视频编辑模型精准渲染与混合音轨成片导出。

---

## 零、复刻工作室四大最高纪律（违反任一条即判失职）

1. **严禁未经用户明确指令自动触发视频生成或重抽（核心控本红线）**：
   - 默认工作闭环止步于：**拉片分析 → 资产绑定与核验 → 重编译 1:1 槽位分镜提示词 → 导出 `prompts.md` 交付用户审阅**。
   - **绝对禁止**在用户未明确指令「开始生成视频 / 渲染第 X 段 / 重抽第 X 段」之前擅自调用 `pds remake generate` 或 `pds remake reroll`！
2. **严格「选什么模型就用什么模型」，绝不自动降级，测试统一 `480p`**：
   - 复刻工作室严格禁用隐式模型降级（`allow_privacy_fallback = false`），支持 `seedance-2-6-flash-261215`、`seedance-2-6-261215`、`seedance-2-5-260628`、`seedance-2-0-fast-260128`、`seedance-2-0-mini-260615`、`seedance-2-0-pro-260128`、`happywan`、`happywan-prime`。
   - 新建项目或测试渲染统一使用 `--resolution 480p`（仅当用户明确要求高分辨率成片时才切 `720p` / `1080p`）。
3. **严格按集串行拉片，保护跨集导演记忆（Series Director Memory）**：
   - 必须 **第 1 集 `analyze` → 锁定演员/造型/场景/样音 → 第 2 集 `analyze` → 补齐新资产 → 第 3 集 `analyze` …** 顺序推进！
   - 严禁并发乱跑多集 `analyze`，否则后续集无法读取前序集的 `director_memory` 与首尾帧衔接状态（`series_opening` / `seamless_continuation` / `scene_jump` / `flashback_or_mixed`），导致跨集造型飘移或战损伤痕串入和平回忆场。
4. **CLI 优先，零野生脚本**：
   - 所有资产入库、剧集上传、全模态拉片、1:1 槽位提示词编译、导出与渲染全部通过 `pds cast-assets` 与 `pds remake` 直连工作台后端，用户可在工作台 `/remake/:id` 页面实时可视化对照每个 `@图片N / @视频1 / @音频N` 槽位并点击灯箱放大查看。
   - 桌面安装包用户使用全局 `pds`（macOS/Linux：`~/.tuotu-drama/bin/pds`；Windows：`pds.ps1` / `pds.cmd`）；源码根目录使用 `./pds`（Windows `.\pds.cmd`）。

---

## 一、可用全模态拉片导演模型与视频编辑模型探测

开干前先执行 2 条零计费探测命令：

```bash
# 1. 查看 4 款全模态拉片导演模型与全部视频编辑模型
pds remake models --json

# 2. 查看独立资产库中已有的演员多造型、场景、道具与样音
pds cast-assets list --json
```

工作台内置 **4 款全模态音画联合拉片导演模型**（支持同时听懂原片对白/情绪与看懂画面分镜，可在项目级或单集 `--director-model` 自由切换）：
- `seed-2-2-turbo-261215`（默认推荐 · 极速全模态）
- `coze-2-2-turbo`（Coze 2.2 全模态，强画面与微细节分析）
- `qwen3.8-omni-flash`（Qwen 3.8 Omni Flash）
- `qwen3.5-omni-plus`（Qwen 3.5 Omni Plus）

---

## 二、独立资产库管理（`pds cast-assets`，别名 `pds cast`）

当用户提供了本地演职员表 / 欧美参考图 / 场景图 / 道具图目录，或要求管理跨剧复用的独立资产库时：

```bash
# 批量导入整个本地目录（支持含子目录、角色/场景/道具图及可选 metadata.json）
pds cast-assets import-dir --dir "/abs/path/to/assets_dir" [--metadata "/abs/path/meta.json"] [--force] --json

# 筛选查询资产库
pds cast-assets list [--role "女主"] [--series "欧美"] [--q "Chloe"] --json

# 单张新增演员/场景/道具参考图（可同时上传 3-6s 棚录干声样音）
pds cast-assets create \
  --file "/abs/path/to/actor.png" \
  --name "克洛伊·泳装" \
  --en-name "Chloe" \
  --role "女主" \
  --gender "女" \
  --series "鲨口逃生" \
  --variant-group "chloe" \
  --variant-label "泳装战损" \
  --appearance "金棕长发、浅绿眼瞳、欧美年轻女性" \
  --outfit "深蓝运动泳衣与黑色潜水短裤" \
  --voice "/abs/path/to/chloe_voice.mp3" \
  --json

# 补录/更新资产元数据或单独绑定样音
pds cast-assets update <assetId> --appearance "..." --outfit "..." --json
pds cast-assets bind-voice <assetId> --file "/abs/path/to/voice.mp3" --json

# 将一组角色打包为选角阵容（Lineup）
pds cast-assets lineup-create --name "鲨口逃生欧美主演阵容" --description "主演与配角一套锁定" --asset-ids 26,27,13,14 --json
```

> **图文一致铁律**：资产库条目的 `appearance` 与 `outfit` 字段会被 `bind-look` 直接带入复刻提示词。务必确保文字描述与参考图真实画面（发型、衣着颜色与款式）100% 一致，切忌填写与图片不符的穿搭描述！

---

## 三、复刻工作室标准工作流（Step 1 → Step 5）

### Step 1：新建复刻剧目并导入第 1 集原片

```bash
# 1.1 创建复刻项目（测试一律 480p，默认 hybrid_native_spoken 说话段原生改声保对嘴 + 非说话/OS 切外配）
pds remake create \
  --title "《剧名》欧美视频编辑复刻" \
  --lang "English" \
  --locale "欧美写实电影质感短剧" \
  --director-model "seed-2-2-turbo-261215" \
  --video-model "seedance-2-6-flash-261215" \
  --resolution "480p" \
  --audio-strategy "hybrid_native_spoken" \
  [--glossary "姜晚=Chloe\n霍衍=Jon"] \
  --json

# 1.2 上传第 1 集原片（自动探针分辨率/帧率/画幅与首尾帧）
pds remake upload-episode \
  --project <projectId> \
  --file "/abs/path/to/ep01.mp4" \
  --episode-no 1 \
  --title "第 1 集" \
  --json
```

### Step 2：准备本集对白/音轨并执行第 1 集全模态拉片（建立导演记忆）

- **情况 A（已有外部译制音轨 / 干声 / BGM / SRT）**：先调用 `upload-audio` 挂载；
- **情况 B（需要工作台自动译制英文音轨）**：按需调用 `dub`；
- **情况 C（纯原片拉片优先，专注高质量分镜与英文提示词）**：直接调用 `analyze`，全模态模型会自动做 1.5–6.0s 细粒度单句对白听写与翻译，并在语音静音间隙避让切段。

```bash
# （可选）挂载已有外部译制音轨 / 干声 / BGM / SRT
pds remake upload-audio \
  --project <projectId> \
  --episode <ep1Id> \
  [--dub "/abs/path/dub.mp3"] \
  [--dry-vocal "/abs/path/dry.wav"] \
  [--bgm "/abs/path/bgm.mp3"] \
  [--srt "/abs/path/ep01.srt"] \
  --json

# （可选）调用工作台自动译制音轨
pds remake dub --project <projectId> --episode <ep1Id> --json

# 【核心】执行第 1 集全模态拉片（细粒度对白避让分段 + 跨集衔接判定 + 导演记忆建档 + 提示词编译）
pds remake analyze \
  --project <projectId> \
  --episode <ep1Id> \
  [--director-model "seed-2-2-turbo-261215"] \
  --json
```

### Step 3：锁定跨集资产圣经（演员 + 多造型 + 样音 + 场景母版 + 道具）并核验零缺漏

第 1 集拉片完成后，先读取详情查看识别出的 `characters`、`scenes`、`props` 与 `segments`：

```bash
pds remake get --project <projectId> --episode <ep1Id> --json
```

然后逐项核实并绑定，确保**零漏绑、零白棚误绑、零开口角色缺样音**：

```bash
# 3.1 为角色绑定资产库演员（自动继承演员基础图与默认样音）
pds remake bind-character \
  --project <projectId> \
  --character <charId> \
  --asset <castAssetId> \
  --json

# 3.2 若角色尚无 3-6s 纯净目标语种样音（且本剧有开口对白），务必单独绑定干声样音
pds remake bind-voice \
  --project <projectId> \
  --character <charId> \
  --file "/abs/path/to/clean_voice_3_5s.mp3" \
  --json

# 3.3 绑定或 AI 生成角色跨集锁定造型定妆照（char#look）
#   方式 A：直接绑定资产库图片（推荐，零生图成本、自动同步真实穿搭）
pds remake bind-look --project <projectId> --character <charId> --look-id "look_main" --asset <castAssetId> --episode-no 1 --json
#   方式 B：上传本地定妆图
pds remake bind-look --project <projectId> --character <charId> --look-id "look_main" --file "/abs/path/look.png" --label "主造型" --outfit-desc "..." --json
#   方式 C：AI 换装生成锁定造型定妆照（不传 --asset 与 --file 即自动生成）
pds remake bind-look --project <projectId> --character <charId> --look-id "look_mansion" --label "客厅毛毯造型" --outfit-desc "..." --episode-no 4 --json

# 3.4 为每个真实场景绑定独立的 9:16/16:9 无人场景母版（严禁把白棚产品图或人物图绑成场景母版！）
#   方式 A：绑定资产库场景图 / 方式 B：上传本地图 / 方式 C：AI 自动生成纯净无人欧美场景母版
pds remake bind-scene --project <projectId> --scene <sceneId> --asset <castAssetId> --json
pds remake bind-scene --project <projectId> --scene <sceneId> --file "/abs/path/scene_master.jpg" --json
pds remake bind-scene --project <projectId> --scene <sceneId> --generate --json

# 3.5（按需）为核心道具/载具/生物绑定参考图，或一键补齐本集所有缺失资产
pds remake bind-prop --project <projectId> --prop <propId> [--asset <aid> | --file <path> | --generate] --json
pds remake prepare-assets --project <projectId> --episode <ep1Id> --json

# 3.6 资产全部锁定后，重编译本集全部分段提示词与 1:1 参考槽位清单
pds remake recompile --project <projectId> --episode <ep1Id> --json
```

### Step 4：按集串行推进第 2..N 集 + 拉片质量自检与提示词交付

1. **逐集推进**：第 1 集资产锁定后，再依次对第 2 集、第 3 集……执行：
   `upload-episode` → `analyze`（自动携带前序集 `director_memory` 与尾帧上下文，复用已有角色/造型/场景，自动识别新出场角色与跨集衔接方式）→ 仅为本集**新增**的角色/造型/场景补绑资产与样音 → `recompile`。
2. **拉片质量与导演记忆终检（必做）**：
   - 查看跨集导演记忆，核对每集 `continuityLink.linkType`（`seamless_continuation` 紧接上一集尾帧动作/伤痕；`scene_jump` / 闪回段不串入海难战损）：
     ```bash
     pds remake memory --project <projectId> --out "./remake_director_memory.json" --json
     ```
   - 导出每集完整 1:1 槽位分镜提示词总表 Markdown 并逐段检查：
     ```bash
     pds remake prompts --project <projectId> --episode <epId> --out "./ep01_prompts.md" --json
     ```
   - **提示词验收五项核对清单**：
     1. 零悬空 `@图片N / @音频N` 引用，零重复图片占槽；
     2. 每个 `native_spoken` 对白段均有对应说话人的 `@音频N` 纯净样音锚点；
     3. 跨切镜反应镜头（`offscreen` / `partial_offscreen`）已明确声明倾听者闭嘴、不串嘴；
     4. 每张场景母版均与所在场景环境一致且零人物/零白棚误绑；
     5. 提示词正文中零原片东亚旧服装残留与跨集道具状态泄漏（如后续集才损坏的道具不能提前出现在前集）。
   - 若某一段需要人工微调主副场景、音频模式（`native_spoken` / `external_dub_os`）、参考模式（`edit` / `reference`）或覆写提示词：
     ```bash
     pds remake update-segment \
       --project <projectId> \
       --segment <segId> \
       [--audio-mode native_spoken|external_dub_os] \
       [--reference-mode edit|reference] \
       [--primary-scene <sceneId>] \
       [--secondary-scene <sceneId>] \
       [--prompt-override "..."] \
       --json
     ```
3. **停步交付审阅**：向用户汇报跨集导演记忆摘要、资产定妆/样音锁定状态与导出好的 `epXX_prompts.md` 路径，邀请用户在工作台 `/remake/<projectId>` 页面直观核对参考图槽位与提示词；**未经用户明确指令，严禁进入 Step 5**！

---

### Step 5：视频编辑渲染、双质检与整集混合音轨导出（⚠️ 仅在用户明确批准后执行）

```bash
# 5.1 提交整集或指定分段视频编辑渲染（默认 480p，严格使用所选模型绝不降级）
pds remake generate \
  --project <projectId> \
  --episode <epId> \
  [--segments 1,2,3] \
  [--video-model "seedance-2-6-flash-261215"] \
  --wait \
  --json

# 5.2 单段定向重抽（不重跑全集，可追加修正提示词或切换 edit / reference 模式）
pds remake reroll \
  --project <projectId> \
  --segment <segId> \
  --episode <epId> \
  [--mode edit|reference] \
  [--prompt-append "严格保持镜头内女主闭嘴倾听，背景为深蓝远海"] \
  --wait \
  --json

# 5.3 对指定渲染 Take 运行视觉 6 格 QA + 原生语音 WER 听审，确认后采纳并选择最终音轨
pds remake qa-take --take <takeId> --json
pds remake adopt-take --take <takeId> --json
pds remake audio-choice --take <takeId> --choice native --json

# 5.4 全部主分段采纳完成后，混合音轨合成整集成片 MP4 + 外挂 SRT + 全套可复现资产包 ZIP
pds remake export \
  --project <projectId> \
  --episode <epId> \
  [--burn-subtitles] \
  --out "./remake_out/ep01_remake.mp4" \
  --srt-out "./remake_out/ep01_remake.srt" \
  --bundle-out "./remake_out/ep01_bundle.zip" \
  --json
```
