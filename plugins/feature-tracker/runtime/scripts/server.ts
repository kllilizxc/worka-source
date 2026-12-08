import {projectFeature,projectTrackerSummary} from './projection';
import {getFeature, saveFeature} from './features';
import {bodyPage, directoryPage} from './paging';
import {trackerViewPage} from './view-page';
import { setArchived } from './archive';
import { basename, dirname, join, resolve } from 'node:path';
import { watch } from 'node:fs';
import { Config, Snapshot, restoreSnapshot, atomicJson, dataHome, initialize, loadConfig, loadFeatures, emptySnapshot, message, repoKey } from './core';
import { synchronize, stopQueries } from './sync';

export async function startServer(options: { port?: number; hostManaged?: boolean } = {}) {
  const home = dataHome();
  // The managed backend supplies paths in releases; direct checkout runs keep their source defaults.
  const resourceRoot = process.env.WORKA_FEATURE_TRACKER_ROOT ?? resolve(import.meta.dir, '../..');
  const cli = process.env.WORKA_FEATURE_TRACKER_CLI ?? resolve(import.meta.dir, 'cli.ts');
  await initialize(home);
  let config = await loadConfig(home), snapshot: Snapshot = emptySnapshot(), runtimeError: string | null = null;
  const snapshotFile = Bun.file(join(home, 'snapshot.json'));
  if (await snapshotFile.exists()) {
    try { snapshot = restoreSnapshot(await snapshotFile.json()); }
    catch (e) { runtimeError = `旧快照无法读取，将重新查询：${message(e)}`; }
  }
  let inFlight: Promise<void> | null = null, nextSyncAt = Date.now(), stopping = false;
  const startedAt = new Date().toISOString();
  const ui = Bun.file(join(resourceRoot, 'runtime/assets/index.html'));
  const compiledBranch = Bun.file(join(resourceRoot, 'runtime/assets/branch-state.js'));
  const branchState = await compiledBranch.exists() ? compiledBranch : Bun.file(join(resourceRoot, 'template/branch-state.js'));
  const changed = () => console.log('WORKA_TRACKER_CHANGED');
  let mappingWatcher: ReturnType<typeof watch> | undefined, mappingPath = '', mappingGeneration = 0;
  const bindMapping = async () => {
    const generation = ++mappingGeneration;
    try {
      const settings = await Bun.file(join(home, 'config.json')).json();
      const path = settings.projectMap ? resolve(home, settings.projectMap) : join(home, 'projects.json');
      if (stopping || generation !== mappingGeneration || path === mappingPath) return;
      // Watching the directory survives atomic replacement of the mapping file.
      const next = watch(dirname(path), (_event, file) => { if (!file || String(file) === basename(path)) changed(); });
      next.on('error', error => { console.error('项目映射监听失败：', message(error)); changed(); });
      mappingWatcher?.close(); mappingWatcher = next; mappingPath = path;
      changed(); // Re-read after binding in case the mapping changed during setup.
    } catch (error) { console.error('项目映射监听失败：', message(error)); changed(); }
  };
  await bindMapping();
  const watcher = watch(home, { recursive: true }, (_event, file) => {
    if (file && String(file).endsWith('config.json')) { void bindMapping(); changed(); }
    else if (file && String(file).endsWith('.md')) changed();
  });

  function refresh() {
    if (inFlight) return inFlight;
    inFlight = (async () => {
      try {
        config = await loadConfig(home);
        const { features } = await loadFeatures(home, config);
        const previous = snapshot;
        snapshot = await synchronize(config, features, previous, undefined, partial => {
          snapshot = { ...previous, startedAt: partial.startedAt, prs: { ...previous.prs, ...partial.prs }, targets: { ...previous.targets, ...partial.targets }, relations: { ...previous.relations, ...partial.relations }, ci: { ...previous.ci, ...partial.ci } };
          changed();
        });
        await atomicJson(join(home, 'snapshot.json'), snapshot);
        runtimeError = null;
        console.log(`${snapshot.finishedAt} 同步完成 PR=${Object.keys(snapshot.prs).length} targets=${Object.keys(snapshot.targets).length}`);
      } catch (e) { runtimeError = message(e); console.error(new Date().toISOString(), runtimeError); }
      finally {
        const deploying = Object.values(snapshot.targets).some(o => !o.error && o.data?.rows.some(r => r.status === 'Deploying'));
        nextSyncAt = Date.now() + (deploying ? config.deployingIntervalSeconds : config.intervalSeconds) * 1000;
        inFlight = null;
        changed();
      }
    })();
    changed();
    return inFlight;
  }

  async function state() {
    const fresh = await loadConfig(home);
    const { features, errors } = await loadFeatures(home, fresh);
    return {
      context: {plugin: 'official-feature-tracker', home, guide: resolve(resourceRoot, 'runtime/SKILL.md'), cli},
      projects:Object.entries(fresh.repos).map(([id,repo])=>({id,name:repo.name??id})),
      home, startedAt, syncing: !!inFlight, nextSyncAt: new Date(nextSyncAt).toISOString(), runtimeError,
      finishedAt: snapshot.finishedAt, intervalSeconds: fresh.intervalSeconds, deployingIntervalSeconds: fresh.deployingIntervalSeconds, errors,
      features: features.map(f => projectFeature(f,fresh,snapshot)),
    };
  }

  async function summary() {
    const fresh=await loadConfig(home);
    const {features,errors}=await loadFeatures(home,fresh);
    return projectTrackerSummary(features,fresh,snapshot,errors,runtimeError);
  }

  const server = Bun.serve({
    hostname: '127.0.0.1', port: options.port ?? config.port,
    // Resource synchronization has a 120-second client deadline. Do not close its socket earlier.
    idleTimeout: 130,
    async fetch(req) {
      const url = new URL(req.url);
      const expected = `127.0.0.1:${server.port}`;
      if (req.headers.get('host') !== expected) return new Response('Invalid host', { status: 403 });
      const origin = req.headers.get('origin');
      if (origin && origin !== `http://${expected}`) return new Response('Invalid origin', { status: 403 });
      const headers = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'" };
      const json = (data: unknown, status = 200) => Response.json(data, { status, headers });
      try {
        if (req.method === 'GET' && url.pathname === '/') return new Response(ui, { headers: { ...headers, 'content-type': 'text/html; charset=utf-8' } });
        if (req.method === 'GET' && url.pathname === '/branch-state.js') return new Response(branchState, { headers: { ...headers, 'content-type': 'text/javascript' } });
        if (req.method === 'GET' && url.pathname === '/api/health') return json({ app: 'feature-tracker', home, pid: process.pid, startedAt, syncing: !!inFlight, runtimeError });
        if (req.method === 'GET' && url.pathname === '/api/resource-summary') return json(await summary());
        if (req.method === 'GET' && url.pathname === '/api/resource-state') return json(await state());
        if (req.method === 'POST' && url.pathname === '/api/resource-refresh') { await refresh(); return json({runtimeError}); }
        if (req.method === 'GET' && url.pathname === '/api/state') return json(await state());
        if (req.method === 'GET' && url.pathname === '/api/diagnostics') return json({syncing: !!inFlight, runtimeError, nextSyncAt, ci: snapshot.ci ?? {}});
        if (req.method === 'GET' && url.pathname === '/api/projects') {
          const current=await loadConfig(home);
          return json({items:Object.entries(current.repos).map(([id,repo])=>({id,name:repo.name??id}))});
        }
        if (req.method === 'POST' && url.pathname === '/api/feature/record') {
          const input=await req.json() as {id:string;existingCursor?:string};
          const [result,current]=await Promise.all([getFeature(home,{id:input.id}),loadConfig(home)]);
          const {features,errors}=await loadFeatures(home,current);
          const entries=features.map(feature=>({id:feature.id,title:feature.title,summary:feature.summary,
            links:feature.links.map(link=>({repo:link.repo,repository:repoKey(current.repos[link.repo]!),branches:link.branches??[]}))}));
          const directory=directoryPage(entries,'',input.existingCursor);
          const record=result.record && Buffer.byteLength(result.record.body)>120_000
            ? {...result.record,body:undefined,bodyRef:{query:'featureBody',id:result.id,revision:result.revision}}
            : result.record;
          return json({...result,record,context:{plugin:'official-feature-tracker',home,guide:resolve(resourceRoot,'runtime/SKILL.md'),cli},
            existingFeatures:directory.items,directoryErrors:errors,...(directory.next?{existingFeaturesNext:directory.next}:{})});
        }
        if (req.method === 'POST' && url.pathname === '/api/feature/view-page') {
          return json(trackerViewPage(await state(), await req.json()));
        }
        if (req.method === 'POST' && url.pathname === '/api/feature/body') {
          const input = await req.json() as {id:string; cursor?:string};
          const result = await getFeature(home, {id:input.id});
          if (!result.record || !result.revision) throw Error('未找到功能记录');
          return json(bodyPage(input.id, result.record.body, result.revision, input.cursor));
        }
        if (req.method === 'POST' && url.pathname === '/api/feature/directory') {
          const input = await req.json() as {search?:string; cursor?:string};
          const current = await loadConfig(home), {features, errors} = await loadFeatures(home, current);
          if (errors.length) throw Error('功能目录存在解析错误，请先修复');
          const entries = features.map(feature => ({id:feature.id,title:feature.title,summary:feature.summary,
            links:feature.links.map(link => ({repo:link.repo,repository:repoKey(current.repos[link.repo]!),branches:link.branches ?? []}))}));
          return json(directoryPage(entries, input.search, input.cursor));
        }
        if (req.method === 'POST' && ['/api/feature/get', '/api/feature/save'].includes(url.pathname)) {
          const input = await req.json();
          const result = url.pathname.endsWith('/save') ? await saveFeature(home, input) : await getFeature(home, input);
          if (url.pathname.endsWith('/save')) changed();
          return json(result);
        }
        if (req.method === 'POST' && url.pathname === '/api/archive') {
          if (req.headers.get('content-type')?.split(';')[0] !== 'application/json') return json({ code: 'operation-rejected', error: '需要 JSON 请求' }, 415);
          const input = await req.json();
          if (!input || typeof input.id !== 'string' || typeof input.archived !== 'boolean') return json({ code: 'operation-rejected', error: '需要 feature id 和 archived 布尔值' }, 400);
          const { features, errors } = await loadFeatures(home, await loadConfig(home));
          if (errors.length) return json({ code: 'operation-rejected', error: '台账有解析错误，请先修复' }, 409);
          const feature = features.find(f => f.id === input.id);
          if (!feature) return json({ code: 'operation-rejected', error: '未找到功能记录' }, 404);
          const receipt = await setArchived(home, feature.id, input.archived);
          changed();
          return json(receipt);
        }
        if (req.method === 'POST' && url.pathname === '/api/refresh') {
          // Explicit CLI refresh must wake host subscribers; resource reads do not echo invalidations.
          void refresh();
          return json({ accepted: true });
        }
        if (req.method === 'POST' && url.pathname === '/api/stop') {
          stopping = true; clearInterval(tick); watcher.close(); mappingWatcher?.close();
          setTimeout(() => { stopQueries(); server.stop(true); process.exit(0); }, 150);
          return json({ stopped: true });
        }
        return json({ error: 'Not found' }, 404);
      } catch (e) { return json({ error: message(e) }, 500); }
    },
  });
  const tick = options.hostManaged ? undefined : setInterval(() => { if (!stopping && !inFlight && Date.now() >= nextSyncAt) void refresh(); }, 1000);
  const address = `http://127.0.0.1:${server.port}`;
  await atomicJson(join(home, 'service.json'), { url: address, pid: process.pid, startedAt });
  console.log(`${startedAt} Feature Tracker ${address} data=${home}`);
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => { stopping = true; clearInterval(tick); watcher.close(); mappingWatcher?.close(); stopQueries(); server.stop(true); process.exit(0); });
  if (!options.hostManaged) void refresh();
  return server;
}
