# Note interface

**Quiet chrome, expressive content.** You have full creative freedom over composition, visual metaphor and layout—typographic briefings, split panes, timelines, custom SVG illustrations, charts or clean editorial lists are all welcome when they fit the subject. Only physical usability (contrast, non-clipping, legibility, touch reachability and light/dark adaptation) is mandatory.

## Edit before layout

Do not mirror raw backend fields or dump every counter onto the screen. Shape the data as an editor before choosing a layout:

1. **One unmistakable protagonist:** Lead with a human-readable takeaway or focal signal rather than a grid of competing KPI boxes. Keep a single count definition across header, badges and list headings so numbers never contradict each other.
2. **Separate signal from background:** Show items needing human attention first in 1–2 scannable lines; group repetitive historical events by theme instead of repeating identical cards; move already-resolved, verified or non-urgent items into a calm secondary disclosure. Reserve high-saturation status colors (`destructive`, `warning`, `success`) for active signals and keep routine or historical state neutral.
3. **Progressive disclosure for evidence:** Keep raw field names, SQL/log dumps, long audit notes and batch member lists collapsed behind `<details>`, popovers or detail routes until requested.
4. **Comfortable reading measure & breathing room:** On wide expanded surfaces, keep single-column reading and trailing actions within a comfortable measure (`var(--ui-measure)` ~880px, or purposeful multi-column layouts) instead of stretching lines across 1800px. Separate groups primarily with whitespace and soft hairlines (`var(--ui-hairline)`), avoiding box-inside-box borders and double filter bars.

Compact answers one glanceable question on the desktop canvas. Expanded carries the complete task: keep complex bulk edits or rules in the note's native conversation, keep frequent checking, filtering and renaming directly usable, and use routes for restorable details and query parameters for search/filtering; see [authoring routes](../../../AUTHORING.md#routes).

## Shared components and tokens

Use `@/components/ui/<name>` (shadcn/Radix), `@/components/charts` and `@/lib/utils` (`cn`) for interactive controls (see the [generated catalogue](components.md)), preserving focus, disabled states, `Label`/`aria-label` and lucide icons, with at most one filled primary button per surface. `@realiz3r/worka-react` also provides `NoteSurface`, `NoteHeader`, `Section`, `List`/`ListRow`, `EmptyState` and `StatusBadge`. Visual blocks are static in compact (`isAnimationActive={false}` on Recharts); always export the root view via `defineNoteView({ compact, expanded })` so each branch has isolated `Activity` lifecycle and error recovery, and paginate long lists (`usePagedQuery`) instead of writing custom `ResizeObserver` + `useLayoutEffect` DOM-swapping virtualizers that fight browser scroll anchoring.

Reference semantic tokens (`background`/`foreground`, `card`/`card-foreground`, `muted`/`muted-foreground`, `primary`/`primary-foreground`, `accent`/`accent-foreground`, `border`, `input`, `ring`, `chart-1`…`chart-5`, `success`, `warning`, `destructive`, plus `--ui-hairline`, `--ui-surface-subtle`, `--ui-measure`) rather than hardcoded hex/rgb/hsl/oklch literals. Token-based subtle gradients and custom graphics adapt automatically across themes. Set `style: "custom"` in `worka-note.json` only when departing from semantic tokens or shared interactive controls (contrast and clipping remain blocking), and preserve a template's declared custom style unless asked to change it.

## Dimensions and states

Compact (default 300×210 desktop, ~358 wide phone) is a static Canvas snapshot without internal scrolling, hover dependency, animation, video, nested iframes or backdrop effects. Clicking empty compact space expands; direct actions need a focusable target and nested actions stop propagation. Expanded (default 1040×900 desktop, ~370×680 phone) scrolls in one main area. Adapt to actual width using `useNote().mode` and `layout.width`: below ~480px use one column, wrap toolbars, use local horizontal scrolling for wide tables without hiding clipped overflow, keep 40–44px touch targets, and stay clear of the top-centre collapse handle. Use `QueryState` for loading/retry, label stale values, use `EmptyState` for empty results, show “—” for unknown values, and offer inline confirmation or undo for destructive actions.

## Preview, visual self-critique, activate

Write `preview.json` with realistic **synthetic** records, optional config and ISO `now` (≤64 records, ≤64 KiB); `clock: "page-only"` does not freeze worker dates. `code.save` returns physical/accessibility issues plus rendered preview images (`compact` light/dark, `expanded` and `expanded-phone`). Normal text needs ≥4.5:1 contrast (≥3:1 for ≥24px or ≥18.66px bold); missing browser measurements return `unchecked` (restore the check environment rather than routinely waiving it).

Passing static checks is not visual acceptance. Before calling `code.activate({noteId, version: candidateVersion})`, inspect the rendered screenshots as a reader against three questions—and iterate if any answer is no:

1. **3-second focus:** Squinting at the screenshot, does one clear protagonist or conclusion stand out immediately without competing KPI tiles, double tab/pill bars or badge confetti?
2. **Breathing room & eye travel:** Are line lengths comfortable to scan without wide-screen neck-turning or nested bordered boxes?
3. **Editorial restraint:** Are repetitive records grouped and raw evidence/logs collapsed by default while keeping search and actions easy to reach?

After activation, verify persisted query/mutation results, derived values, and real interactions (clicking, input, focus, expand → edit → collapse → reopen, light/dark, narrow widths).
