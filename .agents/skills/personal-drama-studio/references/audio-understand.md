# 拓途短剧工作台 · 多模态音频提取、理解与翻译手册（`./pds audio` / `./pds translate extract-audio` & `understand-audio`）

本能力将 FFmpeg 标准化人声音轨提取与工作台中转站（TokenSatu）**`seed-2-2-turbo-261215`** 多模态音频理解模型封装为统一 CLI 与 HTTP 接口，默认采用**极速精简模式**（零思考链开销 + 免冗余整集逐句转写），单集 ~4 秒即可带前序剧集上下文提取剧情摘要、人物与单集 `≤ 20` 词关键专名术语表。

---

## 1. 零计费状态探测

```bash
./pds audio status --json
# 或在视频翻译探测时一并查看 data.audio_understanding：
./pds translate models --json
```

- `available: true`：已自动匹配 TokenSatu 中转站 `seed-2-2-turbo-261215`（或兼容 `input_audio` 渠道），可直接调用。
- `available: false`：提示用户在工作台 **`设置 → AI 服务`** 启用 TokenSatu 拓途办公渠道。

---

## 2. 配合视频翻译五步工作流（逐集串行：先提音频 → 再带前情理解）

在视频翻译流水线中，严格按集依次调用（详见 [`./video-translate.md`](./video-translate.md)）：

```bash
# 第 1 步：提取当前剧集视频的标准化音频文件（16kHz 单声道 32kbps MP3，自动落盘缓存到该集记录）
./pds translate extract-audio \
  --project <projectId> \
  --episode <eid> \
  --json

# 第 2 步：调用中转站多模态模型理解本集音频（自动复用第 1 步音频，并自动带入第 1..k-1 集剧情摘要、人物表与已定术语译名上下文）
./pds translate understand-audio \
  --project <projectId> \
  --episode <eid> \
  --lang en \
  --json
```

关键返回字段：
- `data.audio_path`：第 1 步提取并复用的本集音频相对路径。
- `data.previous_context_episodes_count`：本次自动注入的前序剧集剧情/人物上下文集数。
- `data.previous_glossary_count`：本次自动注入的前序累计已确立术语条数。
- `data.episode_summary`：1–3 句中文剧情与人物关系冲突概括（自动存入数据库 `audio_context_json` 供下一集续接）。
- `data.characters`：本集出场人物清单（`name`、`suggested_translation`、`gender`、`role_note`）。
- `data.recommended_glossary`：本集关键专名术语表（`≤ 20` 词，老角色自动沿用前序已定译名、未出场旧词自动剔除，不含普通日常词）。
- *(默认极速精简模式不输出整集逐句 `utterances`；仅在需要逐句台词文本时显式追加 `--with-utterances` 或使用 `pds audio transcribe`。)*

紧接着进入第 3 步总结并写入工作台对应集数：`./pds translate glossary --project <projectId> --episode <eid> --set '<JSON数组>' --json`。

---

## 3. 独立提取 / 理解 / 转写 / 问答任意本地音视频

不绑定视频翻译项目时，也可直接对任意本地视频或音频文件分步或直接调用：

```bash
# 独立提取视频中的标准化小体积 MP3 音频文件
./pds audio extract --file "/abs/path/to/clip.mp4" --out "./out/clip_16k.mp3" --json

# 听懂音频并提取剧情、人物与术语（可显式传 --prev-context 与 --prev-glossary 注入前序剧集上下文）
./pds audio understand \
  --file "/abs/path/to/ep2.mp4" \
  --audio-file "./out/ep2_16k.mp3" \
  --lang en \
  --prev-context "第1集剧情：林风(Ethan，男主，隐藏富豪)在宴会被未婚妻苏晚(Elena)当众退婚。" \
  --prev-glossary "林风=Ethan,苏晚=Elena" \
  --json

# 仅逐句转写原声对白与时间戳
./pds audio transcribe --file "/abs/path/to/voice.wav" --json

# 按自定义问题自由问答音频内容
./pds audio ask \
  --file "/abs/path/to/clip.mp4" \
  --prompt "判断这段音频有几个说话人、各自情绪语气以及是否有明显背景音乐？" \
  --json
```

---

## 4. 参数速查

| 参数 | 说明 | 默认值 |
| :--- | :--- | :--- |
| `--project <id>` / `--episode <eid>` | 绑定视频翻译项目与对应集数（自动读写该集音频、前序多集剧情上下文与累计术语） | 无 |
| `--file <path>` | 本地视频或音频路径（独立调用时必填） | 无 |
| `--audio-file <mp3Path>` | 显式传入第 1 步已提取好的 MP3 音频文件，跳过重复 FFmpeg 抽音 | 绑定剧集时自动复用 |
| `--lang <code>` | 目标翻译语种（13 语种） | `en` |
| `--prev-context <text>` / `--prev-context-file <path>` | 补充传入前序剧集剧情与人物关系上下文 | 绑定剧集时自动组装前序集上下文 |
| `--prev-glossary <json\|pairs>` | 补充传入前序已定术语译名表 | 绑定剧集时自动汇总前序集术语 |
| `--mode <m>` | `episode_translate` \| `transcribe` \| `ask` | `episode_translate` |
| `--prompt <text>` | `ask` 模式提问词，或补充听译要求 | 无 |
| `--start <sec>` / `--duration <sec>` | 截取起始秒数与时长（单次上限 `600` 秒） | 整集（≤600s） |
| `--with-utterances` | 是否额外输出整集逐句台词转写与参考译文（默认关闭以保持 ~4s 极速返回） | `false` |
| `--model <name>` / `--config <id>` | 覆盖默认模型或渠道 ID | `seed-2-2-turbo-261215` |
| `--apply-glossary` | （仅 `--project` 模式）顺带将 `recommended_glossary` 直接写入本集 | `false` |
| `--out <path>` | `extract` 时为导出 MP3 路径；`understand` 时为保存结果 JSON 路径 | 无 |
