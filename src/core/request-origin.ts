/**
 * Which device caused the current work. Recorded on writes and run events so
 * a shared desktop can show who did what; it is never used to authorize.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { RecordWriteOptions } from './types';

export interface RequestHandoffCause {
  connectionId?: string;
  sessionId: string;
  requestId?: string;
}

const context = new AsyncLocalStorage<{
  device?: string;
  caller?: { value?: 'user'; active: boolean };
  handoff?: { value?: RequestHandoffCause; active: boolean };
}>();
const DEVICE = /^[A-Za-z0-9_-]{1,64}$/;

/** Accept only short opaque ids; anything else is treated as unknown. */
export function deviceId(value: unknown): string | undefined {
  const text = Array.isArray(value) ? value[0] : value;
  return typeof text === 'string' && DEVICE.test(text) ? text : undefined;
}

export function withDevice<T>(device: string | undefined, fn: () => T): T {
  return device ? context.run({ ...context.getStore(), device }, fn) : fn();
}

/** The caller belongs to this request, not to the subscriber that later observes it. */
export async function withRequestCaller<T>(caller: 'user' | undefined, fn: () => Promise<T>, handoff?: RequestHandoffCause): Promise<T> {
  const lease = { value: caller, active: true };
  const handoffLease = { value: handoff ?? currentRequestHandoff(), active: true };
  try { return await context.run({ ...context.getStore(), caller: lease, handoff: handoffLease }, fn); }
  finally { lease.active = false; handoffLease.active = false; }
}

export function currentRequestCaller(): 'user' | undefined {
  const caller = context.getStore()?.caller;
  return caller?.active ? caller.value : undefined;
}

export function currentRequestHandoff(): RequestHandoffCause | undefined {
  const handoff = context.getStore()?.handoff;
  return handoff?.active ? handoff.value : undefined;
}

export function currentDevice(): string | undefined {
  return context.getStore()?.device;
}

/** Add the current device to a write's origin without changing its chain. */
export function originWithDevice(origin: RecordWriteOptions['origin']): RecordWriteOptions['origin'] {
  const device = origin?.device ?? currentDevice();
  if (!device) return origin;
  return { chain: origin?.chain ?? [], ...(origin?.deliveryId ? { deliveryId: origin.deliveryId } : {}), device };
}
