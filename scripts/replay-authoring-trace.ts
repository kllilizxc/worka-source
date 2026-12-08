// The journal belongs to the disposable host. File-order boundaries are captured
// immediately before sending each turn, so equal timestamps and fixture calls cannot leak.
import { readFileSync, existsSync } from 'node:fs';
import { basename, isAbsolute, relative, resolve, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { sourceFileEntries, sourceTextFile } from '../src/updates/source-tree';
import type { NoteRecord } from '../src/core/types';
import type { AuthoringOperation, AuthoringObservations } from '../src/replay-authoring-checks';
import { authoringCreationPath, authoringRepairs, type ReplayRow } from '../src/replay-evidence';

type SessionEvent = { kind: 'session'; id: string; parent?: string; workbench: boolean; sandbox: string; approvalPolicy: string };
type Event = SessionEvent | {kind:'preflight'; id:string; canCreate:boolean} | { kind: 'ready' } | { kind: 'build'; noteId: string; version: string; prebuilt: boolean }
  | {kind:'request'; id:string; model:string; sandbox:string; approvalPolicy:string}
  | {kind:'approval'; id:string} | {kind:'replay-approval'; id:string; method:string; noteId:string} | ({kind:'tool'; id:string; callId:string} & AuthoringOperation);

export function readAuthoringTrace(path: string): Event[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
}

export function authoringSession(events: Event[], sessionId: string) {
  const ready = events.findLast((event): event is SessionEvent => event.kind === 'session' && event.id === sessionId);
  if (!ready?.workbench || ready.approvalPolicy !== 'ask' || ready.sandbox === 'read-only')
    throw new Error('Authoring replay requires an ordinary writable Workbench session with interactive approval');
  return ready;
}

export function measuredTrace(events: Event[], from: number, sessionId: string) {
  const members = new Set([sessionId]);
  // Include native descendants and note conversations explicitly addressed by this agent.
  for (let size = 0; size !== members.size;) {
    size = members.size;
    for (const e of events.slice(from)) {
      if (e.kind === 'session' && e.parent && members.has(e.parent)) members.add(e.id);
      if (e.kind === 'tool' && e.method === 'session.send' && !e.error && members.has(e.id)
        && typeof e.input.sessionId === 'string') members.add(e.input.sessionId);
    }
  }
  const turn = events.slice(from).filter(e => 'id' in e && members.has(e.id));
  const tools = turn.filter((e): e is Extract<Event, {kind:'tool'}> => e.kind === 'tool');
  const operations = tools.map(({kind: _kind, callId: _call, id: _session, ...op}) => {
    if (op.method !== 'call') return op;
    return { ...op, method: op.input.kind === 'query' ? 'note.query' : 'action.invoke',
      input: { ...op.input, ...(op.input.kind === 'action' ? {action: op.input.name} : {}) } };
  });
  const seenActivity = new Set<string>();
  const names = tools.flatMap(tool => {
    if (tool.method !== 'relay_codex_activity') return [tool.method];
    const {threadId, turnId, itemId, activity} = tool.input;
    if (!threadId || !turnId || !itemId) return [];
    const identity = JSON.stringify([tool.id, threadId, turnId, itemId]);
    if (seenActivity.has(identity)) return [];
    seenActivity.add(identity);
    return [typeof activity === 'string' ? activity : tool.method];
  });
  const requests = turn.filter((e): e is Extract<Event, {kind:'request'}> => e.kind === 'request');
  return { operations, requests, names, approvalRequests: turn.filter(e => e.kind === 'approval').length,
    builds: events.slice(from).filter((e): e is Extract<Event,{kind:'build'}> => e.kind === 'build') };
}

// Compare note source bytes, including files written by a native command. The
// two generated scaffold files are tracked by explicit writes, not counted just for existing.
export async function sourceBytes(directory: string) {
  const entries = await sourceFileEntries(directory, 512, undefined, '', path =>
    !path.startsWith('worka-prebuilt/') && path !== 'worka-publication.json');
  const files = new Map<string,string>();
  for (const {path} of entries) {
    const content = await sourceTextFile(directory, path);
    if (content !== undefined) files.set(path, createHash('sha256').update(content).digest('hex'));
  }
  return files;
}
export async function changedAuthorFiles(note: NoteRecord, before: Map<string,string> | undefined, packageRoot: string, creation: string) {
  if (!note.codePath) throw new Error('Cannot locate author directory');
  let base = before;
  if (!base) {
    const template = creation.startsWith('skill.instantiate:template:') ? creation.slice('skill.instantiate:template:'.length) : undefined;
    // Official instantiation copies the packaged publication, including its normalized manifest.
    if (note.officialTemplate?.key && /^[a-zA-Z0-9_-]+$/.test(note.officialTemplate.key))
      base = await sourceBytes(resolve(packageRoot, 'dist/official', note.officialTemplate.key, 'source'));
    else if (template && /^[a-zA-Z0-9_-]+$/.test(template)) base = await sourceBytes(resolve(packageRoot, 'templates', template));
    else if (creation === 'note.create') base = new Map();
    else throw new Error('No known source baseline for the observed creation path');
  }
  const after = await sourceBytes(note.codePath);
  if (!before && !note.officialTemplate && creation === 'note.create') {
    after.delete('README.md');
    after.delete('worka-note.json');
  }
  return [...new Set([...base.keys(), ...after.keys()])].filter(path => base.get(path) !== after.get(path));
}
export function authoringMetrics(observed: AuthoringObservations, trace: ReturnType<typeof measuredTrace>, fixture: AuthoringOperation[], directory?: string): NonNullable<ReplayRow['authoringMetrics']> {
  const { noteId } = observed;
  const writes = new Set<string>();
  for (const op of trace.operations) {
    if (op.error) continue;
    if (op.input.noteId === noteId && op.method === 'code.save') {
      const paths = [op.input.paths, op.input.deleteFiles].flatMap(value => Array.isArray(value) ? value : []);
      for (const path of paths) if (typeof path === 'string') writes.add(isAbsolute(path) ? basename(path) : path);
    }
    if (directory && ['write','edit'].includes(op.method) && typeof op.input.path === 'string') {
      const path = relative(directory, op.input.path);
      if (path && !path.startsWith('..' + sep) && !isAbsolute(path) && path !== '..') writes.add(path);
    }
  }
  return { creationPath: authoringCreationPath(fixture.length ? fixture : trace.operations, noteId),
    approvalRequests: trace.approvalRequests, repairs: authoringRepairs(trace.operations),
    agentWrittenSource: [...writes], localBuilds: trace.builds.filter(e => !e.prebuilt && !(observed.ignoredInfrastructureIds ?? []).includes(e.noteId)
      && (e.noteId === noteId || observed.afterIds.includes(e.noteId))).length };
}
