# 成片剪辑：竖屏短剧快节奏 NLE 精剪实战手册（`./pds edit`）

> 目标：在视频生成层（HappyWan `12–16s` 多切镜、切点留 `0.2s` 防串音余量）的基础上，通过工作台 FFmpeg 多轨精剪引擎（`./pds edit analyze` → `./pds edit apply --file fast_edit_patch.json` → `./pds edit render --wait`）压榨出商业爆款竖屏短剧的凌厉呼吸感。

---

## 一、短剧快节奏成片精剪七步法

### 1. 探针信号驱动的「极窄气口」快剪
先运行 `./pds edit analyze --episode <epId> --json`，读取每镜的 `vocal_bursts`（真实发声窗）、`freeze_windows`（静帧窗）、`internal_scene_cuts`（多切镜内部切点）与 `orphan_tail_cut_sec`（尾段伪切点）：
- **黄金前 2 秒抓留存**：第 1 镜 `in_sec = max(0, first_vocal_start - 0.12)`，彻底砍净开场缓慢起势静帧；若原第 1 镜铺垫偏慢，用 `clip_sequence` 从后段高能冲突镜截取 `1.8–2.5s` 置顶做 **Cold Open 倒叙开场**。
- **快节奏对峙气口公式（消灭 0.8s 慢句距）**：
  - 冲突交锋 / 连珠炮对白镜：保持 `speed: 1.0`，入点紧贴首字开口前 **`0.08–0.18s`**，出点紧贴尾字落音后 **`0.12–0.22s`**；再配合下一镜 `audio_lead_in_sec: 0.22–0.35`（J-Cut），句间体感停顿趋近 `0s`。
  - 情绪深沉转折 / 灵魂反问句：有意保留 `0.45–0.80s` 呼吸停顿，形成**松紧反差**（绝不无脑一刀切平）。
  - 纯动作过场 / 走位空镜：收紧时长并施加 `speed: 1.08 ~ 1.20` 挤干水分。

### 2. HappyWan 长镜多切素材「拆镜挖水 + 插切反应」（`clip_sequence`）
HappyWan 单条生成素材通常长达 `12–22s` 并包含 `3–5` 个内部切镜（`internal_scene_cuts` 已标出每个切点秒数）：
- **精准挖掉长镜内部空走步 / 废段**：通过 `clip_sequence` 将同一个 `shot_number`（或 `storyboard_id`）拆写成 2–3 条连续片段，跳过中间拖沓的 `1.5s+` 空走步、默立发呆或局部崩帧（如保留 `[0.15s–4.10s]` + 跳过 `4.10–5.55s` + 接 `[5.55s–9.80s]`）。
- **插切无声反应镜（Reaction Intercut）**：在长台词中间，用 `clip_sequence` 插入另一镜对手的 `1.2–1.8s` 无声反应特写（同时对前段设 `audio_tail_out_sec` 保持原声不断！）。

### 3. 成片后期二次运镜：`keyframes` 零重抽补做「同轴跳切」与「重音急推 + 定格」
即使原视频运镜略平或景别偏远，也能在成片渲染阶段用 `keyframes`（`offset: 0~1, scale: 1.0~2.4, x/y: -50~50`）零成本砸出短剧冲击力：
- **后期零成本「同轴跳切（Axial Punch-in）」**：
  用 `clip_sequence` 在台词重音字处把同一镜一分为二：前半段保持 `scale: 1.0`，后半段锁定恒定放大特写：
  ```json
  "keyframes": [
    {"offset": 0.0, "scale": 1.28, "x": 0, "y": -4},
    {"offset": 1.0, "scale": 1.28, "x": 0, "y": -4}
  ]
  ```
- **后期「重音急推 + 硬定格（Post-Gen Snap-Push + Hold）」**：
  对关键反转/质问镜施加四点关键帧（前段稳住 → `0.7–1.0s` 内急推 → 后段定格）：
  ```json
  "keyframes": [
    {"offset": 0.00, "scale": 1.00, "x": 0, "y": 0},
    {"offset": 0.45, "scale": 1.00, "x": 0, "y": 0},
    {"offset": 0.62, "scale": 1.26, "x": 0, "y": -4},
    {"offset": 1.00, "scale": 1.26, "x": 0, "y": -4}
  ]
  ```

### 4. 声画分离（J-Cut / L-Cut）消除 AI 拼接感
- **J-Cut（`audio_lead_in_sec: 0.22 ~ 0.38`）**：未见其人先闻其声，让下一镜台词提前半拍切入当前镜画面，彻底消除“A 说完停一拍 → 切 B 再开口”的僵硬感。
- **L-Cut（`audio_tail_out_sec: 0.40 ~ 1.50`）**：当某镜后半段出现内部伪切镜/崩脸但人声清晰时，提前 `out_sec` 切走坏画面，用 `audio_tail_out_sec` 把完整人声顺滑铺到下一镜对手反应脸上。

### 5. 短剧声音工程（反转前 `0.4s` BGM 骤停抽空 + 卡点 SFX + 闪避）
- **声音层级**：人声对白 > 卡点 SFX > 环境音 > 情绪 BGM；全程开启 `enable_ducking: true`（侧链闪避）与 `loudnorm: true`（`-16 LUFS` 响度统一）。
- **反转前「BGM 骤停抽空（Silence Drop）」**：全集铺设 `2–3` 段情绪 BGM；在核心打脸、身份揭晓或狠话反转前 **`0.35–0.55s`** 让前一段 BGM 短淡出结束（`fade_out_sec: 0.2`），制造半秒空气凝固，重音落地瞬间砸入下一段高燃 BGM（`fade_in_sec: 0.15`）。
- **精准卡点 SFX（严格减法配额，每 60 秒 ≤ 1–2 处）**：仅在真正的核心反转/BGM 抽空落点（或明确物理重击瞬间）投放 1 记 `sfx_segments`；**严禁在每个常规镜间切点堆叠 Whoosh 呼啸或 Boom 重音**，常规切镜依靠原片物理拟音（Foley）与 J-Cut 台词抢拍驱动节奏。

### 6. 硬切为主、微特效点睛、轴线翻转与高对比字幕
- **转场**：同场次对峙 95% 坚持 `transition_in: "cut"` 零转场硬切；跨场景用 `fade_black` / `dissolve`，强冲击觉醒用 `flash_white` / `zoom_in`。
- **微特效拆段作用域红线（严禁整条长镜挂 `shake`）**：
  - 豪门/文戏/对话长镜默认 `"video_effect": "none"`；
  - `video_effect: "shake"` **严禁挂载在 `> 1.0s` 的未拆段长片段上**！如某镜开头确有 `0.5s` 拍桌/巴掌撞击需要瞬间震动，必须通过 `clip_sequence` 将该镜拆为两条连续片段：前 `0.35s–0.65s` 撞击窗口设 `"video_effect": "shake"`，后续文戏片段**显式写 `"video_effect": "none"`**（防止沿用旧时间线残留特效）。
- **零成本纠偏**：AI 左右站位反轴直接设 `mirror: true` 水平翻转救回；光线频闪开 `deflicker: true`。
- **字幕**：始终 `burn_subtitles: true`，竖屏短剧优先 `subtitle_preset: "drama_karaoke"` 或 `"comic_cinema"`。

### 7. 压轴结尾钩子保护与 `freeze_tail_sec` 定格延展
- 全集最后 `1–2` 镜压轴结尾钩子**严禁加速（锁死 `speed: 1.0`）且严禁按 `0.2s` 掐尾**；完整保留反转动作、揭示道具与 `1.2–2.5s` 悬念眼神余韵。
- 若生成素材尾帧收得过急、钩子余韵不足，直接加 **`freeze_tail_sec: 1.0 ~ 1.8`** 克隆末帧硬定格拉满留存。

---

## 二、一键执行完整 EDL 补丁模板（`./pds edit apply --file`）

```json
{
  "subtitle_preset": "drama_karaoke",
  "burn_subtitles": true,
  "enable_ducking": true,
  "loudnorm": true,
  "clip_sequence": [
    {
      "shot_number": 1,
      "in_sec": 0.15,
      "out_sec": 4.10,
      "speed": 1.0,
      "transition_in": "cut",
      "qa_note": "黄金前2秒直给冲突，跳过后续空走步"
    },
    {
      "shot_number": 1,
      "in_sec": 5.45,
      "out_sec": 9.80,
      "speed": 1.0,
      "transition_in": "cut",
      "keyframes": [
        {"offset": 0.0, "scale": 1.28, "x": 0, "y": -4},
        {"offset": 1.0, "scale": 1.28, "x": 0, "y": -4}
      ],
      "qa_note": "同一长镜挖水后段 + 后期同轴跳切特写"
    },
    {
      "shot_number": 2,
      "in_sec": 0.12,
      "out_sec": 0.58,
      "speed": 1.0,
      "audio_lead_in_sec": 0.28,
      "transition_in": "cut",
      "video_effect": "shake",
      "effect_intensity": 0.6,
      "qa_note": "J-Cut抢拍 + 0.46s拍桌撞击微震窗口（严格 ≤1.0s）"
    },
    {
      "shot_number": 2,
      "in_sec": 0.58,
      "out_sec": 8.60,
      "speed": 1.0,
      "transition_in": "cut",
      "video_effect": "none",
      "keyframes": [
        {"offset": 0.00, "scale": 1.00, "x": 0, "y": 0},
        {"offset": 0.50, "scale": 1.00, "x": 0, "y": 0},
        {"offset": 0.65, "scale": 1.26, "x": 0, "y": -4},
        {"offset": 1.00, "scale": 1.26, "x": 0, "y": -4}
      ],
      "qa_note": "紧接显式恢复 video_effect: none + 后期重音急推定格"
    },
    {
      "shot_number": 6,
      "in_sec": 0.15,
      "out_sec": 13.80,
      "speed": 1.0,
      "freeze_tail_sec": 1.4,
      "transition_in": "cut",
      "qa_note": "压轴结尾钩子锁原速 + 末帧定格1.4s拉满悬念"
    }
  ],
  "bgm_segments": [
    {"bgm_id": 12, "start_sec": 0.0, "end_sec": 11.8, "volume": 0.28, "fade_in_sec": 0.4, "fade_out_sec": 0.25},
    {"bgm_id": 27, "start_sec": 12.25, "end_sec": 31.5, "volume": 0.34, "fade_in_sec": 0.15, "fade_out_sec": 1.5}
  ],
  "sfx_segments": [
    {"sfx_id": 5, "start_sec": 12.20, "volume": 0.55}
  ]
}
```

```bash
./pds edit analyze --episode <epId> --json
./pds edit apply --episode <epId> --file /abs/path/to/fast_edit_patch.json --json
./pds edit render --episode <epId> --wait --json
```
