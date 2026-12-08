# Mascot workshop

A place to design Home mascot packs. Describe the body, eyes, message bubbles or send button you want in the conversation; the agent writes the pack, saves it here, shows a live preview (light and dark, at rest and expanded), and installs it when you are happy. Choose installed designs under 形象 in the personal menu.

`model.ts` keeps one record per pack (manifest, `pack.js` source, save and install times). `actions.ts` lists, saves, marks installed and removes drafts. `pack-preview.tsx` imports the source and previews each body with its message bubble using the host's drawing contracts. Bubbles inherit the current body tint by default; a body can supply light/dark colours and an optional static material drawing. Text stays selectable in the DOM, and the host retains its tail, shadow and right-hand spring/expand line. See `SKILL.md` for the pack contract and a complete example.

This template is hidden from the library page; agents find it with `workbench.discover`.
