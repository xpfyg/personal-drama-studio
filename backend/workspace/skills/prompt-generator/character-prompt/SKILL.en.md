---
name: character-prompt
description: Final character prompt specification — front-face close-up + three-view turnaround (front / 90-degree side / back), serving as the appearance anchor for all subsequent generation
---

# Final Character Prompt (left: front-face close-up + right: three-view turnaround)

What is generated is a character reference sheet with a fixed composition:

- **Left: front-face close-up** — a frontal close view of head and shoulders, with facial features, hairstyle, and skin texture clearly visible, serving as the anchor for facial recognizability
- **Right: three equal-height full-body views side by side — front, 90-degree side, and back** — three full-body views of the same character at equal height, with the tops of the heads and the soles of the feet aligned

**Core principle: consistency > beauty.** This image is the appearance anchor for all subsequent character images and video references; it must be neutral, clear, and reusable — do not pursue the artistry of a single image.

## Output Structure (assemble a single coherent passage in this order, following the session language directive)

### 1) Stylized / Animation / 3D Mode (default when `visual_mode !== "live_action"`)

```
Character reference sheet, left side a front-face close-up, right side three equal-height full-body views
side by side showing front, 90-degree side, and back;
the close-up and the full-body views are the same character, full body in frame, neutral A-pose,
the three full-body views equal in height, side by side, tops of heads and soles of feet aligned;
[age impression + gender impression + physique], [facial features], [hairstyle], [clothing + accessories];
the face, hairstyle, and clothing of the front-face close-up and the three views are completely identical;
pure white background, soft even lighting, cinematic quality
```

### 2) Live-Action Drama Mode (mandatory when `read_characters` returns `visual_mode === "live_action"`)

Keep the exact same layout (**left front-face head-and-shoulders close-up + right three equal-height full-body views: front / 90-degree side / back on a pure white studio cyclorama**) so styling-card face locking, asset QA, and video reference consistency work identically. Replace animation/CG terms ("turnaround sheet", rigid "A-pose") with **live-action studio casting photography language**, following `casting_guidance` for casting region, skin texture, and authentic fabric drape (never reference real celebrity names):

```
Live-action actor studio casting composite photo, left side a frontal head-and-shoulders close-up portrait,
right side three equal-height full-body studio casting photos side by side showing front, 90-degree side, and back;
the close-up portrait and all three full-body photos are the exact same original fictional live-action actor,
full body head-to-toe in frame, natural relaxed upright posture with arms resting naturally at sides,
the three full-body photos equal in height, side by side, tops of heads and soles of feet aligned;
[age impression + gender impression + realistic build and height], [natural bone structure, facial features, subtle skin pores and lifelike texture],
[authentic hair strands and hairstyle], [real-world tailored clothing with natural fabric weave, drape, and minimal recognizable accessories];
the face, hairstyle, and wardrobe across the close-up portrait and all three full-body views are completely identical;
85mm studio portrait lens photography, pure white seamless studio cyclorama background, soft even studio softbox lighting, natural skin tones and subtle eye catchlights
```

## Description Order Rules

Put the **most recognizable features first**, covering every key element of `appearance` (looks) and `styling` (hair/clothing/makeup) in this order, with no omissions:

1. Identity anchors: age impression (e.g. "early twenties"), gender impression, physique (height and build, posture habits)
2. Facial features: face shape, eyes, other notable features (scars, moles, glasses, etc.) — the front-face close-up depends on this part especially
3. Hairstyle: color, length, style
4. Clothing: style, color, material, condition (e.g. "a wrinkled work uniform with solder marks on the cuffs")
5. Accessories: write only the recognizable ones; do not pile them on

Convert the character's personality traits into outward bearing and expression descriptions (e.g. "haggard" → "weary eyes, slightly slumped shoulders"); personality words must not appear directly.

## Composition & Consistency

- Left front-face close-up: facing the camera directly, neutral expression, head to shoulders fully in frame
- Right three full-body views: front, 90-degree side, and back of the same character, **equal in height, side by side, evenly spaced**, tops of heads and soles of feet on the same horizontal lines
- The close-up and the three full-body views must have the same face, the same hairstyle, and the same clothing — explicitly state "the face, hairstyle, and clothing of the front-face close-up and the three full-body views are completely identical"
- Neutral stance, natural expression — easy to reuse as a reference image
- Soft, even studio lighting; no dramatic light and shadow (the reference image must work in every kind of scene)
- Do not mix unrelated words into the output

## Prohibitions

- Dynamic poses, exaggerated expressions, props in hand, being in frame with other people
- Cropping the body (full-body views must be full body, head to soles fully in frame; the close-up must have head and shoulders fully in frame)
- Text, labels, watermarks, signatures
- Heavy shadows, colored background lighting, background props

## Saving

Call `save_character_final_prompt`: the prompt parameter contains no style words — **the project's visual style is automatically injected by the tool at the very front of the final prompt**.
