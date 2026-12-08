export {compactTrackerState} from '../template/summary.js';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { attachLocalQueries } from './local-query';
import { exportTrackerHome, importTrackerPayload } from './portable-content';
import { resourceState } from './resource-state';

/** Owns only this plugin's Bun service; never attaches to a user's existing server. */
export class TrackerBackend {
  constructor({ root, home, command = 'bun', resourceName = 'feature-tracker', runtimeEntry = resolve(root, 'runtime/scripts/managed.ts'), cliEntry = resolve(root, 'runtime/scripts/cli.ts') }) {
    this.root = root; this.home = home; this.command = command; this.resourceName = resourceName;
    this.runtimeEntry = runtimeEntry; this.cliEntry = cliEntry;
    this.activeCalls = 0; this.closed = false;
    this.listeners = new Set();
    this.activeSubscriptions = 0;
    this.resources = { state: {
      version: '4',
      subscribe: async (_input, invalidate, context) => {
        const signal = context?.signal;
        signal?.throwIfAborted();
        this.listeners.add(invalidate);
        this.activeSubscriptions++;
        let released = false, cleanup = Promise.resolve();
        const release = () => {
          if (released) return cleanup;
          released = true; signal?.removeEventListener('abort', aborted);
          this.listeners.delete(invalidate);
          this.activeSubscriptions--;
          if (!this.activeSubscriptions && !this.activeCalls) cleanup = this.stop();
          return cleanup;
        };
        const aborted = () => { void release(); };
        signal?.addEventListener('abort', aborted, {once:true});
        try { signal?.throwIfAborted(); await this.start(signal); signal?.throwIfAborted(); return release; }
        catch (error) { await release(); throw error; }
      },
      load: async (input, context) => {
        // The small summary owns polling even when a full view is open.
        await context.read({name:`extension.${resourceName}.summary`,input});
        const url = await this.running();
        const response = await fetch(`${url}/api/resource-state`, { signal: AbortSignal.any([context.signal, AbortSignal.timeout(120000)]) });
        const state = await response.json();
        if (!response.ok) throw Error(state.error || `Feature Tracker HTTP ${response.status}`);
        return { ...resourceState(state), serverUrl: url };
      },
    } };
    this.resources.summary = {
      version:'2', subscribe:this.resources.state.subscribe,
      poll:trackerPoll,
      refresh: async (_input, context) => {
        const url = await this.running();
        const response = await fetch(`${url}/api/resource-refresh`, { method: 'POST', signal: AbortSignal.any([context.signal, AbortSignal.timeout(120000)]) });
        const result = await response.json();
        if (!response.ok || result.runtimeError) throw Error(result.runtimeError || result.error || `Feature Tracker HTTP ${response.status}`);
      },
      load:async(_input,context)=>{
        const url=await this.running();
        const response=await fetch(`${url}/api/resource-summary`,{signal:AbortSignal.any([context.signal,AbortSignal.timeout(120000)])});
        const result=await response.json();
        if(!response.ok)throw Error(result.error||`Feature Tracker HTTP ${response.status}`);
        return {...result.summary,serverUrl:url,pollIntervalMs:result.intervalMs};
      },
    };
    for (const [name, route] of [['diagnostics', 'diagnostics'], ['feature', 'feature/get'], ['body', 'feature/body'], ['directory', 'feature/directory'], ['page', 'feature/view-page'], ['projects', 'projects'], ['record', 'feature/record']]) {
      this.resources[name] = { version: '1', subscribe: this.resources.state.subscribe,
        load: async (input, context) => {
          const url = await this.running();
          const response = await fetch(`${url}/api/${route}`, {
            ...(!['diagnostics','projects'].includes(name) ? {method: 'POST', headers: {'content-type':'application/json'}, body: JSON.stringify(input)} : {}),
            signal: AbortSignal.any([context.signal, AbortSignal.timeout(15000)]),
          });
          const result = await response.json();
          if (!response.ok) throw Error(result.error || `Feature Tracker HTTP ${response.status}`);
          return name === 'page' ? {...result,serverUrl:url} : result;
        },
      };
    }
    attachLocalQueries(this);
  }
  /** A query may observe the owned process but must never start it. */
  running() {
    if (!this.starting) throw Error('功能进展后台未运行');
    return this.starting;
  }
  observe(invalidate, signal) {
    signal?.throwIfAborted();
    this.listeners.add(invalidate);
    const release = () => { signal?.removeEventListener('abort', release); this.listeners.delete(invalidate); };
    signal?.addEventListener('abort', release, {once:true});
    return release;
  }
  async start(signal) {
    if(this.stopping)await this.stopping;
    signal?.throwIfAborted();
    if (this.closed) throw Error('Feature Tracker 插件已卸载');
    if (this.starting) return this.starting;
    const child = spawn(this.command, [this.runtimeEntry], {
      env: { ...process.env, FEATURE_TRACKER_HOME: this.home, WORKA_FEATURE_TRACKER_ROOT: this.root, WORKA_FEATURE_TRACKER_CLI: this.cliEntry }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.child = child;
    this.exited = new Promise(resolve => { child.once('exit', resolve); child.once('error', resolve); });
    this.starting = new Promise((resolve, reject) => {
      let buffer = '', errors = '', ready = false;
      const timer = setTimeout(() => { child.kill('SIGTERM'); reject(Error('Feature Tracker 启动超时；检查 Bun 和数据目录')); }, 15000);
      const fail = error => { clearTimeout(timer); reject(error); };
      child.once('error', () => {
        if (this.child === child) { this.child = undefined; this.starting = undefined; this.serverUrl = undefined; for (const notify of this.listeners) notify(); }
        fail(Error('无法启动 Feature Tracker；请确认 Bun 1.3.11+ 在 DSH 的 PATH 中'));
      });
      child.once('exit', () => {
        clearTimeout(timer);
        if (!ready) reject(Error(`Feature Tracker 启动失败：${errors.trim() || '服务已退出'}`));
        if (this.child === child) { this.child = undefined; this.starting = undefined; this.serverUrl = undefined; for (const notify of this.listeners) notify(); }
      });
      child.stderr.on('data', data => { errors = (errors + data.toString()).slice(-2000); });
      child.stdout.on('data', data => {
        buffer += data.toString();
        let end;
        while ((end = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
          if (line === 'WORKA_TRACKER_CHANGED') {
            for (const notify of this.listeners) notify();
            continue;
          }
          if (!line.startsWith('WORKA_TRACKER_READY ')) continue;
          try {
            const { url } = JSON.parse(line.slice('WORKA_TRACKER_READY '.length));
            const address = new URL(url);
            if (address.protocol !== 'http:' || address.hostname !== '127.0.0.1' || !address.port || address.username || address.password || address.pathname !== '/' || address.search || address.hash) throw Error('invalid tracker address');
            this.serverUrl = url;
            ready = true; clearTimeout(timer); resolve(url);
            for (const notify of this.listeners) notify();
          } catch { child.kill('SIGTERM'); fail(Error('Feature Tracker 启动响应无效')); }
        }
      });
    });
    return this.starting;
  }
  async invoke(method, input, caller) {
    if (this.closed) throw Error('Feature Tracker 插件已卸载');
    if (!caller.noteId) throw Error('Feature Tracker 需要便笺上下文');
    const route = { state: ['GET','state'], archive: ['POST','archive'], 'feature.save': ['POST','feature/save'], refresh: ['POST','refresh'] }[method];
    if (!route) throw Error(`未知 Feature Tracker 方法：${method}`);
    this.activeCalls++;
    try {
    const url = await this.start();
    if (this.closed) throw Error('Feature Tracker 插件已卸载');
    const response = await fetch(`${url}/api/${route[1]}`, {
      method: route[0], headers: { 'content-type': 'application/json' },
      ...(route[0] === 'POST' ? { body: JSON.stringify(input) } : {}), signal: AbortSignal.timeout(15000),
    });
    const result = await response.json();
    if (!response.ok) {
      const error = Error(result.error || `Feature Tracker HTTP ${response.status}`);
      if (result.code === 'operation-rejected') error.code = result.code;
      throw error;
    }
    return method === 'state' ? { ...result, serverUrl: url } : result;
    } finally { this.activeCalls--;if (!this.activeCalls && !this.activeSubscriptions) await this.stop(); }
  }
  stop() {
    if(this.stopping)return this.stopping;
    const child=this.child;
    if(!child)return Promise.resolve();
    const task=(async()=>{
      child.kill('SIGTERM');
      const force=setTimeout(()=>child.kill('SIGKILL'),5000);
      try{await this.exited;}finally{clearTimeout(force);}
      if(this.child===child){this.child=undefined;this.starting=undefined;this.serverUrl=undefined;}
    })().finally(()=>{if(this.stopping===task)this.stopping=undefined;});
    this.stopping=task;return task;
  }
  async pause(_noteId) { if (!this.activeCalls&&!this.activeSubscriptions) await this.stop(); }
  async exportContent(_input, signal) {
    if (this.closed) throw Error('Feature Tracker 插件已卸载');
    return exportTrackerHome(this.home, signal);
  }
  async importContent(input, signal) {
    if (this.closed) throw Error('Feature Tracker 插件已卸载');
    const allowedKeys = input?.notes && typeof input.notes === 'object' ? new Set(Object.keys(input.notes)) : undefined;
    await importTrackerPayload(this.home, input?.content, allowedKeys, signal);
    for (const notify of this.listeners) notify();
  }
  async close() { this.closed = true; await this.stop(); }
}

export { resourceState } from './resource-state';

export const trackerPoll = { intervalMs: (_input, state) => {
        if (typeof state?.pollIntervalMs === 'number') return state.pollIntervalMs;
        const deploying = state?.features?.some(feature => feature.links?.some(link => link.deployments?.some(target => target.observation?.data?.rows?.some(row => row.status === 'Deploying'))));
        return (deploying ? state.deployingIntervalSeconds : state?.intervalSeconds ?? 300) * 1000;
      } };
