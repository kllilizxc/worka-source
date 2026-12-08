/** Content-free diagnostic summary of a fully validated v6 archive. */
import type { UsageEvent } from '../src/usage-history-contract';
import { WORKBENCH_ERROR_CODES } from '../src/workbench-error-codes.ts';

type TimelineEvent = UsageEvent & { source?: string };
type OpenTurn = { session: string; turn: number; at: number; execution?: string; runClosedAt?: number };
type OpenRun = { execution: string; session?: string; at: number };
type Session = { origin: string; purpose: string; scope: string; desktop?: string; connection?: string };
type Failure = { at: number; session?: string; errorClass: string };
const nonnegative = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const enumValue = (value: unknown, allowed: readonly string[], fallback = 'unknown') =>
  typeof value === 'string' && allowed.includes(value) ? value : fallback;
const alias = (value: unknown, prefix: string): string | undefined => typeof value === 'string' && new RegExp(`^${prefix}-[0-9a-f]{32}$`).test(value) ? value : undefined;
const origins = ['user','schedule','object-agent','memory','relay','connection','system'];
const purposes = ['home','recommendation','daydream','other'];
const classes = ['rate-limit','quota','timeout','transport','provider-server','auth','forbidden','relay-routing','relay-busy','update-in-progress','storage-capacity','context-unavailable','context-length','invalid-request','tool','storage-busy','concurrency','host-shutdown','cancelled','unknown'];
const tools = ['workbench','bash','pwsh','read','read_image','write','edit','glob','grep','web_search','web_fetch','run_code','ask_user_question','todo_write','session_search','session_trace','session_event_read','session_event_search','session_event_trace','subagent','list_agents','send_message','interrupt_agent','wait_agent','schedule_create','schedule_list','schedule_update','schedule_delete','mcp_tool_call','plan_update','image_view','image_generation'];
const codes = new Set(['tool-error','workbench-error','unknown','EACCES','EPERM','ENOENT','ETIMEDOUT','ECONNREFUSED','ECONNRESET','RATE_LIMIT','SERVER','TIMEOUT','TRANSPORT','TOOL_OUTCOME_UNKNOWN','TOOL_NOT_STARTED', ...WORKBENCH_ERROR_CODES]);
const signals = ['SIGHUP','SIGINT','SIGQUIT','SIGILL','SIGTRAP','SIGABRT','SIGBUS','SIGFPE','SIGKILL','SIGUSR1','SIGSEGV','SIGUSR2','SIGPIPE','SIGALRM','SIGTERM','SIGCHLD','SIGCONT','SIGSTOP','SIGTSTP','SIGTTIN','SIGTTOU','SIGURG','SIGXCPU','SIGXFSZ','SIGVTALRM','SIGPROF','SIGWINCH','SIGIO','SIGPWR','SIGSYS'];
const minute = 60_000;
const triageWindow = 15 * minute;
const timeBucket = (at: number) => Math.floor(at / triageWindow) * triageWindow;
const day = (at: number) => new Date(at).toISOString().slice(0, 10);
function median(values: number[]): number {
  if (!values.length) return 0;
  values.sort((a, b) => a - b);
  const mid = Math.floor(values.length / 2);
  return values.length % 2 ? values[mid]! : (values[mid - 1]! + values[mid]!) / 2;
}

export interface UsageTriage {
  toolFailures: { day: string; tool: string; code: string; exitCode?: number; method?: 'session.get' | 'run.get'; distinctTargets?: number; total: number; failed: number; failureRate: number }[];
  shellExits: { day: string; tool: string; exitCode?: number; signal?: string; count: number }[];
  errorClusters: { windowStart: number; origin: string; purpose: string; count: number }[];
  outages: { start: number; end: number; failures: number; sessions: string[]; classes: string[]; origins: string[]; purposes: string[]; connections: string[] }[];
  periodicJobs: { owner: string; purpose: string; runs: number; windowStart: number; windowEnd: number; runsPerHour: number; failures: number; longestFailureStreak: number }[];
  openAtCutoff: { inFlightTurns: OpenTurn[]; staleTurns: OpenTurn[]; inFlightRuns: OpenRun[]; staleRuns: OpenRun[] };
  runawayTurns: { session: string; turn: number; calls: number; medianGapMs?: number }[];
  bufferedTimingTurns: { session: string; turn: number; calls: number }[];
  repeatedRepairableNotes: { note: string; outcomes: number; failureClasses: string[] }[];
  hostEvents: { at: number; event: string; host?: string; build?: string; reason?: string; inferred?: boolean }[];
  deliveryFailures: { at: number; connection?: string; execution?: string; session?: string; outcome: string; phase: string; errorClass: string }[];
  attention: {
    day: string;
    events: number;
    decisions: { report: number; now: number; later: number; drop: number };
    alerts: number;
    briefings: number;
    briefingItems: number;
    suggestionsCreated: number;
    suggestionsAccepted: number;
    nightPasses: { completed: number; failed: number; sourcesProcessed: number; memoryWrites: number; todosChanged: number };
  }[];
  gaps: string[];
}

/** Every label is a known enum or a salted alias already in the archive. */
export function triageUsageHistory(events: Iterable<TimelineEvent>, cutoff: number): UsageTriage {
  const sessions = new Map<string, Session>();
  const calls = new Map<string, { tool: string; method?: 'session.get' | 'run.get'; target?: string }>();
  const toolDaily = new Map<string, { failed: number; targets: Set<string> }>();
  const toolTotals = new Map<string, number>();
  const shellExits = new Map<string, number>();
  const clusters = new Map<string, number>();
  type JobOccurrence = { at: number; failed?: boolean };
  const jobs = new Map<string, { occurrences: JobOccurrence[]; purpose: string }>();
  const turnJob = new Map<string, JobOccurrence>();
  const pendingJob = new Map<string, JobOccurrence>();
  const executionSchedules = new Map<string, string>();
  const turnTimes = new Map<string, { session: string; turn: number; times: number[]; buffered: boolean }>();
  const openTurns = new Map<string, OpenTurn>();
  const activeTurn = new Map<string, string>();
  const pendingBackground = new Map<string, string>();
  const openRuns = new Map<string, OpenRun>();
  const closedRuns = new Map<string, number>();
  const repaired = new Map<string, { outcomes: number; classes: Set<string> }>();
  const gaps = new Set<string>();
  const hostEvents: UsageTriage['hostEvents'] = [];
  const deliveryFailures: UsageTriage['deliveryFailures'] = [];
  const attentionDaily = new Map<string, UsageTriage['attention'][number]>();
  const nightWork = new Map<string, UsageEvent>();
  const ensureAttentionDay = (at: number) => {
    const d = day(at);
    let item = attentionDaily.get(d);
    if (!item) {
      item = {
        day: d,
        events: 0,
        decisions: { report: 0, now: 0, later: 0, drop: 0 },
        alerts: 0,
        briefings: 0,
        briefingItems: 0,
        suggestionsCreated: 0,
        suggestionsAccepted: 0,
        nightPasses: { completed: 0, failed: 0, sourcesProcessed: 0, memoryWrites: 0, todosChanged: 0 },
      };
      attentionDaily.set(d, item);
    }
    return item;
  };
  const addNightWork = ({ at, facts }: UsageEvent) => {
    const bucket = ensureAttentionDay(at).nightPasses;
    if (nonnegative(facts?.sourcesProcessed)) bucket.sourcesProcessed += facts.sourcesProcessed;
    if (nonnegative(facts?.memoryWrites)) bucket.memoryWrites += facts.memoryWrites;
    if (facts?.todosChanged === true) bucket.todosChanged++;
  };
  const streaks: Failure[][] = [];
  let streak: Failure[] = [];
  const endStreak = () => { if (streak.length >= 2) streaks.push(streak); streak = []; };
  const turnKey = (session: string, turn: number) => JSON.stringify([session, turn]);
  for (const event of events) {
    if (!nonnegative(event.at)) continue;
    const session = alias(event.refs?.session, 'session');
    const execution = alias(event.refs?.execution, 'execution');
    const connection = alias(event.refs?.connection, 'connection');
    const turn = event.facts?.turn;
    if (event.kind.startsWith('execution.') && execution && alias(event.refs?.schedule, 'schedule'))
      executionSchedules.set(execution, event.refs!.schedule!);
    if (event.kind === 'session.opened' && session) sessions.set(session, {
      origin: enumValue(event.facts?.origin, origins), purpose: enumValue(event.facts?.purpose, purposes), scope: enumValue(event.facts?.scope, ['workspace','connection','note','conversation']),
      ...(alias(event.refs?.desktop, 'desktop') ? {desktop:alias(event.refs?.desktop, 'desktop')} : {}), ...(connection ? {connection} : {}),
    });
    if (event.kind === 'execution.trigger' && execution) openRuns.set(execution, { execution, ...(session ? { session } : {}), at: event.at });
    if (event.kind === 'execution.outcome' && execution) {
      openRuns.delete(execution); closedRuns.set(execution, event.at);
      for (const current of openTurns.values()) {
        if (current.execution === execution && current.at <= event.at) {
          current.runClosedAt = event.at;
        }
      }
      const note = alias(event.refs?.note, 'note');
      if ((event.facts?.repairable === 'manual' || event.facts?.repairable === 'diagnose') && note) {
        const item = repaired.get(note) ?? {outcomes: 0, classes: new Set<string>()};
        item.outcomes++;
        item.classes.add(enumValue(event.facts?.failureClass, ['timeout','validation','rejected','state-conflict','missing-dependency','permission','crash','model','transport','host-interrupted','outcome-unknown','input-required','forbidden','relay-routing','relay-busy','update-in-progress','storage-capacity','context-unavailable','rate-limit','quota','provider-server','auth','context-length','invalid-request','tool','storage-busy','concurrency','cancelled','unknown']));
        repaired.set(note, item);
      }
      if (event.facts?.actor === 'daydream') ensureAttentionDay(event.at);
      if (nonnegative(event.facts?.sourcesProcessed) || nonnegative(event.facts?.memoryWrites) || typeof event.facts?.todosChanged === 'boolean') {
        if (!execution) addNightWork(event);
        else if (nightWork.get(execution)?.kind !== 'attention.run') nightWork.set(execution, event);
      }
    }
    if (event.kind === 'turn.started' && session && nonnegative(turn)) {
      const key = turnKey(session, turn);
      const pending = pendingBackground.get(session);
      const closed = pending ? closedRuns.get(pending) : undefined;
      openTurns.set(key, { session, turn, at: event.at, ...(pending ? {execution:pending} : {}), ...(closed !== undefined && closed >= event.at ? {runClosedAt:closed} : {}) });
      const occurrence = pendingJob.get(session);
      if (occurrence) turnJob.set(key, occurrence);
      pendingJob.delete(session); pendingBackground.delete(session); activeTurn.set(session, key);
    }
    if (event.kind === 'message.background' && session) {
      const key = activeTurn.get(session);
      const request = execution ?? alias(event.refs?.request, 'execution');
      if (key && request && openTurns.has(key)) {
        const current = openTurns.get(key)!; current.execution = request;
        const closed = closedRuns.get(request);
        if (closed !== undefined && closed >= current.at) current.runClosedAt = closed;
      } else if (request) pendingBackground.set(session, request);
      const meta = sessions.get(session), purpose = meta?.purpose ?? 'unknown';
      // Recommendation sessions are freshly created on each desktop review.
      // Workspace recommendations have a stable system owner even without a desktop alias.
      const owner = request && executionSchedules.get(request) || (purpose === 'recommendation' && meta?.scope === 'workspace' ? meta.desktop ?? 'system' : session);
      const jobKey = JSON.stringify([owner, purpose]);
      const job = jobs.get(jobKey) ?? { occurrences: [], purpose };
      const occurrence: JobOccurrence = {at:event.at};
      job.occurrences.push(occurrence); jobs.set(jobKey, job);
      if (key) turnJob.set(key, occurrence); else pendingJob.set(session, occurrence);
    }
    if (event.kind === 'turn.finished' && session && nonnegative(turn)) {
      const key = turnKey(session, turn);
      openTurns.delete(key);
      if (activeTurn.get(session) === key) activeTurn.delete(session);
      const occurrence = turnJob.get(key);
      if (occurrence) occurrence.failed = event.facts?.outcome === 'error';
      turnJob.delete(key);
      if (event.facts?.outcome === 'error') {
        const meta = sessions.get(session), origin = meta?.origin ?? 'unknown', purpose = meta?.purpose ?? 'unknown';
        const clusterKey = JSON.stringify([timeBucket(event.at), origin, purpose]);
        clusters.set(clusterKey, (clusters.get(clusterKey) ?? 0) + 1);
      }
    }
    if (event.kind === 'request.finished') {
      if (event.facts?.outcome === 'failed') {
        // A long quiet interval is a separate incident, not one continuous outage.
        if (streak.length && event.at - streak[streak.length - 1]!.at > triageWindow) endStreak();
        streak.push({at: event.at, ...(session ? {session} : {}), errorClass: enumValue(event.facts.errorClass, classes)});
      } else if (event.facts?.outcome === 'completed') endStreak();
    }
    if (event.kind === 'tool.called') {
      const call = alias(event.refs?.toolCall, 'toolCall');
      const tool = enumValue(event.facts?.tool, tools, alias(event.refs?.toolAlias, 'tool') ?? 'unknown');
      const method = tool === 'workbench' && (event.facts?.method === 'session.get' || event.facts?.method === 'run.get') ? event.facts.method : undefined;
      const target = method === 'session.get' ? alias(event.refs?.targetSession, 'session')
        : method === 'run.get' ? alias(event.refs?.targetExecution, 'execution') : undefined;
      if (call) calls.set(call, { tool, method, target });
      if (session && nonnegative(turn)) {
        const key = turnKey(session, turn), stat = turnTimes.get(key) ?? { session, turn, times: [], buffered: false };
        if (event.facts?.timing === 'buffered') stat.buffered = true;
        stat.times.push(event.at); turnTimes.set(key, stat);
      }
    }
    if (event.kind === 'tool.finished') {
      const call = alias(event.refs?.toolCall, 'toolCall'), matched = call ? calls.get(call) : undefined;
      const tool = matched?.tool ?? 'unknown';
      const code = typeof event.facts?.failureCode === 'string' && codes.has(event.facts.failureCode) ? event.facts.failureCode : 'other';
      const exitCode = Number.isSafeInteger(event.facts?.exitCode) ? event.facts!.exitCode as number : null;
      const group = JSON.stringify([day(event.at), tool]); toolTotals.set(group, (toolTotals.get(group) ?? 0) + 1);
      if (tool === 'bash' || tool === 'pwsh') {
        const signal = enumValue(event.facts?.signal, signals, '');
        if (exitCode !== null || signal) {
          const bucket = JSON.stringify([day(event.at), tool, exitCode, signal]);
          shellExits.set(bucket, (shellExits.get(bucket) ?? 0) + 1);
        }
      }
      if (event.facts?.outcome === 'failed') {
        const bucket = JSON.stringify([day(event.at), tool, code, exitCode, matched?.method ?? null]);
        const stat = toolDaily.get(bucket) ?? { failed: 0, targets: new Set<string>() };
        stat.failed++;
        if (matched?.target) stat.targets.add(matched.target);
        toolDaily.set(bucket, stat);
      }
    }
    if (event.kind === 'host.started' || event.kind === 'host.stopped') {
      const host = alias(event.refs?.host, 'host'), build = alias(event.refs?.build, 'build');
      hostEvents.push({at:event.at, event:event.kind, ...(host ? {host} : {}), ...(build ? {build} : {}),
        ...(event.kind === 'host.stopped' ? {reason:enumValue(event.facts?.reason, ['quit','restart','update','crash','signal','unknown'])} : {}),
        ...(event.facts?.inferred === true ? {inferred:true} : {})});
    }
    if (event.kind === 'connection.delivery' && (event.facts?.outcome === 'failed' || event.facts?.outcome === 'dropped')) {
      deliveryFailures.push({at:event.at, ...(connection ? {connection} : {}), ...(execution ? {execution} : {}), ...(session ? {session} : {}),
        outcome:event.facts.outcome, phase:enumValue(event.facts.phase, ['inbound','reply']), errorClass:enumValue(event.facts.errorClass, classes)});
    }
    if (event.kind === 'attention.event') {
      ensureAttentionDay(event.at).events++;
    }
    if (event.kind === 'attention.run' && event.facts?.kind === 'night') {
      const bucket = ensureAttentionDay(event.at).nightPasses;
      if (event.facts.status === 'completed') bucket.completed++;
      else if (event.facts.status === 'failed') bucket.failed++;
      if (nonnegative(event.facts.sourcesProcessed)) {
        if (execution) nightWork.set(execution, event);
        else addNightWork(event);
      }
    }
    if (event.kind === 'attention.decision') {
      const outcome = event.facts?.outcome;
      if (outcome === 'report' || outcome === 'now' || outcome === 'later' || outcome === 'drop') {
        ensureAttentionDay(event.at).decisions[outcome]++;
      }
    }
    if (event.kind === 'attention.alert') {
      ensureAttentionDay(event.at).alerts++;
    }
    if (event.kind === 'attention.briefing') {
      const bucket = ensureAttentionDay(event.at);
      bucket.briefings++;
      if (nonnegative(event.facts?.items)) bucket.briefingItems += event.facts.items;
    }
    if (event.kind === 'attention.suggestion.created') {
      ensureAttentionDay(event.at).suggestionsCreated++;
    }
    if (event.kind === 'attention.suggestion.accepted') {
      ensureAttentionDay(event.at).suggestionsAccepted++;
    }
  }
  endStreak();
  const cutoffBoundary = cutoff - triageWindow;
  const split = <T extends { at: number }>(values: T[]) => ({inFlight: values.filter(value => value.at >= cutoffBoundary), stale: values.filter(value => value.at < cutoffBoundary)});
  if ([...openTurns.values()].some(turn => turn.runClosedAt !== undefined)) gaps.add('turn-open-after-run-closed');
  const turns = split([...openTurns.values()]), runs = split([...openRuns.values()]);
  const periodicJobs: UsageTriage['periodicJobs'] = [];
  for (const [key, job] of jobs) {
    const [owner] = JSON.parse(key) as [string, string];
    const occurrences = job.occurrences.sort((a,b) => a.at-b.at);
    // Two observed occurrences already establish a repeat; no cadence is inferred.
    if (occurrences.length < 2) continue;
    const windowStart = occurrences[0]!.at, windowEnd = occurrences[occurrences.length - 1]!.at;
    if (windowEnd <= windowStart) continue;
    let consecutive = 0, longestFailureStreak = 0;
    for (const item of occurrences) { consecutive = item.failed === true ? consecutive + 1 : 0; longestFailureStreak = Math.max(consecutive, longestFailureStreak); }
    periodicJobs.push({ owner, purpose:job.purpose, runs:occurrences.length, windowStart, windowEnd, runsPerHour:occurrences.length * 3_600_000 / (windowEnd - windowStart), failures:occurrences.filter(item => item.failed === true).length, longestFailureStreak });
  }
  const runawayTurns: UsageTriage['runawayTurns'] = [];
  const bufferedTimingTurns: UsageTriage['bufferedTimingTurns'] = [];
  for (const item of turnTimes.values()) {
    const times = item.times;
    if (item.buffered) bufferedTimingTurns.push({session:item.session, turn:item.turn, calls:times.length});
    if (times.length >= 200) {
      const timing = item.buffered ? {} : {medianGapMs: median(times.sort((a,b)=>a-b).slice(1).map((at,i)=>at-times[i]!))};
      runawayTurns.push({ session:item.session, turn:item.turn, calls:times.length, ...timing });
    }
  }
  const failures: UsageTriage['toolFailures'] = [...toolDaily].map(([key, { failed, targets }]) => {
    const [date, tool, code, exitCode, method] = JSON.parse(key) as [string,string,string,number|null,'session.get'|'run.get'|null];
    const total = toolTotals.get(JSON.stringify([date, tool])) ?? 0;
    return {day:date, tool, code, ...(exitCode === null ? {} : {exitCode}), ...(method ? {method,distinctTargets:targets.size} : {}), total, failed, failureRate:total ? failed / total : 0};
  });
  const failureGroups = new Set(failures.map(item => JSON.stringify([item.day, item.tool])));
  for (const [key, total] of toolTotals) if (!failureGroups.has(key)) {
    const [date, tool] = JSON.parse(key) as [string,string]; failures.push({day:date, tool, code:'none', total, failed:0, failureRate:0});
  }
  for (const event of nightWork.values()) addNightWork(event);
  const distinct = (values: (string | undefined)[]) => [...new Set(values.filter((v): v is string => v !== undefined))].sort();
  return {
    toolFailures:failures.sort((a,b)=>a.day.localeCompare(b.day) || a.tool.localeCompare(b.tool) || (a.method ?? '').localeCompare(b.method ?? '') || a.code.localeCompare(b.code)),
    shellExits:[...shellExits].map(([key,count]) => {
      const [date,tool,exitCode,signal] = JSON.parse(key) as [string,string,number|null,string];
      return {day:date,tool,...(exitCode === null ? {} : {exitCode}),...(signal ? {signal} : {}),count};
    }).sort((a,b)=>a.day.localeCompare(b.day) || a.tool.localeCompare(b.tool)),
    errorClusters:[...clusters].map(([key,count]) => { const [windowStart,origin,purpose] = JSON.parse(key) as [number,string,string]; return {windowStart,origin,purpose,count}; }).sort((a,b)=>a.windowStart-b.windowStart),
    outages:streaks.map(items => { const identities = distinct(items.map(item => item.session)); const metadata = identities.map(id => sessions.get(id));
      return {start:items[0]!.at, end:items[items.length-1]!.at, failures:items.length, sessions:identities,
        classes:distinct(items.map(item => item.errorClass)), origins:distinct(metadata.map(item => item?.origin ?? 'unknown')),
        purposes:distinct(metadata.map(item => item?.purpose ?? 'unknown')), connections:distinct(metadata.map(item => item?.connection))}; }),
    periodicJobs:periodicJobs.sort((a,b)=>b.runs-a.runs),
    openAtCutoff:{inFlightTurns:turns.inFlight, staleTurns:turns.stale, inFlightRuns:runs.inFlight, staleRuns:runs.stale},
    runawayTurns:runawayTurns.sort((a,b)=>b.calls-a.calls),
    bufferedTimingTurns:bufferedTimingTurns.sort((a,b)=>b.calls-a.calls),
    repeatedRepairableNotes:[...repaired].filter(([,item])=>item.outcomes>1).map(([note,item])=>({note,outcomes:item.outcomes,failureClasses:[...item.classes].sort()})).sort((a,b)=>b.outcomes-a.outcomes),
    hostEvents, deliveryFailures,
    attention:[...attentionDaily.values()].sort((a,b)=>a.day.localeCompare(b.day)),
    gaps:[...gaps],
  };
}
