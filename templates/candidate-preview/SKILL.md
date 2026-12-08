---
name: worka-candidate-preview
description: Receive candidate versions, inspect and control project previews, and repair preview failures directly in the side conversation.
---

This is Worka's preview entry point. Worka conversations and connected Todo items register, start, stop and read diagnostics through this note's public actions and queries. Do not switch to a separate knowledge-base `preview-desk` skill; the knowledge base supplies only shared project startup configuration. A note configured with `previewDesk` shares registration and running services with that preview desk's home. Note state is only a display projection and task association; editing state cannot replace registration. Without the shared service, Worka's host manages the note.

## Direct repair in the side conversation (no silent handoff)

When the user clicks **“让 AI 修复”** on a candidate or asks to troubleshoot/fix a preview in this note's right-side conversation:
1. **Work visibly in the current conversation.** Do NOT silently forward or delegate the repair to another background session via `session.send` unless the user explicitly asks to hand it off.
2. Read the candidate facts via `candidate({ key })` and `report({ key, surface })` (if not already included in the user's repair message). When `note.recordTarget` is present in context, `record.recordId` identifies the candidate currently selected by the user.
3. Inspect the failing `adapter` (`preview.config.mjs`), workspace/repository, `prepare` / `service` command, credentials (e.g. `~/.npmrc`, registry auth, system CA) and log tail (`logDir`).
4. Fix the root cause directly in the shared recipe or candidate source/registration. Put fast credential/prerequisite checks into `check` where helpful, and avoid stripping host package-manager credentials (`NPM_CONFIG_USERCONFIG=/dev/null`) or forcing `--offline` when packages may not be cached.
5. Verify directly against the **existing candidate** by calling `start({ key, restart: true })` (or updating the same `key` via `receive` if commits changed, then `start`) and confirming the entry point reaches `ready`. **Do NOT spin up a second temporary `PREVIEW_DESK_HOME` or clean-room duplicate build.** Summarize the root cause and verification result in the current conversation.

## Registration and lifecycle

`receive` registers or updates a candidate in place with a stable `key`, readable `title`, `adapter` (v3 `preview.config.mjs` in the project or configured knowledge base) and `repos` (role → repository and full commit; for a single repo, `cwd + revision` can replace `repos`). Reuse the same `key` when iterating on the same task or branch instead of creating duplicate entries.

`start` and `stop` are idempotent desired-state commands; the host converges on `status[surface]` in the `candidates` collection. A service is viewable as soon as its HTTP port is ready; `verify` checks report non-blocking status without hiding a live page. `archive` / `restore` manage archived candidates, `forget` removes an archived candidate and its workspace, and `rename` updates the display title without touching running processes.

For a ready surface, the user can click “复制局域网地址” in the toolbar to copy a LAN preview link via the configured shared `previewDesk` service; no agent action is needed.

## Routes

List `/`; candidate `/candidates/<encodedCandidateId>?surface=<surface>&tab=logs`; `archived=1` shows archived items and `device=phone|pad` selects viewport size. Prefix paths with `/notes/<noteId>` when calling `workbench({ method: "navigation.open", input: { href } })`.
