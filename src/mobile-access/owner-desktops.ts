import {
  OWNER_DESKTOP_PROTOCOL_VERSION,
  OWNER_DESKTOP_ROUTES,
  mascotState,
  type MascotState,
  type NoteWidgetInput,
  type NotificationReplyInput,
  type OwnerNoteWidgetSnapshot,
  type OwnerPendingNotification,
  type OwnerWidgetNoteEntry,
} from '../owner-desktop-contract';
import { createHash } from 'node:crypto';
import { activeHomeSession } from '../home-settings';
import { homeAuthoredNotificationOwner, noticeEnded } from '../notification-semantics';
import type { NotificationRecord, SessionRef } from '../core/types';
import type { CoreStore } from '../core/store';
import type { SessionSummary } from '../protocol';

/** Supply these operations from the current Worka host. The existing native
 * gateway uses withOwnerDesktop after its request checks. This is deliberately
 * not a standalone HTTP route or a replacement pairing authority. */
export interface OwnerDesktopPorts {
  readonly instanceId: string;
  list(signal: AbortSignal): Promise<readonly { id: string; name: string; archived?: boolean }[]>;
  create(name: string, signal: AbortSignal): Promise<{ id: string }>;
  notes?(signal: AbortSignal): Promise<readonly OwnerWidgetNoteEntry[]>;
  noteWidget?(input: NoteWidgetInput, signal: AbortSignal): Promise<Omit<OwnerNoteWidgetSnapshot, 'desktopProtocolVersion' | 'instanceId'>>;
  notifications?(signal: AbortSignal): Promise<readonly OwnerPendingNotification[]>;
  mascot?(desktopId: string, signal: AbortSignal): Promise<MascotState>;
  reply?(input: NotificationReplyInput, signal: AbortSignal): Promise<void>;
}
export class OwnerDesktopInputError extends Error { readonly code = 400; }
export class NotificationReplyUnavailable extends Error { readonly code = 409; }
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

export function ownerDesktopRoute(path: string) {
  return Object.values(OWNER_DESKTOP_ROUTES).some(route => route === path);
}

type ConversationService = {
  core?: Partial<Pick<CoreStore, 'readRecord' | 'getSession' | 'getExecutionReceipt'>>;
  sessionView?(session: SessionRef): SessionSummary;
  dispatch(method: string, input: Record<string, unknown>, caller: {kind: 'user'}, signal?: AbortSignal): Promise<unknown>;
};

/** Both paired and cookie-authenticated clients resolve the same durable conversation on the host. */
export function ownerConversationPorts(service: ConversationService): Pick<OwnerDesktopPorts, 'mascot' | 'reply'> {
  const core = service.core;
  if (!core?.readRecord || !core.getSession) return {};
  const reader = {readRecord: core.readRecord.bind(core), getSession: core.getSession.bind(core)};
  return {
    async mascot(desktopId, signal) {
      const home = await activeHomeSession(reader, desktopId);
      signal.throwIfAborted();
      if (!home) return mascotState();
      if (!service.sessionView) throw new Error('会话状态暂不可用');
      return mascotState(service.sessionView(home));
    },
    async reply(input, signal) {
      const {instanceId, desktopId, sessionId, notificationId, occurrenceId, text} = input;
      const requestId = 'notification-reply:' + createHash('sha256')
        .update(JSON.stringify([instanceId, desktopId, sessionId, notificationId, occurrenceId, text])).digest('hex');
      const row = (await reader.readRecord<NotificationRecord>('notifications', notificationId))?.value;
      const owner = row && !noticeEnded(row) && row.occurrenceId === occurrenceId
        ? await homeAuthoredNotificationOwner(reader, row) : undefined;
      if (!owner || owner.desktopId !== desktopId || owner.sessionId !== sessionId) {
        // An acknowledgement may have been lost after the next occurrence replaced this one.
        // Only the normal send path may confirm an already admitted, identical message.
        const prior = await core.getExecutionReceipt?.(requestId);
        if (prior?.sessionId !== sessionId) throw new NotificationReplyUnavailable('这条通知已变化，请打开原对话');
      }
      signal.throwIfAborted();
      const receipt = await service.dispatch('session.send', {sessionId, desktopId, content: text, requestId}, {kind: 'user'}, signal) as {accepted?: boolean};
      if (receipt?.accepted !== true) throw new NotificationReplyUnavailable('回复尚未送入对话');
    },
  };
}

/** Caller admission is owned by the existing gateway's exact Host, native-only
 * transport header, bearer and revocable owner lease checks. No bearer is read,
 * stored or accepted here, and callers must not mount this without those gates. */
export async function dispatchOwnerDesktop(
  path: string,
  input: unknown,
  ports: OwnerDesktopPorts,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  if (!object(input) || !ports.instanceId) throw new OwnerDesktopInputError('桌面请求无效');
  if (path === OWNER_DESKTOP_ROUTES.list) {
    if (Object.keys(input).length) throw new OwnerDesktopInputError('桌面目录不接受额外字段');
    const rows = await ports.list(signal); signal.throwIfAborted();
    return { desktopProtocolVersion: OWNER_DESKTOP_PROTOCOL_VERSION, instanceId: ports.instanceId,
      desktops: rows.map(row => ({ id: row.id, name: row.name, archived: row.archived === true })) };
  }
  if (path === OWNER_DESKTOP_ROUTES.create) {
    if (Object.keys(input).join() !== 'name' || typeof input.name !== 'string' || !input.name.trim() || input.name.trim().length > 120) throw new OwnerDesktopInputError('请填写不超过 120 字的桌面名称');
    const created = await ports.create(input.name.trim(), signal); signal.throwIfAborted();
    return { desktopProtocolVersion: OWNER_DESKTOP_PROTOCOL_VERSION, instanceId: ports.instanceId, desktopId: created.id };
  }
  if (path === OWNER_DESKTOP_ROUTES.notifications) {
    if (Object.keys(input).length) throw new OwnerDesktopInputError('通知列表请求不接受额外字段');
    const rows = ports.notifications ? await ports.notifications(signal) : [];
    signal.throwIfAborted();
    return { desktopProtocolVersion: OWNER_DESKTOP_PROTOCOL_VERSION, instanceId: ports.instanceId, notifications: [...rows] };
  }
  if (path === OWNER_DESKTOP_ROUTES.notes) {
    const keys = Object.keys(input);
    if (keys.length > 1 || (keys.length === 1 && keys[0] !== 'instanceId')) throw new OwnerDesktopInputError('便笺目录请求不接受额外字段');
    if ('instanceId' in input && input.instanceId !== ports.instanceId) throw new OwnerDesktopInputError('连接或桌面无效');
    const rows = ports.notes ? await ports.notes(signal) : [];
    signal.throwIfAborted();
    return { desktopProtocolVersion: OWNER_DESKTOP_PROTOCOL_VERSION, instanceId: ports.instanceId, notes: [...rows] };
  }
  if (path === OWNER_DESKTOP_ROUTES.noteWidget) {
    const identity = (s: unknown, max: number): s is string =>
      typeof s === 'string' && s.length > 0 && s.length <= max && !/[\u0000-\u001f\u007f]/.test(s);
    const allowed = new Set(['instanceId', 'desktopId', 'noteId', 'knownRevision']);
    if (Object.keys(input).some(key => !allowed.has(key))) throw new OwnerDesktopInputError('小组件便笺请求字段无效');
    const { instanceId, desktopId, noteId, knownRevision } = input;
    if (instanceId !== ports.instanceId || !identity(desktopId, 256) || !identity(noteId, 256)) {
      throw new OwnerDesktopInputError('连接、桌面或便笺无效');
    }
    if (knownRevision !== undefined && !identity(knownRevision, 128)) {
      throw new OwnerDesktopInputError('小组件版本参数无效');
    }
    if (!ports.noteWidget) {
      return { desktopProtocolVersion: OWNER_DESKTOP_PROTOCOL_VERSION, instanceId: ports.instanceId, desktopId, noteId, status: 'unavailable' as const };
    }
    const snapshot = await ports.noteWidget(
      { instanceId, desktopId, noteId, ...(knownRevision !== undefined ? { knownRevision } : {}) },
      signal,
    );
    signal.throwIfAborted();
    return { desktopProtocolVersion: OWNER_DESKTOP_PROTOCOL_VERSION, instanceId: ports.instanceId, ...snapshot };
  }
  if (path === OWNER_DESKTOP_ROUTES.reply || path === OWNER_DESKTOP_ROUTES.mascot) {
    const identity = (s: unknown, max: number): s is string =>
      typeof s === 'string' && s.length > 0 && s.length <= max && !/[\u0000-\u001f\u007f]/.test(s);
    const {instanceId, desktopId, sessionId, notificationId, occurrenceId, text} = input;
    if (instanceId !== ports.instanceId || !identity(desktopId, 1024)) throw new OwnerDesktopInputError('连接或桌面无效');
    const base = {desktopProtocolVersion: OWNER_DESKTOP_PROTOCOL_VERSION, instanceId, desktopId};
    if (path === OWNER_DESKTOP_ROUTES.mascot) {
      if (Object.keys(input).length !== 2 || !ports.mascot) throw new OwnerDesktopInputError('无效的吉祥物请求');
      return {...base, mascot: await ports.mascot(desktopId, signal)};
    }
    if (Object.keys(input).length !== 6 || !ports.reply || !identity(sessionId, 512) ||
        !identity(notificationId, 512) || !identity(occurrenceId, 512) ||
        typeof text !== 'string' || !text.trim() || text.length > 2000 || text.includes('\0')) {
      throw new OwnerDesktopInputError('请发送 1 到 2000 字的文字回复');
    }
    await ports.reply({instanceId, desktopId, sessionId, notificationId, occurrenceId, text:text.trim()}, signal);
    return {...base, accepted:true};
  }
  throw new OwnerDesktopInputError('未知的桌面请求');
}

export interface OwnerDesktopAuthority {
  acquire(token: unknown, operation: { kind: 'workspace' }): Promise<{
    readonly principal: { kind: string; workspaceId?: string };
    readonly signal: AbortSignal;
    release(): void;
  }>;
}
export class OwnerDesktopAccessError extends Error { readonly code = 403; }

/** Reuses the existing authority's revocable lease rather than inventing owner
 * credentials or relying on a browser cookie. Invoke after the native gateway's
 * Host/Origin/header/body checks, before its separate legacy withOwner switch. */
export async function withOwnerDesktop(authority: OwnerDesktopAuthority, bearer: unknown, path: string, input: unknown, ports: OwnerDesktopPorts, signal: AbortSignal) {
  signal.throwIfAborted();
  const lease = await authority.acquire(bearer, { kind: 'workspace' });
  try {
    if (lease.principal.kind !== 'owner-device' || lease.principal.workspaceId !== ports.instanceId) throw new OwnerDesktopAccessError('桌面不属于已授权的电脑');
    const admitted = AbortSignal.any([signal, lease.signal]); admitted.throwIfAborted();
    return await dispatchOwnerDesktop(path, input, ports, admitted);
  } finally { lease.release(); }
}
