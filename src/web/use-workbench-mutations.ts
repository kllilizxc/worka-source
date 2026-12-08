import { useWorkbenchRpc } from './connection-context';
import { useCallback, useMemo, useState } from "react";
import { type RpcMethod, type RpcInput, type RpcOutput } from "./api";
import { SaveCoordinator } from "./save-coordinator";
import { ui } from './ui-copy';
import { failureMessage } from './view-model';
import { useWorkbenchOnline } from './use-workbench-availability';

const groupOwner = (id: string) => `group:${id}`;
const groupSaveKey = (id: string, key: string) => `${groupOwner(id)}:${key}`;
const EMPTY_PENDING: Record<string, boolean> = {};

export function useWorkbenchMutations(
  showError: (cause: unknown) => void,
) {
  const rpc = useWorkbenchRpc();
  const online = useWorkbenchOnline();
  const [saves] = useState(() => new SaveCoordinator());
  const [counts, setCounts] = useState<Record<string, number>>({});
  const callMutation = useCallback(
    async <M extends RpcMethod>(
      method: M,
      input: RpcInput<M>,
      key: string = method,
    ): Promise<RpcOutput<M>> => {
      // A cached page can be browsed before admission. Do not put an unadmitted
      // edit into the save coordinator, where it would block later navigation.
      if (!online) { const error = new Error(ui('连接后可保存修改')); showError(error); throw error; }
      setCounts((current) => ({ ...current, [key]: (current[key] ?? 0) + 1 }));
      try {
        if (method === 'canvas.group.delete' && 'groupId' in input && typeof input.groupId === 'string') {
          return await saves.deleteOwner(groupOwner(input.groupId), () => rpc(method, input));
        }
        if (method === 'canvas.group.update' && 'id' in input && typeof input.id === 'string') {
          return await saves.enqueue(groupSaveKey(input.id, key), () => rpc(method, input), groupOwner(input.id));
        }
        const geometry =
          method === "note.updateLayout" ||
          (method === "session.presentation" && "canvasPosition" in input);
        const result = await (geometry
          ? saves.enqueue(key, () => rpc(method, input))
          : rpc(method, input));
        return result;
      } catch (cause) {
        showError(method === 'desktop.reorderNote' ? new Error(failureMessage(ui('顺序未保存，已恢复'), cause)) : cause);
        throw cause;
      } finally {
        setCounts((current) => {
          const next = (current[key] ?? 1) - 1;
          if (next > 0) return { ...current, [key]: next };
          if (!(key in current)) return current;
          const { [key]: _done, ...rest } = current;
          return rest;
        });
      }
    },
    [online, showError, saves, rpc],
  );
  const saveLayoutBatch = useCallback(async (items: RpcInput<"canvas.layout.batch">["items"]) => {
    if (!online) { const error = new Error(ui('连接后可保存修改')); showError(error); throw error; }
    const keyed = items.map(value => value.kind === 'group'
      ? { value, key: groupSaveKey(value.input.id, `move-group:${value.input.id}`), owner: groupOwner(value.input.id) }
      : { value, key: value.kind === 'note' ? `move-note:${value.input.noteId}` : `move-bubble:${value.input.sessionId}` });
    try {
      await saves.enqueueBatch<RpcInput<'canvas.layout.batch'>['items'][number]>(keyed, async values => {
        const result = await rpc('canvas.layout.batch', { items: values });
        return result.results.map(row => row.accepted ? undefined : row.error);
      });
    } catch (cause) { showError(cause); throw cause; }
  }, [online, saves, showError, rpc]);
  const pending = useMemo(() => {
    const entries = Object.entries(counts);
    return entries.length ? Object.fromEntries(entries.map(([key, count]) => [key, count > 0])) : EMPTY_PENDING;
  }, [counts]);
  return {
    saves,
    saveLayoutBatch,
    callMutation,
    pending,
  };
}
