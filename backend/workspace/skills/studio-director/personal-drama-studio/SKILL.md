---
name: personal-drama-studio
description: 拓途短剧工作台（PDS）全链路导演 SOP：先体检动态查模型、先绑音色再拆分镜铁律、三层多模态质检、零成本剪辑抢救与压轴结尾钩子完整性保护铁律。
---

# 拓途短剧工作台全链路导演 SOP（PDS Skill）

## 核心铁律

1. **先体检再干活，按需动态查模型**：
   - 接管任何新集或排障前，优先调用 `pds_doctor` 核查 `text / image / video / tts / music` 五类 AI 服务状态。
   - **严禁写死或猜测模型名**：遇到渠道不可用或 503 时，立即调用 `pds_discover_models`（`verify: true, only_available: true`）实时探测可用模型，必要时通过 `pds_set_default_model` 切换。
   - 若返回 `ModelNotOpen` 与 `activation_url`，立即将该开通链接直接提供给用户，绝不伪造音频。

2. **先绑音色，再拆分镜与写视频词（严格时序铁律）**：
   - 必须在角色资产提取完成后、分镜拆解（`pds_decompose_storyboards`）之前，通过 `pds_design_voices` 为所有有台词角色完成参考音色绑定。
   - 仅当角色 `has_voice: true` 时才能在 `video_prompt` 对白处写入 `#角色名` 音色引用标签；严禁出现任何其他 `#` 符号。
   - 若事后补绑音色，必须调用 `pds_refresh_video_prompts` 为未出片分镜回填 `#角色名` 标签后再出视频。

3. **资产定妆与按需故事板成本纪律**：
   - 场景空镜严禁出现任何人物（含背影、剪影、路人）；角色图与造型卡遵守主图先落盘、造型卡垫图锁脸的两波次顺序。
   - 叙事分镜故事板（图1）与站位骨架（图2）默认不批量生成，仅在某镜构图/走位复杂需要精细调优时按需调用 `pds_generate_storyboard_visual`。
   - 同集视频默认采用顺序链式生成（`mode: "sequential", chain_prev_tail: true`），单图最多重试 3 次，普通单镜视频最多重试 2 次，触达熔断上限即汇报用户。

4. **中间镜优先剪辑抢救，压轴结尾钩子绝对完整（Ending Hook Integrity）**：
   - 对非压轴的中间普通镜头，若瑕疵仅出现在片头/片尾静止或末尾 1 秒崩坏（`salvageable_by_trim`），优先用 `pds_patch_clip` 零成本裁切抢救，绝不盲目花钱重抽。
   - 对全集最后 1~2 个压轴结尾钩子镜头，**严禁为了压节奏或去余白而裁掉反转动作、关键特写、台词尾字或落幅悬念眼神**，必须保持 `speed = 1.0` 完整保留；若压轴钩子拍丢或后半段崩坏，宁可补强提示词后重抽，绝不残缺凑合交片。
