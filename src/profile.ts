/**
 * Facts about the person at the desk that every agent needs and none should
 * guess: time zone and locale. The browser reports them; agents may correct
 * them when told. Schedules and relative dates ("明天", "周五前") use them.
 */
import type { CoreStore } from './core/store';

export interface UserProfile { timeZone?: string; locale?: string; updatedAt?: number }
export const PROFILE_RECORD_KEY = 'user:profile';

export function validTimeZone(value: unknown): value is string {
  if (typeof value !== 'string' || !value.trim()) return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: value }); return true; } catch { return false; }
}

export async function readProfile(core: Pick<CoreStore, 'readRecord'>): Promise<UserProfile> {
  return (await core.readRecord<UserProfile>('records', PROFILE_RECORD_KEY))?.value ?? {};
}

/** The owner's zone; before the browser reported one, the host machine's. */
export async function userTimeZone(core: Pick<CoreStore, 'readRecord'>): Promise<string> {
  const saved = (await readProfile(core)).timeZone;
  return validTimeZone(saved) ? saved : Intl.DateTimeFormat().resolvedOptions().timeZone;
}

export async function updateProfile(core: Pick<CoreStore, 'readRecord' | 'writeRecord'>, input: Record<string, unknown>, now = Date.now()): Promise<UserProfile> {
  if (input.timeZone !== undefined && !validTimeZone(input.timeZone)) throw new Error('无效时区，请使用 IANA 名称，例如 Asia/Shanghai');
  const current = await readProfile(core);
  const next: UserProfile = { ...current,
    ...(input.timeZone !== undefined ? { timeZone: String(input.timeZone) } : {}),
    ...(typeof input.locale === 'string' && input.locale.trim() ? { locale: input.locale.trim().slice(0, 35) } : {}) };
  if (next.timeZone === current.timeZone && next.locale === current.locale) return current;
  await core.writeRecord('records', PROFILE_RECORD_KEY, { ...next, updatedAt: now });
  return { ...next, updatedAt: now };
}

/** "2026-09-25 周五 20:05（America/Denver）": what "today" means for the owner right now. */
export function localNow(timeZone: string, now = Date.now()): string {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short' }).formatToParts(new Date(now)).map(part => [part.type, part.value]));
  const weekday = ({ Mon: '周一', Tue: '周二', Wed: '周三', Thu: '周四', Fri: '周五', Sat: '周六', Sun: '周日' } as Record<string, string>)[parts.weekday!] ?? parts.weekday;
  return `${parts.year}-${parts.month}-${parts.day} ${weekday} ${parts.hour}:${parts.minute}（${timeZone}）`;
}

/** Machine-parseable "YYYY-MM-DDTHH:mm" in the owner's timeZone (matches parseHomeTodoTime). */
export function localIsoMinute(timeZone: string, now = Date.now()): string {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(now)).map(part => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}

/** Human-facing "HH:mm" when on todayDate, otherwise "YYYY-MM-DD HH:mm". */
export function localDisplayTime(timeZone: string, now = Date.now(), todayDate?: string): string {
  const iso = localIsoMinute(timeZone, now);
  return todayDate && iso.slice(0, 10) === todayDate ? iso.slice(11, 16) : `${iso.slice(0, 10)} ${iso.slice(11, 16)}`;
}
