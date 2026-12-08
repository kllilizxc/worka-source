import { createHash } from 'node:crypto';
import type { SessionSummary } from './protocol';
import type { CoreStore } from './core/store';
import type { HarnessAdapter } from './harness';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { workaMarker, workaSource } from './message-source';
import type { SessionSeq } from '@deepseek-ai/dsh-session';
import type { Context } from '@deepseek-ai/cordis';
import { isEnglish } from './generation-locale';
import { readProfile, validTimeZone } from './profile';
import { extractInjectableSessionUris } from './session-reference-filter';

type Ports = {
  core: Pick<CoreStore, 'getNote' | 'readRecord'>;
  native: Pick<HarnessAdapter, 'logger'>;
  lookup(references: string[], sessionId: string): Promise<SessionSummary[]>;
};
const deadlineMs = 100;
const uriPattern = /[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s<>"'`]+/g;
const label = (text: string | undefined, fallback: string) => (text ?? '').replace(uriPattern, '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120) || fallback;
const safeId = (id: string) => /^[a-zA-Z0-9_.:-]+$/.test(id) && !id.includes('://');
function date(value: number | string | undefined, timeZone: string): string {
  const at = typeof value === 'string' ? Date.parse(value) : value;
  if (at === undefined || !Number.isFinite(at)) return '—';
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(at).map(part => [part.type, part.value]));
  return `${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
}

/** Prepare a bounded hint without changing the submitted message or its receipt. */
export async function injectSessionReferences(ports: Ports, sessionId: string, content: string, locale?: string): Promise<{marker: string; text: string} | undefined> {
  const task = async () => {
    const references = extractInjectableSessionUris(content).slice(0, 20);
    if (!references.length) return;
    const candidates = (await ports.lookup(references, sessionId)).filter(row => safeId(row.id) && (!row.reference || safeId(row.reference.matchedSessionId))).slice(0, 3);
    if (!candidates.length) return;
    const profile = await readProfile(ports.core);
    const timeZone = validTimeZone(profile.timeZone) ? profile.timeZone : Intl.DateTimeFormat().resolvedOptions().timeZone;
    const english = isEnglish(locale ?? profile.locale);
    const lines = await Promise.all(candidates.map(async (candidate, index) => {
      const note = candidate.noteId ? (await ports.core.getNote(candidate.noteId))?.value : undefined;
      const title = label(candidate.title, english ? 'Untitled session' : '未命名会话');
      const noteName = note ? label(note.name, english ? 'Untitled note' : '未命名便笺') : undefined;
      const first = date(candidate.reference?.firstAt, timeZone), updated = date(candidate.updatedAt, timeZone);
      const matched = candidate.reference?.matchedSessionId;
      return english
        ? `${index + 1}. ${candidate.id} “${title}”${noteName ? ` · Note “${noteName}”` : ''} · First seen ${first} · Last active ${updated}${matched && matched !== candidate.id ? ` (match is in session ${matched})` : ''}`
        : `${index + 1}. ${candidate.id} 「${title}」${noteName ? ` · 便笺「${noteName}」` : ''} · 首次出现 ${first} · 最近活动 ${updated}${matched && matched !== candidate.id ? `（匹配位于子会话 ${matched}）` : ''}`;
    }));
    const header = english
      ? "[Worka] Links in this message also appear in these earlier sessions. This is only a link match, not proof of the same task; read with session.get if you need context; don't resume or repeat work because of it."
      : '[Worka] 本条消息中的链接也出现在以下较早的会话中。这只是链接匹配，不代表同一任务；如需上下文，用 session.get 读取，不要据此自动接续或重复执行。';
    const marker = 'workbench/session-refs/' + createHash('sha256').update(JSON.stringify(candidates.map(row => row.id).sort())).digest('hex');
    return { marker, text: [header, ...lines].join('\n') };
  };
  try {
    return await task();
  } catch (error) {
    ports.native.logger.warn(`Session reference context unavailable: ${String(error)}`);
  }
}

/** Join the already-claimed user input and its hint in one native model step.
 * The queue takes one next-turn message at a time, so a separate queued hint
 * would run as its own turn and could leak into an earlier running request. */
export function installSessionReferenceStep(ctx: Context, ports: {
  core: Pick<CoreStore, 'getSession'>;
  native: Pick<HarnessAdapter, 'logger'>;
  discoverSession?(agent: import('@deepseek-ai/dsh-agent').Agent, messages: readonly import('@deepseek-ai/dsh-session').UserMessage[], signal: AbortSignal): Promise<void>;
  input(sessionId: string, message: import('@deepseek-ai/dsh-session').UserMessage): Promise<{text: string; locale?: string} | undefined>;
  prepare(sessionId: string, text: string, locale?: string): Promise<{marker: string; text: string} | undefined>;
}): () => void {
  return ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next();
    if (decision.kind !== 'enter') return decision;
    const userMessages = payload.messages.filter(message => message.source.kind === 'user');
    if (!userMessages.length) return decision;
    const id = String(payload.agent.id);
    const deadline = performance.now() + deadlineMs;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const cancellation = new AbortController();
    const signal = AbortSignal.any([payload.signal, cancellation.signal]);
    let reportedTimeout = false;
    const timedOut = () => {
      if (!reportedTimeout && !payload.signal.aborted) {
        reportedTimeout = true;
        ports.native.logger.warn('Session reference context unavailable: timed out');
      }
      cancellation.abort();
    };
    const expired = () => {
      if (payload.signal.aborted) return true;
      if (performance.now() >= deadline) { timedOut(); return true; }
      return false;
    };
    try {
      const pending = (async () => {
        let session = (await ports.core.getSession(id))?.value;
        if (!session && ports.discoverSession) {
          signal.throwIfAborted();
          await ports.discoverSession(payload.agent, userMessages, signal);
          signal.throwIfAborted();
          session = (await ports.core.getSession(id))?.value;
        }
        if (!session || session.purpose) return;
        return Promise.all(userMessages.map(async message => {
          const input = await ports.input(id, message);
          if (!input) return { messageId: message.id };
          return { messageId: message.id, hint: await ports.prepare(id, input.text, input.locale ?? session.locale) };
        }));
      })();
      const hints = await Promise.race([pending, new Promise<undefined>(resolve => { timeout = setTimeout(() => { timedOut(); resolve(undefined); }, deadlineMs); })]);
      if (!hints || expired()) return decision;
      const byId = new Map(hints.map(item => [item.messageId, item.hint]));
      const needed = new Set(decision.messages.flatMap(message => {
        const marker = byId.get(message.id)?.marker;
        return marker ? [marker] : [];
      }));
      if (!needed.size) return decision;
      // eventAt reads one immutable event without copying the whole live log.
      // Check the wall clock while scanning, and fail closed if the complete
      // history cannot be checked before the same admission deadline.
      const session = payload.agent.session;
      const found = new Set<string>();
      const through = session.seq;
      for (let seq = 0; seq < through && needed.size; seq++) {
        if (expired()) return decision;
        const event = session.eventAt(seq as SessionSeq);
        if (!event) return decision;
        const messages = event.type === 'user/message' ? [event.data]
          : event.type === 'agent/inbox/spliced' ? event.data.inserted : [];
        for (const message of messages) {
          if (expired()) return decision;
          const marker = workaMarker(message.source);
          if (marker && needed.has(marker) && Array.isArray(message.content)) {
            needed.delete(marker); found.add(marker);
          }
        }
      }
      if (expired()) return decision;
      const seen = new Set<string>();
      const messages = [] as typeof decision.messages;
      for (const message of decision.messages) {
        if (expired()) return decision;
        const hint = byId.get(message.id);
        if (hint && !seen.has(hint.marker) && !found.has(hint.marker)) {
          seen.add(hint.marker);
          messages.push(createUserMessage({ content: [{ type: 'text', text: hint.text }], source: workaSource(hint.marker) }));
        }
        messages.push(message);
      }
      if (expired()) return decision;
      return { ...decision, messages };
    } catch (error) {
      ports.native.logger.warn(`Session reference context unavailable: ${String(error)}`);
      return decision;
    } finally { cancellation.abort(); if (timeout) clearTimeout(timeout); }
  });
}
