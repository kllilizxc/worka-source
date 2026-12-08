<div align="center">
  <img src="docs/assets/readme/worka-logo.svg" alt="Worka logo" width="64" height="64" />
  <h1>Worka</h1>
  <p><strong>A persistent spatial canvas for conversations, interactive notes, and ongoing agent work.</strong></p>
  <p>
    Built on <a href="https://github.com/deepseek-ai/deepseek-harness">DeepSeek Harness (DSH)</a> — keeping models, credentials, sessions, approvals, and processes in the host while giving humans and agents a shared, durable desk.
  </p>

  <p>
    <a href="package.json"><img src="https://img.shields.io/badge/package-%40realiz3r%2Fworka-2563eb?style=flat-square" alt="Package @realiz3r/worka" /></a>
    <a href="package.json"><img src="https://img.shields.io/badge/DSH-0.2.1--rc.5-0f172a?style=flat-square" alt="DSH baseline 0.2.1-rc.5" /></a>
    <a href="package.json"><img src="https://img.shields.io/badge/node-%3E%3D24-166534?style=flat-square" alt="Node.js >= 24" /></a>
    <a href="package.json"><img src="https://img.shields.io/badge/bun-%3E%3D1.4.4-7c3aed?style=flat-square" alt="Bun >= 1.4.4" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-475569?style=flat-square" alt="MIT License" /></a>
  </p>

  <p>
    <a href="https://github.com/kllilizxc/worka-releases/releases">Downloads</a> ·
    <a href="#screenshots">Screenshots</a> ·
    <a href="#architecture">Architecture</a> ·
    <a href="#interactive-notes-abi-4">Interactive Notes</a> ·
    <a href="#cross-note-collaboration-and-execution">Collaboration</a> ·
    <a href="#file-memory-and-attention-loop">Memory</a> ·
    <a href="#multi-surface-and-remote-access">Multi-Surface</a> ·
    <a href="#quick-start">Quick Start</a> ·
    <a href="#documentation">Docs</a>
  </p>
</div>

<br />

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/screenshots/canvas-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/readme/screenshots/canvas-light.png" />
    <img src="docs/assets/readme/screenshots/canvas-light.png" alt="Worka spatial canvas running the Developer Desk with live notes, cross-note connections, and Home mascot" width="100%" />
  </picture>
</p>

<p align="center">
  <sub>Example workspace in <strong>Worka Studio</strong> (image follows your GitHub light/dark theme): interactive To-dos, Execution Desk, Knowledge base, Weather, Worka Weekly, Release checklist ring, cross-note connections, and Home mascot.</sub>
</p>

---

## Why Worka?

Ordinary chat threads are great for one-off questions, but ongoing work falls apart when research, interactive tools, schedules, and multi-step agent tasks get buried in scrolling logs.

**Worka** turns your desk into a persistent, spatial workbench hosted directly inside **DeepSeek Harness (DSH)**:

- **Think on a spatial canvas.** Arrange, resize, pin, and group notes across multiple desktops; keep ordinary chats lightweight while promoting durable results into structured notes.
- **Turn conversations into interactive notes.** Every note can hold typed SQLite-backed collections, isolated worker operations, background triggers, and a React 19 UI — editable live by you or an agent with safe candidate builds.
- **Coordinate work across notes.** Connect notes with explicit user agreements and event subscriptions so a To-do delegation flows cleanly into an Execution Desk or PR tracker under durable receipts and native DSH approvals.
- **Share plain-Markdown memory across sessions.** Durable preferences, domain topics, and Home persona live under `dataRoot/memory/`, captured with zero extra round-trips by day and surgically consolidated at night.
- **Use native DSH conversations and relays.** Model selection, streaming, attachments, approvals, questions, and official Codex / Claude relay runtimes come directly from the DSH host.
- **Stay local-first across Desktop, Web/PWA, and iOS.** Worka stores workspace data and permissions on the host; paired clients and shared notes can access the data you authorize.

> **Operating boundary:** Worka is designed for a single user running trusted note code. Background work requires a running DSH host and an awake computer. Closing the browser tab does not stop ongoing work; stopping DSH or sleeping the computer does.

---

## Screenshots

Screens from a sample **Worka Studio** workspace:

| Spatial Canvas (Light) | Spatial Canvas (Dark) |
| --- | --- |
| <img src="docs/assets/readme/screenshots/canvas-light.png" alt="Worka spatial canvas in light theme" width="100%" /> | <img src="docs/assets/readme/screenshots/canvas-dark.png" alt="Worka spatial canvas in dark theme" width="100%" /> |
| **Expanded Note + Native DSH Chat Split View** | **Schedules & Note-Code Triggers** |
| <img src="docs/assets/readme/screenshots/note-expanded-split.png" alt="Expanded interactive To-dos note side by side with native DSH conversation panel" width="100%" /> | <img src="docs/assets/readme/screenshots/schedules-panel.png" alt="Worka Schedules panel showing scheduled and automatic note-code triggers" width="100%" /> |

<details>
<summary>Mobile / PWA responsive canvas</summary>
<p align="center"><img src="docs/assets/readme/screenshots/mobile-canvas.png" alt="Worka responsive mobile canvas on a narrow viewport" width="240" /></p>
</details>

---

## Architecture

Worka separates **workbench state and UI** from **agent host infrastructure**. DSH remains the single authoritative owner of model providers, credentials, native sessions, tool approvals, and OS processes; Worka mounts as a Cordis plugin (`@realiz3r/worka`) and builds frozen narrow-capability facades over typed RPC and a single-writer SQLite record worker.

<p align="center">
  <img src="docs/assets/readme/system-architecture.svg" alt="Worka and DeepSeek Harness layered system architecture" width="100%" />
</p>

### Ownership split

| Concern | Owner | Notes |
| --- | --- | --- |
| Models, API keys, Codex / Claude relays | **DeepSeek Harness (DSH)** | Worka creates no separate credential file or model router. |
| Native sessions, JSONL history, tool approvals | **DeepSeek Harness (DSH)** | Worka reads history via seek pagination and bounded checkpoint caches; idle controller agents release safely after durable flush. |
| Desktops, spatial layout, interactive notes | **Worka Core (`src/`)** | Single-writer SQLite worker (`state.sqlite`) with CAS revisions; hot catalogs stay resident while cold `records`/`note_db` tables stream on demand. |
| Note code execution & UI surfaces | **Isolated Workers & Iframes** | Separate query/action workers sleep when idle; note views run in isolated iframes via an authenticated host bridge. |
| External integrations & service providers | **Extension Host (`src/host.ts`)** | Separate DSH plugins (`@realiz3r/worka/extensions` and third-party packages); external providers run in dedicated `provider-worker` child processes with bounded IPC deadlines and clean drain/unload. |

---

## Interactive Notes (ABI 4)

A Worka note is a small, self-contained application with three files — **`model.ts`**, **`actions.ts`**, and **`view.tsx`** — plus optional synthetic fixtures (`preview.json`) for isolated visual checks.

<p align="center">
  <img src="docs/assets/readme/note-anatomy.svg" alt="Anatomy of an interactive Worka note and its safe candidate build and activation pipeline" width="100%" />
</p>

### Minimal note example

Notes use the host-provided SDK (`@realiz3r/worka-runtime`, `@realiz3r/worka-react`, `@realiz3r/worka-ui`) along with React 19, shadcn/Radix primitives, Recharts, lucide-react, and Zod:

```ts
// model.ts — pure schemas, collections, and external host bindings
import { defineNote, z } from '@realiz3r/worka-runtime';

export const note = defineNote({
  collections: {
    items: {
      schema: z.object({ title: z.string().trim().min(1), done: z.boolean() }),
    },
  },
});
```

```ts
// actions.ts — read-only queries, atomic mutations, external actions, and triggers
import { z } from '@realiz3r/worka-runtime';
import { note } from './model';
export { note } from './model';

export const list = note.query({
  visibility: 'public',
  description: 'Return all items in this list.',
  output: z.array(z.object({ id: z.string(), title: z.string(), done: z.boolean() })),
}, ctx => ctx.db.list('items'));

export const add = note.mutation({
  description: 'Insert one item into the list.',
  input: z.object({ title: z.string().trim().min(1) }),
  output: z.string(),
}, (ctx, { title }) => ctx.db.insert('items', { title, done: false }));
```

```tsx
// view.tsx — compact card + expanded workspace view in one stable iframe instance
import { defineNoteView } from '@realiz3r/worka-react';

export default defineNoteView({
  compact: () => import('./compact'),
  expanded: () => import('./expanded'),
});
```

### Safe candidate promotion

When you or an agent edits a note with `code.save`, Worka compiles the bundle into a candidate build, derives its executable `capabilityContract` inside a candidate worker, and renders synthetic `preview.json` screenshots — **without touching the running version or live data**. Promotion happens only when `code.activate` commits through `CoreStore.commitRecords` under SQLite compare-and-swap.

### Built-in templates & developer desk

Your first desk starts clean with a conversation box and zero notes. Open the desk menu (**添加桌面**) to add the built-in **Developer Desk**, or browse templates in the skills library (**技能库 → 模板**):

| Template | Role | Highlights |
| --- | --- | --- |
| `todo-note` | Tasks & delegations | Structured tasks, priorities, drafts, and explicit `items.delegationRequested` events |
| `execution-list-note` | Execution Desk | Tracks task identities, live progress, and linked native DSH sessions |
| `feature-progress` | PR & CI tracker | Tracks pull requests, CI/CD checks, and idempotent scheduled syncs |
| `candidate-preview` | Project preview | Manages local candidate preview adapters and version verification |
| `reference-note` | Local knowledge base | Scoped read snapshots of local Markdown/JSON/text files with SHA-256 provenance |
| `weather-note` | Ambient utility | Location weather powered by [Open-Meteo](https://open-meteo.com/en/docs) on a 30-minute refresh schedule |
| `starter-note`, `file-cabinet`, `worka-weekly-note`, `mascot-studio` | Optional library templates | Minimal list starter, conversation file cabinet, weekly timeline, and mascot studio |

---

## Cross-Note Collaboration and Execution

Rather than stuffing every workflow into a single monolithic prompt, Worka models collaboration through explicit **Connections** and four bounded execution domains (`SerialLanes`, `ExecutionAdmission`, `ExecutionCancellation`, and durable receipts).

<p align="center">
  <img src="docs/assets/readme/collaboration-flow.svg" alt="Cross-note collaboration, event routing, and durable execution guarantees" width="100%" />
</p>

Key guarantees enforced by the host:

- **Explicit agreements, not implicit coupling.** A connection stores the user's goal, member notes, exact event subscriptions, working directory (`connection.ts` + 4 KB `<worka:notebook>`), and auto-run setting.
- **Discovery over hardcoding.** Agents inspect live capabilities with `note.describe({ noteId })`, call public operations via `call({ noteId, kind, name, requestId })`, and resolve cross-note record graphs through `RecordResolver`.
- **No blind replay of side effects.** Commands, schedules, and managed jobs persist admission receipts before execution. Ambiguous outcomes fence automatic schedules for review unless an action explicitly declares `idempotent: true` (safe read-only sync).
- **Structured run narratives.** `RunNarrator` writes seq-0 triggers and terminal outcomes into `execution-store`, aggregating failures by fingerprint and driving centralized session notifications without scraping logs.
- **Native approval boundaries.** External effects require a user-origin request chain, an enabled connection auto-run switch, or an explicit native DSH approval receipt bound to the exact proposal hash.

---

## File Memory and Attention Loop

Worka keeps long-term memory as inspectable, human-editable Markdown files under `<dataRoot>/memory/` — never locked in an opaque vector store.

<p align="center">
  <img src="docs/assets/readme/memory-attention-loop.svg" alt="Worka file memory and daytime-nighttime attention consolidation loop" width="100%" />
</p>

- **Zero-tool daytime capture:** Sessions emit trailing `<worka:remember>…</worka:remember>` blocks for durable facts or corrections (stripped from display and queued into `memory/inbox.md`), or apply immediate surgical `memory.write` edits when you explicitly ask to remember or forget.
- **Nightly consolidation (`workbench:daydream` at 03:00):** Stages pending `inbox.md` items and human session turns within strict byte budgets (making **zero model calls** on quiet nights), patches `soul.md`, `topics/preferences.md`, `core.md`, and `topics/<name>.md`, and keeps undo snapshots in `archive/daydream-<runId>/`.
- **Daytime proactive wake & morning briefing:** `HomeAttentionLog` filters source changes through a prehydrated desktop snapshot and fast `/v1/decisions` skip gate, posting a once-daily desk briefing on your first Home open.

---

## Multi-Surface and Remote Access

SQLite storage and permission checks run on your host. Remote access and sharing can use an outbound tunnel or direct WebRTC, with no separate cloud database required.

<p align="center">
  <img src="docs/assets/readme/multi-surface-topology.svg" alt="Worka local-first multi-surface topology with standalone relay, WebRTC direct lane, iOS app, and single-note sharing" width="100%" />
</p>

| Surface | Path | Key Capabilities |
| --- | --- | --- |
| **Worka Desktop** | [`apps/desktop`](apps/desktop/README.md) | Electron shell for **macOS Apple Silicon** and **Windows x64 preview**; bundles pinned Node, Bun, pnpm, DSH, Worka, and Codex/Claude relay plugins with atomic whole-app backup & rollback. |
| **Web & PWA** | `/workbench/` | Served directly by your DSH host; installable Service Worker shell with IndexedDB working-set recovery and SHA-256 prefix code caching (64 MiB). |
| **Worka iOS** | [`apps/ios`](apps/ios/README.md) | SwiftUI + `WKWebView` sharing the exact Web build (`SharedWorkbench`), backed by native SQLite `workaStorage`, QR owner pairing, Keychain credentials, Home/Lock-screen Widgets, and Mascot Picture-in-Picture. |
| **Single-Note Live Share** | Host share URL | Zero-install guest browser access scoped to one note and its permitted actions, with independent view state, CAS conflict checks, and instant host-side revocation. |

---

## Quick Start

### Option A — Download Worka

- [Desktop releases](https://github.com/kllilizxc/worka-releases/releases/latest): macOS Apple Silicon and Windows x64.
- [iOS via SideStore](https://github.com/kllilizxc/worka-releases/releases/tag/ios-sidestore): install the mobile companion, then pair it with your Worka host.

See [Installation](docs/installation.md) for host setup.

### Option B — Add Worka to an existing DSH host

Requires a working DSH Web profile with **DSH `0.2.1-rc.5`**, **Node.js 24+**, and **Bun 1.4.4+**:

```sh
dsh plugin --profile web add @realiz3r/worka@latest --save-exact
dsh --profile web
```

Open `/workbench/` on your authenticated DSH address (replace `web` with your profile name). Worka runs inside the existing DSH host and does not open a separate port.

<details>
<summary><strong>Optional: enable Codex or Claude Code conversation backends</strong></summary>

Install while DSH is stopped, sign in with the corresponding official client on the same machine, then restart DSH:

```sh
# Codex relay
dsh plugin --profile web add github:yangbobo2021/relay-dsh-plugin-codex#main

# Claude Code relay
dsh plugin --profile web add relay-dsh-plugin-claude@latest --save-exact
```

Select the provider when starting a new session; existing sessions keep their original backend. See [`docs/installation.md`](docs/installation.md) for details.

</details>

### Option C — Local development from this checkout

Boot the plugin from `dist/` on a standalone DSH installation (global `dsh` on `PATH` or this repo's pinned devDependency):

```sh
bun install
bun scripts/start.ts --build   # build dist/ and boot on :4280
```

On first launch, `scripts/start.ts` creates `.workbench/development.patch.yml` pointing to this checkout's build and local SQLite data under `.workbench/`, while reading model providers and credentials from your DSH Web profile.

- **Useful flags (`bun scripts/start.ts --help`):** `--port`, `--patch <file>`, `--dsh <path>`, `--replace` (stop an existing process on the port), `--dump`.
- **Fast rebuild loop:** Edits under `src/web/**` only need `bun run build:web` + browser reload; changes under `src/` outside `src/web` require a rebuild and restart.
- **Writable project roots for trusted local notes:** Configure `.workbench/managed-process-roots.json` to grant a specific note ID and executable write access to a local project root (stays local and is never published; pausing/stopping a note closes its managed subprocesses).

### First 60 seconds

1. Launch Worka and configure a model provider in **Personal and settings → Models** (DSH owns provider setup and credentials).
2. On the empty canvas, type into the center composer — or double-click empty space later — and ask:
   > *Create an ideas note with two items: organize my research and plan a small project. Make the items editable and let me add more.*
3. Follow up directly on that note:
   > *Add a progress view to this note and keep its existing contents.*
4. **Install a note from a repository:** Paste a GitHub repository URL into a Worka conversation. The agent follows the bundled repository-plugin guide to verify prerequisites, install the DSH plugin, create the note, and verify its actions. See [Providers](docs/providers.md) for integration information.

---

## Configuration & Storage

The bundle registers both the Worka plugin (`workbench`) and its SQLite backend (`workbench-sqlite`) in the DSH host.

| Setting | Default | Purpose |
| --- | --- | --- |
| `dataRoot` | `workbench` under DSH home | Note files, candidate builds, memory, design themes, and runtime metadata |
| SQLite `path` | `workbench/state.sqlite` under DSH home | Persistent Worka catalogs, cold records, and execution store |
| `workspaceRoot` | Host working directory | Default workspace root for new conversations |
| `bunPath` | `bun` | Executable used to compile and check notes |
| `desktopNotifications` | `false` | Optional macOS desktop notifications |
| `tickIntervalMs` | `1000` | Scheduler polling interval |

Override defaults in your DSH profile's `cordis.patch.yml`:

```yaml
- id: workbench
  config:
    workspaceRoot: /absolute/path/to/projects
    bunPath: /absolute/path/to/bun
    desktopNotifications: true
```

> **Single-owner rule:** When moving storage, update **both** `workbench.dataRoot` and `workbench-sqlite.path`. Never point two running hosts at the same Worka data directory.

### Themes & design

The Appearance menu supports system light/dark themes and custom JSON token themes stored under `<dataRoot>/design/themes/`. Theme updates push live to the host and open note iframes without reloading them. See [`design/index.md`](design/index.md).

### Upgrade & uninstall

- **Desktop:** Use the top-right **Updates** panel when running a signed updater-enabled build (Electron stops DSH, snapshots profile + data, and rolls back automatically on candidate failure). Quit Worka before manually replacing a preview build.
- **DSH Web plugin:** Let active work finish, stop DSH, back up your profile and data, update (`dsh plugin --profile web update @realiz3r/worka`), and restart.
- **Uninstall plugin:**

```sh
dsh plugin --profile web remove @realiz3r/worka
```

Restart DSH to unload the plugin. Removing the app or plugin does not delete persistent Worka data.

---

## Development & Repository Layout

```text
worka-source/
├── src/            # Worka Cordis plugin, RPC, application services, SQLite core, web shell
├── sdk/            # Shared note SDK workspaces (runtime, react, ui, remote-access)
├── apps/
│   ├── desktop/    # Electron desktop shell, bundled runtime prep, and worka-tunnel client
│   └── ios/        # SwiftUI + WKWebView iOS app, native SQLite working set, Widgets, PiP
├── templates/      # Built-in editable note templates & official developer desk layout
├── plugins/        # Bundled Worka extensions (@realiz3r/worka/extensions)
├── providers/      # Standalone provider packages using the public host contract
├── design/         # Semantic design tokens, light/dark themes, and UI guidelines
├── skills/         # Bundled Worka agent skill and task-specific references
└── docs/           # Architecture and authoring guides
```

### Build and contribute

```sh
bun install --frozen-lockfile
bun run build
```

Found a bug or want to make a change? See [Contributing](CONTRIBUTING.md).

---

## Documentation

| Audience | Entry points |
| --- | --- |
| **Getting Started** | [Installation](docs/installation.md) · [Canvas](docs/canvas-desktop.md) · [Connected Desktops](docs/connected-desktops.md) |
| **Note Authors & Agents** | [Authoring Contract](AUTHORING.md) · [Worka Skill](skills/workbench/SKILL.md) · [Templates](templates/README.md) · [Background Work](docs/note-background.md) · [Note Sharing](docs/note-sharing.md) |
| **Architecture & Extensions** | [Architecture](docs/architecture.md) · [File Memory](docs/file-memory.md) · [Extension Contracts](docs/extension-contracts.md) · [Providers](docs/providers.md) · [Design](design/index.md) |
| **Apps** | [Worka Desktop](apps/desktop/README.md) · [Worka iOS](apps/ios/README.md) |

---

## Status, Naming & License

- **Status:** Early-stage, prerelease software. Plugin installation and compatibility are verified against a pinned DSH baseline (`0.2.1-rc.5`). A host restart does not resume arbitrary JavaScript call stacks or guarantee that an interrupted external operation can be repeated safely.
- **Naming:** The product is **Worka**, its npm package is `@realiz3r/worka`, and its default route is `/workbench/`.
- **License:** [MIT](LICENSE)
