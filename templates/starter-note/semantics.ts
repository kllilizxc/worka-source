export type ListKind = 'task' | 'log' | 'brief';
export type SummaryItem = { title: string; done: boolean; archived?: boolean; createdAt?: string };

/** Explicit configuration wins; recognizable names provide a fallback when it was omitted. */
export function inferKind(kind: ListKind | undefined, name: string): ListKind {
  if (kind) return kind;
  if (/\b(log|journal|records?)\b|日志|记录/i.test(name)) return 'log';
  if (/\b(brief|meeting prep|meeting preparation|meeting notes|summary)\b|简报|会议准备|会议纪要|摘要/i.test(name)) return 'brief';
  return 'task';
}
export function summarize(kind: ListKind | undefined, items: SummaryItem[], name = '') {
  items = items.filter(item => !item.archived);
  const resolved = inferKind(kind, name);
  if (resolved === 'task') return { kind: resolved, total: items.length, completed: items.filter(item => item.done).length } as const;
  if (resolved === 'log') {
    const latest = items.reduce<SummaryItem | undefined>((current, item) =>
      !current || (Date.parse(item.createdAt ?? '') || 0) >= (Date.parse(current.createdAt ?? '') || 0) ? item : current, undefined);
    return { kind: resolved, total: items.length, latest: latest?.title } as const;
  }
  const content = items.map(item => item.title).join(' · ');
  const summary = content.length > 200 ? `${content.slice(0, 200).trimEnd()}…` : content;
  return { kind: resolved, total: items.length, summary } as const;
}
