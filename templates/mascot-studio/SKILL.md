---
name: worka-mascot-studio
description: Design, preview and install Home mascot packs from a description in the conversation. Use for new or changed bodies, eyes, message bubble colours or materials, and send buttons.
---

Find `template:mascot-studio` with `workbench.discover({query})` and add it with `skill.instantiate` if it is not on the desk.

## What a pack is

Keep a pack in two parts: `manifest.json` holds all data; `pack.js` holds only draw functions. Any body combines with any eyes, from any pack. Attach a bubble style to its body so changing eyes keeps the same bubble.

```json
{ "id": "hedgehog", "version": "1.0.0", "name": "刺猬",
  "bodies": [{ "id": "body", "label": "刺猬", "description": "一圈小刺的暖棕色身子",
    "material": "solid", "ambient": false, "reactive": false,
    "tone": { "light": { "ink": "#2b1a0e", "text": "#3a2412", "surface": "#c98a55", "accent": "#7a4a24", "onAccent": "#ffffff" },
              "dark":  { "ink": "#2b1a0e", "text": "#3a2412", "surface": "#c98a55", "accent": "#e8b27e", "onAccent": "#2b1a0e" } },
    "send": { "path": "M12 19V5M6 11l6-6 6 6", "stroke": 2.2 },
    "bubble": { "tone": { "light": { "surface": "#f5ecde", "text": "#453629" },
                            "dark": { "surface": "#463b30", "text": "#f6eee3" } }, "draw": true } }],
  "eyes": [{ "id": "beads", "label": "小豆", "description": "两颗小黑豆", "ambient": false }] }
```

- `id`: 2–40 lowercase letters, digits or dashes; entry ids 1–32. `version` is semver. Labels at most 20 characters.
- `tone` colours are `#rrggbb` for light and dark: `ink` is the eye colour on this body, `text` the composer text, `surface` a representative fill, `accent`/`onAccent` the send button's fill and icon.
- `material: "glass"` keeps the host's frosted composer and draws nothing for the body itself (eyes only).
- `ambient: true` when the drawing moves with `state.time`; `reactive: true` when a body changes with `state.near`/`state.surprise`.
- `send` (optional, bodies only): SVG path data in a 24×24 box, filled, or stroked at `stroke` units. Most bodies keep the default arrow.
- `bubble` (optional, bodies only): provide `tone.light` and `tone.dark`, each with `surface` and `text` in `#rrggbb`. Omit `bubble` to retain the host's existing body-colour tint; omit `draw` to use only the declared colours. Set `draw: true` only when `pack.js` also exports that body's `bubble.draw`.

```js
export const bodies = { body: {
  draw(ctx, s) { ctx.beginPath(); ctx.roundRect(0, 0, s.width, s.height, Math.min(s.height / 2, 22 + 6 * Math.min(1, Math.max(0, (s.width - 64) / 80)))); ctx.fillStyle = '#c98a55'; ctx.fill(); },
  bubble: { draw(ctx, s) {
    ctx.strokeStyle = s.tone.text; ctx.globalAlpha = .13; ctx.lineWidth = s.px; ctx.lineCap = 'round';
    for (let i = 0; i < 3; i++) {
      const y = s.height - 8 - i * 3;
      ctx.beginPath(); ctx.moveTo(14, y); ctx.quadraticCurveTo(26, y + 3, 40, y - 1); ctx.stroke();
    }
  } }
} };
export const eyes = { beads: { draw(ctx, s) { ctx.fillStyle = s.tone.ink; for (const x of [24, 40]) { ctx.beginPath(); ctx.ellipse(x + s.gx * 4, 30 + s.gy * 3, 3.2, Math.max(.6, 3.6 * (1 - s.blink)), 0, 0, Math.PI * 2); ctx.fill(); } } } };
```

Body and eye `draw(ctx, s)` receive a 2D canvas context in design units and the state `{width, height, gx, gy, vx, vy, near, blink, surprise, time, dark, px, pixel, tone}`:
- A body draws its box `0..width × 0..height` (height 56; width starts at 64 and grows to the full composer). It may draw up to 14 units above, 10 to each side and 6 below (ears, tufts, tails). Keep decorations on the face end (x < 64) so the widened bar stays calm.
- Eyes draw inside the 64×56 face with `s.tone` from the body they are worn on. `gx`/`gy` are gaze (−1..1), `near` 0..1, `blink` 0..1 eyelid, `time` ms (0 under reduced motion), `px` one CSS pixel, `pixel` device pixels per unit (for `shadowBlur`).

## Message bubbles

Implement optional `bodies[id].bubble.draw(ctx, s)` as a static decoration. Its state is `{width, height, radius, dark, px, pixel, tone: {surface, text}, path?}`. Dimensions and radius describe the current reading surface; `path`, when present, is the host's existing SVG body path, including its current folded edge. Accept its absence in ordinary previews. There is no gaze, blink or time field.

- Keep the base fill and readable text in the host. Add only light material or edge details; do not paint a second solid background over the supplied shape.
- Leave text, the source tail, shadow and the right-hand spring/expand line to the host. Do not replace their geometry, draw over that edge, or change padding and content width. A theme changes the bubble's surface, not its reading or folding behaviour.
- Draw relative to `(0, 0)` at the bubble's top-left. The canvas has room for 20 CSS px above, 12 on each side and 16 below. Keep details close to the edge and out of the text area. The host protects its folded right edge.
- Use `s.dark` and the supplied bubble tone for both themes. Keep `bubble.draw` deterministic and cheap; use no timers, listeners or animation loop. The host redraws when size, shape or theme changes.

## Rules

- Only draw. The host owns gaze, blinking, hops, layout and widening; pack code runs in a sandbox with no network, DOM, storage or imports — such calls fail.
- Animation stays inside the composer and stays quiet. Prefer a logo: one silhouette, one eye idea, one colour, legible at 64×56 in light and dark.
- Draw in a few hundred lines at most and keep every frame cheap; a pack that stops answering draws is switched off.

## Workflow

1. Write the manifest and `pack.js`, then save them here: `action.invoke({noteId, action:"savePack", input:{manifest, source}})`.
2. Look at the result with `note.preview({noteId})` (light, dark, compact and expanded). Check the body's bubble together with the face, confirm its text remains readable at narrow widths, and iterate at real size. A bubble drawing error leaves the text visible and is shown in the workshop.
3. Install with `mascot.packs.install({manifest, source})`, then `action.invoke({noteId, action:"markInstalled", input:{id}})`.
4. Tell the user to choose it under 形象 in the personal menu. Uninstall with `mascot.packs.remove({id})`; `removePack` only deletes the draft here.
5. To share it, the user publishes the installed pack from the market's publish page (it is listed as a 形象 target); others then install it from the market's 形象 shelf, and agents find it with `workbench.discover` (add call `mascot.packs.installFromMarket`). Packs on the market are free.

`packs` returns every draft with its manifest, source, `updatedAt` and `installedAt`.
