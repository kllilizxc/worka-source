import {resolveNoteRecordTarget} from '../record-session-lookup';
import { listLibrarySkills } from '../skills-library';
import { validateRpcCall } from '../rpc-methods';
import {noteReadiness} from '../note-readiness';
import { noteConfigRef } from '@dsh-workbench/runtime/internal';
import { noteView, latestExecutionsByNote, noteActivity } from '../view-projections';
import { DEFAULT_NOTE_POSITION, fixedExpandedHeight, DEFAULT_EXPANDED_WIDTH, DEFAULT_COMPACT_WIDTH, DEFAULT_COMPACT_HEIGHT } from '../widget-layout';
import type { CanvasLayoutRecord } from '../core/types';
import { retainedSessionHistory, sessionHistory } from './session-history';
import { excludeSessionCursor, sessionPage } from '../application/session-page';
import { isListedSession } from '../session-list-visibility';
import { readChatIconSettings } from '../chat-icon-settings';
import { readHomeSettings } from '../home-settings';
import { readMobileGestureHintSeen } from '../mobile-gesture-hint-settings';

import { ResourceRegistry } from './registry';
import type { ResourceValue, ResourceContext } from './types';
import type { SnapshotSection } from '../protocol';
import { dependencyKey } from '../core/query-dependencies';
import { isObject, optionalText, text } from '../service-helpers';
import { failureCards, recentDone, recentEvents, runTimeline } from '../run-operations';
import { navigationRequestResource } from '../navigation-requests';
import { hasStoredModelContract } from '../note-capabilities';
import { requiredConfigFields } from '../note-config';

/** Explicit application ports; the composition root is never a dependency. */
export interface ResourceCapabilities {
  readonly suggestions: import('../suggestions').Suggestions;
  readonly contracts: import('../note-contract').NoteContracts;
  readonly components: import('../components/registry').WorkbenchComponents;
  readonly core: import('../core/store').CoreStore;
  readonly native?: Pick<import('../harness').HarnessAdapter, 'requestResult'> & Partial<Pick<import('../harness').HarnessAdapter, 'interactions' | 'ensureQuestionInteractions' | 'isRunning' | 'runningSessionIds' | 'archivedSessionIds'>>;
  readonly inputs?: Pick<import('../session-inputs').SessionInputs, 'resource' | 'list'>;
  readonly resources: Pick<ResourceRegistry,'read'>;
  readonly dataRoot: string;
  readonly desktopTemplates: import('../desktop-template').DesktopTemplates;
  readonly desktops: import('../desktops').Desktops;
  readonly dispatch: import('../application/contracts').ApplicationDispatch;
  readonly extensions: import('../extensions').Extensions;
  readonly note: import('../application/queries').WorkbenchQueries['note'];
  readonly recordResolver: import('../record-resolver').RecordResolver;
  readonly noteLinks: import('../note-links').NoteLinks;
  readonly notePorts: import('../note-ports').NotePorts;
  readonly previews?: import('../preview').PreviewManager | undefined;
  readonly requireEngine: () => import('../application/contracts').CodeEngine;
  readonly providerRestoreError?: (noteId: string) => string | undefined;
  readonly runView: import('../application/queries').WorkbenchQueries['runView'];
  readonly activeExecutionsByNote: import('../application/queries').WorkbenchQueries['activeExecutionsByNote'];
  readonly scheduler?: import('../core/scheduler').ScheduleEngine | undefined;
  readonly skillBindings: import('../skill-connection-bindings').SkillConnectionBindings;
  readonly skillConnections: import('../skill-connection-model').SkillConnectionRegistry;
  readonly snapshot: import('../application/queries').WorkbenchQueries['snapshot'];
  readonly sessionView: import('../application/queries').WorkbenchQueries['sessionView'];
  readonly market: import('../market/service').NoteMarket;
  readonly marketPublisher: import('../market/publisher').MarketPublisher;
  readonly updates: import('../updates/service').Updates;
  readonly workspaceRoot: string;
  readonly setFocusedRoute?: (route: { sessionId?: string; noteId?: string; pathname?: string }) => void;
}

/** Each built-in is read-only. Arbitrary dispatch/action names are never accepted. */
export function registerWorkbenchResources(app: ResourceCapabilities, resources: ResourceRegistry) {
  resources.register('navigation.request', navigationRequestResource(app.core));
  app.extensions.onChange = () => app.core.dependencies.source('extensions');
  if (app.inputs) resources.register('session.inputs', app.inputs.resource());
  const register = (name: string, load: (input: Record<string, unknown>, context: ResourceContext) => Promise<unknown>, version = '2') => resources.register(name, {
    version, async load(input, context) {
      if (!isObject(input)) throw new Error('Resource input must be an object');
      return JSON.parse(JSON.stringify(await load(input, context) ?? null)) as ResourceValue;
    },
  });
  register('conversation.nextStep', input => app.suggestions.next({ desktopId: text(input.desktopId, 'desktopId'), ...(optionalText(input.sessionId) ? { sessionId: optionalText(input.sessionId)! } : {}), ...(optionalText(input.noteId) ? { noteId: optionalText(input.noteId)! } : {}) }));
  register('conversation.recommendations', async input => {
    const desktopId = text(input.desktopId, 'desktopId');
    const sessionId = optionalText(input.sessionId);
    const noteId = optionalText(input.noteId);
    if (!sessionId) return [];
    return app.suggestions.chips({ desktopId, sessionId, ...(noteId ? { noteId } : {}) });
  });
  register('market.publishStatus', () => app.marketPublisher.status());
  register('market.list', () => app.market.list());
  register('note.importStatus', input => app.market.status(optionalText(input.requestId), optionalText(input.desktopId)));
  register('hostUpdates.get', () => app.updates.host.view());
  register('updates.get', () => app.updates.view());
  register('workspace.info', async () => {
    const [chatIcons, home, mobileGestureHintSeen] = await Promise.all([
      readChatIconSettings(app.core),
      readHomeSettings(app.core),
      readMobileGestureHintSeen(app.core),
    ]);
    return { name: '我的工作台', subtitle: app.workspaceRoot, autoHideChatIcons: chatIcons.enabled, homeEnabled: home.enabled, mobileGestureHintSeen };
  });
  register('session.list', (input,context) => input.page===1 ? sessionHistory(app,input,context.scope.access) : app.dispatch('session.list',input));
  register('session.history.retained', (input,context) => retainedSessionHistory(app,input,context.scope.access));
  register('note.sessionHistory', async (input,context) => {
    const noteId=text(input.noteId,'noteId');
    if(context.scope.access!=='user' && context.scope.noteId!==noteId)throw new Error('Session history belongs to another note');
    const note=(await app.core.getNote(noteId))?.value;
    if(!note)throw new Error('找不到便笺');
    app.core.dependencies.read(dependencyKey('source','native'));
    const cursor=optionalText(input.cursor);
    const page=await sessionPage(app.core,undefined,[noteId],cursor,true);
    const rows=new Map(page.rows.map(row=>[row.key,row]));
    const waiting=app.native?.interactions?.().map(item=>item.sessionId) ?? [];
    const running=app.native?.runningSessionIds?.() ?? [];
    const candidates=new Set(cursor?[]:[...(note.mainSessionId?[note.mainSessionId]:[]),...waiting,...running]);
    let extra=0;
    for(const id of candidates){
      const row=await app.core.getSession(id);
      if(!row||row.value.noteId!==noteId||!isListedSession(row.value))continue;
      if(row.value.hasMessages!==true)extra++;
      rows.set(id,row);
    }
    // Counts include the empty primary/live exceptions even on later pages.
    if(cursor)for(const id of new Set([...(note.mainSessionId?[note.mainSessionId]:[]),...waiting,...running])){
      const row=await app.core.getSession(id);if(row?.value.noteId===noteId&&isListedSession(row.value)&&row.value.hasMessages!==true)extra++;
    }
    const pageIds=new Set(page.rows.map(row=>row.key));
    const nextCursor=excludeSessionCursor(page.nextCursor,[...rows.keys()].filter(id=>!pageIds.has(id)));
    return {sessions:[...rows.values()].map(row=>app.sessionView(row.value)),total:await app.core.countNoteSessionHistory(noteId)+extra,
      ...(nextCursor?{nextCursor}:{}),...(page.removed?{removed:page.removed}:{})};
  });
  resources.register('note.recordTarget', {
    version: '2',
    subscribe: input => {
      if (isObject(input)) app.setFocusedRoute?.({ sessionId: optionalText(input.sessionId), noteId: optionalText(input.noteId), pathname: optionalText(input.pathname) });
      return () => {};
    },
    load: async input => {
      if (!isObject(input)) throw new Error('Resource input must be an object');
      const sessionId = optionalText(input.sessionId), noteId = optionalText(input.noteId), pathname = optionalText(input.pathname);
      app.setFocusedRoute?.({ sessionId, noteId, pathname });
      if (!noteId || !pathname) return null;
      return JSON.parse(JSON.stringify(await resolveNoteRecordTarget(app, noteId, pathname))) as ResourceValue;
    },
  });
  register('desktop.list', () => app.desktops.list());
  register('desktop.background', () => app.dispatch('desktop.background', {}));
  resources.register('component.list', {
    version: '1',
    subscribe: (_input, invalidate) => app.components.subscribe(invalidate),
    load: async () => JSON.parse(JSON.stringify(app.components.list())),
  });
  const enrichLinks = async (links: Awaited<ReturnType<typeof app.noteLinks.list>>, notes = new Map<string, Awaited<ReturnType<typeof app.core.getNote>>>()) =>
    Promise.all(links.map(async link => {
      if (!notes.has(link.target.noteId)) notes.set(link.target.noteId, await app.core.getNote(link.target.noteId));
      const target = notes.get(link.target.noteId)?.value;
      return {id:link.id, label:link.label, target:{noteId:link.target.noteId, recordId:link.target.recordId},
        ...(target ? {noteName:target.name, ...(target.icon ? {noteIcon:target.icon} : {})} : {}),
        ...(link.sourceConnectionIds ? {sourceConnectionIds:[...link.sourceConnectionIds]} : {})};
    }));
  const recordLinks = async (noteId: string, recordId?: string): Promise<ResourceValue> => {
    if (recordId !== undefined) return (await enrichLinks(await app.noteLinks.list(noteId, recordId))) as unknown as ResourceValue;
    const byRecord = await app.noteLinks.listForNote(noteId);
    const notes = new Map<string, Awaited<ReturnType<typeof app.core.getNote>>>();
    const entries = await Promise.all(Object.entries(byRecord).map(async ([id, links]) => [id, await enrichLinks(links, notes)] as const));
    return Object.fromEntries(entries) as unknown as ResourceValue;
  };
  // Browser resources use the authenticated parent's note binding, just like note.state.
  // Keep the worker-facing record.links resource restricted to its owner scope.
  resources.register('note.recordLinks', {
    version: '1',
    load: async input => {
      if (!isObject(input)) throw new Error('Resource input must be an object');
      const noteId = text(input.noteId, 'noteId');
      return input.recordId === undefined ? recordLinks(noteId) : recordLinks(noteId, text(input.recordId, 'recordId'));
    },
    subscribe: (input, invalidate) => {
      if (!isObject(input)) throw new Error('Resource input must be an object');
      const noteId = text(input.noteId, 'noteId');
      return input.recordId === undefined
        ? app.noteLinks.subscribeNote(noteId, invalidate)
        : app.noteLinks.subscribe(noteId, text(input.recordId, 'recordId'), invalidate);
    },
  });
  resources.register('record.links', {
    version: '1',
    access: 'owner',
    load: async (input, context) => {
      if (!isObject(input)) throw new Error('Resource input must be an object');
      const noteId = context.scope.noteId;
      if (!noteId) throw new Error('Record links require a source note');
      return input.recordId === undefined ? recordLinks(noteId) : recordLinks(noteId, text(input.recordId, 'recordId'));
    },
    subscribe: (input, invalidate, context) => {
      if (!isObject(input)) throw new Error('Resource input must be an object');
      const noteId = context.scope.noteId;
      if (!noteId) throw new Error('Record links require a source note');
      return input.recordId === undefined
        ? app.noteLinks.subscribeNote(noteId, invalidate)
        : app.noteLinks.subscribe(noteId, text(input.recordId, 'recordId'), invalidate);
    },
  });
  const sections: SnapshotSection[] = ['groups', 'sessions', 'schedules', 'triggers', 'notifications', 'runs', 'skillConnections'];
  for (const section of sections) register(`desktop.${section}`, async input => {
    // Automatic subscriptions retain only summaries; opening details uses notification.get.
    const result = await app.snapshot(text(input.desktopId, 'desktopId'), [section], { notificationMetadataOnly: true,
      ...(section==='sessions' && optionalText(input.currentSessionId) ? {currentSessionId:optionalText(input.currentSessionId)} : {}),
      ...(section==='sessions' && optionalText(input.cursor) ? {sessionCursor:optionalText(input.cursor)} : {}) });
    return section === 'sessions' ? { sessions: result.sessions, interactions: result.interactions, ...(result.sessionsNextCursor ? {sessionsNextCursor:result.sessionsNextCursor} : {}), ...(result.sessionsRemoved ? {sessionsRemoved:result.sessionsRemoved} : {}) } : result[section];
  });
  const desktopNotes = async (input: Record<string, unknown>, includeStored = false) =>
    (await app.core.listNotes({includeArchived:includeStored,desktopId:text(input.desktopId,'desktopId')})).filter(row => includeStored || !row.value.canvasHidden);
  const noteSummaries = async (input: Record<string, unknown>, withStoredDisplay = false) => Promise.all((await desktopNotes(input, true)).map(async row => {
    const view = await noteView(app.core, app.previews, row, null, {metadataOnly:true, skipDisplayState:!withStoredDisplay && (row.value.archived || row.value.canvasHidden)});
    const {x,y,zIndex,width,height,pinned,expandedWidth,expandedHeight,activity,activeRunId,activeRun,latestRun,runtimePreview,...summary} = view;
    return summary;
  }));
  register('desktop.notes', input => noteSummaries(input));
  register('desktop.library', input => noteSummaries(input, true));
  register('desktop.layouts', async input => {
    const notes = await desktopNotes(input);
    const rows = await app.core.listRecords<CanvasLayoutRecord>('canvas_layouts',{keys:notes.map(note=>note.key)});
    const layouts = new Map(rows.map(row=>[row.key,row.value]));
    return notes.map(note=>{
      const layout = layouts.get(note.key);
      return {id:note.key,x:layout?.x??DEFAULT_NOTE_POSITION.x,y:layout?.y??DEFAULT_NOTE_POSITION.y,zIndex:layout?.zIndex,width:layout?.width??DEFAULT_COMPACT_WIDTH,height:layout?.height??DEFAULT_COMPACT_HEIGHT,pinned:layout?.pinned??false,expandedWidth:layout?.expandedWidth??DEFAULT_EXPANDED_WIDTH,expandedHeight:fixedExpandedHeight(layout?.expandedHeight)};
    });
  });
  register('desktop.activity', async input => {
    app.core.dependencies.read(dependencyKey('source','native'));
    const notes = await desktopNotes(input), ids = notes.map(note=>note.key);
    const [latest, active] = await Promise.all([latestExecutionsByNote(app.core,ids),app.activeExecutionsByNote(ids)]);
    return Promise.all(notes.map(async note=>{
      const current = active.get(note.key), last = latest.get(note.key);
      const activeRun = current && app.runView(current.value);
      const latestRun = last && !last.value.resolvedAt ? app.runView(last.value) : undefined;
      const preview = hasStoredModelContract(note.value) ? undefined : (await app.core.readStateDisplay(note.value.stateRef, ['preview']))?.value.previewKey;
      const runtimePreview = preview ? (await app.previews?.get(preview))?.value ?? {key:preview,status:'unknown'} : undefined;
      return {id:note.key,activeRunId:current?.key,activeRun,latestRun,runtimePreview,activity:activeRun?noteActivity(activeRun.status):note.value.followingPaused?'paused':latestRun?noteActivity(latestRun.status):'idle'};
    }));
  });
  register('note.links', async input => {
    const noteId=text(input.noteId,'noteId');
    return (await app.skillConnections.summaries()).filter(relation=>relation.nodeIds.includes(noteId))
      .map(relation=>({id:relation.id,name:relation.name,nodeIds:relation.nodeIds,enabled:relation.enabled}));
  });
  register('note.relatedObjects', input => app.skillBindings.forNote(text(input.noteId, 'noteId')));
  register('note.connectedNodes', async input => {
    const noteId=text(input.noteId,'noteId');
    const note=(await app.note(noteId)).value;
    const relations=await app.skillConnections.list(note.desktopId);
    return relations.filter(relation=>relation.enabled&&!relation.archived&&relation.nodeIds.includes(noteId))
      .map(relation=>({relationId:relation.id,relationRevision:relation.revision,relationName:relation.name,
        nodes:relation.nodes.filter(node=>node.noteId!==noteId&&!node.unavailable).map(node=>({noteId:node.noteId,codeVersion:node.codeVersion,name:node.name,
          queries:node.available.queries.map(ability=>ability.name),actions:node.available.actions.map(ability=>ability.name),events:node.available.events.map(ability=>ability.name)}))}));
  }, '3');
  register('note.readiness', async input => {
    const noteId = text(input.noteId, 'noteId'), readiness = await noteReadiness(app, noteId);
    const providerRestoreError = app.providerRestoreError?.(noteId);
    return { ...readiness, ...(providerRestoreError ? { providerRestoreError } : {}) };
  });
  register('desktop.readiness', async input => {
    const desktopId=text(input.desktopId, 'desktopId');
    const [notes,relations]=await Promise.all([app.core.listNotes({desktopId}),app.skillConnections.summaries(desktopId)]);
    const byNote=new Map<string, typeof relations>();
    for(const relation of relations)for(const nodeId of relation.nodeIds){
      const entries=byNote.get(nodeId)??[];entries.push(relation);byNote.set(nodeId,entries);
    }
    return Promise.all(notes.filter(row=>!row.value.archived).map(row=>noteReadiness(app,row.key,byNote.get(row.key)??[])));
  });
  register('note.detail', async input => {
    const note = await app.note(text(input.noteId, 'noteId'));
    return noteView(app.core, app.previews, note, null, {metadataOnly:true, includeState:true});
  });
  register('note.config', async input => {
    const note=await app.note(text(input.noteId,'noteId'));
    const row=await app.core.readRecord('states',noteConfigRef(note.key));
    if(!row)throw new Error('便笺配置尚未初始化');
    return {ref:row.key,value:row.value,revision:row.revision,required:requiredConfigFields(note.value)};
  });
  register('note.model', input => app.dispatch('note.model.get',input));
  register('note.query', async (input, context) => {
    const engine = app.requireEngine();
    if (!engine.query) throw new Error('Query runtime unavailable');
    return engine.query(text(input.noteId, 'noteId'), text(input.name, 'name'), (input.input === undefined ? {} : input.input) as ResourceValue, undefined, context.scope.caller ?? { kind: 'user' }, { signal: context.signal });
  });
  register('component.query', input => app.components.query(text(input.componentId, 'componentId'), text(input.name, 'name'), isObject(input.input) ? input.input : {}));
  register('note.state', async input => {
    // Reuse the runtime authorization boundary; no raw arbitrary table reads.
    return app.requireEngine().runtime(text(input.noteId, 'noteId'), 'store.read', { ref: input.ref }, { kind: 'user' });
  });
  register('preview.list', async () => (await app.previews?.list())?.map(row => row.value) ?? []);
  register('preview.get', async input => (await app.previews?.get(text(input.key, 'key')))?.value ?? null);
  register('desktop.importProgress', async input => {
    const id = text(input.requestId, 'requestId');
    app.core.dependencies.read(dependencyKey('source', `import:${id}`));
    return app.desktopTemplates.progress(id);
  });
  register('code.get', async input => {
    const id = text(input.noteId, 'noteId');
    app.core.dependencies.read(dependencyKey('source', `code:${id}`));
    return app.requireEngine().get(id);
  });
  register('notification.list', async () => (await app.core.listNotifications()).map(row => row.value));
  register('command.get', async input => {
    const id = text(input.executionId, 'executionId');
    if (!id.startsWith('command:')) throw new Error('Invalid command execution');
    const row = await app.core.getExecution(id);
    if (!row) {
      const receipt = await app.core.getExecutionReceipt(id);
      if (!receipt) throw new Error('Command not found');
      if (input.noteId && receipt.noteId !== input.noteId) throw new Error('Command belongs to another note');
      if(input.componentId && receipt.componentId!==input.componentId)throw new Error('Command belongs to another component');
      return {id,noteId:receipt.noteId,componentId:receipt.componentId,status:receipt.status,detailExpired:true};
    }
    if (input.noteId && row.value.noteId !== input.noteId) throw new Error('Command belongs to another note');
    if(input.componentId && row.value.componentId!==input.componentId)throw new Error('Command belongs to another component');
    const state = (await app.core.readRecord<{value: ResourceValue; committedVersions?: ResourceValue}>('records', `command-progress:${id}`))?.value;
    return { id, noteId: row.value.noteId, componentId:row.value.componentId, status: row.value.status, result: row.value.result, error: row.value.error, detailExpired: row.value.detailExpired, progress: state?.value, committedVersions: state?.committedVersions };
  });
  register('skills.list', async input => {
    app.core.dependencies.read(dependencyKey('source', 'skills'));
    app.core.dependencies.read(dependencyKey('source', 'extensions'));
    const parsed = validateRpcCall('skills.list', input, 'user');
    return listLibrarySkills(app, await app.desktops.resolve(parsed.desktopId), parsed.query);
  });
  register('run.get', async input => app.dispatch('run.get', { runId: text(input.runId, 'runId') }));
  register('run.list', async input => app.dispatch('run.list', input));
  register('run.detail', async input => app.dispatch('run.detail', input));
  register('run.timeline', input => runTimeline(app, text(input.runId, 'runId'),
    input.afterSeq !== undefined || input.limit !== undefined
      ? { afterSeq: input.afterSeq as number | undefined, limit: input.limit as number | undefined } : undefined));
  register('desktop.failures', input => failureCards(app, text(input.desktopId, 'desktopId')));
  register('desktop.archive', async input => ({ failures: (await failureCards(app, text(input.desktopId, 'desktopId'), { archived: true })).slice(0, 60) }));
  register('desktop.recentDone', input => recentDone(app, text(input.desktopId, 'desktopId')));
  register('desktop.recentEvents', input => recentEvents(app, text(input.desktopId, 'desktopId'), { limit: typeof input.limit === 'number' ? Math.min(Math.max(1, Math.trunc(input.limit)), 100) : 20, notable: true }));

}
