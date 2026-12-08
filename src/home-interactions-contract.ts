/** Host-selected presentation identities. These rows contain no answer authority or model input. */
export interface HomeInteractionSession {
  id: string;
  createdAt?: number;
  /** The worker has mixed native owners; inspection is safe, borrowing the elected carrier is not. */
  linkOnly?: boolean;
}

export function validHomeInteractionSessions(value: unknown): value is HomeInteractionSession[] {
  return Array.isArray(value) && value.length <= 10000 && new Set(value.map(row => row?.id)).size === value.length
    && value.every(row => row && typeof row === 'object' && !Array.isArray(row)
      && Object.keys(row).every(key => ['id', 'createdAt', 'linkOnly'].includes(key))
      && typeof row.id === 'string' && row.id.length > 0 && row.id.length <= 1024
      && (row.createdAt === undefined || typeof row.createdAt === 'number' && Number.isFinite(row.createdAt) && row.createdAt >= 0)
      && (row.linkOnly === undefined || typeof row.linkOnly === 'boolean'));
}

export interface HomeHostForm {
  key: string;
  sessionId: string;
  kind: 'input' | 'todo';
  createdAt?: number;
}
export function validHomeHostForms(value: unknown): value is HomeHostForm[] {
  return Array.isArray(value) && value.length <= 10000 && new Set(value.map(row => row?.key)).size === value.length
    && value.every(row => row && typeof row === 'object' && !Array.isArray(row)
      && Object.keys(row).every(key => ['key', 'sessionId', 'kind', 'createdAt'].includes(key))
      && typeof row.key === 'string' && row.key.length > 0 && row.key.length <= 1024
      && typeof row.sessionId === 'string' && row.sessionId.length > 0 && row.sessionId.length <= 1024
      && (row.kind === 'input' || row.kind === 'todo')
      && (row.createdAt === undefined || typeof row.createdAt === 'number' && Number.isFinite(row.createdAt) && row.createdAt >= 0));
}

/** Changing Home, desktop or the switch revokes every previous presentation target immediately. */
export class HomeInteractionTargets {
  private sessionId = '';
  private rows: readonly HomeInteractionSession[] = [];
  private forms: readonly HomeHostForm[] = [];
  private listeners = new Set<() => void>();
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  snapshot = (sessionId: string) => sessionId === this.sessionId ? this.rows : EMPTY;
  formSnapshot = (sessionId: string) => sessionId === this.sessionId ? this.forms : EMPTY_FORMS;
  select(sessionId: string) {
    if (sessionId && this.sessionId === sessionId) return;
    this.sessionId = sessionId;
    this.rows = EMPTY;
    this.forms = EMPTY_FORMS;
    this.emit();
  }
  updateForms(sessionId: string, forms: readonly HomeHostForm[]) {
    if (sessionId !== this.sessionId) return;
    this.forms = forms.filter(row => row.sessionId !== sessionId); this.emit();
  }
  update(sessionId: string, rows: readonly HomeInteractionSession[]) {
    if (sessionId !== this.sessionId) return;
    this.rows = rows.filter(row => row.id !== sessionId).toSorted((a, b) => (a.createdAt ?? Infinity) - (b.createdAt ?? Infinity) || a.id.localeCompare(b.id));
    this.emit();
  }
  private emit() { for (const listener of this.listeners) listener(); }
}
const EMPTY: readonly HomeInteractionSession[] = [];

const EMPTY_FORMS: readonly HomeHostForm[] = [];
