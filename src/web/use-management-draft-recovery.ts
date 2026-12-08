import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useWorkbenchClient } from './connection-context';
import { defaultWorkbenchClient } from './api';
import { getStartupState } from './startup-state';
import { sameContentIdentity } from './startup-context';
import { persistentFrontendDrafts, type FrontendDraftScope } from './persistent-frontend-drafts';
import type { DraftCheckpoint } from './frontend-draft-recovery';
import { ui } from './ui-copy';

const VERSION = 'management-editors-v1';
type Editor = { ready: Promise<boolean>; failed: boolean; sequence: number; latest?: DraftCheckpoint | null };

/** Existing framework-owned inputs share the same protected note record as
 * state/code editors. Restore never runs a business operation. */
export function useManagementDraftRecovery(noteId: string, keys: readonly string[], restore: (key: string, checkpoint: DraftCheckpoint) => boolean) {
  const client = useWorkbenchClient();
  const [error, setError] = useState<string | null>(null);
  const callback = useRef(restore); callback.current = restore;
  const owner = useMemo(() => {
    const identity = client.getContentIdentity(), desktopId = client.getDesktopId();
    const scope: FrontendDraftScope | undefined = identity && desktopId ? { identity: { ...identity }, desktopId, noteId, area: 'management' } : undefined;
    return { scope, generation: crypto.randomUUID(), sequence: 0, editors: new Map<string, Editor>(), errors: new Map<string, string>() };
  }, [client, noteId]);
  const current = useRef(owner); current.current = owner;
  useLayoutEffect(() => { setError(null); }, [owner]);
  const alive = useRef(true);
  useLayoutEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const valid = () => !!owner.scope && sameContentIdentity(client.getContentIdentity(), owner.scope.identity)
    && (client !== defaultWorkbenchClient || getStartupState().phase !== 'blocked');
  const report = (key: string, message?: string) => {
    if (message) owner.errors.set(key, message); else owner.errors.delete(key);
    if (alive.current && current.current === owner) setError([...owner.errors.values()][0] ?? null);
  };
  const load = (key: string): Editor => {
    const existing = owner.editors.get(key); if (existing) return existing;
    const entry: Editor = { ready: Promise.resolve(true), failed: false, sequence: 0 };
    owner.editors.set(key, entry);
    if (!owner.scope) return entry;
    entry.ready = persistentFrontendDrafts().recover(owner.scope, VERSION, key, valid).then(checkpoint => {
      if (!alive.current || current.current !== owner) return false;
      if (checkpoint && ('foreign' in checkpoint || !callback.current(key, checkpoint))) {
        entry.failed = true;
        report(key, ui('已有保存的编辑，但你已开始输入；当前输入未被覆盖，请先复制后重新打开恢复。'));
        return false;
      }
      report(key); return true;
    }).catch(() => { entry.failed = true; report(key, ui('本机编辑恢复暂不可用，请先保留当前内容。')); return false; });
    return entry;
  };
  const keySet = JSON.stringify(keys);
  useEffect(() => { for (const key of keys) load(key); }, [owner, keySet]);
  const write = async (key: string, checkpoint: DraftCheckpoint | null): Promise<boolean> => {
    const entry = load(key); entry.latest = checkpoint;
    if (!owner.scope) return true;
    const sequence = ++owner.sequence; entry.sequence = sequence;
    try {
      if (!await entry.ready) return false;
      const result = checkpoint
        ? await persistentFrontendDrafts().save(owner.scope, VERSION, owner.generation, key, sequence, checkpoint, valid)
        : await persistentFrontendDrafts().clear(owner.scope, VERSION, owner.generation, key, sequence, valid);
      if (!result.accepted) throw new Error('Draft update was not accepted');
      if (sequence === entry.sequence) report(key);
      return true;
    } catch {
      if (sequence === entry.sequence) report(key, ui('本机编辑恢复暂不可用，请先保留当前内容。'));
      return false;
    }
  };
  const retry = async () => {
    for (const [key, entry] of [...owner.editors]) {
      if (entry.failed) owner.editors.delete(key);
      if (!await load(key).ready) continue;
      if (entry.latest !== undefined) await write(key, entry.latest);
    }
  };
  // Public callbacks are scoped to this render's immutable owner, including
  // pending writes after a component changes to another note.
  return { error, ready: (key: string) => load(key).ready, write, retry };
}
