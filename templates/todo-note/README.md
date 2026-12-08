# Todo List note

An interactive Todo note built on the DSH Workbench native contract.

### Core features

1. **Mobile widget style (compact)**
   - Show completion progress and percentage statistics at a glance.
   - Add an item quickly from the input with Enter.
   - Preview the first unfinished tasks and check them off with one click.
2. **Board-style expanded view**
   - Summary cards show all, pending and completed items and completion rate.
   - Mark categories (work, study, daily life and projects) and priorities (high, medium and low).
   - Switch between all, pending and completed views, or clear completed items in bulk.
   - Moving or checking a card updates its current board page immediately. Once a row's `itemRevision` reaches the write receipt's revision, the board shows the latest server placement. Changing filters or pages discards that page's optimistic display and read retries. Pending writes still prevent duplicate edits until they settle.
   - Counts update optimistically on the summary that was visible when the move started. If a newer summary arrives before the move's receipt, its counts display as received. Once the receipt arrives, the board adjusts any summary whose revision predates the write.
   - `generateSuggestions` returns immediately after submitting a host-managed task. The completion handler writes suggestions; the note worker does not wait for the model.
3. **Data and background actions**
   - `defineNote` in `model.ts` declares collections, configuration and update checks, with types inferred from schemas. Each Todo is persisted separately. Mutations atomically update items, counts, source indexes and events; actions validate files and make AI requests.
   - The board checkbox sends its selected status through `updateStatus`, so two windows marking the same task complete leave it complete. Other UI actions include `addTodo`, `removeTodo`, `clearCompleted` and `generateSuggestions`. Public connection capabilities include `upsertExternalItem`, `requestDelegation`, `recordProgress`, paginated `itemPage` and single-item `item` queries.

A linked native conversation starting a turn moves its current unfinished task to in-progress. A stale observation, an archived link or task, and a completed task are left unchanged. A conversation ending does not mark business work complete. The board shows when a linked conversation is currently running.

On a compact card, **View reason** opens the blocked item's history. Progress entries with shortened summaries can show their full original text in both details and history. Assigning a task shows submission feedback in the current view and opens the conversation identified by the receipt. The mobile board follows the assigned task's status only if the lane selection stayed untouched while the assignment was pending.

### Default follow-up

Evidence-backed work is stored on the original item's optional `followUp` field, alongside its existing sessions. `claimFollowUp` uses exact source identities and per-version receipts in the existing `imports` collection. Competing connections keep one item and the original owner; matching titles never merge work. Every seen source revision remains queryable because opaque revisions cannot be ordered by arrival time. `recordFollowUp` uses the item's current revision to save its promised deliverable, evidence, next responsible step and pause state. A one-time check is scheduled in the same note transaction, then rechecks the current follow-up version before publishing `items.followUpRequested`. New material, pause, archive or completion invalidates an old check. Execution receipts request another delivery assessment, without treating a finished model turn as a finished item. This state is also exposed through the record routing declaration's `followUp` pointer so the host can validate owner and pause without depending on Todo's private schema.

任务更新后排到最前面，重复写入和只读查询保留顺序。置顶编码使用全局递增修订号生成固定长度的逆序字符串，避免反复取中点耗尽排序精度；只有拖拽到相邻任务之间使用可变长度编码。旧编码可继续读取和拖拽，更新时只替换当前任务的编码，无需整表重排。完成与归档仍分别保存任务状态和归档标记。

### Paper appearance

The journal keeps its content layout while controls use the shared Radix package. Colours follow semantic theme tokens in light and dark modes.
