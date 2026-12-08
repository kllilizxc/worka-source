import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { SkillConnectionEventSelection, SkillConnectionView } from '../../src/skill-connection-model';
import type { SkillConnectionSources } from '../../src/skill-connection-source';

const defaultTemplateRoot = resolve(import.meta.dirname, '../../templates/skill-connections');
type RecipeNames = {queries: string[]; actions: string[]; events: string[]; boundEvents?: string[]};
const kinds = ['queries', 'actions', 'events'] as const;

/** Match the public interface required by a recipe; return only its event subscriptions. */
function selectNode(relation: SkillConnectionView, names: RecipeNames, label: string): SkillConnectionEventSelection {
  const matches = relation.nodes.filter(node => !node.unavailable && kinds.every(kind => names[kind].every(name =>
    node.available[kind].some(item => item.name === name))));
  if (matches.length !== 1) throw new Error(`${label}公开能力不完整或节点不唯一`);
  const node = matches[0]!;
  return { noteId: node.noteId, events: [...names.events], ...(names.boundEvents?.length ? {boundEvents: [...names.boundEvents]} : {}) };
}

function selectTaskList(relation: SkillConnectionView): SkillConnectionEventSelection | undefined {
  if (relation.nodes.some(node => node.available.queries.some(query => query.name === 'tasksSearch'))) return selectNode(relation, {
    queries: ['tasksSearch', 'taskDetail'], actions: ['register', 'update'], events: ['tasks.changed'],
  }, '任务列表');
  const hasList = relation.nodes.some(node => node.available.queries.some(query => query.name === 'tasks.page'));
  return hasList ? selectNode(relation, {
    queries: ['tasks.page', 'tasks.detail'], actions: ['register', 'update'], events: ['tasks.changed'],
  }, '任务列表') : undefined;
}

/** A workflow with an independent task owner retains its explicit task routing. */
function hasTaskOwner(relation: SkillConnectionView): boolean {
  return relation.nodes.some(node => !node.unavailable && (
    node.available.queries.some(query => query.name === 'tasks.page' || query.name === 'tasksSearch')
    || node.available.actions.some(action => action.name === 'acceptRequirement')));
}

/** A Todo owns both the item and its session references, so grant it once. */
function selectTodoSessions(relation: SkillConnectionView, events: string[], actions: string[] = []): SkillConnectionEventSelection | undefined {
  if (!relation.nodes.some(node => !node.unavailable && node.available.actions.some(action => action.name === 'linkSession'))) return undefined;
  return selectNode(relation, {
    queries: ['items', 'item', 'executionDetails', 'sessionItems', 'sessionTask'],
    actions: ['linkSession', 'recordProgress', ...actions], events,
    ...(events.includes('items.changed') ? {boundEvents: ['items.changed']} : {}),
  }, '待办会话');
}

export function selectTodoDeskSubscriptions(relation: SkillConnectionView): SkillConnectionEventSelection[] {
  if (!hasTaskOwner(relation)) {
    const todo = selectTodoSessions(relation, ['items.delegationRequested', 'items.sessionLinked', 'items.changed']);
    if (todo) return [todo, selectNode(relation, {queries: ['document'], actions: [], events: []}, '知识库')];
  }
  return [
    selectNode(relation, { queries: ['items'], actions: ['recordProgress'], events: ['items.delegationRequested'] }, '待办'),
    selectTaskList(relation) ?? selectNode(relation, { queries: ['requirements', 'progress', 'task'], actions: ['acceptRequirement'], events: ['tasks.changed'], boundEvents: ['tasks.changed'] }, '执行台'),
  ];
}

export function selectFeaturePreviewArchiveSubscriptions(relation: SkillConnectionView): SkillConnectionEventSelection[] {
  return [
    selectNode(relation, { queries: [], actions: [], events: ['features.archived'] }, '功能归档'),
    selectNode(relation, { queries: [], actions: ['archiveByFeature'], events: [] }, '候选预览'),
  ];
}

export function selectSlackTodoDeskSubscriptions(relation: SkillConnectionView): SkillConnectionEventSelection[] {
  const slack = selectNode(relation, { queries: ['item', 'handoff', 'context', 'routing'], actions: ['trackItem', 'recordHandling'],
    events: ['items.changed', 'items.handoffRequested'] }, 'Slack');
  if (!hasTaskOwner(relation)) {
    const todo = selectTodoSessions(relation, ['items.delegationRequested', 'items.sessionLinked', 'items.changed'], ['upsertExternalItem']);
    if (todo) return [slack, todo];
  }
  const [todo, desk] = selectTodoDeskSubscriptions(relation);
  const intake = selectNode(relation, { queries: ['items'], actions: ['recordProgress', 'upsertExternalItem'],
    events: ['items.delegationRequested'] }, '待办');
  if (intake.noteId !== todo!.noteId) throw new Error('Slack 待办节点不一致');
  return [slack, intake, desk!];
}

export function selectDeskPreviewSubscriptions(relation: SkillConnectionView): SkillConnectionEventSelection[] {
  if (!hasTaskOwner(relation)) {
    const todo = selectTodoSessions(relation, ['items.sessionLinked', 'items.changed']);
    if (todo) return [{...todo, filters: todo.events.map(event => ({event, pointer: '/workKind', notEquals: 'answer' as const}))}, selectNode(relation, {
      queries: ['candidate'], actions: ['receive', 'rename'], events: [],
    }, '候选预览')];
  }
  const list = selectTaskList(relation);
  if (list) return [list, selectNode(relation, {
    queries: ['candidate'], actions: ['receive', 'rename'], events: [],
  }, '候选预览')];
  return [
    selectNode(relation, { queries: ['task', 'previewFeedback'], actions: ['acceptRequirement', 'acceptPreviewFeedback', 'recordPreviewDelivery'],
      events: ['tasks.candidateReady', 'tasks.previewControlRequested', 'tasks.previewTitleChanged', 'tasks.changed'], boundEvents: ['tasks.changed'] }, '执行台'),
    selectNode(relation, { queries: ['candidate'], actions: ['receive', 'rename'], events: [] }, '候选预览'),
  ];
}

/** Optional reference files. They are editable resources, never event handlers or activation inputs. */
async function seed(relation: SkillConnectionView, sources: Pick<SkillConnectionSources, 'createDraft'>, recipe: string, templateRoot: string) {
  const directory = await sources.createDraft(relation.id);
  await writeFile(resolve(directory, 'SKILL.md'), await readFile(resolve(templateRoot, recipe, 'SKILL.md')), { flag: 'wx' })
    .catch(error => { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; });
  return directory;
}
export const seedTodoDeskSkill = (relation: SkillConnectionView, sources: Pick<SkillConnectionSources, 'createDraft'>, root = defaultTemplateRoot) => seed(relation, sources, 'todo-desk', root);
export const seedDeskPreviewSkill = (relation: SkillConnectionView, sources: Pick<SkillConnectionSources, 'createDraft'>, root = defaultTemplateRoot) => seed(relation, sources, 'desk-preview', root);
export const seedFeaturePreviewArchiveSkill = (relation: SkillConnectionView, sources: Pick<SkillConnectionSources, 'createDraft'>, root = defaultTemplateRoot) => seed(relation, sources, 'feature-preview-archive', root);
export const seedSlackTodoDeskSkill = (relation: SkillConnectionView, sources: Pick<SkillConnectionSources, 'createDraft'>, root = defaultTemplateRoot) => seed(relation, sources, 'slack-todo-desk', root);
