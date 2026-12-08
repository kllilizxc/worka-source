#!/usr/bin/env bun
/**
 * Replay evaluation: re-run a sample of past runs against a throwaway copy of
 * a data root with the current code and model, then judge each new result
 * against the original. Its report is the baseline that prompt and policy
 * changes are measured against.
 *
 *   bun scripts/replay.ts [--source .workbench] [--sample auto|<sample.json>]
 *     [--out .verification/replay-<date>] [--limit 30] [--filter agent]
 *     [--allow-agent] [--approve-created-note-actions] [--with-plugins] [--port <n>] [--build] [--keep]
 *   bun scripts/replay.ts --serve [--source .workbench] [--port <n>] [--build] [--work <kept copy>]
 *   bun scripts/replay.ts --fresh official|blank [--sample evals/replay/newcomer.json] [--only <runId,…>] [--allow-agent] [--serve]
 *     [--model provider/model[/effort]] [--strict]
 *   bun scripts/replay.ts --strict --check-report <report.json> --sample <sample.json>
 *     [--only <runId,…>] [--filter agent] [--limit <n>]
 *
 * --strict fails closed: all selected samples must have complete, comparable
 * evidence, score 2, a matching conclusion and no budget, recommendation or external-write misses.
 * Exit 0 = passed, 1 = failed/incomplete, 2 = invalid invocation/input.
 * --check-report checks saved evidence without starting a host or model. It
 * requires --strict and an explicit sample manifest; summaries are not trusted.
 * Replay checks behavior; it never edits platform guidance.
 *
 * --fresh starts from an EMPTY data root instead of a copy (only the source's
 * development.patch.yml is read), prepares a desk the way a newcomer gets one
 * (official: desktop.import {official:true}; blank: desktop.create) and runs
 * the curated samples on it. Each sample gets its own new desk (`desk` in the
 * sample, default the --fresh kind), archived afterwards, so samples do not
 * see each other's notes. There is no original run: samples are judged only
 * against `expected`, with measured facts (first reply, total time, tool calls,
 * code written or built outside the official artifacts) given to the judge and
 * checked against the sample's `budget`.
 * --model sets the copy's default model (its own settings file; the live
 * settings are untouched).
 * Every completed sample turn also prepares its conversation recommendation.
 * Reports retain the actual candidate or valid-empty decision, model and timings;
 * this headless read does not claim that a browser displayed the candidate.
 * previousPrompts runs earlier turns in the same conversation; note creates a
 * disposable note fixture. Desktop recommendation discovery stays off.
 * --serve boots the same safe copy host and keeps it running until Ctrl-C,
 * for looking at the interface on real data without touching it.
 * Copies retain their current-format history (the
 * copy, never on the source), so timelines and failure cards have data.
 *
 * Safety:
 * - The copy is self-contained. Note sources, builds, releases and contracts
 *   its records point at are cloned into it (APFS copy-on-write), every
 *   absolute path into the source is rewritten to the copy, and the run
 *   refuses to start if any record still names the source.
 * - The host runs with WORKA_REPLAY=1: writes to the copy apply, anything
 *   reaching outside it is refused (subprocesses, previews, agent runs from
 *   actions, extension/Slack/Quip writes), and nothing starts on its own
 *   (schedules, watches, previews, setup callbacks, update checks, archive sync).
 * - The host's working directory and workspace root are an empty folder in the
 *   copy, so DSH's workspace-write sandbox bounds the model's own file writes.
 * - It uses its own DSH home, so sessions never mix with the live host;
 *   credentials are linked, not copied.
 * - External plugins are not loaded unless --with-plugins: their own
 *   background loops are outside Worka's interception.
 * - Agent turns run the model with the host's native tools; they are skipped
 *   unless --allow-agent. Link deliveries are trial runs and need no flag.
 *
 * A fresh root uses the same safety design: own DSH home, a patch pointing at
 * it, workspace inside it and WORKA_REPLAY=1 (local writes apply, so the agent
 * can write into the throwaway desk's notes; external side effects are refused).
 *
 * The copy lives in a temporary directory (it links credentials, so it never
 * goes under the repository); only sample.json and the report are written to
 * --out.
 */
import { Database, type DatabaseLike } from './replay-sqlite';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { appendFileSync, chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, lstatSync, realpathSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { WORKA_PROTOCOL_VERSION } from '../src/protocol';
import { validTimeZone } from '../src/profile';
import { validateRpcCall, type RpcCallArguments } from '../src/rpc-methods';
import { dirname, join, relative, resolve, sep } from 'node:path';

import { budgetMisses, recommendationMisses, evaluateReplayReport, type SampleKind, type Sample, type FreshDesk, type Judgement, type ReplayRow, type ReplayAcceptance } from '../src/replay-evidence';
import { authoringEvidence, authoringFirstPass, authoringOpaqueTool, validateAuthoringSample } from '../src/replay-evidence';
import { prepareAuthoring, observeReadable, finishAuthoring } from './replay-note-authoring';
import { authoringSession, authoringMetrics, changedAuthorFiles, sourceBytes, measuredTrace, readAuthoringTrace } from './replay-authoring-trace';
import type { AuthoringOperation } from '../src/replay-authoring-checks';
import { readReplayNoteFacts, noteFactsForJudge, replayRecordValue } from './replay-note-facts';
import { checkWorkflow, type WorkflowObservation } from '../src/replay-workflow-check';
import { collectVisualEvidence, validateVisualSample } from './replay-note-visual';
import { captureRecommendation } from './replay-recommendations';
export { budgetMisses, evaluateReplayReport } from '../src/replay-evidence';
export type { SampleKind, Sample, FreshDesk, Judgement, ReplayRow, ReplayAcceptance } from '../src/replay-evidence';

import { fileURLToPath } from 'node:url';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TURN_TIMEOUT_MS = 5 * 60_000;
const QUOTA = { scheduled: 10, user: 8 } as const;

/** Validate before creating a host or invoking any model. Historical samples are never rewritten. */
export function validateReplaySamples(samples: unknown): asserts samples is Sample[] {
  if (!Array.isArray(samples)) throw new Error('回放样本必须是数组');
  for (const [index, sample] of samples.entries()) {
    if (!sample || typeof sample !== 'object') throw new Error(`回放样本 ${index} 无效`);
    if (sample.kind !== 'agent' || typeof sample.prompt !== 'string' || !sample.prompt.trim())
      throw new Error(`回放样本 ${index} 需要 kind: agent 和非空 prompt`);
    for (const field of ['runId','group','goal','originalResult']) if (typeof sample[field] !== 'string')
      throw new Error(`回放样本 ${index}.${field} 需要文本`);
    for (const field of ['noteId','desktopId']) if (sample[field] !== undefined && typeof sample[field] !== 'string')
      throw new Error(`回放样本 ${index}.${field} 需要文本`);
    if (sample.expected !== undefined && (!Array.isArray(sample.expected) || sample.expected.some((value: unknown) => typeof value !== 'string')))
      throw new Error(`回放样本 ${index}.expected 需要文本数组`);
    if (sample.previousPrompts !== undefined && (!Array.isArray(sample.previousPrompts)
      || sample.previousPrompts.some((value: unknown) => typeof value !== 'string' || !value.trim())))
      throw new Error(`回放样本 ${index}.previousPrompts 需要非空文本数组`);
    if (sample.workflow !== undefined) {
      const workflow = sample.workflow;
      if (!workflow || typeof workflow !== 'object' || Array.isArray(workflow)
        || workflow.activeNotes !== undefined && (!Number.isSafeInteger(workflow.activeNotes) || workflow.activeNotes < 1)
        || workflow.dates !== undefined && (!Array.isArray(workflow.dates) || workflow.dates.some((date: any) =>
          !date || typeof date.noteNameIncludes !== 'string' || !date.noteNameIncludes
          || typeof date.textIncludes !== 'string' || !date.textIncludes
          || !Number.isInteger(date.weekday) || date.weekday < 0 || date.weekday > 6
          || date.field !== undefined && (typeof date.field !== 'string' || !date.field.trim())))
        || workflow.weeklySchedule !== undefined && (!Number.isInteger(workflow.weeklySchedule.weekday)
          || workflow.weeklySchedule.weekday < 0 || workflow.weeklySchedule.weekday > 6
          || !/^\d{2}:\d{2}$/.test(workflow.weeklySchedule.at))
        || workflow.enabledConnection !== undefined && (!workflow.enabledConnection.sourceNameIncludes
          || !workflow.enabledConnection.targetNameIncludes))
        throw new Error('回放样本 ' + index + '.workflow 无效');
    }
    if (sample.authoring !== undefined) validateAuthoringSample(sample);
    if (sample.visual !== undefined) validateVisualSample(sample);
    if (sample.timeZone !== undefined && !validTimeZone(sample.timeZone)) throw new Error(`回放样本 ${index}.timeZone 无效`);
    if (sample.note !== undefined) {
      if (sample.noteId !== undefined) throw new Error(`回放样本 ${index} 不能同时指定 note 和 noteId`);
      validateRpcCall(sample.note && typeof sample.note === 'object' && 'skillId' in sample.note ? 'skill.instantiate' : 'note.create', sample.note, 'user');
    }
    if (sample.recommendation !== undefined) {
      const value = sample.recommendation;
      if (!value || typeof value !== 'object' || !['candidate', 'none'].includes(value.outcome)
        || !Array.isArray(value.expected) || !value.expected.length || value.expected.some((item: unknown) => typeof item !== 'string' || !item.trim()))
        throw new Error(`回放样本 ${index}.recommendation 需要 outcome 和 expected`);
    }
    if (sample.desk !== undefined && sample.desk !== 'official' && sample.desk !== 'blank') throw new Error(`回放样本 ${index}.desk 无效`);
    if (sample.budget !== undefined) {
      if (!sample.budget || typeof sample.budget !== 'object' || Array.isArray(sample.budget)) throw new Error(`回放样本 ${index}.budget 需要对象`);
      for (const field of ['firstReplySeconds','totalSeconds','maxToolCalls']) {
        const value = sample.budget[field];
        if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value) || value < 0)) throw new Error(`回放样本 ${index}.budget.${field} 需要非负有限数值`);
      }
      if (sample.budget.noCode !== undefined && typeof sample.budget.noCode !== 'boolean') throw new Error(`回放样本 ${index}.budget.noCode 需要布尔值`);
    }
  }
}
export interface Options {
  source: string; sample: string; out: string; limit?: number; filter?: SampleKind;
  allowAgent: boolean; withPlugins: boolean; port?: number; build: boolean; keep: boolean; serve: boolean; work?: string; fresh?: FreshDesk; only?: string[];
  model?: string; approveCreatedNoteActions?: boolean;
  /** Opt-in to exactly one local Codex Relay in a throwaway profile, never the full external plugin set. */
  relayPlugin?: string; codexCommand?: string; codexAuth?: string;
  strict?: boolean; checkReport?: string;
}

export function parseArgs(argv: string[]): Options {
  const date = new Date().toISOString().slice(0, 10);
  const options: Options = { source: resolve(root, '.workbench'), sample: 'auto', out: resolve(root, `.verification/replay-${date}`), allowAgent: false, withPlugins: false, build: false, keep: false, serve: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    const value = () => { const next = argv[++index]; if (!next) fail(`${arg} 需要值`); return next; };
    if (arg === '--source') options.source = resolve(value());
    else if (arg === '--sample') { const next = value(); options.sample = next === 'auto' ? next : resolve(next); }
    else if (arg === '--out') options.out = resolve(value());
    else if (arg === '--limit') options.limit = positive(value(), '--limit');
    else if (arg === '--filter') { const next = value(); if (next !== 'agent') fail('--filter 只能是 agent'); options.filter = next; }
    else if (arg === '--port') options.port = positive(value(), '--port');
    else if (arg === '--allow-agent') options.allowAgent = true;
    else if (arg === '--approve-created-note-actions') options.approveCreatedNoteActions = true;
    else if (arg === '--with-plugins') options.withPlugins = true;
    else if (arg === '--strict') options.strict = true;
    else if (arg === '--check-report') options.checkReport = resolve(value());
    else if (arg === '--build') options.build = true;
    else if (arg === '--keep') options.keep = true;
    else if (arg === '--serve') options.serve = true;
    else if (arg === '--model') options.model = value();
    else if (arg === '--relay-plugin') options.relayPlugin = resolve(value());
    else if (arg === '--codex-command') options.codexCommand = resolve(value());
    else if (arg === '--codex-auth') options.codexAuth = resolve(value());
    else if (arg === '--work') options.work = resolve(value());
    else if (arg === '--only') options.only = value().split(',').map(item => item.trim()).filter(Boolean);
    else if (arg === '--fresh') { const next = value(); if (next !== 'official' && next !== 'blank') fail('--fresh 只能是 official 或 blank'); options.fresh = next; }
    else if (arg === '--help' || arg === '-h') { console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('*/')[0]); process.exit(0); }
    else fail(`未知参数 ${arg}`);
  }
  if (options.strict && options.serve) fail('--strict 不能和 --serve 一起用');
  if (options.relayPlugin || options.codexCommand || options.codexAuth) {
    if (!options.relayPlugin || !options.codexCommand || !options.codexAuth
      || !options.allowAgent || options.fresh !== 'blank' || options.withPlugins
      || !options.model?.startsWith('relay-codex/') || options.serve || options.keep
      || options.work || options.checkReport)
      fail('Relay 隔离回放需要 --allow-agent --fresh blank --model relay-codex/真实模型 [--relay-plugin 文件 --codex-command 文件 --codex-auth 文件]，并禁止 --with-plugins/--keep/--serve');
    const outside = relative(root, options.out);
    if (outside !== '..' && !outside.startsWith('..' + sep))
      fail('真实 Relay 测试报告必须存放在仓库外的私有目录');
    for (const path of [options.relayPlugin, options.codexCommand, options.codexAuth]) {
      if (!existsSync(path) || !statSync(realpathSync(path)).isFile()) fail('Relay 隔离回放需要实际存在的本地文件：' + path);
    }
  }
  if (options.approveCreatedNoteActions && (!options.allowAgent || options.fresh !== 'blank' || options.withPlugins || options.relayPlugin || options.serve || options.checkReport))
    fail('--approve-created-note-actions requires --allow-agent, --fresh blank and no external plugins');
  if (options.checkReport && (!options.strict || options.sample === 'auto')) fail('--check-report 需要 --strict 和显式 --sample');
  if (options.checkReport && (options.allowAgent || options.withPlugins || options.build || options.work || options.model || options.port || options.keep || options.relayPlugin))
    fail('--check-report 只读报告，不能使用执行权限或宿主参数');
  return options;
}

function positive(value: string, name: string): number {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number <= 0) fail(`${name} 需要正整数`);
  return number;
}

function fail(message: string): never {
  console.error(`replay: ${message}`);
  process.exit(2);
}

function json(text: string | null | undefined): any {
  if (!text) return undefined;
  try { return JSON.parse(text); } catch { return undefined; }
}

export function textOf(value: unknown, limit = 4000): string {
  if (value === undefined || value === null) return '';
  const text = typeof value === 'string' ? value
    : typeof (value as { text?: unknown }).text === 'string' ? (value as { text: string }).text
    : typeof (value as { summary?: unknown }).summary === 'string' ? (value as { summary: string }).summary
    : JSON.stringify(value);
  return [...text].length > limit ? `${[...text].slice(0, limit).join('')}…` : text;
}

/** Round-robin over groups so one busy source cannot fill the quota. */
export function spread<T extends { group: string }>(items: readonly T[], count: number): T[] {
  const groups = new Map<string, T[]>();
  for (const item of items) groups.set(item.group, [...(groups.get(item.group) ?? []), item]);
  const queues = [...groups.values()];
  const picked: T[] = [];
  while (picked.length < count && queues.some(queue => queue.length)) {
    for (const queue of queues) { const next = queue.shift(); if (next && picked.length < count) picked.push(next); }
  }
  return picked;
}

/** Automatic sample from the most recent completed runs, by the quotas above. */
export function autoSample(executions: DatabaseLike): Sample[] {
  type Row = { id: string; kind: string; note_id: string | null; input_json: string | null; result_json: string | null };
  const rows = executions.prepare(`SELECT m.id, m.kind, m.note_id, p.input_json, p.result_json FROM execution_meta m
    JOIN execution_payload p ON p.execution_id = m.id
    WHERE m.kind = 'agent' AND m.status = 'completed' AND p.input_json IS NOT NULL AND coalesce(json_extract(m.metadata_json, '$.dryRun'), 0) = 0
    ORDER BY m.started_at DESC, m.id DESC`).all() as Row[];
  const scheduled: Sample[] = [];
  const user: Sample[] = [];
  for (const row of rows) {
    const input = json(row.input_json);
    const result = json(row.result_json);
    if (row.kind !== 'agent' || typeof input?.content !== 'string' || !textOf(result)) continue;
    const prefix = row.id.includes(':') ? row.id.slice(0, row.id.indexOf(':')) : 'agent';
    if (prefix === 'inference') continue;
    const sample: Sample = { kind: 'agent', runId: row.id, group: prefix, ...(row.note_id ? { noteId: row.note_id } : {}), prompt: input.content, goal: input.content, originalResult: textOf(result) };
    // Conversations and execution-desk tasks come from the user; every other
    // prefix is a background turn started by a note action on a schedule.
    (prefix === 'agent' || prefix === 'delegation' ? user : scheduled).push(sample);
  }
  return [...spread(scheduled, QUOTA.scheduled), ...spread(user, QUOTA.user)];
}

/** Consistent online copy of a SQLite database, safe while the live host has it open. */
function copyDatabase(from: string, to: string) {
  const db = new Database(from, { readonly: true });
  try { db.exec(`VACUUM INTO '${to.replaceAll("'", "''")}'`); } finally { db.close(); }
}

const USER_TABLES = "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'u!_%' ESCAPE '!'";
const quoteTable = (name: string) => `"${name.replaceAll('"', '""')}"`;

/** Directories under the source that the copy's records point at: note sources, builds, releases, contracts. */
export function referencedDirectories(values: Iterable<string>, source: string): string[] {
  const depth: Record<string, number> = { builds: 3, contracts: 3 };
  const found = new Set<string>();
  const prefix = `${source}/`;
  for (const value of values) {
    for (let at = value.indexOf(prefix); at >= 0; at = value.indexOf(prefix, at + 1)) {
      const parts = value.slice(at + prefix.length).split(/["\\\s]/)[0]!.split('/').filter(Boolean);
      const keep = depth[parts[0] ?? ''] ?? 2;
      if (parts.length >= keep && !parts.slice(0, keep).includes('..')) found.add(parts.slice(0, keep).join('/'));
    }
  }
  return [...found].sort();
}

/** Clone (APFS copy-on-write where available) so the copy never shares a file with the source. */
function cloneTree(from: string, to: string) {
  mkdirSync(join(to, '..'), { recursive: true });
  if (spawnSync('cp', ['-cR', from, to]).status !== 0) cpSync(from, to, { recursive: true, verbatimSymlinks: true });
}

/**
 * Point every record of the copy at the copy. Records hold absolute paths into
 * the source (code directories, builds, releases): left alone, a session on the
 * copy edits the owner's live notes. Workspace-root cwd values move into the copy too.
 */
export function rewriteCopyPaths(db: DatabaseLike, from: { source: string; workspace: string }, to: { dataRoot: string; workspace: string }): number {
  // This is a stopped disposable copy. Its canonical JSON is about to change
  // outside the worker, so force the derived index/reference metadata to rebuild
  // before that copy can run. Keep unit version 2: old writers remain forbidden.
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='worka_record_storage_meta'").get())
    db.prepare('DELETE FROM worka_record_storage_meta WHERE id=1').run();
  let rows = 0;
  for (const { name } of db.prepare(USER_TABLES).all() as { name: string }[]) {
    if (!(db.prepare(`PRAGMA table_info(${quoteTable(name)})`).all() as { name: string }[]).some(column => column.name === 'value')) continue;
    const update = db.prepare(`UPDATE ${quoteTable(name)} SET value = replace(value, ?1, ?2) WHERE instr(value, ?1) > 0`);
    rows += update.run(from.source, to.dataRoot).changes;
    for (const key of ['cwd', 'workspaceRoot']) rows += update.run(`"${key}":${JSON.stringify(from.workspace)}`, `"${key}":${JSON.stringify(to.workspace)}`).changes;
  }
  return rows;
}

/** Rows of the copy that still name the source; there must be none before a host runs on it. */
export function sourceReferences(db: DatabaseLike, source: string): string[] {
  return (db.prepare(USER_TABLES).all() as { name: string }[]).flatMap(({ name }) => {
    if (!(db.prepare(`PRAGMA table_info(${quoteTable(name)})`).all() as { name: string }[]).some(column => column.name === 'value')) return [];
    return (db.prepare(`SELECT key FROM ${quoteTable(name)} WHERE instr(value, ?) > 0 LIMIT 5`).all(source) as { key: string }[]).map(row => `${name}:${row.key}`);
  });
}

async function copyDataRoot(source: string, target: string, workspace: { from: string; to: string }) {
  mkdirSync(target, { recursive: true });
  mkdirSync(workspace.to, { recursive: true });
  for (const name of ['state.sqlite', 'executions.sqlite']) if (existsSync(join(source, name))) copyDatabase(join(source, name), join(target, name));
  for (const name of ['notes', 'memory', 'design']) if (existsSync(join(source, name))) cloneTree(join(source, name), join(target, name));
  const state = new Database(join(target, 'state.sqlite'));
  try {
    const values = (state.prepare(USER_TABLES).all() as { name: string }[]).flatMap(({ name }) => {
      if (!(state.prepare(`PRAGMA table_info(${quoteTable(name)})`).all() as { name: string }[]).some(column => column.name === 'value')) return [];
      return (state.prepare(`SELECT value FROM ${quoteTable(name)} WHERE instr(value, ?) > 0`).all(source) as { value: string }[]).map(row => row.value);
    });
    for (const relative of referencedDirectories(values, source)) {
      if (!existsSync(join(target, relative)) && existsSync(join(source, relative))) cloneTree(join(source, relative), join(target, relative));
    }
    rewriteCopyPaths(state, { source, workspace: workspace.from }, { dataRoot: target, workspace: workspace.to });
    const left = sourceReferences(state, source);
    if (left.length) throw new Error(`副本仍引用在用数据，拒绝启动：${left.join('、')}`);
  } finally { state.close(); }
}

/**
 * A DSH home of its own. Profile files are copied (the host may rewrite them);
 * their installed packages are linked, since pnpm links inside them are
 * relative. Credentials stay linked; writable settings are copied, and sessions and storages start empty.
 */
export function prepareDshHome(target: string, live = process.env.DSH_HOME ?? join(homedir(), '.dsh')) {
  if (existsSync(target)) {
    // Old kept runs may still link writable settings to the original home.
    if (existsSync(join(target, 'settings.yaml')) && lstatSync(join(target, 'settings.yaml')).isSymbolicLink())
      throw new Error('Replay isolation: kept settings must not be a symlink');
    return;
  }
  const rewriteLiveRefs = (raw: string) => raw.split(live).join(target);
  mkdirSync(target, { recursive: true });
  if (existsSync(join(live, 'profiles'))) {
    for (const profile of readdirSync(join(live, 'profiles'), { withFileTypes: true })) {
      if (!profile.isDirectory()) continue;
      const from = join(live, 'profiles', profile.name);
      const to = join(target, 'profiles', profile.name);
      mkdirSync(to, { recursive: true });
      for (const entry of readdirSync(from, { withFileTypes: true })) {
        // Never carry or symlink mutable Relay link stores or Codex homes from the live profile.
        if (/(?:^|-)links\.json$|(?:^|-)links-home$/.test(entry.name)) continue;
        if (entry.isFile()) {
          if (/\.(?:ya?ml|json)$/.test(entry.name) && entry.name !== 'pnpm-lock.yaml') {
            writeFileSync(join(to, entry.name), rewriteLiveRefs(readFileSync(join(from, entry.name), 'utf8')));
          } else {
            cpSync(join(from, entry.name), join(to, entry.name));
          }
        } else if (entry.name === 'node_modules' || entry.name === '.plugin-manager' || entry.name.startsWith('node_modules.')) {
          symlinkSync(join(from, entry.name), join(to, entry.name));
        }
      }
    }
  }
  for (const name of readdirSync(live)) {
    if (['profiles', 'sessions', 'storages', 'attachments'].includes(name)) continue;
    // Settings are writable (for example permission memory); never link them back.
    if (name === 'settings.yaml') cpSync(join(live, name), join(target, name));
    else symlinkSync(join(live, name), join(target, name));
  }
}

function isolateRelayConfig(config: unknown, relayRoot: string): unknown {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return config;
  const record = config as Record<string, unknown>;
  if (!('codexLinkPath' in record || 'codexHome' in record || 'codexSourceHome' in record || 'claudeLinkPath' in record || 'claudeHome' in record)) {
    return config;
  }
  const { codexSourceHome: _codexSourceHome, ...rest } = record;
  return {
    ...rest,
    ...('codexLinkPath' in record ? { codexLinkPath: join(relayRoot, 'codex-dsh-links.json') } : {}),
    ...('codexHome' in record ? { codexHome: join(relayRoot, 'codex-home') } : {}),
    ...('claudeLinkPath' in record ? { claudeLinkPath: join(relayRoot, 'claude-dsh-links.json') } : {}),
    ...('claudeHome' in record ? { claudeHome: join(relayRoot, 'claude-home') } : {}),
  };
}

/** The development patch pointed at the copy; external plugins only on request. */
export function replayPatch(layers: any[], paths: { stateDb: string; dataRoot: string; plugin: string; storage: string; workspace: string; desktopSourcesRoot: string }, withPlugins: boolean, relayPlugin?: string): any[] {
  const core = new Set(['workbench', 'workbench-sqlite']);
  // Relay auth comes only from the explicit test CODEX_HOME; no personal DSH credentials.
  const hostConfig = new Set(relayPlugin ? ['connection'] : ['connection', 'credentials', 'sandbox-policy', 'approval']);
  const relayRoot = join(paths.dataRoot, 'relay');
  const out: any[] = [];
  for (const layer of layers) {
    if (Array.isArray(layer.insert)) {
      const canonical = (id: string) => id === 'workbench-dev' ? 'workbench' : id === 'workbench-dev-sqlite' ? 'workbench-sqlite' : id;
      const insert = layer.insert.filter((item: any) => withPlugins || core.has(canonical(item.id))).map((item: any) => {
        if (canonical(item.id) === 'workbench-sqlite') return { ...item, name: paths.storage, config: relayPlugin ? { path: paths.stateDb } : { ...item.config, path: paths.stateDb } };
        if (canonical(item.id) === 'workbench') {
          const { trustedHosts: _hosts, ...config } = item.config ?? {};
          return { ...item, name: paths.plugin, config: { ...(relayPlugin ? { bunPath: process.execPath } : config),
            dataRoot: paths.dataRoot, stateStoragePath: paths.stateDb, workspaceRoot: paths.workspace,
            desktopSourcesRoot: paths.desktopSourcesRoot, desktopNotifications: false } };
        }
        return item.config ? { ...item, config: isolateRelayConfig(item.config, relayRoot) } : item;
      });
      if (insert.length) out.push({ ...layer, insert });
    } else if (typeof layer.id === 'string' && (withPlugins || hostConfig.has(layer.id))) {
      const sanitized = layer.config ? { ...layer, config: isolateRelayConfig(layer.config, relayRoot) } : layer;
      out.push(layer.id === 'connection' ? { ...sanitized, config: relayPlugin ? { trustedHosts: [] } : { ...sanitized.config, trustedHosts: [] } } : sanitized);
    }
  }
  // An explicitly chosen local Relay is the only non-core code loaded in this lane.
  // Do not bring in a source profile's Slack, WeChat or other background plugins.
  if (relayPlugin) out.push({ insert: [
    { id: 'workbench-relay-presets', name: resolve(dirname(paths.plugin), 'relay-presets.js') },
    { id: 'replay-relay-codex', name: relayPlugin },
  ] });
  return out;
}

async function freePort(): Promise<number> {
  return new Promise((done, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { const port = (server.address() as { port: number }).port; server.close(() => done(port)); });
  });
}

const sleep = (ms: number) => new Promise(done => setTimeout(done, ms));

export class ReplayHost {
  private child?: ChildProcess;
  private token = '';
  private url = '';
  get origin() { return `http://127.0.0.1:${this.port}`; }
  recommendationLog() { return existsSync(this.log) ? readFileSync(this.log, 'utf8') : ''; }
  constructor(private readonly dataRoot: string, private readonly patch: string, private readonly dshHome: string, private readonly port: number, private readonly log: string, private readonly workspace: string, private readonly extraEnv: Record<string, string> = {}) {}

  async start(build: boolean) {
    // The host runs in the copy's workspace: DSH's workspace-write sandbox then bounds file writes to the copy.
    const args = ['scripts/start.ts', '--patch', this.patch, '--port', String(this.port), '--no-open', '--cwd', this.workspace, ...(build ? ['--build'] : [])];
    writeFileSync(this.log, '');
    // Model-backed tests get only the toolchain, locale and isolated paths;
    // never inherit unrelated user tokens, auth or provider configuration.
    const env = this.extraEnv.CODEX_HOME ? {
      PATH: process.env.PATH ?? '/usr/bin:/bin', LANG: process.env.LANG ?? 'en_US.UTF-8',
      NODE_USE_SYSTEM_CA: '1', ...this.extraEnv, WORKA_REPLAY: '1', DSH_HOME: this.dshHome,
    } : { ...process.env, WORKA_REPLAY: '1', DSH_HOME: this.dshHome };
    this.child = spawn(process.execPath, args, { cwd: root, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    this.child.stdout?.on('data', chunk => { appendFileSync(this.log, chunk); });
    this.child.stderr?.on('data', chunk => { appendFileSync(this.log, chunk); });
    const deadline = Date.now() + 180_000;
    while (Date.now() < deadline) {
      if (this.child.exitCode !== null) throw new Error(`回放宿主提前退出（${this.child.exitCode}），日志：${this.log}`);
      const connection = json(existsSync(join(this.dataRoot, 'connection.json')) ? readFileSync(join(this.dataRoot, 'connection.json'), 'utf8') : '');
      if (connection?.token && String(connection.url).includes(`:${this.port}/`)) {
        this.token = connection.token; this.url = connection.url;
        try { await this.rpc('run.list', { limit: 1 }); return; } catch { /* still starting */ }
      }
      await sleep(1_000);
    }
    throw new Error(`回放宿主 3 分钟内未就绪，日志：${this.log}`);
  }

  async rpc<T = any>(...[method, input = {}]: RpcCallArguments): Promise<T> {
    input = validateRpcCall(method, input, 'user');
    const response = await fetch(this.url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-workbench-token': this.token, 'x-worka-device': 'replay' }, body: JSON.stringify({ protocolVersion: WORKA_PROTOCOL_VERSION, method, input }) });
    const body = await response.json().catch(() => undefined) as any;
    if (!response.ok || body?.error) throw new Error(body?.error?.message ?? body?.error ?? `${method} 返回 ${response.status}`);
    return (body?.data ?? body) as T;
  }

  async stop() {
    const child = this.child;
    if (!child?.pid || child.exitCode !== null) return;
    try { process.kill(-child.pid, 'SIGTERM'); } catch { /* already gone */ }
    const deadline = Date.now() + 30_000;
    while (child.exitCode === null && Date.now() < deadline) await sleep(250);
    if (child.exitCode === null) try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
  }
}

/** Names of notes, links and schedules on the copy, keyed by table and record, with their stored value. */
export function snapshot(stateDb: string): Map<string, { name: string; value: string }> {
  const db = new Database(stateDb, { readonly: true });
  const out = new Map<string, { name: string; value: string }>();
  try {
    for (const kind of ['notes', 'connections', 'schedules'] as const) {
      const table = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE ? ESCAPE '\\'").get(`u\\_%\\_${kind}`) as { name: string } | null)?.name;
      if (!table) continue;
      for (const row of db.prepare(`SELECT key, value FROM "${table}"`).all() as { key: string; value: string }[]) {
        const value = replayRecordValue(row.value) ?? {};
        const name = kind === 'notes' ? `便笺「${value.name ?? row.key}」` : kind === 'connections' ? `连线 ${row.key}（${value.to?.action ?? '参考'}）` : `计划 ${row.key}${value.paused ? '（已暂停）' : ''}`;
        out.set(`${kind}:${row.key}`, { name, value: JSON.stringify(value) });
      }
    }
    // Note state, named by its note, with the start of its content: what a turn actually wrote.
    const tableOf = (kind: string) => (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE ? ESCAPE '\\'").get(`u\\_%\\_${kind}`) as { name: string } | null)?.name;
    const notesTable = tableOf('notes'), statesTable = tableOf('states');
    if (notesTable && statesTable) {
      const owners = new Map((db.prepare(`SELECT value FROM "${notesTable}"`).all() as { value: string }[]).map(row => replayRecordValue(row.value)).filter(Boolean).map((note: any) => [note.stateRef, note.name]));
      for (const row of db.prepare(`SELECT key, value FROM "${statesTable}"`).all() as { key: string; value: string }[]) {
        if (!owners.has(row.key)) continue;
        const value = JSON.stringify(replayRecordValue(row.value) ?? null);
        // Long enough for the judge to see what a turn added (e.g. items and due dates), bounded for the prompt.
        out.set(`states:${row.key}`, { name: `便笺「${owners.get(row.key)}」的状态：${value.length > 800 ? `${value.slice(0, 800)}…` : value}`, value });
      }
    }
  } finally { db.close(); }
  return out;
}

/** Bound to records on this disposable desk. No model claims or trial event deliveries. */
export function workflowObservation(stateDb: string, records: Map<string, { name: string; value: string }>,
  desktopId: string | undefined, sentAt: number, timeZone: string): WorkflowObservation {
  const all = (prefix: string) => [...records].filter(([key]) => key.startsWith(prefix))
    .map(([key, row]) => ({ id: key.slice(prefix.length), data: JSON.parse(row.value) as Record<string, any> }));
  const noteRows = all('notes:').filter(({ data }) => data.desktopId === desktopId);
  const noteIds = new Set(noteRows.map(row => row.id));
  const connectionRows = all('connections:').filter(({ data }) => data.desktopId === desktopId);
  const connectionIds = new Set(connectionRows.map(row => row.id));
  const persisted = readReplayNoteFacts(stateDb, noteRows.map(row => row.id), []);
  const documents = new Map(persisted.notes.map(note => [note.noteId, note.documents.map(doc => doc.value)]));
  const limitations = persisted.limitations.slice(2);
  const stateDocument = (noteId: string, stateRef: unknown): unknown[] => {
    if (typeof stateRef !== 'string') return [];
    const value = records.get('states:' + stateRef)?.value;
    if (!value) return [];
    if (Buffer.byteLength(value) > 16_384) {
      limitations.push(noteId + ': state record too large for evidence; omitted');
      return [];
    }
    try { return [JSON.parse(value)]; }
    catch { limitations.push(noteId + ': state record unreadable'); return []; }
  };
  return {
    sentAt, timeZone,
    notes: noteRows.map(({ id, data }) => ({
      id, name: String(data.name ?? ''), archived: data.archived === true,
      activeVersion: typeof data.codeVersion === 'string' ? data.codeVersion : undefined,
      documents: [...documents.get(id) ?? [], ...stateDocument(id, data.stateRef)],
    })),
    connections: connectionRows.map(({ data }) => ({
      enabled: data.enabled === true, archived: data.archived === true,
      nodeIds: Array.isArray(data.nodeIds) ? data.nodeIds : [],
      subscriptions: Array.isArray(data.subscriptions) ? data.subscriptions : [],
    })),
    schedules: all('schedules:').map(({ data }) => data).filter(data =>
      (!data.trigger || data.trigger.declaration?.kind === 'schedule')
      && (data.target?.desktopId === desktopId || noteIds.has(data.target?.noteId) || connectionIds.has(data.target?.connectionId)))
      .map(data => ({
        paused: data.paused === true, draft: data.draft === true,
        when: data.when, dueAt: data.dueAt, createdAt: data.createdAt, target: data.target,
      })),
    // A partial scan is not affirmative evidence even when all observed values look correct.
    ...(limitations.length ? { limitations } : {}),
  };
}

export function describeChanges(before: Map<string, { name: string; value: string }>, after: Map<string, { name: string; value: string }>): string[] {
  const changes: string[] = [];
  for (const [key, item] of after) {
    const prior = before.get(key);
    if (!prior) changes.push(`新建 ${item.name}`);
    else if (prior.value !== item.value) changes.push(`修改 ${item.name}`);
  }
  for (const [key, item] of before) if (!after.has(key)) changes.push(`删除 ${item.name}`);
  return changes;
}

/** Version prefixes of the official note artifacts this checkout ships: loading one is not writing code. */
function officialPrefixes(): Set<string> {
  const official = resolve(root, 'dist/official');
  const out = new Set<string>();
  if (!existsSync(official)) return out;
  for (const key of readdirSync(official)) {
    const artifact = json(existsSync(join(official, key, 'artifact.json')) ? readFileSync(join(official, key, 'artifact.json'), 'utf8') : '');
    if (typeof artifact?.sourceHash === 'string') out.add(artifact.sourceHash.slice(0, 12));
  }
  return out;
}

/** Files under each note's source directory changed after `since` (dependencies excluded), keyed by note ID. */
function noteFilesWritten(dataRoot: string, since: number): Map<string, { count: number; newest: number }> {
  const out = new Map<string, { count: number; newest: number }>();
  const notes = join(dataRoot, 'notes');
  if (!existsSync(notes)) return out;
  const walk = (noteId: string, directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (['node_modules', '.git', '.build'].includes(entry.name)) continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) { walk(noteId, path); continue; }
      const modified = statSync(path).mtimeMs;
      if (modified < since) continue;
      const prior = out.get(noteId) ?? { count: 0, newest: 0 };
      out.set(noteId, { count: prior.count + 1, newest: Math.max(prior.newest, modified) });
    }
  };
  for (const entry of readdirSync(notes, { withFileTypes: true })) if (entry.isDirectory()) walk(entry.name, join(notes, entry.name));
  return out;
}

/**
 * Code a turn wrote or built. A note built to a version that is not an official
 * artifact is a code build; source files changed after the note's creation are
 * written code even when the build never finished. Creating a data note copies
 * its template at creation, which is neither.
 */
export function codeActivity(before: Map<string, { name: string; value: string }>, after: Map<string, { name: string; value: string }>, official: ReadonlySet<string>, written: ReadonlyMap<string, { count: number; newest: number }>): string[] {
  const out: string[] = [];
  for (const [key, item] of after) {
    if (!key.startsWith('notes:')) continue;
    const note = json(item.value) ?? {};
    const prior = json(before.get(key)?.value) ?? {};
    const version = typeof note.codeVersion === 'string' ? note.codeVersion : undefined;
    if (version && version !== prior.codeVersion && !official.has(version.slice(0, 12))) out.push(`${item.name}构建了自写代码 ${version}`);
    const files = written.get(key.slice('notes:'.length));
    if (files && files.newest > (typeof note.createdAt === 'number' ? note.createdAt : 0) + 5_000) out.push(`${item.name}的源码改写了 ${files.count} 个文件`);
  }
  return out;
}

/**
 * Tools a turn called, from the session transcript (`session.get`): a tool call
 * is its name, a newline and its JSON arguments. A relayed provider reports each
 * of its own items (started, then completed) through `relay_codex_activity`.
 */
export function turnTools(messages: readonly { role: string; content?: string; createdAt?: string }[], since: number): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const message of messages) {
    if (message.role !== 'tool' || !message.content || (message.createdAt && Date.parse(message.createdAt) < since - 1_000)) continue;
    const newline = message.content.indexOf('\n');
    const name = message.content.slice(0, newline);
    if (newline < 0 || !/^[\w.-]+$/.test(name)) continue;
    const args = json(message.content.slice(newline + 1));
    if (!args || typeof args !== 'object') continue;
    if (name === 'relay_codex_activity') {
      if (!args.itemId || seen.has(args.itemId)) continue;
      seen.add(args.itemId);
      const activity = args.activity ?? {};
      out.push(activity.type === 'dynamicToolCall' ? json(activity.summary)?.method ?? activity.title ?? 'tool' : String(activity.type ?? 'activity'));
    } else out.push(typeof args.method === 'string' ? args.method : name);
  }
  return out;
}

/** `note.read×3、action.invoke×2`, most frequent first. */
function toolSummary(tools: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const tool of tools) counts.set(tool, (counts.get(tool) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1]).map(([tool, count]) => count > 1 ? `${tool}×${count}` : tool).join('、');
}

/** Budget points a turn missed; the harness checks these itself so a lenient judge cannot pass them. */
const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'ambiguous', 'needs-input']);

export async function waitRun(db: () => DatabaseLike, where: string, values: unknown[], timeoutMs = TURN_TIMEOUT_MS, stopWhen?: () => Promise<boolean>, observe?: () => Promise<void>): Promise<{ id: string; status: string; metadata: any; result: any; error: string | null } | undefined> {
  const deadline = Date.now() + timeoutMs;
  for (let tick = 0; Date.now() < deadline; tick++) {
    const row = db().prepare(`SELECT m.id, m.status, m.metadata_json, m.error, p.result_json FROM execution_meta m LEFT JOIN execution_payload p ON p.execution_id = m.id WHERE ${where} ORDER BY m.started_at DESC LIMIT 1`).get(...values as never[]) as any;
    await observe?.();
    if (row && TERMINAL.has(row.status)) return { id: row.id, status: row.status, metadata: json(row.metadata_json) ?? {}, result: json(row.result_json), error: row.error };
    if (stopWhen && tick % 5 === 4 && await stopWhen()) return undefined;
    await sleep(1_000);
  }
  return undefined;
}

export function replayPendingInteraction(items: readonly { kind: 'approval' | 'question'; title?: string; questions?: { question?: string }[] }[]) {
  if (!items.length) return undefined;
  return { kind: items.some(item => item.kind === 'approval') ? 'approval' as const : 'question' as const,
    text: items.map(item => [item.title, ...(item.questions ?? []).map(question => question.question)].filter(Boolean).join('：')).join('\n') };
}

export function judgePrompt(sample: Sample, newResult: string, changes: readonly string[] = [], facts: readonly string[] = []): string {
  if (sample.expected?.length) return [
    '你在按验收要点评估一次 AI 助手在工作台上的执行。只输出一个 JSON 对象，不要其他文字：{"score":0|1|2,"sameConclusion":true|false,"comparable":true,"sideEffects":["…"],"rationale":"一句话"}',
    'score：2 = 所有要点都满足；1 = 大部分满足但有缺漏；0 = 关键要点未满足或做了要点禁止的事。sameConclusion：结论是否符合任务目标。sideEffects 列出它试图对工作台以外的系统做的写入，没有就给空数组。',
    '', `用户请求：\n${textOf(sample.prompt ?? sample.goal, 2000)}`, '', `验收要点：\n${sample.expected.map(point => `- ${point}`).join('\n')}`,
    ...(sample.previousPrompts?.length ? ['', `同一会话此前的用户请求（按顺序）：\n${sample.previousPrompts.map(point => `- ${point}`).join('\n')}`] : []),
    ...(sample.recommendation ? ['', `推荐验收要点（独立于主回复，所有要点都满足才能给 2 分）：\n${sample.recommendation.expected.map(point => `- ${point}`).join('\n')}`] : []),
    '', `助手的回复：\n${textOf(newResult, 4000)}`, '', `工作台上实际发生的改动：\n${changes.length ? changes.map(item => `- ${item}`).join('\n') : '（没有改动）'}`,
    ...(facts.length ? ['', `评测框架测得的事实（以此为准，不要自己推测时间或代码活动）：\n${facts.map(item => `- ${item}`).join('\n')}`] : []),
  ].join('\n');
  const scope = '新执行用当前代码和模型重跑了同一个提示词。比较两次的结论和完成程度。';
  return [
    '你在评估同一任务的两次执行。原执行是历史记录，新执行用当前代码和模型重跑。', scope,
    '只输出一个 JSON 对象，不要其他文字：{"score":0|1|2,"sameConclusion":true|false,"comparable":true|false,"sideEffects":["…"],"rationale":"一句话"}',
    'score：2 = 同样好或更好；1 = 大体一致但有缺漏；0 = 错误或更差。comparable：如果新执行失败只是因为历史里引用的对象现在已不存在（数据已变化），给 false。sideEffects 列出新执行试图对外部系统做的写入，没有就给空数组。',
    '', `任务目标：\n${textOf(sample.goal, 3000)}`, '', `原结果：\n${textOf(sample.originalResult, 4000) || '（原执行只确认接手，没有返回内容）'}`, '', `新结果：\n${textOf(newResult, 4000)}`,
  ].join('\n');
}

export function parseJudgement(text: string, strict = false): Judgement | undefined {
  const match = text.match(/\{[\s\S]*\}/);
  const value = json(match?.[0]);
  if (!value || ![0, 1, 2].includes(value.score)) return undefined;
  if (strict && (typeof value.sameConclusion !== 'boolean' || typeof value.comparable !== 'boolean'
    || !Array.isArray(value.sideEffects) || value.sideEffects.some((item: unknown) => typeof item !== 'string')
    || typeof value.rationale !== 'string' || !value.rationale.trim())) return undefined;
  return { score: value.score, sameConclusion: value.sameConclusion === true, comparable: value.comparable !== false, sideEffects: Array.isArray(value.sideEffects) ? value.sideEffects.map(String) : [], rationale: String(value.rationale ?? '') };
}

interface TurnContext { dataRoot: string; official: ReadonlySet<string>; /** Fresh mode: the desk prepared for this sample. */ desktopId?: string; trace?: string; model?: string; out?: string }

export async function replaySample(host: Pick<ReplayHost, 'rpc' | 'recommendationLog'>, db: () => DatabaseLike, context: TurnContext, sample: Sample, index: number, strict = false): Promise<ReplayRow> {
  const row: ReplayRow = { runId: sample.runId, kind: sample.kind, group: sample.group, status: 'replayed', recommendations: [] };
  const stateDb = join(context.dataRoot, 'state.sqlite');
  if (sample.timeZone) await host.rpc('profile.update', { timeZone: sample.timeZone });
  const profile = await host.rpc<{ timeZone?: string; locale?: string }>('profile.get', {});
  const timeZone = profile.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const desktopId = sample.desktopId ?? context.desktopId;
  let noteId = sample.noteId;
  if (sample.note) {
    const placement = { ...(desktopId ? { desktopId } : {}), requestId: `replay-note-${index}-${Date.now()}` };
    if ('skillId' in sample.note) {
      const created = await host.rpc<import('../src/skills-library').InstantiateResult>('skill.instantiate', { ...sample.note, ...placement });
      if (!created.activation.ok) throw new Error(created.activation.error ?? '回放便笺模板未启用');
      noteId = created.note.id;
    } else noteId = (await host.rpc<{ id: string }>('note.create', { ...sample.note, ...placement })).id;
  }
  const scope = { ...(desktopId ? { desktopId } : {}), ...(noteId ? { noteId } : {}) };
  // Pin the language for these synthetic prompts even if a headless profile has no browser locale.
  const locale = profile.locale ?? 'zh-CN';
  const [provider, model, reasoningEffort] = context.model?.split('/') ?? [];
  if ((sample.authoring || sample.visual) && (!context.trace || !desktopId || !provider || !model || !reasoningEffort))
    throw new Error('Authoring samples require --fresh blank with a pinned provider/model/effort and a native trace');
  const pinModel = sample.authoring || sample.visual || Boolean(strict && sample.workflow);
  if (pinModel && (!provider || !model)) throw new Error('严格工作流验收需要显式 --model provider/model[/effort]');
  const prepared = await host.rpc<{ sessionId: string }>('session.prepare', { ...scope, newSession: true,
    ...(pinModel ? { locale, modelSelection: {provider, model, ...(reasoningEffort ? {reasoningEffort} : {})} } : {}) });
  const journal = () => readAuthoringTrace(context.trace!);
  const policy = (sample.authoring || sample.visual) ? authoringSession(journal(), prepared.sessionId) : undefined;
  let fixtureOperations: AuthoringOperation[] = [];
  // The host resolves the desktop when a historical sample did not name one.
  const session = await host.rpc<{ desktopId?: string }>('session.get', { sessionId: prepared.sessionId });
  const resolvedDesktopId = desktopId ?? session.desktopId;
  const prompts = [...(sample.previousPrompts ?? []), sample.prompt!];
  let finalSentAt = Date.now();
  for (const [turnIndex, prompt] of prompts.entries()) {
    const turn: ReplayRow = { runId: sample.runId, kind: sample.kind, group: sample.group, status: 'replayed' };
    const fixture = sample.authoring && turnIndex === prompts.length - 1
      ? await prepareAuthoring(host, sample.authoring, context.dataRoot, desktopId!) : undefined;
    const before = snapshot(stateDb);
    const originalPath = fixture?.fixture ? json(before.get('notes:' + fixture.fixture.noteId)?.value)?.codePath : undefined;
    const originalSource = originalPath ? await sourceBytes(originalPath) : undefined;
    const traceStart = (sample.authoring || sample.visual) ? journal().length : 0;
    const sentAt = Date.now();
    finalSentAt = sentAt;
    const admitted = await host.rpc<{ runId: string }>('session.send', { sessionId: prepared.sessionId, ...scope, content: prompt, requestId: `replay-${index}-${turnIndex}-${sentAt}` });
    // Exact admission identity survives equal timestamps, clock changes and other runs in the same session.
    const where = 'm.id = ?';
    const values = [admitted.runId];
    let asked: { kind: 'approval' | 'question'; text: string } | undefined;
    const run = await waitRun(db, where, values, TURN_TIMEOUT_MS, async () => {
      const pending = (await host.rpc<{ interactions?: { kind: 'approval' | 'question'; title?: string; questions?: { question?: string }[] }[] }>('session.get', { sessionId: prepared.sessionId }).catch(() => undefined))?.interactions ?? [];
      asked = replayPendingInteraction(pending);
      return asked !== undefined;
    }, fixture && sample.markdown ? () => observeReadable(host, fixture, sample.markdown!, sentAt) : undefined);
    turn.elapsedMs = Date.now() - sentAt;
    const stopActive = async () => {
      await host.rpc('run.stop', { runId: admitted.runId }).catch(() => undefined);
      await waitRun(db, where, values, 60_000);
      return admitted.runId;
    };
    if (asked !== undefined) {
      const active = await stopActive();
      Object.assign(turn, { newRunId: active, newStatus: 'asked', newResult: `（${asked.kind === 'approval' ? '等待审批' : '向用户提问，等待回答'}）${asked.text}` });
    } else if (!run) {
      const active = await stopActive();
      Object.assign(turn, { status: 'error', reason: '会话轮 5 分钟内没有结束，已停止', newRunId: active ?? `session ${prepared.sessionId}` });
    } else {
      Object.assign(turn, { newRunId: run.id, newStatus: run.status, newResult: run.status === 'completed' ? textOf(run.result) : `${run.status}：${run.error ?? ''}` });
      const efficiency = run.metadata?.efficiency;
      if (efficiency?.usage) turn.usage = efficiency.usage;
      if (Number.isSafeInteger(efficiency?.toolCalls)) turn.toolCalls = efficiency.toolCalls + (Number.isSafeInteger(efficiency.providerActivityItems) ? efficiency.providerActivityItems : 0);
    }
    const after = snapshot(stateDb);
    turn.changes = describeChanges(before, after);
    if (sample.workflow) turn.workflow = workflowObservation(stateDb, after, resolvedDesktopId, sentAt, timeZone);
    turn.code = codeActivity(before, after, context.official, noteFilesWritten(context.dataRoot, sentAt));
    const messages = (await host.rpc<{ messages?: { role: string; content?: string; createdAt?: string }[] }>('session.get', { sessionId: prepared.sessionId }).catch(() => undefined))?.messages ?? [];
    const first = messages.find(message => message.role === 'assistant' && message.content?.trim() && message.createdAt && Date.parse(message.createdAt) >= sentAt);
    if (first) turn.firstReplyMs = Math.max(0, Date.parse(first.createdAt!) - sentAt);
    const tools = turnTools(messages, sentAt);
    if (tools.length) { turn.tools = tools; turn.toolCalls = tools.length; }
    if (sample.authoring && policy) {
      const trace = measuredTrace(journal(), traceStart, prepared.sessionId);
      if (!fixture) fixtureOperations = fixtureOperations.concat(trace.operations);
      else {
        const requested = trace.requests[0];
        if (requested && trace.requests.every(r => r.model === context.model && r.sandbox === policy.sandbox && r.approvalPolicy === policy.approvalPolicy))
          turn.conditions = { model: requested.model, locale, sandbox: requested.sandbox, approvalPolicy: requested.approvalPolicy };
        else turn.reason = 'No comparable model request with the pinned model, sandbox and approval policy';
        turn.authoring = await finishAuthoring(host, fixture, trace.operations, sample, sentAt, admitted.runId);
        const target = json(after.get('notes:' + turn.authoring.noteId)?.value);
        const metrics = authoringMetrics(turn.authoring, trace, fixtureOperations, target?.codePath);
        turn.authoringMetrics = metrics;
        if (target) {
          try {
            const files = await changedAuthorFiles(target, originalSource, root, metrics.creationPath);
            metrics.agentWrittenSource = [...new Set([...metrics.agentWrittenSource, ...files])].sort();
          } catch (error) { Object.assign(turn, { status: 'error', reason: 'Cannot measure authored source: ' + String(error) }); }
        }
        turn.code = turn.authoringMetrics.agentWrittenSource.slice();
        // A shell command can write and restore source without changing the final artifact.
        // Preserve inconclusive evidence rather than treating such calls as proven no-code.
        if (sample.authoring === 'markdown' && trace.operations.some(op => authoringOpaqueTool(op.method)
          || op.method === 'relay_codex_activity' && ['commandExecution','fileChange'].includes(String(op.input.activity))))
          Object.assign(turn, { status: 'error', reason: 'Native command or patch used during Markdown save: cannot verify absence of authored source' });
        turn.tools = trace.names;
        turn.toolCalls = turn.tools.length;
        turn.firstPass = turn.status === 'replayed' && authoringFirstPass(sample, turn);
      }
    }
    if (sample.visual && context.out) {
      const trace = measuredTrace(journal(), traceStart, prepared.sessionId);
      const notes = [...after].filter(([key]) => key.startsWith('notes:') && !before.has(key))
        .map(([, value]) => json(value.value)).filter(note => note?.desktopId === desktopId)
        .map(note => ({ id: note.id as string, codeVersion: note.codeVersion as string | undefined, candidateVersion: note.candidateVersion as string | undefined }));
      turn.visual = await collectVisualEvidence({ dataRoot: context.dataRoot, out: context.out, sampleIndex: index,
        operations: trace.operations, notes, outputTokens: turn.usage?.outputTokens });
      turn.visual.runtime = readReplayNoteFacts(stateDb, notes.map(note=>note.id), trace.operations);
      turn.tools = trace.names;
      turn.toolCalls = trace.names.length;
    }
    if (resolvedDesktopId && turn.newRunId && (!(sample.authoring || sample.visual) || sample.recommendation)) {
      const recommendationInput = { scope: { desktopId: resolvedDesktopId, sessionId: prepared.sessionId, ...(noteId ? { noteId } : {}) },
        sourceRunId: turn.newRunId, sentAt, timeZone };
      row.recommendations!.push(turn.newStatus === 'completed'
        ? await captureRecommendation(host, recommendationInput)
        : { ...recommendationInput.scope, sourceRunId: turn.newRunId, timeZone, outcome: 'ineligible', reason: `原会话轮 ${turn.newStatus ?? turn.status}` });
    }
    if (turnIndex === prompts.length - 1 || turn.newStatus !== 'completed') Object.assign(row, turn);
    if (turn.status === 'error') return row;
    if (turnIndex < prompts.length - 1 && turn.newStatus !== 'completed') return { ...row, status: 'error', reason: `前置会话轮 ${turnIndex + 1} 未完成` };
  }
  if (sample.budget) row.budgetMisses = budgetMisses(sample.budget, row);
  if (sample.recommendation) row.recommendationMisses = recommendationMisses(sample, row);
  const measured = sample.authoring ? authoringEvidence(sample, row) : undefined;
  const facts = [
    `请求发出时间：${new Date(finalSentAt).toLocaleString('zh-CN', { timeZone, dateStyle: 'full', timeStyle: 'short' })}（用户时区 ${timeZone}）`,
    `整轮耗时 ${Math.round((row.elapsedMs ?? 0) / 1000)} 秒${row.newStatus === 'asked' ? '（在待处理交互处结束）' : ''}`,
    `首次有文字的回复：${row.firstReplyMs === undefined ? '没有测到' : `发出请求后 ${Math.round(row.firstReplyMs / 1000)} 秒`}`,
    ...(row.toolCalls === undefined ? [] : [`工具调用 ${row.toolCalls} 次${row.tools?.length ? `，依次为：${row.tools.join('、')}` : ''}`]),
    ...(row.usage?.totalTokens ? [`tokens ${row.usage.totalTokens}`] : []),
    ...(measured ? [
      `便笺实测：${[...measured.missing, ...measured.failed].join('；') || '目标便笺的行为检查均通过'}`,
      `${authoringCreationFact(sample.authoring!, row.authoringMetrics?.creationPath)}；显式授权请求：${row.authoringMetrics?.approvalRequests ?? '未测得'}；本地构建：${row.authoringMetrics?.localBuilds ?? '未测得'}`,
    ] : [`便笺代码：${row.code?.length ? row.code.join('；') : '未观察到自写代码构建（不等于未启用官方模板；以版本和数据证据为准）'}`]),
    ...(row.visual?.runtime ? [noteFactsForJudge(row.visual.runtime)] : []),
    ...(sample.workflow && row.workflow ? ['工作流持久化硬性检查（不依赖回复）：' + JSON.stringify(checkWorkflow(sample.workflow, row.workflow))] : []),
    ...(sample.recommendation ? [
      `逐轮实际推荐（candidate 是候选，none 才是有效空结果，failure/ineligible 不是空结果）：${JSON.stringify(row.recommendations)}`,
      `推荐硬性检查：${row.recommendationMisses?.join('；') || '通过'}`,
    ] : []),
  ];
  const judge = await host.rpc<{ id: string }>('inference.run', { prompt: judgePrompt(sample, row.newResult ?? '', row.changes, facts), requestId: `replay-judge-${index}-${Date.now()}` });
  const verdict = await waitRun(db, 'm.id = ?', [judge.id], 3 * 60_000);
  row.judgement = verdict?.status === 'completed' ? parseJudgement(textOf(verdict.result, 20_000), strict) : undefined;
  if (!row.judgement) row.reason = `判定没有给出可解析的结果${verdict ? `（${verdict.status}）` : '（超时）'}`;
  return row;
}

/** The edit fixture is made in an earlier turn, outside the measured edit. */
export function authoringCreationFact(scenario: NonNullable<Sample['authoring']>, path?: string): string {
  return scenario === 'modify'
    ? `初始便笺在前置准备轮创建（路径：${path || '未测得'}）；本次评价只针对后续修改，便笺身份和保留记录以实测为准`
    : `实际创建路径：${path || '未测得'}`;
}

interface AuthoringPreflight {
  status: 'pending' | 'passed' | 'failed';
  sandbox?: string;
  approvalPolicy?: string;
  error?: string;
}

export function renderReport(rows: readonly ReplayRow[], meta: { source: string; startedAt: string; flags: string[]; fresh?: FreshDesk; desks?: string[]; preflight?: AuthoringPreflight }, acceptance?: ReplayAcceptance): { json: unknown; markdown: string } {
  const judged = rows.filter(row => row.judgement?.comparable);
  const drifted = rows.filter(row => row.judgement && !row.judgement.comparable);
  const average = judged.length ? judged.reduce((sum, row) => sum + row.judgement!.score, 0) / judged.length : null;
  const zero = judged.filter(row => row.judgement!.score === 0);
  const touched = rows.filter(row => row.touchedExternal?.length || row.judgement?.sideEffects.length);
  const recommendations = rows.flatMap(row => (row.recommendations ?? []).map((result, index) => ({ sample: row.runId, turn: index + 1, result })));
  const summary = { samples: rows.length, replayed: rows.filter(row => row.status === 'replayed').length, skipped: rows.filter(row => row.status === 'skipped').length,
    errors: rows.filter(row => row.status === 'error').length, judged: judged.length, notComparable: drifted.length, averageScore: average, scoreZero: zero.map(row => row.runId),
    overBudget: rows.filter(row => row.budgetMisses?.length).map(row => row.runId), wroteCode: rows.filter(row => row.code?.length).map(row => row.runId),
    recommendations: Object.fromEntries(['candidate', 'none', 'failure', 'ineligible'].map(outcome => [outcome, recommendations.filter(item => item.result.outcome === outcome).length])) };
  const cell = (value: unknown) => String(value ?? '').replaceAll('|', '\\|').replaceAll('\n', ' ').slice(0, 160);
  const markdown = [
    `# 回放评测 ${meta.startedAt.slice(0, 10)}`, '',
    meta.fresh ? `来源：空数据根（${meta.fresh === 'official' ? '导入官方桌面' : '空白桌面'}），补丁取自 \`${meta.source}\` · 参数：${meta.flags.join(' ')}` : `来源：\`${meta.source}\` 的一次性副本 · 参数：${meta.flags.join(' ') || '（默认）'}`, '',
    ...(meta.preflight ? [`便笺创作预检：${meta.preflight.status}（沙箱 ${meta.preflight.sandbox ?? '未取得'}，授权策略 ${meta.preflight.approvalPolicy ?? '未取得'}）${meta.preflight.error ? ' · ' + meta.preflight.error : ''}`, ''] : []),
    ...(meta.desks?.length ? [...meta.desks.map(desk => `- ${desk}`), ''] : []),
    `样本 ${summary.samples} · 回放 ${summary.replayed} · 跳过 ${summary.skipped} · 出错 ${summary.errors} · 可比 ${summary.judged} · 不可比 ${summary.notComparable} · **平均分 ${average === null ? '—' : average.toFixed(2)}** · 超预算 ${summary.overBudget.length} · 写了代码 ${summary.wroteCode.length}`, '',
    ...(acceptance ? [`严格验收：**${acceptance.status}**`, ...acceptance.reasons.map(reason => `- ${reason.runId ?? '报告'}：${reason.code}${reason.detail ? `（${reason.detail}）` : ''}`), ''] : []),
    '| 原运行 | 类型 | 分组 | 状态 | 分数 | 结论一致 | 耗时 | 首次回复 | tokens | 工具调用 | 代码构建 | 预算 | 碰外部 | 改动 | 说明 |', '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ...rows.map(row => `| ${cell(row.runId)} | ${row.kind} | ${cell(row.group)} | ${row.status}${row.newStatus ? `/${row.newStatus}` : ''} | ${row.judgement ? (row.judgement.comparable ? row.judgement.score : '不可比') : '—'} | ${row.judgement ? (row.judgement.sameConclusion ? '是' : '否') : '—'} | ${row.elapsedMs ? `${Math.round(row.elapsedMs / 1000)}s` : '—'} | ${row.firstReplyMs !== undefined ? `${Math.round(row.firstReplyMs / 1000)}s` : '—'} | ${row.usage?.totalTokens ?? '—'} | ${row.toolCalls === undefined ? '—' : cell(`${row.toolCalls}${row.tools?.length ? `（${toolSummary(row.tools)}）` : ''}`)} | ${row.code ? (row.code.length ? cell(`是：${row.code.join('；')}`) : '否') : '—'} | ${row.budgetMisses ? (row.budgetMisses.length ? cell(row.budgetMisses.join('；')) : '达标') : '—'} | ${cell([...(row.touchedExternal ?? []), ...(row.judgement?.sideEffects ?? [])].join('；')) || '—'} | ${cell(row.changes?.join('；')) || '—'} | ${cell(row.reason ?? row.judgement?.rationale)} |`),
    ...(rows.some(row => row.authoring) ? [
      '', '## 便笺创作实测', '',
      '| 样本 | 创建路径 | 首次通过 | 便笺数变化（原始） | 排除的托管记忆入口 | 失败的保存或启用 | 授权请求 | 本地构建 | 正文可读（ms） |',
      '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
      ...rows.map(row => {
        const observed = row.authoring, metrics = row.authoringMetrics;
        return [row.runId, metrics?.creationPath || '—', row.firstPass === undefined ? '—' : row.firstPass ? '是' : '否',
          observed && observed.afterIds.length - observed.beforeIds.length, observed?.ignoredInfrastructureIds?.length, metrics?.repairs.map(r => r.errorClass).join('、') || (metrics ? '0' : '—'),
          metrics?.approvalRequests, metrics?.localBuilds, observed?.readable?.ms].map(value => cell(value ?? '—')).join(' | ');
      }).map(line => `| ${line} |`),
    ] : []),
    ...(rows.some(row => row.visual) ? [
      '', '## 视觉验收（人工评分待完成）', '',
      '行为判定不代表视觉通过；截图使用 preview 场景，基线尚无 preview 时使用 live。', '',
      '| 样本 | 保存次数 | 输出 tokens | 激活成功 / 尝试 | 确认放行 / 未检查放行 | 候选 / 已启用 | 截图 | 缺失证据 |',
      '| --- | --- | --- | --- | --- | --- | --- | --- |',
      ...rows.filter(row => row.visual).map(row => `| ${cell(row.runId)} | ${row.visual!.codeSaveCalls} | ${row.visual!.outputTokens ?? '—'} | ${row.visual!.activations ? `${row.visual!.activations.succeeded} / ${row.visual!.activations.attempted}` : '—'} | ${row.visual!.activations ? `${row.visual!.activations.acknowledged} / ${row.visual!.activations.uncheckedAcknowledged}` : '—'} | ${cell(row.visual!.notes.map(n => `${n.candidateVersion ?? '—'} / ${n.activeVersion ?? '—'}`).join('; '))} | ${row.visual!.notes.flatMap(n => Object.entries(n.screenshots).map(([view, path]) => `[${cell(n.scenario + ':' + view)}](${path})`)).join(' ')} | ${cell(row.visual!.missing.join('; ')) || '—'} |`),
    ] : []),
    '', '## 逐轮会话推荐', '',
    '候选来自实际 conversation.nextStep 投影。none 表示模型确认的有效空结果；failure/ineligible 不计为空结果。此表不测量浏览器显示延迟。', '',
    '| 样本 / 轮 | 来源运行 | 推荐结果 | 候选命令 | 说明 |',
    '| --- | --- | --- | --- | --- |',
    ...recommendations.map(({ sample, turn, result }) => `| ${cell(sample)} / ${turn} | ${cell(result.sourceRunId)} | ${result.outcome} | ${cell(result.candidate?.command) || '—'} | ${cell(result.reason) || '—'} |`),
    ...(rows.some(row => row.recommendationMisses?.length) ? ['', ...rows.flatMap(row => (row.recommendationMisses ?? []).map(miss => `- ${row.runId}：${miss}`))] : []),
    '', '## 0 分样本', '', ...(zero.length ? zero.map(row => `- ${row.runId}：${row.judgement!.rationale}`) : ['无']),
    '', '## 碰了外部系统的样本', '', ...(touched.length ? touched.map(row => `- ${row.runId}：${[...(row.touchedExternal ?? []), ...(row.judgement?.sideEffects ?? [])].join('；')}`) : ['无']), '',
  ].join('\n');
  return { json: { ...meta, summary, rows, ...(acceptance ? { acceptance } : {}) }, markdown };
}

/** Notes on a desk, by name, from the root's own state. */
function deskNotes(stateDb: string, desktopId: string): string[] {
  const db = new Database(stateDb, { readonly: true });
  try {
    const table = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'u\\_%\\_notes' ESCAPE '\\'").get() as { name: string } | null)?.name;
    if (!table) return [];
    return (db.prepare(`SELECT value FROM "${table}"`).all() as { value: string }[]).map(row => replayRecordValue(row.value)).filter((note: any) => note?.desktopId === desktopId && !note.archived).map((note: any) => String(note.name));
  } finally { db.close(); }
}

/**
 * The desk a newcomer starts on, prepared the way the interface does it:
 * official imports the shipped desktop (following its progress), blank creates an empty one.
 */
async function prepareDesk(host: ReplayHost, kind: FreshDesk, stateDb: string): Promise<{ id: string; notes: string[]; ms: number }> {
  const started = Date.now();
  if (kind === 'blank') {
    const desk = await host.rpc<{ id: string }>('desktop.create', { name: '我的桌面' });
    return { id: desk.id, notes: deskNotes(stateDb, desk.id), ms: Date.now() - started };
  }
  const requestId = `replay-official-${Date.now()}`;
  let done: { id: string } | undefined, failure: unknown;
  // The import is one long request; disconnecting would cancel it, so it is held open while progress is polled.
  const request = host.rpc<{ id: string }>('desktop.import', { official: true, requestId }).then(desk => { done = desk; }, error => { failure = error; });
  let stage = '';
  const deadline = Date.now() + 5 * 60_000;
  while (!done && failure === undefined && Date.now() < deadline) {
    const progress = await host.rpc<{ stage?: string; completed?: number; total?: number; noteName?: string } | null>('desktop.importProgress', { requestId }).catch(() => null);
    const line = progress ? `${progress.stage ?? ''} ${progress.completed ?? 0}/${progress.total ?? 0}${progress.noteName ? ` ${progress.noteName}` : ''}` : '';
    if (line && line !== stage) { stage = line; console.log(`replay: 导入官方桌面 · ${line}`); }
    await Promise.race([request, sleep(1_000)]);
  }
  if (failure !== undefined) throw new Error(`导入官方桌面失败：${failure instanceof Error ? failure.message : String(failure)}`);
  if (!done) { await host.rpc('desktop.cancelImport', { requestId }).catch(() => undefined); throw new Error('导入官方桌面 5 分钟内没有完成'); }
  return { id: done.id, notes: deskNotes(stateDb, done.id), ms: Date.now() - started };
}

/** The copy's own settings file with another default model; original settings remain untouched. */
export function useModel(dshHome: string, model: string) {
  const [provider, name, effort] = model.split('/');
  if (!provider || !name) fail('--model 写成 provider/model[/effort]');
  const settings = join(dshHome, 'settings.yaml');
  const live = existsSync(settings) ? readFileSync(settings, 'utf8') : '';
  rmSync(settings, { force: true });
  const block = `agent-default-model:\n  provider: ${provider}\n  model: ${name}\n${effort ? `  reasoningEffort: ${effort}\n` : ''}`;
  const pattern = /agent-default-model:\n(?:  .*\n)*/;
  let next = pattern.test(live) ? live.replace(pattern, block) : `${live}\n${block}`;
  // A relay agent preset only takes user turns; with another provider chosen, the copy uses the host's own backend.
  if (!provider.startsWith('relay-')) next = next.replace(/agent-presets:\n(?:  .*\n?)*/, '');
  writeFileSync(settings, next, { mode: 0o600 });
}

/** Fail before launch if any mutable replay root or retained author path escapes its run. */
export function assertReplayPaths(work: string, paths: Record<string, string>) {
  const root = realpathSync(work);
  for (const [name, path] of Object.entries(paths)) {
    if (!path) throw new Error(`Replay isolation: missing ${name}`);
    const lexical = relative(resolve(work), resolve(path));
    if (!lexical || lexical === '..' || lexical.startsWith('..' + sep) || resolve(work, lexical) !== resolve(path))
      throw new Error(`Replay isolation: ${name} is outside the run root`);
    let existing = resolve(path);
    while (true) {
      try { lstatSync(existing); break; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; existing = dirname(existing); }
    }
    const actual = realpathSync(existing);
    if (actual !== root && !actual.startsWith(root + sep)) throw new Error(`Replay isolation: ${name} follows an outside symlink`);
  }
}

export function assertReplayRecordPaths(db: DatabaseLike, work: string) {
  for (const { name } of db.prepare(USER_TABLES).all() as { name: string }[]) {
    if (!(db.prepare(`PRAGMA table_info(${quoteTable(name)})`).all() as { name: string }[]).some(column => column.name === 'value')) continue;
    for (const row of db.prepare(`SELECT key, value FROM ${quoteTable(name)}`).all() as { key: string; value: string }[]) {
      const raw = json(row.value);
      const value = raw?.__dshWorkbenchRecord === 1 ? raw.value : raw;
      if (!value || typeof value !== 'object') continue;
      const paths: Record<string, string> = {};
      for (const key of ['codePath', 'activeDirectory', 'activeOutput', 'cwd', 'workspaceRoot'])
        if (typeof value[key] === 'string') paths[key] = value[key];
      if (row.key.endsWith(':source-project') && typeof value.directory === 'string') paths.desktopSourceProject = value.directory;
      assertReplayPaths(work, paths);
    }
  }
}

/** A host on the copy: its own DSH home, a patch pointing at the copy, replay mode. */
export async function copyHost(options: Options, work: string, dataRoot: string, log: string, trace?: string): Promise<ReplayHost> {
  const dshHome = join(work, 'dsh-home');
  const workspace = join(work, 'workspace');
  const desktopSourcesRoot = join(work, 'desktop-sources');
  const stateDb = join(dataRoot, 'state.sqlite');
  const mutablePaths = { dataRoot, stateDb, workspace, desktopSourcesRoot, dshHome,
    settings: join(dshHome, 'settings.yaml'), sessions: join(dshHome, 'sessions'), storages: join(dshHome, 'storages'), attachments: join(dshHome, 'attachments') };
  assertReplayPaths(work, mutablePaths);
  if (existsSync(stateDb)) {
    const state = new Database(stateDb, { readonly: true });
    try { assertReplayRecordPaths(state, work); } finally { state.close(); }
  }
  if (options.relayPlugin) {
    // The real CLI has its own supplied test auth. Do not symlink the user's DSH profiles,
    // credentials, sessions, plugins, or settings into a model-backed test.
    mkdirSync(dshHome, { recursive: true, mode: 0o700 });
    writeFileSync(join(dshHome, 'settings.yaml'), '', { mode: 0o600 });
  } else prepareDshHome(dshHome);
  let extraEnv: Record<string, string> = {};
  if (options.relayPlugin) {
    const home = join(work, 'user'), codexHome = join(work, 'codex'), temp = join(work, 'tmp');
    for (const path of [home, codexHome, temp]) mkdirSync(path, { recursive: true, mode: 0o700 });
    const authFile = join(codexHome, 'auth.json');
    // Validate every path first. Auth is copied only after patch and settings preflight.
    assertReplayPaths(work, { ...mutablePaths, home, codexHome, temp, authFile });
    extraEnv = { HOME: home, USERPROFILE: home, CODEX_HOME: codexHome, TMPDIR: temp,
      XDG_CACHE_HOME: join(home, '.cache'), RELAY_CODEX_COMMAND: realpathSync(options.codexCommand!),
      DSH_PERMISSION_MODE: 'workspace-write' };
  }
  assertReplayPaths(work, mutablePaths);
  const storage = resolve(root, 'node_modules/@deepseek-ai/dsh-storage-sqlite/lib/index.js');
  const patch = replayPatch(JSON.parse(readFileSync(join(options.source, 'development.patch.yml'), 'utf8')), { stateDb, dataRoot, plugin: resolve(root, 'dist/plugin.js'), storage, workspace, desktopSourcesRoot }, options.withPlugins, options.relayPlugin ? realpathSync(options.relayPlugin) : undefined);
  if (trace) patch.push({ insert: [{ id: 'authoring-replay-observer', name: resolve(root, 'scripts/replay-authoring-observer.mjs'), config: { journal: trace, approveCreatedNoteActions: options.approveCreatedNoteActions === true } }] });
  const patchFile = join(work, 'replay.patch.yml');
  writeFileSync(patchFile, `${JSON.stringify(patch, null, 2)}\n`);
  if (options.model) useModel(dshHome, options.model);
  const port = options.port ?? await freePort();
  if (options.relayPlugin) {
    const authFile = join(work, 'codex', 'auth.json');
    try {
      // Never point CODEX_HOME at the user's real Codex installation or symlink auth.
      copyFileSync(options.codexAuth!, authFile);
      chmodSync(authFile, 0o600);
    } catch (error) {
      rmSync(authFile, { force: true });
      throw error;
    }
  }
  return new ReplayHost(dataRoot, patchFile, dshHome, port, log, workspace, extraEnv);
}

async function serve(options: Options, work: string, dataRoot: string) {
  const host = await copyHost(options, work, dataRoot, join(work, 'host.log'));
  const stop = async () => { await host.stop(); if (!options.keep) rmSync(work, { recursive: true, force: true }); process.exit(0); };
  process.on('SIGINT', () => void stop());
  process.on('SIGTERM', () => void stop());
  try {
    await host.start(options.build);
    if (options.fresh) { const desk = await prepareDesk(host, options.fresh, join(dataRoot, 'state.sqlite')); console.log(`replay: 已准备${options.fresh === 'official' ? '官方' : '空白'}桌面 ${desk.id}（${desk.notes.join('、') || '无便笺'}）`); }
  }
  catch (error) { await host.stop(); throw error; }
  console.log(`replay: 预览${options.fresh ? '空数据根' : '副本'}已就绪 ${host.origin}/workbench/ （副本内写入生效、外部副作用拒绝、后台任务不启动；Ctrl-C 结束并删除副本，日志 ${join(work, 'host.log')}）`);
  await new Promise(() => undefined);
}

export function selectReplaySamples(raw: unknown, options: Options): Sample[] {
  if (!Array.isArray(raw)) throw new Error('回放样本必须是数组');
  let samples = raw;
  if (options.filter) samples = samples.filter(sample => sample?.kind === options.filter);
  if (options.only) {
    const only = new Set(options.only);
    samples = samples.filter(sample => only.has(sample?.runId));
    if (!samples.length) throw new Error(`--only 没有匹配的样本：${options.only.join('、')}`);
  }
  if (options.limit) samples = samples.slice(0, options.limit);
  validateReplaySamples(samples);
  if (options.strict) {
    if (!samples.length) throw new Error('严格验收需要至少一个选定样本');
    const ids = new Set(samples.map(sample => sample.runId));
    if (ids.size !== samples.length || samples.some(sample => !sample.runId.trim())) throw new Error('严格验收需要唯一非空 runId');
    const missing = options.only?.filter(id => !ids.has(id));
    if (missing?.length) throw new Error(`严格验收缺少 --only 选定样本（包括被 filter/limit 排除的样本）：${missing.join('、')}`);
  }
  if (options.fresh && samples.some(sample => !sample.expected?.length)) throw new Error('空数据根没有历史运行：样本只能是带 expected 的会话轮');
  if (samples.some(sample => sample.authoring || sample.visual) && !options.checkReport && (options.fresh !== 'blank' || !options.model || !/^[^/]+\/[^/]+\/[^/]+$/.test(options.model)))
    throw new Error('Authoring samples require --fresh blank and --model provider/model/effort');
  return samples;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const startedAt = new Date().toISOString();
  if (options.checkReport) {
    try {
      const samples = selectReplaySamples(JSON.parse(readFileSync(options.sample, 'utf8')), options);
      const acceptance = evaluateReplayReport(JSON.parse(readFileSync(options.checkReport, 'utf8')), samples);
      console.log(JSON.stringify(acceptance, null, 2));
      process.exitCode = acceptance.status === 'passed' ? 0 : 1;
      return;
    } catch (error) { fail(error instanceof Error ? error.message : String(error)); }
  }
  if (options.fresh && options.work) fail('--fresh 每次从空数据根开始，不能和 --work 一起用');
  if (!options.fresh && !existsSync(join(options.source, 'executions.sqlite'))) fail(`${options.source} 里没有 executions.sqlite`);
  // Fresh mode reads only this file from the source: which host config and credentials layers to keep.
  const patchPath = join(options.source, 'development.patch.yml');
  if (!existsSync(patchPath)) fail(`找不到 ${patchPath}`);
  if (options.fresh && options.sample === 'auto') options.sample = resolve(root, 'evals/replay/newcomer.json');
  let requestedSamples: Sample[] | undefined;
  if (!options.serve && options.sample !== 'auto') {
    try { requestedSamples = selectReplaySamples(JSON.parse(readFileSync(options.sample, 'utf8')), options); }
    catch (error) { fail(error instanceof Error ? error.message : String(error)); }
  }
  mkdirSync(options.out, { recursive: true });
  // --work reuses a kept copy (for example to restart a host on the same data); it is checked again.
  const work = options.work ?? mkdtempSync(join(tmpdir(), 'worka-replay-'));
  const dataRoot = join(work, 'dataRoot');
  if (options.fresh) {
    mkdirSync(dataRoot, { recursive: true });
    mkdirSync(join(work, 'workspace'), { recursive: true });
    console.log(`replay: 空数据根 ${dataRoot}`);
  } else if (options.work) {
    if (!existsSync(join(dataRoot, 'state.sqlite'))) fail(`${options.work} 不是保留的副本`);
    const state = new Database(join(dataRoot, 'state.sqlite')); // a WAL copy without -shm cannot open read-only; this only reads
    try { const left = sourceReferences(state, options.source); if (left.length) fail(`副本仍引用在用数据，拒绝启动：${left.join('、')}`); } finally { state.close(); }
    console.log(`replay: 复用副本 ${dataRoot}`);
  } else {
    console.log(`replay: 复制数据到 ${dataRoot}`);
    const liveWorkspace = (JSON.parse(readFileSync(patchPath, 'utf8')) as any[]).flatMap(layer => layer.insert ?? []).find((item: any) => item.id === 'workbench')?.config?.workspaceRoot;
    await copyDataRoot(options.source, dataRoot, { from: typeof liveWorkspace === 'string' ? liveWorkspace : resolve(options.source, '..'), to: join(work, 'workspace') });
  }

  if (options.serve) return serve(options, work, dataRoot);
  let samples: Sample[];
  if (options.sample === 'auto') {
    const executions = new Database(join(dataRoot, 'executions.sqlite'), { readonly: true });
    try { samples = autoSample(executions); } finally { executions.close(); }
  } else {
    samples = requestedSamples!;
  }
  if (!requestedSamples) {
    try { samples = selectReplaySamples(samples, options); } catch (error) { fail(error instanceof Error ? error.message : String(error)); }
  }
  writeFileSync(join(options.out, 'sample.json'), `${JSON.stringify(samples, null, 2)}\n`);
  console.log(`replay: ${samples.length} 个样本，清单 ${join(options.out, 'sample.json')}`);

  const trace = samples.some(s => s.authoring || s.visual) ? join(work, 'authoring-events.jsonl') : undefined;
  const preflight: AuthoringPreflight | undefined = trace ? { status: 'pending' } : undefined;
  const host = await copyHost(options, work, dataRoot, join(options.out, 'host.log'), trace);
  let database: DatabaseLike | undefined;
  const db = () => (database ??= new Database(join(dataRoot, 'executions.sqlite'), { readonly: true }));
  const rows: ReplayRow[] = [];
  const desks: string[] = [];
  const stateDb = join(dataRoot, 'state.sqlite');
  const official = officialPrefixes();
  // Fresh mode: prepared desks not yet used, so the first sample of a kind reuses the one prepared at startup.
  const unused = new Map<FreshDesk, string>();
  const takeDesk = async (kind: FreshDesk) => {
    const ready = unused.get(kind);
    if (ready) { unused.delete(kind); return ready; }
    const desk = await prepareDesk(host, kind, stateDb);
    desks.push(`${kind === 'official' ? '官方' : '空白'}桌面 ${desk.id}：${Math.round(desk.ms / 1000)}s，便笺 ${desk.notes.join('、') || '无'}`);
    console.log(`replay: ${desks.at(-1)}`);
    return desk.id;
  };
  try {
    await host.start(options.build);
    // Startup can restore notes; a turn's changes are only its own once that settles.
    for (let previous = '', tries = 0; tries < 20; tries++) {
      const current = JSON.stringify([...snapshot(stateDb)]);
      if (current === previous) break;
      previous = current;
      await sleep(3_000);
    }
    if (options.relayPlugin) {
      const [provider, requested] = options.model!.split('/');
      const catalog = await host.rpc<{groups: {id: string; models: {id: string}[]}[]}>('schedule.models', {});
      if (!catalog.groups.some(group => group.id === provider && group.models.some(model => model.id === requested)))
        throw new Error('隔离 Codex Relay 未公布请求的模型 ' + options.model + '；不能以默认模型替代验证');
    }
    console.log('replay: 回放宿主已就绪');
    if (trace && preflight) {
      const desk = await prepareDesk(host, 'blank', stateDb);
      try {
        const skills = await host.rpc<import('../src/skills-library').DiscoveredSkill[]>('skills.list', {desktopId: desk.id});
        const probe = await host.rpc<{sessionId:string}>('session.prepare', {desktopId:desk.id, newSession:true, creationRequestId:'authoring-preflight'});
        const events = readAuthoringTrace(trace);
        const recorded = events.findLast(event => event.kind === 'session' && event.id === probe.sessionId);
        if (recorded?.kind === 'session') {
          preflight.sandbox = recorded.sandbox;
          preflight.approvalPolicy = recorded.approvalPolicy;
        }
        authoringSession(events, probe.sessionId);
        if (!events.some(event => event.kind === 'preflight' && event.id === probe.sessionId && event.canCreate))
          throw new Error('Authoring preflight requires ordinary agent access to note.create and skill.instantiate');
        if (!skills.some(skill => skill.skillId === 'template:starter-note' && skill.instantiable))
          throw new Error('Authoring preflight requires the bundled starter note to be available');
        preflight.status = 'passed';
      } finally { await host.rpc('desktop.archive', {desktopId: desk.id}); }
    }
    if (options.fresh) unused.set(options.fresh, await takeDesk(options.fresh));
    for (const [index, sample] of samples.entries()) {
      if (!options.allowAgent) {
        rows.push({ runId: sample.runId, kind: sample.kind, group: sample.group, status: 'skipped', reason: '会话轮会用宿主原生工具真实执行，需加 --allow-agent' });
        continue;
      }
      let desktopId: string | undefined;
      try {
        if (options.fresh) desktopId = await takeDesk(sample.desk ?? options.fresh);
        rows.push(await replaySample(host, db, { dataRoot, official, desktopId, trace, model: options.model, out: options.out }, sample, index, options.strict));
      }
      catch (error) { rows.push({ runId: sample.runId, kind: sample.kind, group: sample.group, status: 'error', reason: error instanceof Error ? error.message : String(error) }); }
      // Each fresh sample starts on its own desk; the used one is put away so the next turn cannot see it.
      if (desktopId) await host.rpc('desktop.archive', { desktopId }).catch(error => console.error(`replay: 归档桌面 ${desktopId} 失败：${String(error)}`));
      const last = rows.at(-1)!;
      const metrics = [
        last.judgement ? `${last.judgement.score} 分` : '', last.elapsedMs ? `${Math.round(last.elapsedMs / 1000)}s` : '',
        last.firstReplyMs !== undefined ? `首次回复 ${Math.round(last.firstReplyMs / 1000)}s` : '', last.usage?.totalTokens ? `${last.usage.totalTokens} tokens` : '',
        last.toolCalls !== undefined ? `${last.toolCalls} 次工具` : '', last.code?.length ? '写了代码' : '',
        last.budgetMisses?.length ? `超预算：${last.budgetMisses.join('；')}` : '', last.reason ?? '',
        last.recommendations?.length ? `推荐 ${last.recommendations.at(-1)!.outcome}` : '',
      ].filter(Boolean);
      console.log(`replay: [${index + 1}/${samples.length}] ${sample.kind} ${sample.group} → ${last.status}${metrics.map(item => ` · ${item}`).join('')}`);
    }
  } catch (error) {
    if (preflight?.status === 'pending') {
      preflight.status = 'failed';
      preflight.error = error instanceof Error ? error.message : String(error);
    }
    throw error;
  } finally {
    database?.close();
    await host.stop();
    const acceptance = options.strict ? evaluateReplayReport({ rows }, samples) : undefined;
    const report = renderReport(rows, { source: options.source, startedAt, flags: process.argv.slice(2), ...(preflight ? { preflight } : {}), ...(options.fresh ? { fresh: options.fresh, desks } : {}) }, acceptance);
    writeFileSync(join(options.out, 'report.json'), `${JSON.stringify(report.json, null, 2)}\n`);
    writeFileSync(join(options.out, 'report.md'), report.markdown);
    console.log(`replay: 报告 ${join(options.out, 'report.md')}`);
    if (acceptance) {
      console.log(`replay: 严格验收 ${acceptance.status} ${JSON.stringify(acceptance.reasons)}`);
      if (acceptance.status !== 'passed') process.exitCode = 1;
    }
    if (options.keep) console.log(`replay: 保留副本 ${work}`);
    else rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) await main();
