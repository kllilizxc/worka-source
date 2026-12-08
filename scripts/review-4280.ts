/**
 * Read-only daily health & efficiency review for a local Worka instance (default port 4280 / .workbench).
 *
 * Usage:
 *   bun scripts/review-4280.ts [--hours 24] [--data-root .workbench] [--dsh-sessions ~/.dsh/sessions] [--log /tmp/worka-4280.log] [--json]
 */
import { spawn, spawnSync } from 'node:child_process';
import { createReadStream, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { zstdDecompressSync } from 'node:zlib';

interface CliOptions {
  hours: number;
  dataRoot: string;
  dshSessions: string;
  logPath: string;
  json: boolean;
}

function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    hours: 24,
    dataRoot: resolve(process.cwd(), '.workbench'),
    dshSessions: join(homedir(), '.dsh', 'sessions'),
    logPath: '/private/tmp/worka-4280.log',
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--json') opts.json = true;
    else if (a === '--hours') opts.hours = Math.max(1, Number(argv[++i] ?? 24));
    else if (a === '--data-root') opts.dataRoot = resolve(process.cwd(), argv[++i]!);
    else if (a === '--dsh-sessions') opts.dshSessions = resolve(process.cwd(), argv[++i]!);
    else if (a === '--log') opts.logPath = resolve(process.cwd(), argv[++i]!);
  }
  return opts;
}

function unwrap<T = Record<string, any>>(raw: string): T {
  const obj = JSON.parse(raw);
  return obj && typeof obj === 'object' && 'value' in obj && ('revision' in obj || 'updatedAt' in obj)
    ? (obj.value as T)
    : (obj as T);
}

function resolveZstdBinary(): string | null {
  for (const candidate of [
    'zstd',
    '/opt/homebrew/bin/zstd',
    '/usr/local/bin/zstd',
    join(homedir(), 'miniconda3', 'bin', 'zstd'),
  ]) {
    const res = spawnSync(candidate, ['--version'], { stdio: 'ignore' });
    if (res.status === 0) return candidate;
  }
  return null;
}

function extractText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map(b => (b && typeof b === 'object' && (b as any).type === 'text' ? String((b as any).text ?? '') : '')).join('\n');
}

function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function codePoints(text: string): number {
  return Array.from(text).length;
}

async function streamSessionEvents(
  file: string,
  isZst: boolean,
  zstdBin: string | null,
  onEvent: (ev: any) => void,
): Promise<void> {
  if (isZst && !zstdBin) {
    try {
      const text = zstdDecompressSync(readFileSync(file)).toString('utf8');
      for (const line of text.split('\n')) {
        if (!line) continue;
        try { onEvent(JSON.parse(line)); } catch {}
      }
    } catch {}
    return;
  }
  const proc = isZst ? spawn(zstdBin!, ['-dc', file], { stdio: ['ignore', 'pipe', 'ignore'] }) : null;
  const input = proc ? proc.stdout! : createReadStream(file);
  const rl = createInterface({ input, crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line) continue;
    try { onEvent(JSON.parse(line)); } catch {}
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const now = Date.now();
  const cutoff = now - opts.hours * 3600_000;
  const weekCutoff = now - 7 * 24 * 3600_000;
  const zstdBin = resolveZstdBinary();

  const statePath = join(opts.dataRoot, 'state.sqlite');
  const execPath = join(opts.dataRoot, 'executions.sqlite');
  if (!existsSync(statePath)) {
    throw new Error(`state.sqlite not found at ${statePath}`);
  }

  const stateDb = new DatabaseSync(statePath, { readOnly: true });
  const execDb = existsSync(execPath) ? new DatabaseSync(execPath, { readOnly: true }) : null;

  try {
    // 1. Metadata maps
    const desktops = new Map<string, any>();
    const homeSessions = new Map<string, { desktopId: string; name: string; archived: boolean }>();
    for (const r of stateDb.prepare('SELECT key, value FROM u_workbench_desktops').all() as { key: string; value: string }[]) {
      const v = unwrap(r.value);
      desktops.set(r.key, v);
      if (v.homeSessionId) {
        homeSessions.set(v.homeSessionId, { desktopId: r.key, name: v.name ?? r.key.slice(0, 8), archived: Boolean(v.archived) });
      }
    }
    const notes = new Map<string, string>();
    for (const r of stateDb.prepare('SELECT key, value FROM u_workbench_notes').all() as { key: string; value: string }[]) {
      const v = unwrap(r.value);
      notes.set(r.key, v.name ?? v.title ?? r.key.slice(0, 8));
    }
    const connections = new Map<string, any>();
    for (const r of stateDb.prepare('SELECT key, value FROM u_workbench_connections').all() as { key: string; value: string }[]) {
      connections.set(r.key, { id: r.key, ...unwrap(r.value) });
    }
    const sessionMeta = new Map<string, any>();
    for (const r of stateDb.prepare('SELECT key, value FROM u_workbench_sessions').all() as { key: string; value: string }[]) {
      sessionMeta.set(r.key, unwrap(r.value));
    }
    const sessionExecOwner = new Map<string, { kind: string; scheduleId?: string; connectionId?: string; noteId?: string }>();
    if (execDb) {
      for (const r of execDb.prepare(
        'SELECT session_id, kind, schedule_id, connection_id, note_id FROM execution_meta WHERE session_id IS NOT NULL ORDER BY started_at DESC',
      ).all() as any[]) {
        if (!sessionExecOwner.has(r.session_id)) {
          sessionExecOwner.set(r.session_id, {
            kind: r.kind,
            scheduleId: r.schedule_id ?? undefined,
            connectionId: r.connection_id ?? undefined,
            noteId: r.note_id ?? undefined,
          });
        }
      }
    }

    // 2. Index DSH session files
    const sessionFiles = new Map<string, { file: string; isZst: boolean; mtimeMs: number; size: number }>();
    if (existsSync(opts.dshSessions)) {
      for (const ws of readdirSync(opts.dshSessions)) {
        const wsDir = join(opts.dshSessions, ws);
        let subs: string[];
        try { subs = readdirSync(wsDir); } catch { continue; }
        for (const sid of subs) {
          const sp = join(wsDir, sid);
          const zst = join(sp, 'session.v4.jsonl.zstd');
          const j4 = join(sp, 'session.v4.jsonl');
          const file = existsSync(zst) ? zst : existsSync(j4) ? j4 : null;
          if (!file) continue;
          try {
            const st = statSync(file);
            const prev = sessionFiles.get(sid);
            if (!prev || st.mtimeMs > prev.mtimeMs) {
              sessionFiles.set(sid, { file, isZst: file.endsWith('.zstd'), mtimeMs: st.mtimeMs, size: st.size });
            }
          } catch {}
        }
      }
    }

    // Trace Home lineages
    const homeLineage = new Map<string, string>();
    const homeHealth: Array<{
      desktop: string;
      sessionId: string;
      compressedMB: number;
      generations: number;
      humanTurns: number;
      bgTurns: number;
      silentTurns: number;
      errorTurns: number;
      notebookBytes: number;
      notebookHasPreferenceLeak: boolean;
    }> = [];

    for (const [hid, desk] of homeSessions) {
      let cur: string | undefined = hid;
      let generations = 0;
      while (cur && sessionFiles.has(cur) && generations < 40) {
        homeLineage.set(cur, `${desk.name}(${desk.desktopId.slice(0, 8)})`);
        let parent: string | undefined;
        await streamSessionEvents(sessionFiles.get(cur)!.file, sessionFiles.get(cur)!.isZst, zstdBin, ev => {
          if (ev.type === 'session') parent = ev.parentSession;
        });
        generations++;
        if (!parent || homeLineage.has(parent)) break;
        cur = parent;
      }
      if (!desk.archived) {
        const nbRow = stateDb.prepare('SELECT value FROM u_workbench_states WHERE key = ?').get(`desktop-home-notebook:${desk.desktopId}`) as { value: string } | undefined;
        const nbMd = nbRow ? String(unwrap(nbRow.value)?.markdown ?? '') : '';
        const info = sessionFiles.get(hid);
        homeHealth.push({
          desktop: `${desk.name}(${desk.desktopId.slice(0, 8)})`,
          sessionId: hid,
          compressedMB: Number(((info?.size ?? 0) / 1048576).toFixed(2)),
          generations,
          humanTurns: 0,
          bgTurns: 0,
          silentTurns: 0,
          errorTurns: 0,
          notebookBytes: Buffer.byteLength(nbMd, 'utf8'),
          notebookHasPreferenceLeak: /以后|偏好|任何验收都走|明确允许|明确要求/u.test(nbMd),
        });
      }
    }
    const homeHealthByLabel = new Map(homeHealth.map(h => [`home:${h.desktop}`, h]));

    function classifyOwner(sid: string): string {
      if (homeLineage.has(sid)) return `home:${homeLineage.get(sid)}`;
      const meta = sessionMeta.get(sid);
      const exec = sessionExecOwner.get(sid);
      if (meta?.purpose === 'daydream' || meta?.usageOrigin === 'memory' || sid.includes('daydream')) return 'daydream';
      if (exec?.connectionId) {
        const c = connections.get(exec.connectionId);
        return `connection:${c?.name ?? exec.connectionId}`;
      }
      if (exec?.scheduleId || meta?.usageOrigin === 'schedule') return `schedule:${exec?.scheduleId ?? 'schedule'}`;
      if (sid.startsWith('session-skill-') || meta?.skillConnectionId) {
        const c = meta?.skillConnectionId ? connections.get(meta.skillConnectionId) : undefined;
        return `connection:${c?.name ?? meta?.title ?? 'skill'}`;
      }
      if (meta?.usageOrigin === 'object-agent' || meta?.agentObject) return 'agent:delegated';
      if (meta?.usageOrigin === 'system' || meta?.purpose === 'recommendation') return 'system:action';
      if (exec?.noteId || meta?.noteId) {
        const nid = exec?.noteId ?? meta?.noteId;
        return `note:${notes.get(nid) ?? String(nid).slice(0, 8)}`;
      }
      return `session:${meta?.title ? 'titled' : 'other'}`;
    }

    const alwaysBackgroundOwner = (owner: string): boolean =>
      owner.startsWith('connection:') || owner.startsWith('schedule:') || owner === 'daydream' || owner === 'system:action';

    // 3. Scan active DSH sessions in window (deduplicating seeded prefixes; buffer per turn so turn/start precedes user/message cleanly)
    const emptyBucket = () => ({ turns: 0, reqs: 0, inTok: 0, cacheR: 0, outTok: 0, tools: 0, silent: 0, silentTok: 0, errors: 0 });
    const consumption = { human: emptyBucket(), nonHuman: emptyBucket() };
    const nonHumanByGroup = new Map<string, ReturnType<typeof emptyBucket> & { sessions: Set<string> }>();
    const nonHumanSessions: Array<{ sid: string; owner: string; title?: string; turns: number; inTok: number; cacheR: number; outTok: number; silent: number; errors: number }> = [];
    const runtimeContextKinds = new Set(['runtime-context', 'time-context', 'skill-catalog', 'compact-checkpoint', 'model-selection', 'agent-instructions', 'dynamic-context']);

    for (const [sid, info] of sessionFiles) {
      if (info.mtimeMs < cutoff) continue;
      const owner = classifyOwner(sid);
      const hStat = homeHealthByLabel.get(owner);
      let header: any = null;
      const sessNonHuman = { turns: 0, inTok: 0, cacheR: 0, outTok: 0, silent: 0, errors: 0 };

      type BufferedTurn = {
        inWindow: boolean;
        hasHumanMsg: boolean;
        hasBgMsg: boolean;
        reqs: number;
        inTok: number;
        cacheR: number;
        outTok: number;
        tools: number;
        silent: boolean;
        error: boolean;
      };
      let activeTurn: BufferedTurn | null = null;
      let preTurnHuman: boolean | null = null;

      const flushTurn = () => {
        if (!activeTurn) return;
        const turn = activeTurn;
        activeTurn = null;
        if (!turn.inWindow) return;
        const isHuman = alwaysBackgroundOwner(owner)
          ? false
          : turn.hasHumanMsg
            ? true
            : turn.hasBgMsg
              ? false
              : owner !== 'agent:delegated';
        const bucket = isHuman ? consumption.human : consumption.nonHuman;
        let grp = !isHuman ? nonHumanByGroup.get(owner) : undefined;
        if (!isHuman && !grp) {
          grp = { ...emptyBucket(), sessions: new Set() };
          nonHumanByGroup.set(owner, grp);
        }
        grp?.sessions.add(sid);
        bucket.turns++;
        bucket.reqs += turn.reqs;
        bucket.inTok += turn.inTok;
        bucket.cacheR += turn.cacheR;
        bucket.outTok += turn.outTok;
        bucket.tools += turn.tools;
        if (turn.silent) {
          bucket.silent++;
          bucket.silentTok += turn.inTok + turn.cacheR + turn.outTok;
        }
        if (turn.error) bucket.errors++;
        if (grp) {
          grp.turns++;
          grp.reqs += turn.reqs;
          grp.inTok += turn.inTok;
          grp.cacheR += turn.cacheR;
          grp.outTok += turn.outTok;
          grp.tools += turn.tools;
          if (turn.silent) grp.silent++;
          if (turn.error) grp.errors++;
        }
        if (!isHuman) {
          sessNonHuman.turns++;
          sessNonHuman.inTok += turn.inTok;
          sessNonHuman.cacheR += turn.cacheR;
          sessNonHuman.outTok += turn.outTok;
          if (turn.silent) sessNonHuman.silent++;
          if (turn.error) sessNonHuman.errors++;
        }
        if (hStat) {
          if (isHuman) hStat.humanTurns++;
          else hStat.bgTurns++;
          if (turn.silent) hStat.silentTurns++;
          if (turn.error) hStat.errorTurns++;
        }
      };

      await streamSessionEvents(info.file, info.isZst, zstdBin, ev => {
        if (ev.type === 'session') { header = ev; return; }
        const seededCut = header?.isSeeded && header?.parentSession && sessionFiles.has(header.parentSession)
          ? Number(header.createdAt ?? 0)
          : 0;
        const t = Number(ev.time ?? 0);
        const inWindow = t >= Math.max(cutoff, seededCut);

        if (ev.type === 'turn/start') {
          flushTurn();
          activeTurn = {
            inWindow,
            hasHumanMsg: preTurnHuman === true,
            hasBgMsg: preTurnHuman === false,
            reqs: 0,
            inTok: 0,
            cacheR: 0,
            outTok: 0,
            tools: 0,
            silent: false,
            error: false,
          };
          preTurnHuman = null;
          return;
        }

        if (ev.type === 'user/message') {
          const src = ev.data?.source ?? ev.data?.message?.source ?? {};
          if (runtimeContextKinds.has(String(src.kind ?? ''))) return;
          const marker = src.kind === 'worka' ? String(src.marker ?? '') : '';
          if (marker.startsWith('workbench/context')) return;
          const txt = extractText(ev.data?.content ?? ev.data?.message?.content);
          if (txt.startsWith('以下是你自己维护的私有工作笔记')) return;
          const isConnBatch = txt.startsWith('成员事件（资料，按接收顺序');
          const isHumanMsg = (src.kind === 'user' || src.kind === 'user-question-reply') && !isConnBatch && !txt.includes('<worka:source') && !alwaysBackgroundOwner(owner);
          if (activeTurn) {
            if (isHumanMsg) activeTurn.hasHumanMsg = true;
            else activeTurn.hasBgMsg = true;
          } else {
            preTurnHuman = preTurnHuman === true ? true : isHumanMsg;
          }
          return;
        }

        if (!activeTurn) return;
        if (inWindow) activeTurn.inWindow = true;

        if (ev.type === 'turn/end') {
          if (ev.data?.reason?.kind === 'error') activeTurn.error = true;
          flushTurn();
        } else if (ev.type === 'tool/call') {
          const name = ev.data?.name;
          if (name === 'relay_codex_activity' || name === 'relay_claude_activity') {
            try {
              const a = typeof ev.data.arguments === 'string' ? JSON.parse(ev.data.arguments) : ev.data.arguments;
              if (a?.phase && a.phase !== 'started') return;
            } catch {}
          }
          activeTurn.tools++;
        } else if (ev.type === 'assistant/message' || ev.type === 'assistant/attempt') {
          const txt = extractText(ev.data?.message?.content ?? ev.data?.content);
          if (txt.includes('<worka:silent')) activeTurn.silent = true;
          const u = ev.data?.usage ?? ev.data?.message?.usage;
          if (u && ev.type === 'assistant/message') {
            activeTurn.reqs++;
            activeTurn.inTok += Number(u.inputTokens ?? 0);
            activeTurn.cacheR += Number(u.cacheReadTokens ?? 0);
            activeTurn.outTok += Number(u.outputTokens ?? 0);
          }
        }
      });
      flushTurn();

      if (sessNonHuman.turns > 0 || sessNonHuman.inTok > 0) {
        nonHumanSessions.push({
          sid,
          owner,
          title: sessionMeta.get(sid)?.title,
          ...sessNonHuman,
        });
      }
    }

    // 4. Memory & Attention health
    const memRoot = join(opts.dataRoot, 'memory');
    const readMem = (rel: string) => {
      const p = join(memRoot, rel);
      return existsSync(p) ? readFileSync(p, 'utf8') : '';
    };
    const coreMd = readMem('core.md');
    const prefMd = readMem('topics/preferences.md');
    const soulMd = readMem('soul.md');
    const inboxMd = readMem('inbox.md');
    const inboxItemCount = inboxMd.split('\n').filter(l => l.trim().startsWith('- ')).length;

    const topicsDir = join(memRoot, 'topics');
    const topicFiles = existsSync(topicsDir)
      ? readdirSync(topicsDir).filter(f => f.endsWith('.md') && f !== 'preferences.md')
      : [];
    const indexedTopics = new Set(Array.from(coreMd.matchAll(/\(topics\/([^)]+\.md)\)/gu), m => m[1]!));
    let totalTopicBytes = 0;
    let deadArchiveLinks = 0;
    const oversizedTopics: string[] = [];
    const unindexedTopics: string[] = [];
    for (const f of topicFiles) {
      const body = readFileSync(join(topicsDir, f), 'utf8');
      const bytes = Buffer.byteLength(body, 'utf8');
      totalTopicBytes += bytes;
      if (bytes > 8_192) oversizedTopics.push(`${f}(${(bytes / 1024).toFixed(1)}KB)`);
      if (!indexedTopics.has(f)) unindexedTopics.push(f);
      deadArchiveLinks += Array.from(body.matchAll(/\.\.\/archive\//gu)).length;
    }
    const legacyInboxDirCount = existsSync(join(memRoot, 'inbox')) ? readdirSync(join(memRoot, 'inbox')).length : 0;
    const legacyTasteFiles = ['taste.md', 'taste.json'].filter(f => existsSync(join(memRoot, f)));

    // Attention & Daydream stats
    let attEventCount = 0, attEventBytes = 0, attMalformedCount = 0, attOversizedCount = 0;
    for (const r of stateDb.prepare("SELECT value FROM u_workbench_records WHERE key LIKE 'home:attention:event:%'").all() as { value: string }[]) {
      attEventCount++;
      attEventBytes += Buffer.byteLength(r.value, 'utf8');
      if (r.value.length > 100_000) attOversizedCount++;
      const v = unwrap(r.value);
      if (!v?.id || !v?.event || typeof v.event.line !== 'string') attMalformedCount++;
    }
    let filterRuns = 0, filterIn = 0, filterCacheR = 0, filterCacheW = 0;
    let nightRunsWindow = 0, nightRuns7d = 0, nightFailedWindow = 0;
    for (const r of stateDb.prepare("SELECT value FROM u_workbench_records WHERE key LIKE 'home:attention:run:%'").all() as { value: string }[]) {
      const v = unwrap(r.value);
      const at = Number(v?.startedAt ?? 0);
      if (v?.kind === 'night' && at >= weekCutoff) nightRuns7d++;
      if (at < cutoff) continue;
      if (v?.kind === 'night') {
        nightRunsWindow++;
        if (v.status === 'failed') nightFailedWindow++;
      } else if (v?.kind === 'filter') {
        filterRuns++;
        filterIn += Number(v.usage?.inputTokens ?? 0);
        filterCacheR += Number(v.usage?.cacheReadTokens ?? 0);
        filterCacheW += Number(v.usage?.cacheWriteTokens ?? 0);
      }
    }

    // 5. Schedules, Fences, Archived-Desktop Connections & Execution Failures
    const stuckSchedules: Array<{ id: string; name: string; dueAt: string; dispatchStatus?: string; error?: string }> = [];
    for (const r of stateDb.prepare('SELECT key, value FROM u_workbench_schedules').all() as { key: string; value: string }[]) {
      const v = unwrap(r.value);
      if (v.paused || v.trigger) continue;
      const isOverdue = typeof v.dueAt === 'number' && v.dueAt < now - 5 * 60_000;
      const isAmbiguous = v.dispatch?.status === 'ambiguous';
      if (isOverdue || isAmbiguous) {
        stuckSchedules.push({
          id: r.key,
          name: String(v.target?.name ?? v.target?.action ?? r.key),
          dueAt: v.dueAt ? new Date(v.dueAt).toISOString() : 'unknown',
          dispatchStatus: v.dispatch?.status,
          error: v.dispatch?.error?.slice(0, 120),
        });
      }
    }

    const activeManualFences: Array<{ key: string; ownerKind?: string; ownerId?: string }> = [];
    for (const r of stateDb.prepare("SELECT key, value FROM u_workbench_records WHERE key LIKE '__worka:scheduled-action-manual:%'").all() as { key: string; value: string }[]) {
      const v = unwrap(r.value);
      if (v?.phase === 'manual') {
        activeManualFences.push({ key: r.key.slice(-12), ownerKind: v.owner?.kind, ownerId: v.owner?.id });
      }
    }

    const archivedDesktopEnabledConns: string[] = [];
    for (const [, c] of connections) {
      const desk = c.desktopId ? desktops.get(c.desktopId) : undefined;
      if (c.enabled && !c.archived && desk?.archived) {
        archivedDesktopEnabledConns.push(`${c.name ?? c.id} (desktop=${desk.name ?? c.desktopId.slice(0, 8)})`);
      }
    }

    const notebookReceivedRows = (stateDb.prepare("SELECT COUNT(*) as c FROM u_workbench_states WHERE key LIKE 'object-notebook-received:%'").get() as { c: number }).c;

    const failedExecGroups: Array<{ kind: string; status: string; owner: string; error: string; count: number }> = [];
    if (execDb) {
      for (const r of execDb.prepare(`
        SELECT kind, status, COALESCE(schedule_id, connection_id, note_id, '(host)') as owner,
               substr(COALESCE(error, summary, ''), 1, 100) as err, COUNT(*) as cnt
        FROM execution_meta
        WHERE started_at >= ? AND status IN ('failed', 'ambiguous')
        GROUP BY kind, status, owner, err
        ORDER BY cnt DESC LIMIT 12
      `).all(cutoff) as any[]) {
        const ownerName = notes.get(r.owner) ? `${notes.get(r.owner)}(${String(r.owner).slice(0, 8)})` : String(r.owner);
        failedExecGroups.push({ kind: r.kind, status: r.status, owner: ownerName, error: r.err, count: Number(r.cnt) });
      }
    }

    // Host log error summary
    const logErrors = new Map<string, number>();
    if (existsSync(opts.logPath)) {
      const tail = readFileSync(opts.logPath, 'utf8').split('\n').slice(-500);
      for (const line of tail) {
        if (line.includes('Error:') || line.includes('Failed')) {
          const norm = line.replace(/\s+/gu, ' ').trim().slice(0, 110);
          logErrors.set(norm, (logErrors.get(norm) ?? 0) + 1);
        }
      }
    }

    // 6. Actionable Findings
    const findings: string[] = [];
    const totalUncached = consumption.human.inTok + consumption.nonHuman.inTok;
    const nonHumanUncachedPct = totalUncached > 0 ? Math.round((consumption.nonHuman.inTok / totalUncached) * 100) : 0;
    if (nonHumanUncachedPct >= 60 && consumption.nonHuman.inTok > 1_000_000) {
      findings.push(`非用户主动会话占未缓存输入 Token 的 ${nonHumanUncachedPct}%（${fmtTokens(consumption.nonHuman.inTok)} / ${fmtTokens(totalUncached)}）`);
    }
    for (const h of homeHealth) {
      const totalT = h.humanTurns + h.bgTurns;
      if (totalT >= 5 && h.bgTurns / totalT >= 0.5) {
        findings.push(`Home「${h.desktop}」后台唤醒占比过高：${h.bgTurns}/${totalT} 轮（其中 silent 空跑 ${h.silentTurns} 轮）`);
      }
      if (h.compressedMB >= 5) {
        findings.push(`Home「${h.desktop}」当前会话日志已达 ${h.compressedMB} MB（压缩后，切模型链 ${h.generations} 代），直接继续易超目标模型上下文上限`);
      }
      if (h.notebookHasPreferenceLeak) {
        findings.push(`Home「${h.desktop}」desktop-home-notebook 含有长期偏好措辞（应仅存本轮在途状态，偏好归入 topics/preferences.md）`);
      }
    }
    const inboxStrippedChars = codePoints(
      inboxMd
        .split(/\r?\n/u)
        .map(l => l.trim())
        .filter(l => Boolean(l) && !/^#{1,6}\s/u.test(l))
        .map(l => l.replace(/^\s*[-*+]\s+/u, '').replace(/（\[来源[^\n）]*\]\([^)\s]+\)）$/u, '').trim())
        .filter(Boolean)
        .map(f => `- ${f}`)
        .join('\n'),
    );
    if (inboxStrippedChars > 1_200) {
      findings.push(`memory/inbox.md 超注入预算：去链接后 ${inboxStrippedChars} 字符 / ${inboxItemCount} 条（上限 1200 字符）`);
    }
    if (codePoints(coreMd) > 5_400) findings.push(`memory/core.md 超预算：${codePoints(coreMd)} / 5400 字符`);
    if (codePoints(prefMd) > 4_320) findings.push(`memory/topics/preferences.md 超预算：${codePoints(prefMd)} / 4320 字符`);
    if (oversizedTopics.length) findings.push(`超 8KB 记忆主题：${oversizedTopics.join(', ')}`);
    if (unindexedTopics.length) findings.push(`未编入 core.md 的孤立主题：${unindexedTopics.join(', ')}`);
    if (deadArchiveLinks > 0) findings.push(`topics/*.md 残留 ${deadArchiveLinks} 处失效 ../archive/ 链接`);
    if (legacyInboxDirCount > 0 || legacyTasteFiles.length > 0) {
      findings.push(`memory/ 存在旧版遗留文件：inbox/ 目录 ${legacyInboxDirCount} 项${legacyTasteFiles.length ? `，${legacyTasteFiles.join(', ')}` : ''}`);
    }
    if (attMalformedCount > 0 || attOversizedCount > 0) {
      findings.push(`home:attention:event 含 ${attMalformedCount} 条旧格式脏记录、${attOversizedCount} 条 >100KB 巨型记录（共 ${(attEventBytes / 1048576).toFixed(2)} MB）`);
    }
    if (filterRuns >= 10 && filterCacheW > filterCacheR) {
      findings.push(`Attention 日间过滤缓存命中异常：${filterRuns} 次调用中 cacheWrite(${fmtTokens(filterCacheW)}) > cacheRead(${fmtTokens(filterCacheR)})`);
    }
    if (nightRuns7d > 10) findings.push(`近 7 天夜间记忆 pass 运行了 ${nightRuns7d} 次（正常约 7 次），存在积压追赶循环`);
    if (stuckSchedules.length) findings.push(`${stuckSchedules.length} 个未暂停定时任务卡住过期：${stuckSchedules.map(s => s.id).join(', ')}`);
    if (activeManualFences.length) findings.push(`${activeManualFences.length} 个自动动作处于 manual 围栏锁死状态`);
    if (archivedDesktopEnabledConns.length) findings.push(`已归档桌面仍有 ${archivedDesktopEnabledConns.length} 条启用连线`);

    const topGroups = [...nonHumanByGroup.entries()]
      .map(([group, v]) => ({
        group,
        sessions: v.sessions.size,
        turns: v.turns,
        uncachedIn: v.inTok,
        cacheRead: v.cacheR,
        out: v.outTok,
        silent: v.silent,
        errors: v.errors,
      }))
      .sort((a, b) => b.uncachedIn + b.cacheRead - (a.uncachedIn + a.cacheRead))
      .slice(0, 10);

    const topSessions = nonHumanSessions
      .sort((a, b) => b.inTok - a.inTok)
      .slice(0, 8);

    const report = {
      generatedAt: new Date(now).toISOString(),
      windowHours: opts.hours,
      findings,
      consumption: {
        human: consumption.human,
        nonHuman: consumption.nonHuman,
        nonHumanUncachedSharePct: nonHumanUncachedPct,
        topNonHumanGroups: topGroups,
        topNonHumanSessionsByUncached: topSessions,
      },
      home: homeHealth,
      memory: {
        budgets: {
          coreCodePoints: `${codePoints(coreMd)}/5400`,
          preferencesCodePoints: `${codePoints(prefMd)}/4320`,
          soulCodePoints: `${codePoints(soulMd)}/2400`,
          inboxCodePoints: `${inboxStrippedChars}/1200 (${inboxItemCount} items)`,
        },
        topicsCount: topicFiles.length,
        topicsTotalKB: Number((totalTopicBytes / 1024).toFixed(1)),
        oversizedTopics,
        unindexedTopics,
        deadArchiveLinks,
        legacyInboxDirCount,
        legacyTasteFiles,
        attention: {
          events: attEventCount,
          eventsMB: Number((attEventBytes / 1048576).toFixed(2)),
          malformedEvents: attMalformedCount,
          oversizedEvents: attOversizedCount,
          filterRunsWindow: filterRuns,
          filterUncachedIn: filterIn,
          filterCacheRead: filterCacheR,
          filterCacheWrite: filterCacheW,
          nightRunsWindow,
          nightFailedWindow,
          nightRuns7d,
        },
      },
      operations: {
        stuckSchedules,
        activeManualFencesCount: activeManualFences.length,
        archivedDesktopEnabledConns,
        ephemeralNotebookReceivedRows: notebookReceivedRows,
        failedExecGroups,
        hostLogTopErrors: [...logErrors.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5),
      },
    };

    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
      return;
    }

    const lines: string[] = [
      `# Worka 4280 体检报告（近 ${opts.hours}h · ${report.generatedAt}）`,
      '',
      `## 1. 待处理异常与可优化点（${findings.length} 项）`,
      ...(findings.length ? findings.map(f => `- ${f}`) : ['- 无明显阈值异常']),
      '',
      '## 2. 会话消耗（已剔除切模型 isSeeded 重复历史）',
      `- 用户主动：${consumption.human.turns} 轮 / ${consumption.human.reqs} 请求 | 未缓存输入 ${fmtTokens(consumption.human.inTok)} | 缓存读 ${fmtTokens(consumption.human.cacheR)} | 输出 ${fmtTokens(consumption.human.outTok)} | silent ${consumption.human.silent} | 错误 ${consumption.human.errors}`,
      `- 非用户主动：${consumption.nonHuman.turns} 轮 / ${consumption.nonHuman.reqs} 请求 | 未缓存输入 ${fmtTokens(consumption.nonHuman.inTok)} (${nonHumanUncachedPct}%) | 缓存读 ${fmtTokens(consumption.nonHuman.cacheR)} | 输出 ${fmtTokens(consumption.nonHuman.outTok)} | silent ${consumption.nonHuman.silent}（空耗 ${fmtTokens(consumption.nonHuman.silentTok)}） | 错误 ${consumption.nonHuman.errors}`,
      ...topGroups.slice(0, 6).map(
        g => `  - ${g.group}：${g.turns} 轮（${g.sessions} 会话）| 未缓存 ${fmtTokens(g.uncachedIn)} + 缓存读 ${fmtTokens(g.cacheRead)} | silent ${g.silent} | 错误 ${g.errors}`,
      ),
      '',
      '## 3. Home Agent 状态',
      ...homeHealth.map(
        h => `- ${h.desktop}（${h.sessionId.slice(0, 16)}…）：用户 ${h.humanTurns} 轮 / 后台 ${h.bgTurns} 轮 / silent ${h.silentTurns} 轮 / 错误 ${h.errorTurns} | 日志 ${h.compressedMB} MB（${h.generations} 代）| notebook ${h.notebookBytes} B${h.notebookHasPreferenceLeak ? ' [含长期偏好越界]' : ''}`,
      ),
      '',
      '## 4. 记忆与 Attention 健康度',
      `- 预算：core ${report.memory.budgets.coreCodePoints} | preferences ${report.memory.budgets.preferencesCodePoints} | soul ${report.memory.budgets.soulCodePoints} | inbox ${report.memory.budgets.inboxCodePoints}`,
      `- 主题库：${topicFiles.length} 个文件（${report.memory.topicsTotalKB} KB）| 死链 ${deadArchiveLinks} | 未索引 ${unindexedTopics.length} | 旧遗留 inbox/ ${legacyInboxDirCount} 项`,
      `- Attention：事件 ${attEventCount} 条（${report.memory.attention.eventsMB} MB，旧脏桶 ${attMalformedCount}，>100KB ${attOversizedCount}）| 日间 filter ${filterRuns} 次（cacheR ${fmtTokens(filterCacheR)} / cacheW ${fmtTokens(filterCacheW)}）| Night 近24h ${nightRunsWindow} 次（失败 ${nightFailedWindow}）/ 近7d ${nightRuns7d} 次`,
      '',
      '## 5. 定时、连线与错误聚类',
      `- 卡住定时（${stuckSchedules.length}）：${stuckSchedules.length ? stuckSchedules.map(s => `${s.id}(due=${s.dueAt.slice(0, 16)}, status=${s.dispatchStatus ?? 'overdue'})`).join('; ') : '无'}`,
      `- Manual 动作围栏：${activeManualFences.length} 个 | 归档桌面残留启用连线：${archivedDesktopEnabledConns.length} 条 | 临时会话 notebook 状态残留：${notebookReceivedRows} 行`,
      ...failedExecGroups.slice(0, 6).map(f => `  - [${f.kind}/${f.status}] ${f.owner} ×${f.count}：${f.error}`),
    ];
    console.log(lines.join('\n'));
  } finally {
    stateDb.close();
    execDb?.close();
  }
}

main().catch(err => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
