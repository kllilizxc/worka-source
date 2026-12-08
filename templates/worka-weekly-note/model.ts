import { defineNote, z } from '@realiz3r/worka-runtime';
import { weekBeginning } from './calendar';

const change = z.object({
  date: z.iso.date(),
  title: z.string().trim().min(1),
  detail: z.string().trim().min(1),
  commit: z.string().regex(/^[a-f0-9]{40}$/),
});
export const issue = z.object({
  published: z.iso.date(),
  headline: z.string().trim().min(1),
  changes: z.array(change).min(1),
});
export type WeeklyIssue = z.infer<typeof issue>;

export function orderedIssue(value: WeeklyIssue): WeeklyIssue {
  const start = weekBeginning(value.published);
  if (new Date(value.published).getUTCDay() !== 0) throw new Error('请用这一周周日的日期作为期号。');
  if (value.changes.some((item) => item.date < start || item.date > value.published))
    throw new Error('每项改动的日期都要在这一期的周一到周日之间。');
  if (new Set(value.changes.map((item) => item.commit)).size !== value.changes.length)
    throw new Error('这一期里有两项指向同一个提交。');
  return { ...value, changes: value.changes.toSorted((a, b) => a.date.localeCompare(b.date)) };
}

export const note = defineNote({
  collections: { weeks: { schema: issue, indexes: [['published']] } },
  records: [{ collection: 'weeks', id: '/id', label: '/headline', route: { path: '/weeks/:recordId', param: 'recordId' } }],
});
