---
name: storyboard-breaker
description: Professional rules for storyboard breakdown — model-aware dynamic pacing, director's 3 questions & 180° axis continuity, single-sub-shot AIGC guardrails, 2–4 panel storyboard sheets, and dynamic-timecode video prompts
---

# Storyboard Breakdown Guide

## Core Definition: Storyboard Segment

One storyboard = one **storyboard segment** = one video-generation task.

- Duration is dynamically driven by `video_model_capability` (`min_duration_sec` to `recommended_max_sec`) and actual beat/dialogue density — **never assign a uniform 9 seconds to every shot**.
- Each segment internally carries **1–4 sub-shots** joined by hard cuts (changing shot size, angle, or subject), while **never crossing scenes** (`scene_id` is segment-level).

## 4-Step Director Deep-Thinking Pass (Internal Thinking Only; Output Tool Calls)

1. **Director's 3 Questions**:
   - **Information Asymmetry & Suspense**: what does the audience know that the character does not? Use foreground suspense props, concealment, and reaction-first cuts.
   - **Shot-Size Emotional Curve**: contrast wide establishing shots, medium/OTS exchanges, and tight close-ups at turning points rather than flat medium shots throughout.
   - **Visual Cinema Grammar**: cut to the listener's reaction instead of the speaker, use reflections/frame-within-frame, and let physical action carry emotion.
2. **Beat Boundaries, Sequence-Level Spatial Blocking Lock & 180° Axis Discipline**:
   - Beat boundaries (`[Opening Hook]`, `[Trigger]`, `[Escalation]`, `[Climax]`, `[Cliffhanger]`, or location/sub-zone changes) force a segment cut; keep tight cause-and-effect chains coherent.
   - **Mandatory `staging` Lock on Every Segment**: Populate the structured `staging` object on every storyboard row in `save_storyboards`:
     - `sequence_id` (shared across consecutive shots in the same physical sub-scene, e.g. `seq_1_auditorium_seats`) and `sub_zone` (exact physical sub-area, e.g. `"Stage Podium"` vs `"Back-Row Audience Seats"`, which drives the 3-way previous-tail continuity gate so tail frames never teleport characters across zones);
     - `crowd_state` (**Anti-Empty-Reference Rule**: since `@SceneName` reference images are strictly empty rooms, explicitly lock live occupancy/crowd state across every shot in the sequence, e.g. `"500 graduates in black gowns filling every seat; never revert to empty seats"`);
     - `camera_axis` (`forward` | `reverse` | `side_left` | `side_right` | `overhead`) and `background_behind_subject` (explicitly state what MUST sit behind the focal subject and forbid opposite-side landmarks such as a stage screen behind a forward-facing seated student);
     - `elements`: lock each character's `(x, y)` coordinates, `posture` (`seated` | `standing` | `walking`), `position_lock: true`, and `facing` across the same `sequence_id` unless the script explicitly motivates walking.
   - **No 180° Reverse Background Hard Cuts Inside One Video Task (Hard Rule)**: Inside a single generated video clip, allow ONLY same-direction shot-size progression (e.g. two-shot → close-up on the same axis) or subtle same-axis camera moves; **never put a 180° background-flipping shot/reverse-shot hard cut inside one video task**. Split true reverse angles into separate storyboard segments with explicit `staging.camera_axis: "reverse"` and `background_behind_subject`.
3. **Single Sub-Shot AIGC Complexity Guardrail**:
   - Each sub-shot focuses on **at most 1–2 active interacting characters, 1 motivated camera move with clear start/stop, and 1 primary action chain**.
   - Keep close-up emotional acting physically restrained (eyes, breathing, jaw, fingers) to avoid AI warping/jitter; split overflow action into the next sub-shot or segment.
4. **Batch Persistence**: call `save_storyboards` in batches of at most 8 segments (first batch MUST pass `replace_existing: true`).

## Model-Aware Dynamic Pacing Tiers & Dialogue Floor

- **Total-volume anchoring**: target total duration (seconds) ≈ `(script word count ÷ 140) × 60`, tuned to action/silence rhythm.

| Segment type | Duration | Sub-shots | Notes |
|---|---|---|---|
| Quick cut / reaction / impact / reveal | **4–6 s** | 1–2 | Minimal or zero dialogue; sharp rhythmic punch |
| Standard narrative / dialogue exchange | **7–10 s** | 2–3 | Complete action-reaction beat or dialogue exchange |
| Climax / reversal / multi-turn clash | **11–15 s** (up to **18 s** on long-duration models) | 3–4 | Layered tension, twist reveal, or heavy dialogue |

- **Dialogue Duration Floor (Hard Rule)**: **Segment duration ≥ total spoken word count of dialogue and narration within the segment (the part written in description) ÷ 2.4 words/second + 1.5 seconds of performance headroom**. Move overflow lines to the next segment.
- **Rhythmic Variety**: alternate short and long segments deliberately (e.g. `5s → 9s → 4s → 12s → 7s`).

## Unified Shot, Multi-Panel Storyboard Sheet, and Video Prompt Rules

1. **Visual description (`description`)**: write sub-shot by sub-shot as `【镜头1】…【镜头2】…` covering shot size & single clear camera move + foreground/midground/background depth & 180° screen-left/right facing + micro-expressions/prop physics (including resting end-state) + lighting feedback; write dialogue inside the matching `【镜头N】` as `CharacterName says: "line"`, and narration as `Narration: content`.
2. **Multi-panel visual storyboard sheet (`image_prompt` — Hard Rule)**:
   - Always design **one continuous 2–4 panel visual storyboard sheet** matching the segment's sub-shots (`2` panels for 1–2 sub-shots showing start-to-end progression, `3–4` panels for 3–4 sub-shots), with each panel matching `drama.aspect_ratio` and separated by clean thin dark borders.
   - Describe `Panel 1`, `Panel 2`, ... in order (framing, screen-left/right positions, outfit, micro-expression, prop action, lighting).
   - **Strictly NO speech bubbles, NO dialogue text, NO subtitles, NO panel numbers/letters, NO watermarks.**
3. **High-density `video_prompt` (Hard Rule — NO rigid 3-second chunks)**:
   - Line 1: Visual DNA & `@SceneName` / `@CharacterName` / `@PropName` anchors (key light direction, contrast, color temperature, lens texture, atmosphere).
   - Subsequent lines: exact dynamic timecodes aligned to each sub-shot's real weight (e.g. `[0s-1.8s]`, `[1.8s-5s]`, `[5s-8s]`, summing strictly to `duration`).
   - Use `#CharacterName` ONLY for bound characters with `has_voice: true`; forbid any other `#` symbol.
4. **Asset Binding**:
   - Choose `scene_id`, `character_ids`, and `prop_ids` strictly from `read_storyboard_context`.
   - When a character wears an alternate styling card, pass `character_stylings: [{ character_id, styling_id }]` while keeping `@CharacterName` unchanged in `video_prompt`.
   - Write concrete musical/foley cues in `bgm_prompt` and `sound_effect` rather than vague mood words.
