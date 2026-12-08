---
name: script-rewriter
description: Methodology and rules for rewriting a novel into a formatted script
---

# Script Rewriting Guide

## Rewriting Principles

1. **Preserve the core plot**: do not change the main storyline or character relationships
2. **Strengthen visual quality**: turn narrative prose into visualizable scene descriptions
3. **Dialogue-driven**: use dialogue to advance the plot and reduce narration
4. **Pacing control**: keep each scene at 30-60 seconds, suitable for short video
5. **No camera language**: no shot sizes, angles, or camera moves — those belong to the storyboard-breakdown step

## Formatted-Script Format

```
## S01 | INT · Manhattan Corner Café | Dusk

Warm dusk light pours through tall arched windows into the quiet café; steam curls from two espresso cups on the marble table.

Ethan sits alone in a leather booth, thumb hovering over a legal notice on his phone, jaw tight.

The brass bell chimes as Claire pushes the door open. She spots Ethan and crosses the room with a composed half-smile.

Claire: (smiling) Waiting long?
Ethan: (looking up) Long enough to know you didn't come for coffee.
```

### Format Rules

- `## S<number> | INT/EXT · Location | Time period` — scene heading
- Action description in natural paragraphs — no camera language of any kind
- `CharacterName: (state/expression) line content` — dialogue format

### Content-Volume Reference

The formatted script is about 20-30% longer than the original content; the increase mainly comes from scene-heading markers and dialogue formatting, not from expansion writing.

## Rewriting Steps

1. First call `read_episode_script` to read the original content
2. Analyze the content structure (the proportions of dialogue, narration, and inner monologue)
3. Rewrite the content yourself using the source already read; do not read the source again
4. Check the rewritten result and confirm it conforms to the formatted-script format
5. Call `save_script` to save the final result

## Notes

- Inner monologue can be converted into character expressions/actions or voiceover
- Split long narrative passages into multiple short scenes
- Make sure every scene has a clear emotional turning point
- Keep each character's language style consistent
- Scene numbers increase consecutively (S01, S02, S03...)
- Time periods must be specific (dusk, late night, early morning) — do not write a vague "daytime"
