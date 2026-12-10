---
name: video-prompt
description: High-density video prompt specification — Visual DNA anchor, dynamic sub-shot timecodes aligned to multi-panel storyboard sheets (NO rigid 3-second chunks), 180° axis lock, and AIGC anti-artifact guardrails
---

# Video Prompt (Storyboard Segment → `video_prompt`)

Generate a high-information-density `video_prompt` from a storyboard segment's `description`, `atmosphere`, `duration`, `image_prompt`, and `has_storyboard_image`. **One segment = one dynamically timed video clip (typically 4–15s, up to 18s on long-duration models)** with hard cuts allowed internally, while **never crossing scenes** or inserting flashbacks.

## Format (NO Rigid 3-Second Chunks)

- **Line 1 (Visual DNA & Reference Anchor)**:
  - Include `@Storyboard` whenever `has_storyboard_image: true` to anchor multi-panel framing, cuts, and blocking;
  - Cite exact bound `@SceneName`, `@CharacterName`, and `@PropName`;
  - Lock concrete Visual DNA parameters (key light direction & contrast ratio, color palette & temperature, lens focal feel & depth of field, atmospheric medium) — **never rely on hollow buzzwords like "cinematic" or "emotional" alone**.
- **Subsequent Lines (Dynamic Sub-Shot Timecodes)**:
  - Assign continuous, non-overlapping timecode spans aligned to each `【镜头N】` sub-shot's actual action and dialogue weight (e.g. `[0s-2.0s]`, `[2.0s-5.6s]`, `[5.6s-9.0s]`), summing strictly to `duration`.

```
Following the multi-panel framing and cuts in @Storyboard; Scene: @Coffee Shop; Characters: @Xiaoming, @Xiaohong; Prop: @Contract; low amber dusk side-backlighting with high contrast, 35mm shallow depth of field, drifting dust motes.
[0s-2.4s] @Coffee Shop corner booth, medium close-up slow push-in; @Xiaoming sits screen-left facing right, eyes lowered, thumb rubbing a cracked phone screen, foreground coffee cup softly blurred; muffled street traffic ambience.
[2.4s-5.6s] Hard cut to static medium shot of the doorway; brass bell chimes as @Xiaohong enters from screen-right, trench coat swaying, then stops cleanly beside the table.
[5.6s-9.0s] Hard cut to OTS two-shot (preserving 180° axis: @Xiaoming screen-left, @Xiaohong screen-right); @Xiaohong slides @Contract to the center of the table and withdraws her hand (hand now empty); @Xiaoming looks up; #Xiaoming softly says: "You finally made it."
```

## 4-Layer Visual Density & AIGC Anti-Artifact Guardrails

1. **Shot size & single clear camera trajectory**: one motivated camera move per sub-shot with clear start and stop; begin cut lines with "Hard cut to / Cut back to".
2. **Spatial Depth, Live-Occupancy Override & Single-Axis Cut Discipline**:
   - **Decouple Empty-Scene Reference from Live Crowd State**: `@SceneName` anchors architecture and lighting only; whenever the scene has an audience, crowd, or live set dressing, explicitly state it so the model never reverts to the empty-scene reference image;
   - **No 180° Reverse Background Hard Cuts Inside One Video**: Within a single video clip, use only same-direction focal progression or same-axis micro-moves; lock character posture (`seated`/`standing`), left/right coordinates, and the exact background landmark behind the subject so opposite-side landmarks (like a stage screen) never flip behind a forward-facing seated character.
3. **Restrained micro-acting & physical continuity**: translate all emotion into visible muscle/body cues; specify resting end-states for single actions to prevent jitter; after a prop is handed off, leave its original position empty; strictly no speech bubbles, fake subtitles, UI overlays, or watermarks.
4. **Dialogue & `#CharacterName` voice rule**:
   - Preserve verbatim dialogue/narration from `description` — never invent new lines;
   - Use `#CharacterName` **ONLY** inline at the speaking cue for bound characters with `has_voice: true`; forbid any other `#` symbol anywhere in `video_prompt`;
   - On silent spans, specify concrete ambient/foley audio to prevent hallucinated speech.

## Exact `@` Reference Rules

- `@Storyboard`, `@SceneName`, `@CharacterName`, and `@PropName` must match the lists verbatim (automatically resolved during generation, e.g. `@Xiaoming` → `@Image1Xiaoming`); anchor every timecoded line with at least one `@` reference.

## Saving

Call `update_storyboard` passing ONLY `storyboard_id` and `video_prompt`; do not modify other fields or re-breakdown the episode.
