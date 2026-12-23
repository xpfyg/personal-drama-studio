# 拓途短剧工作台 · 视频翻译与多语种字幕严格执行手册（`./pds translate` CLI）

本手册接管工作台内独立的 **「视频翻译与多语种字幕」**（`project_type = video_translate`）流水线。Agent 必须像高执行力流水线工站一样**直奔主题、按集串行闭环**，严禁打乱步骤顺序、严禁试图先全局理解整部剧、严禁瞎指挥。

---

## 零、Agent 效率与反“瞎指挥”最高纪律（违反任一条即判失职）

1. **严禁先全局理解再开始干活**：
   - 多集视频翻译时，**绝对禁止**先把所有剧集的音频全提取出来、**绝对禁止**先把第 1～N 集全部听完做所谓的“全剧人物总表 / 全局剧情大纲 / 全局排期方案”再开始译制第 1 集！
   - 必须 **第 1 集完整做完（1→2→3→4）→ 再做第 2 集（1→2→3→4）→ 再做第 3 集**，严格按顺序一集一集推进。
2. **严禁瞎指挥、废话盘问与每集停顿求表扬**：
   - **不准手搓野生脚本**：提取音频、多模态理解、写术语表、译制导出全部通过 `pds translate ... --json` 一键完成，**严禁** Agent 自己跑原生 `ffmpeg`/`ffprobe`/Python 脚本折腾临时音频文件或切片视频。
   - **不准连环盘问用户**：开干前仅执行 1 条零计费检查 `./pds translate models --json`。只要用户已给出视频文件与目标语种，**直接开干第 1 集**（未声明硬字幕擦除时一律默认 `--erase off` 原画无损；字幕样式默认 `target_only + comic_cinema + 0.85x + 15.5%`；模型线路默认优先已启用的 `SeedAudio 1.5`，若用户指定 `dramadub` 且目标语种为英语 `en` 则传 `--model dramadub`）。仅当目标语种未知或无可用渠道时才简短问 1 句。
   - **不准每集停下来让用户审批术语表**：除非用户明确要求“每集术语表先发我审核”，否则 Agent 总结完本集术语表后**直接录入工作台对应集数并立刻启动本集视频译制**，一气呵成！
3. **跨集 CLI 路径规范**：
   - 桌面版已安装全局 CLI：`pds translate <subcmd> --json`（macOS/Linux `~/.tuotu-drama/bin/pds`，Windows `& "$env:USERPROFILE\.tuotu-drama\bin\pds.ps1"` 或 `pds.cmd`）；
   - 源码根目录内：`./pds translate <subcmd> --json`（Windows `.\pds.cmd`）。

---

## 一、强制五步工作流（必须严格按 1 → 2 → 3 → 4 → 5 顺序执行）

> **准备动作（仅首集前做 1 次，耗时 < 2 秒）**：
> 1. `./pds translate models --json` 确认 `seed_audio_configs` 与 `audio_understanding.available: true` 就绪（若不可用，直接提示用户去工作台 `设置 → AI 服务` 开启渠道并停止，绝不伪造）。
> 2. 新建或选中翻译项目：`./pds translate create --title "<剧名>" --json` 拿到 `<projectId>` 与第 1 集 `<ep1Id>`。

随后对每一集（从第 1 集开始，**按顺序一集一集做**）严格执行以下固定闭环：

### 第 1 步：导入本集视频并提取当前翻译视频的音频文件

先把当前集原片挂入对应集数，再调用内置 `extract-audio` 提取标准化音频文件（16kHz 单声道 32kbps MP3，落盘缓存到工作台该集目录，供第 2 步零开销直接复用）：

```bash
# 1.1（第 2 集起先新建下一集拿到新的 <eid>；第 1 集创建项目时已自带，跳过 add-episode）
./pds translate add-episode --project <projectId> --title "第 2 集" --json

# 1.2 将当前集原片导入对应集数 <eid>
./pds translate upload --project <projectId> --episode <eid> --file "/abs/path/to/ep.mp4" --json

# 1.3【必做第 1 步】提取当前集视频的音频文件
./pds translate extract-audio --project <projectId> --episode <eid> --json
```

### 第 2 步：使用中转站多模态模型极速理解音频，仅提取剧情、人物与关键专名术语（每次必带前序剧集上下文）

调用工作台中转站多模态模型（默认 TokenSatu `seed-2-2-turbo-261215` **极速精简模式**，单集约 4~8 秒返回）听懂第 1 步提取的音频，直接提取本集**剧情摘要、出场人物与 ≤20 词关键专名术语表**（默认不输出冗余的整集逐句 `utterances`，因为第 4 步译制引擎自带毫秒级打轴与字幕生成；**严禁 Agent 自行去翻查目录里的旧 SRT/OCR/野生文件或写 Python 脚本做全量台词整理**）：

```bash
# 2.1【必做第 2 步】极速理解本集音频（工作台后端自动复用第 1 步音频，并自动携带第 1..k-1 集的剧情摘要、人物身份与累计已确立术语译名上下文！）
./pds translate understand-audio \
  --project <projectId> \
  --episode <eid> \
  --lang <targetLang> \
  --json

# 若用户对话中提供了额外前情设定，显式追加 --prev-context / --prev-glossary：
./pds translate understand-audio \
  --project <projectId> \
  --episode <eid> \
  --lang <targetLang> \
  --prev-context "前情提要：第1集林风(Ethan)隐藏首富身份送外卖，在宴会被未婚妻苏晚(Elena)退婚。" \
  --json
```

检查返回数据中的 4 个精简字段（**无需 `utterances`，不要因为没有 `utterances` 而重试或改写 prompt**）：
- `data.previous_context_episodes_count`：确认已带入前序剧集上下文集数（第 1 集为 `0`，第 `k` 集应 `≥ k-1`）；
- `data.episode_summary`：本集核心剧情与冲突进展（工作台已自动持久化，供下一集自动作为前情上下文传入）；
- `data.characters`：本集出场人物（含建议译名、性别、身份关系）；
- `data.recommended_glossary`：本集关键专名术语候选（`≤ 20` 词）。

### 第 3 步：核对当前集的专名术语表（宁精勿滥，`≤ 20` 词），录入到工作台对应集数

直接基于第 2 步返回的 `recommended_glossary` 与 `characters` 快速定稿并写入工作台对应集数 `<eid>`（**严禁把“老板 / 总裁 / 助理 / 实习生 / 游乐园”等普通日常名词凑数塞进术语表**；一集实际只有 3~8 个专名就只录 3~8 个！）：

- **精炼三条准则（单集上限 20 词，宁精勿滥）**：
  1. **跨集同名同译**：前序剧集已出现且在本集继续出场的人物、称谓、组织/地名，**必须 100% 沿用前序已定译名**（含纠正同音字误听）；
  2. **剔除未出场旧词**：前序剧集出现过、但**本集未出场**的角色与旧词条，**从本集术语表中剔除**，不占本集 20 词配额（工作台底层已记住全剧历史译名，后续集复出时仍会自动找回）；
  3. **只留真专名，绝不凑数**：仅保留人名、特定外号称谓、公司/门派/组织、虚构地名与核心剧情专名，总数**严格 `≤ 20` 个**，不塞普通日常词。

```bash
# 3.1【必做第 3 步】将总结好的本集术语表精确录入工作台对应集数（--episode <eid> 必填，严禁漏传写错集！）
./pds translate glossary \
  --project <projectId> \
  --episode <eid> \
  --set '[{"source":"林风","target":"Ethan"},{"source":"苏晚","target":"Elena"},{"source":"星辰集团","target":"Starlight Group"}]' \
  --json
```

### 第 4 步：调用工作台的视频译制功能（碰到版权问题立即告诉用户，让用户决定！）

术语表写入当前集 `<eid>` 后，立即调用工作台视频译制功能（支持 `doubao-seed-audio-1-5-261128` 13 语种与中转站 `dramadub` **仅英语 `en`** 两条模型线路，自动读取刚录入到 `<eid>` 的本集术语表）：

```bash
# 4.1【必做第 4 步】发起当前集视频译制并等待完成（注意：dramadub 仅支持英语 --lang en；非英语语种必须使用 SeedAudio 1.5）
./pds translate dub \
  --project <projectId> \
  --episode <eid> \
  --lang <targetLang> \
  [--model dramadub] \
  --wait \
  --json

# 4.2 若用户需要导出本地烧录字幕成片 MP4 或外挂 SRT/ASS 字幕文件（未指定擦除时保持默认 --erase off）：
./pds translate export \
  --project <projectId> \
  --episode <eid> \
  --lang <targetLang> \
  --out "./translated_out/ep<No>_<targetLang>.mp4" \
  --srt-out "./translated_out/ep<No>_<targetLang>.srt" \
  --wait \
  --json
```

> **🚨 版权问题硬性熔断铁律（碰到版权问题必须停下交由用户决定）**：
> - 当 `pds translate dub` 返回 **`error_code: "COPYRIGHT_RESTRICTED"`**（`requires_user_decision: true`），或错误信息中包含 **`copyright` / `版权` / `音乐版权` / `音源版权` / `侵权` / `著作权`** 时：
>   1. **严禁瞎指挥与擅自绕过**：**绝对禁止** Agent 自行反复重试、**禁止**私自切换直连/中转线路盲试、**禁止**擅自用 FFmpeg 剥离/静音原片 BGM、**禁止**把原片切碎规避！
>   2. **立即暂停并如实告知用户**：第一时间向用户明确汇报「第 X 集在视频译制时触发版权保护限制」并附上原始报错摘要，提供清晰选项**交由用户决定**：
>      - 选项 A：跳过本集，继续按顺序译制下一集；
>      - 选项 B：由用户提供替换/去除版权音乐后的原片文件，重新上传译制本集；
>      - 选项 C：暂停本次批量译制任务。

### 第 5 步：按顺序一集一集做，绝不跨集抢跑

- **第 `k` 集的 `1 → 2 → 3 → 4` 全部完成后**（或遇版权问题经用户明确指示跳过本集后），才回到 **第 1 步** 创建并处理 **第 `k+1` 集**。
- 如此循环直至用户指定的剧集全部按序完成，最后汇总一份简洁清晰的各集产出路径清单交付用户。

---

## 二、可选能力补充（仅当用户明确要求时才启用，默认不打断主流程）

1. **原片硬字幕无痕擦除（默认 `--erase off` 不擦除，仅用户要求去硬字幕时启用）**：
   - 若用户明确要求擦除原片硬字幕，先定位字幕框并生成 3 秒对比预览让用户确认路线 A（`smart_stroke` 笔画无痕，免安装）或路线 B（`sttn_ai` AI 高清 ONNX 绿色包，需 `eraser-status` 就绪）：
     ```bash
     ./pds translate detect-subtitles --project <projectId> --episode <eid> --json
     ./pds translate preview-erase --project <projectId> --episode <eid> --mode smart_stroke --out "./out/preview_a.mp4" --json
     ./pds translate set-erase --project <projectId> --episode <eid> --mode smart_stroke --only-during-cues true --json
     ```
2. **自定义烧录字幕样式（仅用户要求修改时调用）**：
   - 默认已是 `target_only`（仅译文）+ `comic_cinema`（短剧漫影厚描边）+ `0.85x` 字号 + `15.5%` 底边距。
   - 用户要求双语或改样式时：`./pds translate set-subtitles --project <projectId> --episode <eid> --lang <targetLang> --mode bilingual --preset comic_cinema --scale 0.85 --margin-v 15.5 --json`。
3. **支持的目标语种（13 语种）**：
   - `en`（英）、`es`（西）、`ja`（日）、`ko`（韩）、`id`（印尼）、`th`（泰）、`vi`（越）、`pt`（葡）、`fr`（法）、`de`（德）、`ar`（阿）、`ru`（俄）、`zh`（中）。

---

## 三、常见非版权排障（速查）

- **中转站 `504 Gateway Time-out`（非版权错误）**：长视频触发反代 60s 超时时，若 `translate models` 显示 `direct_available: true`，可改传 `--channel direct` 走火山方舟官方直连（无网关超时），严禁切碎视频。
- **提示 `media_relay_ready: false`**：本地原片直传 SeedAudio 1.5 需要公网可达媒体中转，提示用户在工作台 `设置 → 存储位置 / 公网中转` 配置 Cloudflare R2 或公开域名，或传入 `--source-url <公网视频URL>`。
