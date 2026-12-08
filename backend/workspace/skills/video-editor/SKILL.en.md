---
name: video-editor
description: Overseas short-drama smart post-production editing methodology (head/tail trimming, pacing speed, word-aligned subtitles, mood BGM & vocal ducking)
---

# Smart Video Editing Guide

1. **Never raw-concat**: AI-generated 12-15s clips often have 0.3-0.6s frozen lead-ins and 1-3s dead tails after dialogue finishes. Trim `in_sec` and `out_sec` cleanly.
2. **Protect dialogue**: Keep dialogue shots at `speed = 1.0`, leaving `0.2-0.45s` breath before the first word and `0.45-0.6s` reaction tail after the last word.
3. **Tighten non-dialogue pacing**: Compress pure establishing/action shots to `6-8.5s` with `1.15x-1.25x` speed where appropriate; keep the final cliffhanger shot at `1.0x`.
4. **Emotional BGM arc + vocal ducking**: Place 2-3 coherent mood tracks across scene shifts with `1.2-1.6s` crossfades and `enable_ducking: true` so English/foreign dialogue stays crisp.
5. **Always render**: Call `render_episode_timeline` after saving the timeline so a playable master MP4 is produced.
