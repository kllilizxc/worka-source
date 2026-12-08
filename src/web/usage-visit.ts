import type {} from './desktop-api';
import { createContext, useLayoutEffect, useMemo } from 'react';
import type { WorkbenchClient } from './api';
import { escapeLayer, hasEscapeLayerAbove, subscribeEscapeLayers } from './use-escape-back';

type Kind = 'note.opened' | 'compact.presented';

export async function sendUsageEvent(client: WorkbenchClient, desktopId: string | undefined, kind: Kind, noteId: string, id: string) {
  if (!desktopId || navigator.onLine === false) return false;
  const shell = window.workaDesktop || window.workaOwner?.client === 'desktop' ? 'electron' : window.workaOwner?.client === 'ios' || window.__WORKA_NATIVE_SHELL__ ? 'ios' : 'browser';
  try {
    const token = client.transport.token?.();
    const res = await client.transport.fetch('usage-history/events', { method: 'POST', credentials: 'same-origin', cache: 'no-store',
      headers: { 'content-type': 'application/json', ...(token ? { 'x-workbench-token': token } : {}) },
      body: JSON.stringify({ desktopId, noteId, kind, id, client: shell }) });
    return res.status === 204;
  } catch { return false; }
}

/** One host-accepted presentation per note per foreground desktop visit. */
export class UsageVisit {
  private visitId?: string;
  // Covers both in-flight and acknowledged writes. Failed writes become eligible again.
  private sent = new Set<string>();
  private visible = new Set<string>();
  private covered = false;
  private scheduled = false;
  private reconnects = 0;

  constructor(private readonly send: (kind: Kind, note: string, id: string) => Promise<boolean>) {}
  setForeground(foreground: boolean) {
    if (Boolean(this.visitId) === foreground) return;
    this.visitId = foreground ? crypto.randomUUID() : undefined;
    this.sent.clear();
    if (foreground) this.schedule();
  }
  setCovered(covered: boolean) { this.covered = covered; if (!covered) this.schedule(); }
  presented(note: string, visible: boolean) {
    if (!visible) { this.visible.delete(note); return; }
    if (this.visible.has(note)) return;
    this.visible.add(note);
    this.schedule();
  }
  reconnect() { this.reconnects++; this.schedule(); }

  private schedule() {
    if (this.scheduled || !this.visitId || this.covered) return;
    this.scheduled = true;
    // Finish this layout commit first: a sibling may mount a covering panel in the same commit.
    queueMicrotask(() => {
      this.scheduled = false;
      const id = this.visitId;
      if (!id || this.covered) return;
      for (const note of this.visible) {
        if (this.sent.has(note)) continue;
        this.sent.add(note);
        const attempt = this.reconnects;
        void this.send('compact.presented', note, id).then(accepted => {
          if (accepted || this.visitId !== id) return;
          this.sent.delete(note);
          // An online notification may have arrived while this request was still failing.
          if (attempt !== this.reconnects) this.schedule();
        });
      }
    });
  }
}

export const UsageVisitContext = createContext<UsageVisit | null>(null);

export function useUsageVisit(client: WorkbenchClient, desktopId: string | undefined, covered: boolean, connected = true) {
  const visit = useMemo(() => new UsageVisit((kind, note, id) => sendUsageEvent(client, desktopId, kind, note, id)), [client, desktopId]);
  useLayoutEffect(() => {
    const sync = () => visit.setCovered(covered || hasEscapeLayerAbove(escapeLayer.canvas));
    sync(); return subscribeEscapeLayers(sync);
  }, [visit, covered]);
  useLayoutEffect(() => {
    const foreground = () => visit.setForeground(!document.hidden);
    const retry = () => visit.reconnect();
    document.addEventListener('visibilitychange', foreground); window.addEventListener('online', retry);
    foreground();
    return () => { document.removeEventListener('visibilitychange', foreground); window.removeEventListener('online', retry); visit.setForeground(false); };
  }, [visit]);
  useLayoutEffect(() => { if (connected) visit.reconnect(); }, [visit, connected]);
  return visit;
}
