# Item list

Enter an item and select Add. Use the checkbox to toggle completion. Archive hides an item from the default list and summary; Show archived reveals it so it can be restored. The list query includes archived items.

`model.ts` defines the item collection, `actions.ts` provides queries and mutations, and `view.tsx` displays the same list in compact and expanded views. Use `code.save` to save and activate changes. After editing files directly, use `code.activate`.

## Visual-led authoring

`config.kind` selects task progress, log count and latest entry, or a brief content summary (omitted kind is inferred from recognizable note names and otherwise defaults to task). Log entries created by `add` receive an ISO timestamp; initial log records should include `createdAt` in chronological order. `compact.tsx` shows the corresponding summary; `expanded.tsx` contains the full list and add/toggle controls. `preview.json` supplies three synthetic items and a fixed instant without seeding instance data. Keep `add`, `rename`, `toggle`, `archive`, `restore` and `list` capabilities when adapting this starter. Save the candidate, inspect its preview images, resolve blocking issues, then explicitly activate its version.
