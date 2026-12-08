/**
 * Pure input/encoding helpers shared by the workbench service, its dispatch
 * handlers and the view projections. This module is a leaf: it must not
 * import the service, so the dispatch modules stay free of import cycles.
 */
import { HttpError } from './http/status-error';
import { parseWeeklyTime, weeklyLabel } from './core/timezone';
import type { ExecutionRef, SessionRef, ScheduleRule } from './core/types';

export function clean<T>(value: T): T { return JSON.parse(JSON.stringify(value ?? null)); }
export function text(value: unknown, key: string): string { if (typeof value !== 'string' || !value.trim()) throw new HttpError(400, `${key} 需要非空文本`); return value; }
export function optionalText(value: unknown): string | undefined { return typeof value === 'string' ? value : undefined; }
/** Page a string by Unicode code point without copying the whole string to an array. */
export function textPage(value: string, offset = 0, limit = 4000) {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 4000)
    throw new HttpError(400, 'offset 需为非负整数，limit 需为 1–4000 个 Unicode 码点');
  let totalCharacters = 0, content = '';
  for (const character of value) {
    if (totalCharacters >= offset && totalCharacters - offset < limit) content += character;
    totalCharacters++;
  }
  if (offset > totalCharacters) throw new HttpError(400, 'offset 超过文本长度');
  const end = Math.min(offset + limit, totalCharacters);
  return { content, offset, totalCharacters, offsetUnit: 'unicode-code-points' as const, ...(end < totalCharacters ? { nextOffset: end } : {}) };
}
export function isObject(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value); }
export function pick(input: Record<string, unknown>, keys: string[]) { return Object.fromEntries(keys.filter(key => key in input).map(key => [key, input[key]])); }
export function bounds(input: Record<string, unknown>) { for (const key of ['x', 'y', 'width', 'height']) if (typeof input[key] !== 'number' || !Number.isFinite(input[key])) throw new HttpError(400, `${key} 需要有效数字`); return { x: input.x as number, y: input.y as number, width: input.width as number, height: input.height as number }; }
export function iso(value: number | undefined) { return value === undefined ? undefined : new Date(value).toISOString(); }
export function errorMessage(error: unknown) { return error instanceof Error ? error.message : String(error); }
export function sessionParentId(session: SessionRef): string | undefined {
  return session.parentSessionId ?? (typeof session.parentId === 'string' ? session.parentId : undefined);
}
export function activeExecutionStatus(status: ExecutionRef['status']) { return status === 'started' || status === 'accepted' || status === 'running' || status === 'cancel-requested'; }
export function nativeExecutionStatus(reason?: string): ExecutionRef['status'] {
  if (!reason || reason === 'interrupted') return 'ambiguous'; // Native crash repair, not a user stop.
  if (reason === 'completed') return 'completed';
  if (reason === 'needs-input') return 'needs-input';
  if (['cancelled', 'canceled', 'aborted', 'blocked'].includes(reason)) return 'cancelled';
  return 'failed';
}
/** "每天 08:30" / "每 2 小时": a rule as the owner reads it. */
export function describeRule(rule: ScheduleRule): string { if (rule.every === 'once') return `一次 ${rule.at.replace('T', ' ')}（${rule.timeZone}）`; if (rule.every === 'week') return weeklyLabel(rule.weekday, rule.at); if (rule.every === 'day') return `每天 ${rule.at}`; const minutes = rule.intervalMs / 60000; return minutes >= 60 && minutes % 60 === 0 ? `每 ${minutes / 60} 小时` : minutes >= 1 ? `每 ${minutes} 分钟` : `每 ${rule.intervalMs / 1000} 秒`; }
export function parseRule(rule: string, timeZone: string): ScheduleRule {
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}$/.test(rule)) return { every: 'once', at: rule.replace(' ', 'T'), timeZone };
  if (/^\d{2}:\d{2}$/.test(rule)) return { every: 'day', at: rule, timeZone };
  const weekly = parseWeeklyTime(rule);
  if (weekly) return { every: 'week', ...weekly, timeZone };
  const match = /^every (\d+(?:\.\d+)?) (minutes?|hours?|seconds?)$/.exec(rule);
  if (!match) throw new HttpError(400, '时间规则使用 YYYY-MM-DD HH:mm、HH:mm、Fri HH:mm 或 every N minutes/hours/seconds');
  return { every: 'interval', intervalMs: Number(match[1]) * (match[2]!.startsWith('hour') ? 3600000 : match[2]!.startsWith('minute') ? 60000 : 1000) };
}

export function canvasPoint(value: unknown): { x: number; y: number } {
  if (!isObject(value) || typeof value.x !== 'number' || !Number.isFinite(value.x) || typeof value.y !== 'number' || !Number.isFinite(value.y)) throw new HttpError(400, '画布位置需要有效坐标');
  return { x: value.x, y: value.y };
}
export function skillNames(value: unknown): string[] {
  if (!Array.isArray(value) || value.some(v => typeof v !== 'string' || !v.trim())) throw new HttpError(400, 'skills 需要 skill 名称数组');
  return [...new Set(value as string[])];
}

export function conversationRoleValue(value: unknown): 'note' | 'task' { if (value !== 'note' && value !== 'task') throw new HttpError(400, 'conversationRole 必须为 note 或 task'); return value; }

/** Shared by the dispatch modules that key their handlers off input.noteId. */
export function requireNoteId(input: Record<string, unknown>): string { return text(input.noteId, 'noteId'); }

/** Convert a dynamic runtime result to the JSON value actually sent on the wire. */
export function wireValue(value: unknown): import('@dsh-workbench/runtime/internal').JsonValue {
  return JSON.parse(JSON.stringify(value ?? null));
}
