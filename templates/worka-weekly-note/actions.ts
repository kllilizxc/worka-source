import { z } from '@realiz3r/worka-runtime';
import archive from './issues.json';
import { publicationDay } from './calendar';
import { issue, note, orderedIssue } from './model';
export { note } from './model';

export const publishWeek = note.mutation({
  visibility: 'public',
  description: '发布或修订一整期 Worka 产品迭代周报。周日为稳定期号，改动引用已核对的公开主线提交。',
  input: issue, output: z.string(),
}, async (ctx, input) => {
  const edition = orderedIssue(input);
  if (edition.published > publicationDay()) throw new Error('本周还没到出版日。');
  await ctx.db.put('weeks', edition.published, edition);
  return edition.published;
});

export const loadArchive = note.mutation({
  description: '将随便笺附带的公开周报补入缺少的期号，保留已有修订。',
}, async (ctx) => {
  const today = publicationDay();
  for (const value of archive) {
    const edition = orderedIssue(issue.parse(value));
    if (edition.published <= today && !(await ctx.db.get('weeks', edition.published)))
      await ctx.db.put('weeks', edition.published, edition);
  }
});
export const triggers = note.triggers([{ id: 'published-archive', on: { type: 'install' }, run: loadArchive }]);

export const readWeek = note.query({
  visibility: 'public', description: '读最新一期或指定周日的一期，同时返回相邻已出版周报的期号。',
  input: z.object({ published: z.iso.date().optional() }),
  output: z.object({ issue: issue.nullable(), previous: z.string().nullable(), next: z.string().nullable() }),
}, async (ctx, { published }) => {
  let cursor: string | undefined;
  let next: string | null = null;
  let selected: string | undefined;
  let previous: string | null = null;
  do {
    const page = await ctx.db.page('weeks', { select: ['published'], orderBy: { published: 'desc' }, cursor });
    for (const row of page.items) {
      if (selected) { previous = row.published; break; }
      if (!published || row.published === published) selected = row.published;
      else next = row.published;
    }
    cursor = page.next;
  } while (cursor && !previous);
  return {
    issue: selected ? await ctx.db.get('weeks', selected) : null,
    previous, next: selected ? next : null,
  };
});
