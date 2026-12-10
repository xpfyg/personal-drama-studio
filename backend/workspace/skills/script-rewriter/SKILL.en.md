---
name: script-rewriter
description: Methodology and rules for rewriting a novel into a high-hook, subtext-rich formatted micro-drama script
---

# Micro-Drama Script Rewriting Guide

## 1. Internal Deep-Thinking Pre-Check (Before Writing)

1. **Three Story Thresholds**: causal consistency (no deus ex machina or OOC behavior), instant followability (audience always knows who, what they want, and what just happened), and paid-off setups.
2. **Micro-Drama Hook Cadence**:
   - **5–15s Opening Hook**: open directly on conflict, information asymmetry, identity contrast, or a ticking deadline — no slow exposition.
   - **Episode-End Cliffhanger**: cut on a half-revealed truth, imminent threat, or sharp reversal.
3. **First-30s OC Charm Switches (activate at least 1–2)**:
   - **[Kindness]** (Save the Cat contrast), **[Competence]** (effortless dominance), **[Underdog Grit]** (fragile yet unyielding), **[Extreme Unfairness]** (empathy trigger), or **[Relatable Grounding]** (human quirk).
4. **Value Polarity Shift**: every scene must shift a state (`+` to `-` or `-` to `+`, e.g. trust → suspicion, control → crisis). Merge or cut any scene with no conflict or turn.

## 2. Three Screenwriting Axes

1. **Scene Economy (Enter Late, Leave Early)**:
   - Enter directly at the conflict threshold (cut arrivals, greetings, small talk); exit the instant the turn or reveal lands (cut goodbyes).
   - Keep each scene to 30–60 seconds; optionally place beat tags (`[Opening Hook]`, `[Escalation]`, `[Twist Climax]`, `[Cliffhanger]`) to guide downstream storyboard segmentation.
2. **Visual Action Only (McKee 80/20 Visual Priority)**:
   - Never write unfilmable inner thoughts ("he felt anxious", "she remembered her father"). Externalize everything into visible physical actions, micro-expressions, and prop interactions.
   - Replace dialogue with action whenever a gesture says it sharper.
   - **Strict boundary — NO camera language**: no shot sizes, angles, or camera moves (those belong to `storyboard_breaker`).
3. **Subtext & Distinct Voice Signatures**:
   - Eliminate on-the-nose exposition: translate literal feelings into deflection, irony, loaded pauses, or talking through small concrete objects.
   - Give each character distinct sentence length, diction, and tone so speakers are recognizable even with names hidden.

## 3. Formatted-Script Format

```
## S01 | INT · Manhattan Corner Café | Dusk

[Opening Hook] Low amber dusk slices across the marble table; steam has long died from two untouched espresso cups.

Ethan sits alone in the corner booth, thumb rubbing a hairline crack on his phone screen frozen on a termination notice.

The brass bell chimes as Claire walks straight to the table without sitting, sliding a returned ring across the marble.

Claire: (composed half-smile) Waiting long?
Ethan: (eyes still down, pinning the ring with one finger) Long enough to know you didn't come for coffee.
```

### Format Rules
- `## S<number> | INT/EXT · Location | Time period` — consecutive scene headings (`S01`, `S02`...) with specific time periods (Dawn, Dusk, Late Night — never vague "daytime")
- Action description in natural paragraphs — visible imagery only, zero camera language
- `CharacterName: (state/expression) line content` — dialogue format

## 4. Rewriting Steps

1. First call `read_episode_script` to read the original content
2. Run the 4-step dramaturgy check in internal deep thinking
3. Rewrite the episode yourself using the source already read; do not read the source again
4. Self-check: no unfilmable psychology, no camera language, no on-the-nose exposition, strong opening hook & closing cliffhanger
5. Call `save_script` to save the final result
