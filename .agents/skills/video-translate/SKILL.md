---
name: video-translate
description: >-
  接管「拓途短剧工作台」(Tuotu Drama Studio) 的独立视频翻译与多语种字幕 CLI 工作流（`./pds translate`）。
  当用户要求将已有短剧/电商/口播视频翻译配音为其他语种（英/西/日/韩/印尼/泰/越/葡/法/德/阿/俄/中等 13 语种）、
  短剧出海多语种克隆译制（保留原片 BGM 与环境音效、免传字幕）、按需检测并擦除原片硬字幕、生成单语/双语烧录成片 MP4 或导出外挂 SRT/ASS 字幕时触发。
  必须优先使用本地 `./pds translate ... --json` CLI，开干前先探测 SeedAudio 1.5 线路，并主动向用户确认剧集是否有硬字幕、是否需要擦除、选路线 A 还是路线 B，以及提醒用户先对比 3 秒擦除预览效果再决定。
metadata:
  skill_version: "1.6.0"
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
3. **原片硬字幕擦除是「可选工作流」，必须先问用户并提醒对比预览效果再决定**：
   - **默认不擦除（`--erase off`）**：绝不在未向用户确认的情况下擅自开启字幕擦除。
   - **开干前必须主动询问并提醒用户**：
     1. 询问用户**当前剧集原片是否自带硬字幕、是否需要擦除**（若用户不确定，可先执行 `./pds translate detect-subtitles --project <id> --json` 通过 260–3400Hz 人声波段抽说话帧 + 视觉模型帮用户检测并反馈结果）；若无硬字幕或用户不需要擦除，保持 `--erase off` 原画无损。
     2. 若用户需要擦除，提供**两个擦除方案**供用户选择：
        - **路线 A · 笔画无痕（`smart_stroke` / `route_a`）**：免安装、速度快，适合纯色或简单背景；
        - **路线 B · AI 高清（`sttn_ai` / `route_b`）**：免装 Python 独立绿色引擎包（`PP-OCRv4_det` + 1080p 光流对齐 + `STTN` 静态 ONNX，国内高速源一键下载），适合条纹衣物、复杂纹理与动态运镜背景。选用前先查 `./pds translate eraser-status --json`，若未就绪须经用户确认后执行 `./pds translate install-eraser --wait --json`。
     3. **必须提醒用户先对比 3 秒擦除效果再决定**：在整集烧录导出前，主动调用 `./pds translate preview-erase --project <id> --mode smart_stroke --json`（以及已安装时的 `--mode sttn_ai`）生成 3 秒擦除前后对比视频与高清定格帧（或提醒用户在工作台点击「一键擦除预览」切换路线 A / 路线 B 对比），**让用户亲自对比擦除效果确认满意后再决定最终方案**！
4. **默认字幕样式标准配置**：
   - 未经用户另行指定时，一律采用以下默认配置：
     - 字幕内容模式：`target_only`（**仅译文**）
     - 字幕视觉预设：`comic_cinema`（**短剧漫影厚描边**）
     - 字号倍率：`0.85`（**`0.85x`**）
     - 底部安全边距：`15.5`（**`15.5%`**）
5. **独立翻译项目，零切镜零换脸**：
   - 所有命令自动操作 `project_type: "video_translate"` 独立项目，不触发 HappyWan 切镜、人物检测或演员换脸。

---

## 开干前必做：零计费线路探测与交互确认

在提交任何翻译配音（产生模型计费）前，**先静默执行零计费探测**：

```bash
./pds translate models --json
./pds translate eraser-status --json
```

读取返回字段：
- `data.seed_audio_configs`：可用 SeedAudio 1.5 线路清单，每项含 `id`、`name`、`channel_type`（`direct` 官方直连 / `relay` 中转站）、`channel_label`、`is_active`、`supports_video_dubbing`。
- `data.direct_available` / `data.relay_available`：是否已配置官方直连或中转站线路。
- `data.media_relay_ready`：公网媒体中转 URL（Cloudflare R2 / 公开域名）是否已就绪（本地视频直传给 SeedAudio 1.5 需要可公网访问的视频 URL）。
- `data.supported_languages`：支持全部 **13 个目标语种**：
  `en`（英语）、`es`（西班牙语）、`ja`（日语）、`ko`（韩语）、`id`（印尼语）、`th`（泰语）、`vi`（越南语）、`pt`（葡萄牙语）、`fr`（法语）、`de`（德语）、`ar`（阿拉伯语）、`ru`（俄语）、`zh`（中文）。
- `eraser-status` 中的 `data.route_b.installed`：路线 B 免 Python 独立绿色引擎是否已下载就绪。

**若未检测到任何可用的 SeedAudio 1.5 线路**：直接提示用户在工作台 `设置 → 音频模型` 配置火山方舟 `doubao-seed-audio-1-5-261128`（官方直连）或支持该模型的中转站网关，**绝不伪造或降级为普通 TTS**。

**向用户确认尚未指定的参数**（用户已在首句明确的参数不重复追问）：
1. **目标语种（`--lang`）**：支持单语种（如 `en`）或多语种批量（如 `en,es,ja`）。
2. **SeedAudio 1.5 模型线路（`--channel` / `--audio-config`）**：若同时检测到官方直连与中转站，让用户确认选用 `direct`（官方直连，推荐长视频）还是 `relay`（中转站）。
3. **【必问】原片硬字幕擦除（可选工作流，默认不擦除）**：
   - 询问用户：**本剧集原片是否带有硬字幕？是否需要擦除？**
   - 若需要擦除，让用户选择方案并提醒先看 3 秒对比预览再定稿：
     - `off`：不擦除（默认，原画无损）
     - `smart_stroke`（**路线 A · 笔画无痕**，免安装）
     - `sttn_ai`（**路线 B · AI 高清**，免装 Python 独立绿色包，国内高速源按需一键下载）
   - 提醒用户：**建议先执行一次 3 秒擦除预览（`preview-erase` 或工作台「一键擦除预览」），对比路线 A / 路线 B 的实际画面效果后再决定最终整集导出方案。**
4. **字幕烧录样式（默认已预设，按需调整）**：
   - 默认：`仅译文 (target_only)` + `短剧漫影厚描边 (comic_cinema)` + `字号倍率 0.85x` + `底部安全边距 15.5%`。
   - 如需调整可选：`bilingual`（双语对照）/ `off`（不烧录字幕）；预设可选 `drama_karaoke` / `clean_minimal`。
5. **可选专有名词术语表（`--glossary`）**：如人名、品牌名、技能名固定译法 `[{"src":"林风","dst":"Lin Feng"}]`。

---

## 方式一：分步精控与擦除效果对比（原片有硬字幕时强烈推荐）

先导入原片 → 抽帧定位并生成 3 秒擦除预览让用户对比路线 A / 路线 B → 确认方案后再翻配并导出整集：

```bash
# 1. 创建独立视频翻译项目
./pds translate create --title "霸总短剧出海" --channel direct --json

# 2. 导入本集原片（本地连接自动走零内存开销 file_path 直拷）
./pds translate upload --project <id> --file "/abs/path/to/ep1.mp4" --json

# 3.（可选）若原片有硬字幕：先按人声波段抽帧定位字幕框
./pds translate detect-subtitles --project <id> --json

# 4.（可选）生成 3 秒擦除前后对比预览，供用户对比路线 A 与路线 B 效果再决定
./pds translate preview-erase --project <id> --mode smart_stroke --out "./out/preview_route_a.mp4" --json
# 若路线 B 已就绪（或经用户确认执行 ./pds translate install-eraser --wait --json 后）：
./pds translate preview-erase --project <id> --mode sttn_ai --out "./out/preview_route_b.mp4" --json

# 5. 根据用户对比后的决定设置最终擦除方案（不擦除传 --mode off）
./pds translate set-erase --project <id> --mode sttn_ai --only-during-cues true --json

# 6. 发起 SeedAudio 1.5 原片直传自动翻译配音（--wait 会每 3s 轮询直到完成）
./pds translate dub --project <id> --lang en --channel direct --enhancement medium --wait --json

# 7.（可选）如用户需改动默认字幕样式（默认已是 target_only + comic_cinema + 0.85x + 15.5%）
./pds translate set-subtitles --project <id> --lang en --mode target_only --preset comic_cinema --scale 0.85 --margin-v 15.5 --json

# 8. 烧录导出译制成片 MP4 + 外挂 SRT / ASS 字幕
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
```

---

## 方式二：一步全自动成片（用户已明确是否擦除与方案时）

```bash
# 默认不擦除原字幕（--erase off），按默认字幕样式（仅译文 · 短剧漫影厚描边 · 0.85x · 15.5%）直出
./pds translate run \
  --file "/abs/path/to/episode1.mp4" \
  --lang en \
  --channel direct \
  --erase off \
  --out-dir "./translated_out" \
  --json

# 用户已确认擦除并选定路线 B（sttn_ai）+ 批量译制英/西/日三语种 + 术语表
./pds translate run \
  --file "/abs/path/to/episode1.mp4" \
  --lang en,es,ja \
  --channel direct \
  --erase sttn_ai \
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
  --erase off \
  --out-dir "./translated_out/ep2" \
  --json
```

---

## 常见排障

- **中转站 504 Gateway Time-out**：若原片较长且中转站网关有 60s 反代超时，直接改用 `--channel direct`（官方直连火山方舟，无网关超时限制）重试即可，无需切分视频。
- **提示 `media_relay_ready: false`**：SeedAudio 1.5 需要可公网访问的视频 URL，请在工作台 `设置 → 存储与公网中转` 配置 Cloudflare R2 或自定义公网域名，或通过 `--source-url <publicVideoUrl>` 直接传入已托管的视频链接。
- **视觉模型未配置导致 `detect-subtitles` 报错**：翻译配音主流程不依赖视觉模型；此时可保持 `--erase off` 跳过擦除，或手工通过 `set-erase --mode smart_stroke --x 6 --y 76 --w 88 --h 10` 指定字幕框。
