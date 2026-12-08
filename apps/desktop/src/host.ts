import { runtimeExecutable, runtimeNodeExecutable, runtimeEnvironment, terminateProcessTree } from './platform';
import { existsSync } from 'node:fs';
import { spawn, type ChildProcess } from 'node:child_process';
import { resolve } from 'node:path';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';

export class DesktopDataCompatibilityError extends Error {}

export class Host extends EventEmitter {
  child?: ChildProcess;
  port = 0;
  stopping = false;
  private pending = new Map<string, { resolve: (value: any) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  constructor(readonly runtime: string, readonly home: string, readonly patch: string, public workspace: string, readonly log: (text: string) => void) { super(); }
  get cli() { return resolve(this.runtime, 'node_modules/@deepseek-ai/dsh/lib/bin.js'); }
  get voicePatch(): string | undefined {
    try {
      return createRequire(resolve(this.runtime, 'package.json')).resolve('@deepseek-ai/dsh-experimental-voice-input-bundle/cordis.patch.yml');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'MODULE_NOT_FOUND') return undefined;
      throw error;
    }
  }
  environment() {
    const env: NodeJS.ProcessEnv = { ...runtimeEnvironment(this.runtime), DSH_HOME: this.home, WORKA_DESKTOP: '1', WORKA_DESKTOP_NOTIFICATION_BRIDGE: '2', NODE_USE_SYSTEM_CA: '1', WORKA_DESKTOP_RUNTIME: this.runtime };
    const bundledTunnel=runtimeExecutable(this.runtime, 'worka-tunnel');
    if(existsSync(bundledTunnel))env.WORKA_TUNNEL_BINARY=bundledTunnel;
    // A desktop release never inherits launch-time injection, ELECTRON_RUN_AS_NODE, NODE_PATH, or another DSH instance.
    for (const key of ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'NODE_PATH', 'WORKBENCH_CONNECTION_FILE', 'WORKBENCH_TRUSTED_HOSTS', 'DEEPSEEK_API_KEY', 'DEEPSEEK_BASE_URL']) delete (env as NodeJS.ProcessEnv)[key];
    for (const key of Object.keys(env)) if (['WORKA_TEST_NODE', 'WORKA_DESKTOP_PARENT_GUARD'].includes(key.toUpperCase())) delete env[key];
    return env;
  }
  start() {
    if (this.child) throw new Error('宿主已经启动');
    this.stopping = false;
    const preload = resolve(this.runtime, 'bin/node-preload.cjs');
    const voicePatch = this.voicePatch;
    const args = [...(existsSync(preload) ? ['--require', preload] : []), this.cli, '--profile', 'web', ...(voicePatch ? ['--patch', voicePatch] : []), '--patch', this.patch, '--no-open'];
    const child = spawn(runtimeNodeExecutable(this.runtime), args, { cwd: this.workspace, env: { ...this.environment(), ELECTRON_RUN_AS_NODE: '1', WORKA_DESKTOP_PARENT_GUARD: '1' }, detached: process.platform !== 'win32', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    this.child = child;
    child.stdout?.on('data', data => this.log(String(data)));
    child.stderr?.on('data', data => this.log(String(data)));
    child.on('message', (message: any) => {
      if (message?.channel !== 'worka-desktop') return;
      if (message.type === 'startup-data-incompatible' && !this.port && !this.stopping) {
        this.emit('failure', new DesktopDataCompatibilityError('Local data format is incompatible'));
      }
      if (message.type === 'ready' && Number.isInteger(message.port) && message.port > 0 && message.port < 65536) { this.port = message.port; this.emit('ready'); }
      if (message.type === 'updates') this.emit('updates');
      if (message.type === 'notification' && message.notification && typeof message.notification.id === 'string' && typeof message.notification.content === 'string') this.emit('notification', message.notification, (error?: string) => {
        if (typeof message.deliveryId === 'string' && child.connected) child.send({ channel: 'worka-desktop', type: 'notification-result', deliveryId: message.deliveryId, ...(error ? { error } : {}) });
      });
      if (message.type === 'response' && typeof message.id === 'string') {
        const pending = this.pending.get(message.id); if (!pending) return;
        clearTimeout(pending.timer); this.pending.delete(message.id);
        message.error ? pending.reject(new Error(message.error)) : pending.resolve(message.value);
      }
    });
    child.on('error', error => this.emit('failure', error));
    child.on('exit', (code, signal) => {
      if (!this.stopping && child.pid && process.platform !== 'win32') void terminateProcessTree(child.pid, 'SIGTERM').catch(error => this.log(String(error)));
      this.child = undefined; this.port = 0;
      for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(new Error('宿主已停止')); }
      this.pending.clear();
      this.emit('stopped');
      if (!this.stopping) this.emit('failure', new Error(`宿主已退出 (${code ?? signal})`));
    });
  }
  request(method: string, input?: unknown, timeout = 30_000): Promise<any> {
    if (!this.child?.connected) return Promise.reject(new Error('宿主尚未就绪'));
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error('宿主操作超时，请重试')); }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      this.child!.send({ channel: 'worka-desktop', type: 'request', id, method, input });
    });
  }
  async stop(reason: 'quit' | 'restart' | 'update' = 'restart'): Promise<boolean> {
    const child = this.child; if (!child) return true;
    this.stopping = true;
    return new Promise(resolve => {
      const timer = setTimeout(() => { child.off('exit', done); resolve(false); }, 15_000);
      const done = () => { clearTimeout(timer); resolve(true); };
      child.once('exit', done);
      if (child.connected && this.port) child.send({ channel: 'worka-desktop', type: 'request', id: randomUUID(), method: 'shutdown', input: { reason } });
      else if (child.pid) void terminateProcessTree(child.pid, 'SIGTERM').catch(error => this.log(String(error)));
    });
  }
  async forceStop() {
    const child = this.child;
    if (!child?.pid) return;
    this.stopping = true;
    await new Promise<void>((done, reject) => {
      const timer = setTimeout(() => { child.off('exit', exited); reject(new Error('宿主进程尚未退出，不能开始安装')); }, 10_000);
      const exited = () => { clearTimeout(timer); done(); };
      child.once('exit', exited);
      void terminateProcessTree(child.pid!).catch(error => {
        // An exit racing taskkill is already the required stopped state.
        if (child.exitCode !== null || child.signalCode !== null) return;
        clearTimeout(timer); child.off('exit', exited); reject(error);
      });
    });
  }
}
