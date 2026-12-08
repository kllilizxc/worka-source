import { sha256, z } from '@realiz3r/worka-runtime';
import { note, todoWorkKindSchema, type TodoItem } from './model';
import { business, getItem, insertItem, saveItem, type WriteContext } from './state';
import { createTodoItem } from './collaboration';
import { appendProgress } from './progress-store';
import { followUpBasisSchema, followUpNextSchema, followUpSourceSchema, type FollowUp, type FollowUpSource } from './follow-up-contract';
import { activeFollowUp as active, wakeFollowUp as wake, followUpUserRequest } from './follow-up-events';
export { followUpRequested } from './follow-up-events';

const identity = (source: Pick<FollowUpSource, 'noteId' | 'recordId'>) => JSON.stringify([source.noteId, source.recordId]);
const sourceVersion = (source: FollowUpSource) => JSON.stringify([source.noteId, source.recordId, source.revision]);
const sourceKey = (source: FollowUpSource) => 'follow-up:' + sha256(identity(source));
const receiptKey = (source: FollowUpSource) => 'follow-up-version:' + sha256(sourceVersion(source));
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const resultSchema = z.object({ itemId: z.string(), revision: z.string(), version: z.number(), ownerConnectionId: z.string(), claimed: z.boolean(), updated: z.boolean(), paused: z.boolean() });

function mayClaim(ctx: WriteContext, ownerConnectionId: string) {
  const connectionId = ctx.caller.skillCause?.chain.at(-1);
  if (connectionId ? connectionId !== ownerConnectionId : !['user', 'iframe'].includes(ctx.caller.kind))
    throw Error('接手须由主责连线本人或用户发起，来源消息不能指定负责人');
}
function mayUpdate(ctx: WriteContext, item: TodoItem) {
  if (followUpUserRequest(ctx)) return;
  const connectionId = ctx.caller.skillCause?.chain.at(-1);
  if (connectionId === item.followUp?.ownerConnectionId || ctx.caller.sessionId && item.sessions?.some(link => !link.archived && link.sessionId === ctx.caller.sessionId)) return;
  throw Error('只有原主责连线或已关联的执行会话可以更新；后到连线只能补材料');
}
function result(item: TodoItem, revision: string, claimed: boolean, updated: boolean) {
  const followUp = item.followUp!;
  return { itemId: item.id, revision, version: followUp.version, ownerConnectionId: followUp.ownerConnectionId, claimed, updated, paused: followUp.paused };
}

export const claimFollowUp = note.mutation({ visibility: 'public', description: '按已核对的原事项或来源引用原子认领；同一来源版本只补一次，后到连线保留原负责人和原会话。references 必须有原线程、记录号等可交叉核对证据，不能按标题猜测。',
  input: z.object({ itemId: z.string().min(1).optional(), title: z.string().trim().min(1), description: z.string().optional(), workKind: todoWorkKindSchema.optional(),
    ownerConnectionId: z.string().min(1), source: followUpSourceSchema, references: z.array(followUpSourceSchema).max(32).optional(),
    basis: followUpBasisSchema, deliverable: z.string().trim().min(1) }),
  output: resultSchema, objectRef: '/itemId', revision: '/revision',
}, async (ctx, input) => {
  mayClaim(ctx, input.ownerConnectionId);
  const incoming = new Map<string, FollowUpSource>();
  for (const source of [input.source, ...input.references ?? [], input.basis.reference])
    if (!incoming.has(sourceVersion(source))) incoming.set(sourceVersion(source), source);
  const ids = new Set<string>(input.itemId ? [input.itemId] : []);
  for (const source of incoming.values()) {
    const pointer = await ctx.db.get('imports', sourceKey(source));
    if (pointer && await ctx.db.get('items', pointer.itemId)) ids.add(pointer.itemId);
  }
  if (ids.size > 1) throw Error('来源引用指向多个事项，请核对原记录，不能自动合并');
  const id = [...ids][0], row = id ? await getItem(ctx, id) : null;
  let item = row ? business(row) : undefined;
  const claimed = !item?.followUp;
  // Revisions are opaque: arrival order cannot establish which source version
  // is newer. Keep each seen reference instead of replacing another version.
  const sources = new Map((item?.followUp?.sources ?? []).map(source => [sourceVersion(source), source]));
  let changed = false;
  for (const source of incoming.values()) {
    const receipt = await ctx.db.get('imports', receiptKey(source));
    if (receipt?.itemId === item?.id && sources.has(sourceVersion(source))) continue;
    sources.set(sourceVersion(source), source); changed = true;
  }
  if (item?.followUp && !changed) return result(item, String(row!.revision), false, false);
  const followUp: FollowUp = item?.followUp ? { ...item.followUp, sources: [...sources.values()], version: item.followUp.version + 1 } : {
    ownerConnectionId: input.ownerConnectionId, version: 1, paused: false, basis: input.basis, deliverable: input.deliverable,
    sources: [...sources.values()], evidence: [], next: { kind: 'ready', description: '核对接手依据与约定交付，继续当前可做的步骤' },
  };
  let revision: string;
  if (item) { item = { ...item, followUp }; revision = await saveItem(ctx, item, item.id); }
  else {
    const created = await insertItem(ctx, { ...createTodoItem({ title: input.title, description: input.description, workKind: input.workKind,
      source: { kind: 'note', noteId: input.source.noteId, itemId: input.source.recordId, taskKey: identity(input.source), label: input.source.label, url: input.source.url } },
      { id: '', createdAt: new Date().toISOString() }), followUp });
    item = created.item; revision = created.revision;
  }
  item = business(await getItem(ctx, item.id));
  for (const source of incoming.values()) {
    await ctx.db.put('imports', sourceKey(source), { itemId: item.id });
    await ctx.db.put('imports', receiptKey(source), { itemId: item.id });
  }
  await wake(ctx, item, revision, claimed ? 'claimed' : 'evidence');
  return result(item, revision, claimed, true);
});

/** The scheduler invokes the original note mutation; no parallel timer queue. */
export const followUpDue = note.mutation({ visibility: 'private',
  input: z.object({ itemId: z.string(), version: z.number().int().positive(), at: z.number().int().nonnegative() }),
  output: z.object({ fired: z.boolean() }),
}, async (ctx, input) => {
  const row = await ctx.db.get('items', input.itemId), item = row ? business(row) : null;
  if (!item || !active(item) || item.followUp!.version !== input.version) return { fired: false };
  const next = item.followUp!.next;
  if ((next.kind !== 'waiting' && next.kind !== 'review') || next.at !== input.at || input.at > Date.now()) return { fired: false };
  const updated: TodoItem = { ...item, followUp: { ...item.followUp!, version: item.followUp!.version + 1,
    next: { kind: 'ready', description: next.description } } };
  const revision = await saveItem(ctx, updated, item.id);
  await wake(ctx, updated, revision, 'due');
  return { fired: true };
});

export const recordFollowUp = note.mutation({ visibility: 'public', description: '核对原事项后以 expectedRevision 写回下一步、材料/回执等待条件、一次性复查时间或暂停；完成须有实际成果引用。先写回，再决定何时告知用户。',
  input: z.object({ itemId: z.string(), expectedRevision: z.string().min(1), next: followUpNextSchema.optional(), paused: z.boolean().optional(),
    deliverable: z.string().trim().min(1).optional(), evidence: z.array(followUpSourceSchema).max(32).optional(), conclusion: z.string().trim().min(1).optional() }),
  output: resultSchema, objectRef: '/itemId', revision: '/revision',
}, async (ctx, input) => {
  const row = await getItem(ctx, input.itemId), item = business(row), current = item.followUp;
  if (!current) throw Error('这项待办尚未认领跟进');
  if (input.expectedRevision !== String(row.revision)) throw Error('待办版本已变化，请重新读取');
  mayUpdate(ctx, item);
  if (current.paused && input.paused === false && !['user','iframe'].includes(ctx.caller.kind)
    && !(ctx.caller.userOrigin === true && current.pausedAt !== undefined
      && ctx.caller.userRequestStartedAt !== undefined && ctx.caller.userRequestStartedAt > current.pausedAt))
    throw Error('这项工作已暂停，需要用户在暂停之后明确恢复；旧请求、新材料或到期不会自动重开');
  const evidence = new Map(current.evidence.map(source => [identity(source), source]));
  for (const source of input.evidence ?? []) evidence.set(identity(source), source);
  const updated: FollowUp = { ...current, ...(input.next ? { next: input.next } : {}), ...(input.paused === undefined ? {} : { paused: input.paused }),
    ...(input.paused === true && !current.paused ? {pausedAt:Date.now()} : {}),
    ...(input.deliverable ? { deliverable: input.deliverable } : {}), evidence: [...evidence.values()] };
  if (updated.next.kind === 'done' && !updated.evidence.length) throw Error('结案需要读回实际交付，并保存可核对的成果引用');
  const conclusion = input.conclusion ?? item.conclusion;
  if (same(current, updated) && conclusion === item.conclusion) return result(item, String(row.revision), false, false);
  updated.version++;
  const nextItem: TodoItem = { ...item, followUp: updated, ...(conclusion ? { conclusion } : {}),
    ...(updated.next.kind === 'done' ? { status: 'done', completed: true } : {}) };
  const revision = await saveItem(ctx, nextItem, item.id);
  if (input.conclusion) await appendProgress(ctx, nextItem, revision, 'recordProgress', { summary: updated.next.description, conclusion: input.conclusion });
  if (active(nextItem)) {
    const next = updated.next;
    if (current.paused && !updated.paused) await wake(ctx, nextItem, revision, 'resume');
    else if ((next.kind === 'waiting' || next.kind === 'review') && next.at !== undefined)
      await ctx.scheduler.runAt(next.at, followUpDue, { itemId: item.id, version: updated.version, at: next.at });
  }
  return result(nextItem, revision, false, true);
});
