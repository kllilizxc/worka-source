import type { ResourceRequest } from './resources';

/**
 * Host-owned background work. Setup is finite when this declaration is present.
 * Resources stay bound while the note follows, independently of worker sleep.
 * Reconcile observes current state (intermediate revisions can be coalesced),
 * not a lossless event stream. Keep business cursors in ctx.db and publish
 * idempotent events before advancing them; interrupted handlers may run again.
 */
export interface NoteBackground {
  /** Finite startup entry, after model/code publication. */
  start?: boolean;
  resources?: ResourceRequest[];
  /** Name of a finite exported handler for this note's own state. */
  reconcile?: string;
}
/** Used both by the worker and the host at their untrusted metadata boundaries. */
export function parseBackground(value: unknown): NoteBackground {
  const serialized = JSON.stringify(value);
  if (!serialized || new TextEncoder().encode(serialized).byteLength > 64 * 1024) throw new Error('Background declaration exceeds 64 KiB');
  const background: unknown = JSON.parse(serialized);
  if (!background || typeof background !== 'object' || Array.isArray(background)) throw new Error('Invalid background declaration');
  const data = background as Record<string, unknown>;
  if (Object.keys(data).some(key => key !== 'resources' && key !== 'reconcile' && key !== 'start')) throw new Error('Unknown background declaration field');
  if (data.start !== undefined && data.start !== true) throw new Error('Background start must be true when declared');
  if (data.reconcile !== undefined && (typeof data.reconcile !== 'string' || !/^[A-Za-z][A-Za-z\d_]*$/.test(data.reconcile)
    || ['default', 'setup'].includes(data.reconcile))) throw new Error('Background reconcile must name a finite exported handler');
  if (data.resources !== undefined && (!Array.isArray(data.resources) || data.resources.length > 32
    || data.resources.some(item => !item || typeof item !== 'object' || Array.isArray(item)
      || Object.keys(item).some(key => key !== 'name' && key !== 'input')
      || typeof item.name !== 'string' || !item.name.startsWith('extension.') || item.input === undefined)))
    throw new Error('Background resources require at most 32 extension resource requests');
  return data as NoteBackground;
}
