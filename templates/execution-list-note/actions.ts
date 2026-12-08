import { z, pageInput, type NoteMutationContext, type NoteQueryContext } from '@realiz3r/worka-runtime';
import { note, taskSchema } from './model';
import { matchesTask, updateTitle } from './titles';
export { note } from './model';

export const changed = note.event({ visibility: 'public', name: 'tasks.changed', description: 'The task list changed; read its current queries.', payload: z.object({ revision: z.string() }) });
async function countTasks(ctx: Pick<NoteQueryContext<typeof note> | NoteMutationContext<typeof note>, 'db'>) {
  let cursor: string | undefined, count = 0, archivedCount = 0;
  do {
    const page = await ctx.db.page('tasks', { orderBy:{registeredAt:'desc'}, select:['archived'], ...(cursor ? {cursor} : {}) });
    count += page.items.length;
    archivedCount += page.items.filter(task => task.archived).length;
    cursor = page.next;
  } while (cursor);
  return {count,archivedCount};
}
async function recordChange(ctx: NoteMutationContext<typeof note>, added = false, archivedDelta = 0) {
  const previous = await ctx.db.get('stats', 'list');
  // An older desk has a revision but no aggregate. Do not make ordinary writes
  // scan its entire history; the count queries can read that history on demand.
  const counts = previous && previous.count === undefined ? {}
    : previous ? { count:previous.count! + Number(added), archivedCount:(previous.archivedCount ?? 0) + archivedDelta }
    : await countTasks(ctx);
  const next = { ...counts, revision: (previous?.revision ?? 0) + 1 };
  await ctx.db.put('stats', 'list', next);
  await changed.publish(ctx, { revision: String(next.revision) });
}
export const register = note.mutation({ visibility: 'public', description: 'Register a task and its existing native session. Does not start execution.',
  input: taskSchema.pick({ id: true, title: true, sessionId: true }), output: taskSchema,
}, async (ctx, input) => {
  const existing = await ctx.db.get('tasks', input.id);
  if (existing) {
    if (existing.title !== input.title || existing.sessionId !== input.sessionId) throw new Error('Task already exists; use update to change it.');
    return existing;
  }
  const { id, ...value } = input;
  await ctx.db.put('tasks', id, { ...value, registeredAt: Date.now() });
  await recordChange(ctx, true);
  return input;
});
export const update = note.mutation({ visibility: 'public', description: 'Update a task session reference. Only the user may change an existing title; use recordProgress for phase changes. Previous titles remain searchable.',
  input: taskSchema.pick({ id: true, title: true, sessionId: true, previousTitles: true }).partial({ title: true, sessionId: true }).extend({ sessionId: z.string().trim().min(1).nullable().optional() }), output: taskSchema,
}, async (ctx, input) => {
  const existing = await ctx.db.get('tasks', input.id);
  if (!existing) throw new Error('Task not found.');
  const { id, ...task } = structuredClone(existing);
  updateTitle(task, input.title ?? task.title, ctx.caller, input.previousTitles);
  if (input.sessionId === null) delete task.sessionId;
  else if (input.sessionId !== undefined) task.sessionId = input.sessionId;
  if (JSON.stringify({ id, ...task }) !== JSON.stringify(existing)) {
    await ctx.db.put('tasks', id, task);
    await recordChange(ctx);
  }
  return { id, ...task };
});
export const recordProgress = note.mutation({ visibility: 'public', description: 'Record task progress without renaming the task. Idle sessions do not prove completion.',
  input: z.object({ id: z.string().min(1), status: z.enum(['in-progress', 'completed', 'blocked']), expectedRevision: z.number().int().nonnegative(), summary: z.string().trim().min(1).max(1000).optional() }), output: taskSchema,
}, async (ctx, input) => {
  const existing = await ctx.db.get('tasks', input.id);
  if (!existing) throw new Error('Task not found.');
  if ((existing.progress?.revision ?? 0) !== input.expectedRevision) throw new Error('任务已有新进展，请刷新后重试。');
  if (existing.progress?.status === input.status && existing.progress.summary === input.summary) return existing;
  const { id, ...task } = existing;
  const value = { ...task, progress: { status: input.status, summary: input.summary, revision: input.expectedRevision + 1, updatedAt: Date.now() } };
  await ctx.db.put('tasks', id, value);
  await recordChange(ctx);
  return { id, ...value };
});
export const markRead = note.mutation({ visibility: 'private', description: 'Mark a displayed progress revision as read without hiding newer progress.',
  input: z.object({ id: z.string().min(1), revision: z.number().int().positive() }), output: taskSchema,
}, async (ctx, input) => {
  const existing = await ctx.db.get('tasks', input.id);
  if (!existing) throw new Error('Task not found.');
  if (!existing.progress || input.revision > existing.progress.revision) throw new Error('进展版本无效，请刷新后重试。');
  if ((existing.readRevision ?? 0) >= input.revision) return existing;
  const { id, ...task } = existing;
  const next = { ...task, readRevision: input.revision };
  await ctx.db.put('tasks', id, next);
  await recordChange(ctx);
  return { id, ...next };
});

async function setArchived(ctx: NoteMutationContext<typeof note>, id: string, archived: boolean) {
  const existing = await ctx.db.get('tasks', id);
  if (!existing) throw new Error('Task not found.');
  if (Boolean(existing.archived) === archived) return existing;
  const { id: _id, archivedAt: _archivedAt, ...task } = existing;
  const next = { ...task, archived, ...(archived ? { archivedAt: Date.now() } : {}) };
  await ctx.db.put('tasks', id, next);
  await recordChange(ctx, false, archived ? 1 : -1);
  return { id, ...next };
}
export const archiveTask = note.mutation({ visibility: 'private', description: 'Archive a task without changing its session or progress.',
  input: z.object({ id: z.string().min(1) }), output: taskSchema,
}, (ctx, { id }) => setArchived(ctx, id, true));
export const restoreTask = note.mutation({ visibility: 'private', description: 'Restore an archived task without starting its session.',
  input: z.object({ id: z.string().min(1) }), output: taskSchema,
}, (ctx, { id }) => setArchived(ctx, id, false));

const fields = ['title', 'previousTitles', 'sessionId', 'progress', 'readRevision', 'archived', 'archivedAt'] as const;
export const tasksSearch = note.query({ description: 'Read a bounded task page, matching current titles, previous titles and progress. An empty page with next still has later pages.',
  input: pageInput.extend({ search: z.string().default('') }), output: note.collections.tasks.pageSchema(fields),
}, async (ctx, input) => {
  const page = await ctx.db.page('tasks', { cursor: input.cursor, orderBy: { registeredAt: 'desc' }, select: fields });
  return { ...page, items: page.items.filter(task => !task.archived && matchesTask(task, input.search)) };
});
export const archivedTasks = note.query({ visibility: 'private', description: 'Read archived tasks without changing their sessions.',
  input: pageInput.extend({ search: z.string().default('') }), output: note.collections.tasks.pageSchema(fields),
}, async (ctx, input) => {
  const page = await ctx.db.page('tasks', { cursor: input.cursor, orderBy: { registeredAt: 'desc' }, select: fields });
  return { ...page, items: page.items.filter(task => task.archived && matchesTask(task, input.search)) };
});
const sourceIcon = z.discriminatedUnion('type', [
  z.object({type:z.literal('svg'),src:z.string(),monochrome:z.boolean().optional()}),
  z.object({type:z.literal('emoji'),value:z.string()}),
]);
const deskTask = taskSchema.extend({
  source:z.object({key:z.string(),noteId:z.string().optional(),itemId:z.string().optional(),name:z.string(),icon:sourceIcon.optional()}).optional(),
  historicalSummary:z.string().optional(),createdAt:z.number().optional(),updatedAt:z.number().optional(),
  inspection:z.boolean(),hasHistory:z.boolean(),reviewRequired:z.boolean(),
  preview:z.object({noteId:z.string(),key:z.string(),status:z.string()}).optional(),
  report:z.object({noteId:z.string(),runId:z.string(),summary:z.string(),status:z.string()}).optional(),
});
export const deskTasks = note.query({visibility:'private',description:'Read one task page with its retained local source and history metadata.',
  input:z.object({search:z.string().optional(),cursor:z.string().optional()}),
  output:z.object({items:z.array(deskTask),nextCursor:z.string().optional()}),
},async (ctx,input) => {
  const page = await ctx.db.page('tasks',{cursor:input.cursor,orderBy:{registeredAt:'desc'}});
  const summaries = await Promise.all(page.items.map(task=>ctx.db.get('summaries',task.id)));
  const ids = [...new Set(summaries.flatMap(summary=>summary?.sourceNoteId ? [summary.sourceNoteId] : []))];
  const sources = new Map((await Promise.all(ids.map(id=>ctx.notes.lookup({id})))).flat().map(source=>[source.id,source]));
  const items = page.items.map((task,index)=>{
    const summary = summaries[index], source = summary?.sourceNoteId ? sources.get(summary.sourceNoteId) : undefined;
    return {...task,inspection:summary?.originKind==='inspection',hasHistory:!!summary,reviewRequired:summary?.reviewRequired ?? false,...(summary ? {
      historicalSummary:summary.historicalSummary,createdAt:summary.createdAt,updatedAt:summary.updatedAt,preview:summary.preview,report:summary.report,
      source:{key:summary.sourceNoteId ? 'note:'+summary.sourceNoteId : summary.originKind==='inspection' ? 'inspection:'+summary.sourceLabel : 'direct',
        noteId:summary.sourceNoteId,itemId:summary.sourceItemId,name:source?.name ?? summary.sourceLabel ?? (summary.sourceNoteId ? '来源便笺不可用' : '直接创建'),icon:source?.icon},
    } : {})};
  });
  const search = (input.search ?? '').trim().toLowerCase();
  return {items:items.filter(task=>matchesTask(task,search) || `${task.source?.name ?? ''} ${task.historicalSummary ?? ''}`.toLowerCase().includes(search)),...(page.next ? {nextCursor:page.next} : {})};
});
export const taskList = note.query({ visibility:'public', description:'Read a bounded page of registered tasks and progress.',
  input:z.object({search:z.string().optional(),cursor:z.string().optional()}),
  output:z.object({items:z.array(taskSchema.extend({featureId:z.string().optional()})),nextCursor:z.string().optional()}),
}, async (ctx,input) => {
  const page = await ctx.db.page('tasks',{...(input.cursor ? {cursor:input.cursor} : {}),orderBy:{registeredAt:'desc'}});
  return {items:page.items.filter(task => matchesTask(task,input.search ?? '') || Boolean(input.search && task.featureId === input.search)),...(page.next ? {nextCursor:page.next} : {})};
});
export const taskLookup = note.query({ visibility:'public', description:'Read one task by its stable ID without exposing retained history.',
  input:z.object({id:z.string().min(1)}), output:taskSchema.extend({featureId:z.string().optional()}).nullable(),
}, (ctx,{id}) => ctx.db.get('tasks',id));
export const taskDetail = note.query({ description: 'Read one task by its stable id.', input: z.object({ id: z.string() }), output: taskSchema.nullable() },
  (ctx, input) => ctx.db.get('tasks', input.id));
export const taskCount = note.query({ description: 'Read the total number of registered tasks.', output: z.number().int().nonnegative() },
  async ctx => (await ctx.db.get('stats', 'list'))?.count ?? (await countTasks(ctx)).count);
export const activeTaskCount = note.query({ description: 'Read the number of tasks that are not archived.', output: z.number().int().nonnegative() },
  async ctx => { const stats = await ctx.db.get('stats', 'list'); const counts = stats?.count === undefined ? await countTasks(ctx) : {count:stats.count,archivedCount:stats.archivedCount ?? 0}; return counts.count - counts.archivedCount; });

export const historyPresence = note.query({ visibility:'private', description:'Find which displayed tasks have retained history.',
  input:z.object({ids:z.array(z.string().min(1)).max(1000)}), output:z.object({ids:z.array(z.string())}),
}, async (ctx,{ids}) => {
  const found:string[] = [];
  for (const id of new Set(ids)) if (await ctx.db.get('summaries',id)) found.push(id);
  return {ids:found};
});
export const taskHistory = note.query({ visibility:'private', description:'Read retained history for one existing task.',
  input:z.object({id:z.string().min(1)}), output:z.json().nullable(),
}, async (ctx,{id}) => {
  if (!await ctx.db.get('tasks',id)) throw Error('Task not found.');
  return (await ctx.db.get('history',id))?.details ?? null;
});

const sessionIds = z.object({sessionIds:z.array(z.string().min(1)).max(1000)});
const sessionStatus = z.object({id:z.string(),status:z.enum(['running','needs-input','idle','unavailable'])});
export const loadSessions = note.action({visibility:'private',idempotent:true,description:'Prepare native session status for the displayed tasks.',input:sessionIds,output:z.null()},async(ctx,input) => {
  for (let offset = 0; offset < input.sessionIds.length; offset += 100) {
    const result = await ctx.resources.revalidate({name:'extension.session-activity.page',input:{sessionIds:input.sessionIds.slice(offset,offset+100)}});
    if (result.error) throw Error(result.error);
  }
  return null;
});
export const sessionActivity = note.query({visibility:'private',input:sessionIds,output:z.array(sessionStatus)},async(ctx,input) => {
  const rows:z.output<typeof sessionStatus>[] = [];
  for (let offset = 0; offset < input.sessionIds.length; offset += 100) {
    const result = await ctx.resources.read({name:'extension.session-activity.page',input:{sessionIds:input.sessionIds.slice(offset,offset+100)}});
    if (result.error || !result.data) throw Error(result.error ?? '对话状态尚未就绪');
    rows.push(...z.array(sessionStatus).parse(result.data));
  }
  return rows;
});
export const sessionReplies = note.query({visibility:'private',input:z.object({sessionIds:z.array(z.string().min(1)).max(24)}),
  output:z.array(z.object({id:z.string(),state:z.enum(['ready','empty','unavailable','error']),excerpt:z.string().optional()})),
},async(ctx,input) => {
  const result = await ctx.resources.read({name:'extension.session-activity.replies',input});
  if (result.error || !result.data) throw Error(result.error ?? '对话回复尚未就绪');
  return result.data as {id:string;state:'ready'|'empty'|'unavailable'|'error';excerpt?:string}[];
});

const proposalOperation = z.object({kind:z.string(),repository:z.string(),targetRef:z.string(),expectedBase:z.string(),head:z.string().optional(),url:z.string().optional()});
const proposal = z.object({id:z.string(),operations:z.array(proposalOperation)});
export const inspectProposal = note.action({visibility:'private',idempotent:true,description:'Read the diff of a recorded local proposal without modifying the repository.',
  input:z.object({delegationId:z.string().min(1),proposalId:z.string().min(1),operationIndex:z.number().int().nonnegative()}),
  output:z.object({base:z.string(),head:z.string(),diff:z.string()}),
}, async (ctx,input) => {
  const task = await ctx.runQuery(retainedTask,{id:input.delegationId});
  const history = z.object({proposals:z.array(proposal).optional(),proposal:proposal.optional()}).parse(task);
  const proposals = history.proposals?.length ? history.proposals : history.proposal ? [history.proposal] : [];
  const operation = proposals.find(value => value.id === input.proposalId)?.operations[input.operationIndex];
  if (!operation || operation.kind !== 'git-merge' || !operation.head || !/^(?:\/|[A-Za-z]:[\\/])/.test(operation.repository)) throw Error('此提案请通过 PR 查看差异');
  const git = async (args:string[]) => {
    const result = await ctx.host.subprocess.exec({command:'git',args:['-C',operation.repository,...args],timeoutMs:10000,maxBytes:1024*1024,env:{GIT_OPTIONAL_LOCKS:'0'}});
    if (result.timedOut) throw Error('读取提案差异超时');
    if (result.truncated) throw Error('提案差异超过读取上限，请在仓库中查看');
    if (result.exitCode !== 0) throw Error(result.stderr || '无法读取提案差异');
    return result.stdout.trim();
  };
  const base = await git(['rev-parse','--verify','--end-of-options',operation.expectedBase+'^{commit}']);
  const head = await git(['rev-parse','--verify','--end-of-options',operation.head+'^{commit}']);
  return {base,head,diff:await git(['diff','--no-ext-diff','--no-textconv',base,head,'--'])};
});
export const retainedTask = note.query({visibility:'private',input:z.object({id:z.string().min(1)}),output:z.json().nullable()},
  async (ctx,{id}) => (await ctx.db.get('history',id))?.task ?? null);
