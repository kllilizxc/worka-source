import type { RecordChange } from '../core/types';
import { Subscribers } from '../lifecycle/registrations';

/** Multiple extensions may observe the same host lifecycle; none is the host's authority. */
export interface SessionLifecycleSubscriber {
  sessionContinued?(fromSessionId: string, sessionId: string): Promise<void>;
  syncSessionTitle?(sessionId: string, title?: string): Promise<void>;
  ensureContext?(sessionId: string): Promise<void>;
  trackRun?(sessionId: string, requestId: string): Promise<void>;
  reconcileRun?(sessionId: string): Promise<void>;
  executionChanged?(change: RecordChange): Promise<void>;
}
export class SessionLifecyclePort {
  private readonly subscribers = new Subscribers<SessionLifecycleSubscriber>('session lifecycle');
  get available() { return this.subscribers.available; }
  get busy(): boolean { return this.subscribers.inFlightCount > 0; }
  subscribe(subscriber: SessionLifecycleSubscriber) { return this.subscribers.register(subscriber); }
  sessionContinued(fromSessionId: string, sessionId: string) { return this.subscribers.notify(subscriber => subscriber.sessionContinued?.(fromSessionId, sessionId)); }
  syncSessionTitle(sessionId: string, title?: string) { return this.subscribers.notify(subscriber => subscriber.syncSessionTitle?.(sessionId, title)); }
  ensureContext(sessionId: string) { return this.subscribers.notify(subscriber => subscriber.ensureContext?.(sessionId)); }
  trackRun(sessionId: string, requestId: string) { return this.subscribers.notify(subscriber => subscriber.trackRun?.(sessionId, requestId)); }
  reconcileRun(sessionId: string) { return this.subscribers.notify(subscriber => subscriber.reconcileRun?.(sessionId)); }
  executionChanged(change: RecordChange) { return this.subscribers.notify(subscriber => subscriber.executionChanged?.(change)); }
}
