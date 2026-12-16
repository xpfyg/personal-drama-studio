---
name: video-translate
description: >-
  接管「拓途短剧工作台」(Tuotu Drama Studio) 的独立视频翻译与多语种字幕 CLI 工作流（`./pds translate`）。
  当用户要求将已有短剧/电商/口播视频翻译配音为其他语种（英/西/日/韩/印尼/泰/越/葡/法/德/阿/俄/中等 13 语种）、
  短剧出海多语种克隆译制（保留原片 BGM 与环境音效、免传字幕）、智能检测并擦除原片硬字幕、生成单语/双语烧录成片 MP4 或导出外挂 SRT/ASS 字幕时触发。
  必须优先使用本地 `./pds translate ... --json` CLI，开干前先探测 SeedAudio 1.5 线路（官方直连 / 中转站）并与用户确认目标语种、线路与字幕样式。
metadata:
  skill_version: "1.5.0"
---

# 拓途短剧工作台 · 视频翻译与多语种字幕手册（`./pds translate` CLI）

本技能用于接管工作台内独立的 **「视频翻译与多语种字幕」**（`project_type = video_translate`）流水线，底层调用火山 **SeedAudio 1.5 (`doubao-seed-audio-1-5-261128`)** 原生 `dubbing_video` 视频翻配能力，直接输出多语种克隆配音成片 MP4 与高精度 SRT/ASS 字幕。

---

## 核心铁律

1. **CLI 优先，与桌面端 / Web UI 100% 同步**：
   - **已安装桌面版「拓途短剧工作台」**：
     - macOS / Linux：`~/.tuotu-drama/bin/pds translate <subcmd> --json`（或全局 `pds`）
     - Windows PowerShell：`& "$env:USERPROFILE\.tuotu-drama\bin\pds.ps1" translate <subcmd> --json`
     - Windows CMD：`"%USERPROFILE%\.tuotu-drama\bin\pds.cmd" translate <subcmd> --json`
   - **源码根目录内**：macOS/Linux 用 `./pds translate ... --json`，Windows 用 `.\pds.cmd translate ... --json`。
   - `pds` 自动读取 `~/.tuotu-drama/runtime.json` 发现当前桌面端随机端口与数据目录，无需手填端口。
2. **完整原片直传不切断、免传字幕**：
   - SeedAudio 1.5 原生支持整片直传翻配（自动分离人声、克隆原说话人音色、完整保留原片 BGM 与环境音效，并同步返回原语/译语双轨时间戳字幕），**严禁把原片切碎再拼接，也无需提前提取或上传字幕**。
   - 同时支持 **`[官方直连]`（`--channel direct`，火山方舟直连）** 与 **`[中转站]`（`--channel relay`，OpenAI 兼容音频网关）** 两种完整直传线路。
3. **原片硬字幕绝不无脑遮罩（260–3400Hz 人声波段抽帧 + 视觉模型前置预检）**：
   - 遇到可能自带中/英硬字幕的原片时，必须通过 `pds translate detect-subtitles`（或在 `run` 中保持默认 `--erase auto`）先提取 **260Hz–3400Hz 人声频段波形峰值**定位真实说话帧，再交由视觉模型判断是否存在硬字幕：
     - **无硬字幕**：保持 `mode = off`，100% 保留原片原始画质，绝不加任何遮罩；
     - **有硬字幕**：自动锁定字幕区百分比边界框并**默认开启路线 A（`smart_stroke` · 免 Python 开箱即用笔画级时空无痕擦除）**；若用户希望升级为 **路线 B（`sttn_ai` · 本地 `PP-OCRv4_det 4.5MB + STTN 63.2MB` 时空 Transformer 高清小模型）**，必须先检查 `./pds translate eraser-status --json`，未安装时提示用户确认并执行 `./pds translate install-eraser --wait --json` 安装下载。同样默认开启 `only_during_cues = true`（仅在有对白时间段擦除，无对白镜头 100% 无损），并将新 ASS 字幕 `margin_v_pct` 精准对齐到擦除带上方。
4. **独立翻译项目，零切镜零换脸**：
   - 所有命令自动操作 `project_type: "video_translate"` 独立项目，不触发 HappyWan 切镜、人物检测或演员换脸。

---

## 开干前必做：零计费线路探测与交互确认

在提交任何翻译配音（产生模型计费）前，**先静默执行零计费探测**：

```bash
./pds translate models --json
```

读取返回字段：
- `data.seed_audio_configs`：可用 SeedAudio 1.5 线路清单，每项含 `id`、`name`、`channel_type`（`direct` 官方直连 / `relay` 中转站）、`channel_label`、`is_active`、`supports_video_dubbing`。
- `data.direct_available` / `data.relay_available`：是否已配置官方直连或中转站线路。
- `data.media_relay_ready`：公网媒体中转 URL（Cloudflare R2 / 公开域名）是否已就绪（本地视频直传给 SeedAudio 1.5 需要可公网访问的视频 URL）。
- `data.supported_languages`：支持全部 **13 个目标语种**：
  `en`（英语）、`es`（西班牙语）、`ja`（日语）、`ko`（韩语）、`id`（印尼语）、`th`（泰语）、`vi`（越南语）、`pt`（葡萄牙语）、`fr`（法语）、`de`（德语）、`ar`（阿拉伯语）、`ru`（俄语）、`zh`（中文）。

**若未检测到任何可用的 SeedAudio 1.5 线路**：直接提示用户在工作台 `设置 → 音频模型` 配置火山方舟 `doubao-seed-audio-1-5-261128`（官方直连）或支持该模型的中转站网关，**绝不伪造或降级为普通 TTS**。

**向用户确认尚未指定的参数**（用户已在首句明确的参数不重复追问）：
1. **目标语种（`--lang`）**：支持单语种（如 `en`）或多语种批量（如 `en,es,ja`）。
2. **SeedAudio 1.5 模型线路（`--channel` / `--audio-config`）**：若同时检测到官方直连与中转站，让用户确认选用 `direct`（官方直连，推荐长视频）还是 `relay`（中转站）。
3. **字幕烧录模式与视觉预设（`--subtitle-mode` / `--preset`）**：
   - 模式：`target_only`（仅译文字幕，默认推荐）/ `bilingual`（译文+原文双语对照）/ `off`（仅换配音不烧录硬字幕，仍可导出外挂 `.srt`）。
   - 预设：`comic_cinema`（短剧漫影厚描边，默认推荐）/ `drama_karaoke`（醒目金黄黑框）/ `clean_minimal`（清新极简白字）。
4. **原片硬字幕擦除策略（`--erase`）**：
   - `auto`（默认推荐：人声波段抽帧 + 视觉模型检测，有硬字幕默认启用**路线 A `smart_stroke` 笔画级时空无痕擦除**，无硬字幕保持 `off`）
   - `sttn_ai` / `route_b`（**路线 B · AI 高清小模型**：`PP-OCRv4_det 4.5MB + STTN 63.2MB`，若未安装需提示用户确认并先跑 `./pds translate install-eraser --wait --json`）
   - `frosted_bar`（毛玻璃底条遮盖） / `delogo`（极速整框） / `off`（完全关闭，不擦除原画面）
5. **可选专有名词术语表（`--glossary`）**：如人名、品牌名、技能名固定译法 `[{"src":"林风","dst":"Lin Feng"}]`。

---

## 方式一：一步全自动成片（推荐，适合 90% 场景）

单条命令自动完成：创建独立翻译项目 → 本地直传导入原片 → 260–3400Hz 人声波段 + 视觉模型检测原片硬字幕 → SeedAudio 1.5 完整直传多语种克隆配音 → 字幕样式配置 → 烧录导出 MP4 + `.srt` + 原文 `.srt` + `.ass` 到指定目录：

```bash
# 单语种出海译制（英语 + 自动检测并擦除原硬字幕 + 导出到 ./translated_out）
./pds translate run \
  --file "/abs/path/to/episode1.mp4" \
  --lang en \
  --channel direct \
  --erase auto \
  --subtitle-mode target_only \
  --preset comic_cinema \
  --out-dir "./translated_out" \
  --json

# 一次批量译制英/西/日三语种 + 挂载全剧专有名词术语表 + 双语对照字幕
./pds translate run \
  --file "/abs/path/to/episode1.mp4" \
  --lang en,es,ja \
  --channel relay \
  --erase auto \
  --subtitle-mode bilingual \
  --glossary '[{"src":"拓途","dst":"Tuotu"},{"src":"林风","dst":"Lin Feng"}]' \
  --out-dir "./translated_out" \
  --json
```

多集连续剧翻译时，第二集起复用同一 `--project <id>` 并加 `--new-episode`，自动共享项目术语表与线路设置：

```bash
./pds translate run \
  --project <projectId> \
  --new-episode \
  --episode-title "第 2 集" \
  --file "/abs/path/to/episode2.mp4" \
  --lang en,es \
  --out-dir "./translated_out/ep2" \
  --json
```

---

## 方式二：分步精细控制（适合人工校对字幕 / 精调擦除框）

```bash
# 1. 创建独立视频翻译项目
./pds translate create --title "霸总短剧出海" --channel direct --json

# 2. 导入本集原片（本地连接自动走零内存开销 file_path 直拷，远程自动走 multipart 流式上传）
./pds translate upload --project <id> --file "/abs/path/to/ep1.mp4" --json

# 3. 260-3400Hz 人声波段抽说话帧 + 视觉模型检测原片硬字幕
./pds translate detect-subtitles --project <id> --json

# 4. 按需微调原片硬字幕擦除方式或坐标框（百分比 0-100）
./pds translate set-erase --project <id> --mode frosted_bar --only-during-cues true --x 4 --y 78 --w 92 --h 14 --json

# 5. 发起 SeedAudio 1.5 原片直传自动翻译配音（--wait 会每 3s 轮询直到完成，防长视频超时断连）
./pds translate dub --project <id> --lang en --channel direct --enhancement medium --wait --json

# 6. 调整字幕样式、底部安全距或导入人工校对后的字幕 JSON（cues）
./pds translate set-subtitles --project <id> --lang en --mode bilingual --preset drama_karaoke --scale 1.05 --margin-v 12 --json

# 7. 烧录导出译制成片 MP4 + 外挂 SRT / ASS 字幕
./pds translate export \
  --project <id> \
  --lang en \
  --out "./out/ep1_en.mp4" \
  --srt-out "./out/ep1_en.srt" \
  --source-srt-out "./out/ep1_source.srt" \
  --ass-out "./out/ep1_en.ass" \
  --track target \
  --wait \
  --json

# 8. 查看项目/剧集/所有译制轨状态与本地文件绝对路径
./pds translate get --project <id> --json
```

---

## 常见排障

- **中转站 504 Gateway Time-out**：若原片较长且中转站网关有 60s 反代超时，直接改用 `--channel direct`（官方直连火山方舟，无网关超时限制）重试即可，无需切分视频。
- **提示 `media_relay_ready: false`**：SeedAudio 1.5 需要可公网访问的视频 URL，请在工作台 `设置 → 存储与公网中转` 配置 Cloudflare R2 或自定义公网域名，或通过 `--source-url <publicVideoUrl>` 直接传入已托管的视频链接。
- **视觉模型未配置导致 `detect-subtitles` 报错**：翻译配音主流程不依赖视觉模型；此时可使用 `--erase off` 跳过原字幕擦除，或手工指定 `--erase delogo --x 4 --y 80 --w 92 --h 12`。
