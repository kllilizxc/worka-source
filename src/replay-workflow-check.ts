import { localDate, nextDueAt } from './core/timezone';

/** Optional runner-side expectations: independent of an Agent reply or an LLM judge. */
export interface WorkflowRequirements {
  activeNotes?: number;
  dates?: { noteNameIncludes: string; textIncludes: string; weekday: number; field?: string }[];
  weeklySchedule?: { weekday: number; at: string };
  enabledConnection?: { sourceNameIncludes: string; targetNameIncludes: string };
}

export interface WorkflowObservation {
  sentAt: number;
  timeZone: string;
  limitations?: string[];
  notes: { id: string; name: string; archived?: boolean; activeVersion?: string; documents: unknown[] }[];
  connections: { enabled: boolean; archived?: boolean; nodeIds: string[]; subscriptions: { noteId: string; events: string[] }[] }[];
  schedules: { paused: boolean; draft?: boolean; when: unknown; createdAt: number; dueAt: number; target?: { action?: string; prompt?: string; query?: string; connectionId?: string } }[];
}

export interface WorkflowCheck {
  /** Evidence absent or truncated: never silently count this as a pass. */
  missing: string[];
  /** Persisted evidence contradicts the requested result. */
  failed: string[];
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function nextWeekday(sentAt: number, timeZone: string, weekday: number): string {
  const day = localDate(sentAt, timeZone);
  const date = new Date(day + 'T00:00:00Z');
  date.setUTCDate(date.getUTCDate() + (weekday - date.getUTCDay() + 7) % 7);
  return date.toISOString().slice(0, 10);
}

/** A task title and its due date must belong to the same persisted object. */
function taskDates(value: unknown, needle: string, field: string, result: string[] = []): string[] {
  if (Array.isArray(value)) {
    for (const item of value) taskDates(item, needle, field, result);
  } else if (object(value)) {
    const descriptive = ['title', 'name', 'text', 'content', 'description', 'task'].some(key =>
      typeof value[key] === 'string' && (value[key] as string).includes(needle));
    if (descriptive && typeof value[field] === 'string') result.push(value[field] as string);
    for (const child of Object.values(value)) if (child && typeof child === 'object') taskDates(child, needle, field, result);
  }
  return result;
}

/** Date-only and naive local datetime are civil dates; offset timestamps need zone conversion. */
function isExpectedDate(value: string, expected: string, timeZone: string): boolean {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const instant = Date.parse(value + 'T00:00:00Z');
    return Number.isFinite(instant) && new Date(instant).toISOString().slice(0, 10) === value && value === expected;
  }
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})?$/.exec(value);
  if (!match || Number(match[2]) > 23 || Number(match[3]) > 59 || Number(match[4] ?? 0) > 59) return false;
  if (!match[5]) return match[1] === expected;
  const instant = Date.parse(value);
  return Number.isFinite(instant) && localDate(instant, timeZone) === expected;
}

export function checkWorkflow(requirements: WorkflowRequirements, observed: WorkflowObservation): WorkflowCheck {
  const missing: string[] = [], failed: string[] = [];
  if (!observed || !Array.isArray(observed.notes) || !Array.isArray(observed.connections)
    || !Array.isArray(observed.schedules)) return { missing: ['持久化工作流证据格式无效'], failed };
  if (observed.limitations?.length) missing.push('持久化读取不完整：' + observed.limitations.join('; '));
  if (!Number.isFinite(observed.sentAt) || !observed.timeZone) return { missing: ['发送时间或用户时区缺失'], failed };
  try { localDate(observed.sentAt, observed.timeZone); }
  catch { return { missing: ['用户时区无法解释'], failed }; }
  if (requirements.activeNotes !== undefined) {
    const count = observed.notes.filter(note => !!note.activeVersion && !note.archived).length;
    if (count < requirements.activeNotes) failed.push('实际已启用便笺不足：' + count + '/' + requirements.activeNotes);
  }
  for (const required of requirements.dates ?? []) {
    const expected = nextWeekday(observed.sentAt, observed.timeZone, required.weekday);
    const notes = observed.notes.filter(note => note.name.includes(required.noteNameIncludes) && !!note.activeVersion && !note.archived);
    const dates = notes.flatMap(note => note.documents.flatMap(doc => taskDates(doc, required.textIncludes, required.field ?? 'dueDate')));
    const label = required.textIncludes + ' 截止 ' + expected;
    if (!notes.length) missing.push(label + '：没有匹配的已启用便笺');
    else if (!dates.length) missing.push(label + '：未找到对应记录及其日期字段');
    else if (!dates.some(value => isExpectedDate(value, expected, observed.timeZone)))
      failed.push(label + '：实际 ' + dates.join('、'));
  }
  if (requirements.enabledConnection) {
    const source = observed.notes.find(note => !!note.activeVersion && !note.archived && note.name.includes(requirements.enabledConnection!.sourceNameIncludes));
    const target = observed.notes.find(note => !!note.activeVersion && !note.archived && note.name.includes(requirements.enabledConnection!.targetNameIncludes));
    if (!source || !target) missing.push('自动连线：来源或目标便笺未启用');
    else if (!observed.connections.some(connection => connection.enabled && !connection.archived
      && connection.nodeIds.includes(source.id) && connection.nodeIds.includes(target.id)
      && connection.subscriptions.some(subscription => subscription.noteId === source.id && subscription.events.length > 0)))
      failed.push('自动连线：没有启用的同成员事件订阅');
  }
  if (requirements.weeklySchedule) {
    const { weekday, at } = requirements.weeklySchedule;
    const candidates = observed.schedules.filter(schedule => object(schedule.when) && schedule.when.every === 'week'
      && schedule.when.weekday === weekday && schedule.when.at === at && schedule.when.timeZone === observed.timeZone);
    if (!candidates.length) missing.push('计划：未保存用户时区的每周 ' + weekday + ' ' + at);
    else if (!candidates.some(schedule => {
      if (schedule.paused || schedule.draft || !schedule.target || !(schedule.target.action || schedule.target.prompt
        || schedule.target.query || schedule.target.connectionId)) return false;
      try {
        const start = Math.max(schedule.createdAt, observed.sentAt);
        return Number.isFinite(schedule.dueAt) && schedule.dueAt === nextDueAt(schedule.when as Parameters<typeof nextDueAt>[0], start);
      } catch { return false; }
    })) failed.push('计划：已暂停、没有实际目标，或下一次触发不是预期当地时间');
  }
  return { missing, failed };
}
