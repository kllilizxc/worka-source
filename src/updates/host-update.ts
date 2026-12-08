import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { CoreStore } from '../core/store';
import { manualWorkaUpdate } from './manual-install';
import { abortableLookup } from './abortable-lookup';
import { newerVersion, packageMetadata } from './sources';
import type { UpdateConfig } from './types';
import type { AppUpdateProgress } from './download-progress';

/** Worka installation is independent of note update rounds. No command is executed here. */
export interface HostUpdateView {
  current: string;
  target?: string;
  status: 'current' | 'available' | 'downloading' | 'ready' | 'failed' | 'completed' | 'manual';
  command?: string;
  error?: string;
  authorizationRequired?: true;
  detail?: string;
  paused?: boolean;
  checkedAt?: number;
  /** In-memory progress of the accepted App update; absent when not measurable. */
  progress?: AppUpdateProgress;
}
interface SavedHostUpdate extends HostUpdateView { packageName?: string }
const RECORD = 'updates:host';
const INTERVAL = 6 * 60 * 60_000;
export class ManualHostUpdates {
  private root = '';
  private config!: UpdateConfig;
  private current = '';
  private activeCheck?: Promise<HostUpdateView>;
  private timer?: ReturnType<typeof setInterval>;
  private abort = new AbortController();
  private started = false;
  private paused = false;
  private dirtyCheck = false;
  private closed = false;
  get checking(): Promise<HostUpdateView> | undefined { return this.activeCheck; }
  constructor(private readonly core: Pick<CoreStore, 'readRecord' | 'writeRecord'>, private readonly log: (error: string) => void) {}
  async initialize(root: string, config: UpdateConfig) {
    this.root = root; this.config = config;
    const manifest = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'));
    this.current = manifest.version;
    const stored = (await this.core.readRecord<SavedHostUpdate>('records', RECORD))?.value;
    if (stored?.target && stored.packageName === manifest.name && stored.target === this.current) {
      await this.core.writeRecord('records', RECORD, { current: this.current, status: 'completed', checkedAt: stored.checkedAt, detail: '已核对当前加载的 Worka 包名和固定版本' });
    } else if (stored) await this.core.writeRecord('records', RECORD, { ...stored, current: this.current });
  }
  async view(): Promise<HostUpdateView> {
    const stored = (await this.core.readRecord<SavedHostUpdate>('records', RECORD))?.value;
    if (!stored) return { current: this.current, status: 'current' };
    const { packageName: _packageName, ...view } = stored; return view;
  }
  check(): Promise<HostUpdateView> {
    if (process.env.WORKA_DESKTOP === '1') return this.view();
    if (this.activeCheck) return this.activeCheck;
    if (this.paused) {
      this.dirtyCheck = true;
      return this.view();
    }
    this.activeCheck = (async () => {
      const previous = await this.view();
      const saved = (await this.core.readRecord<SavedHostUpdate>('records', RECORD))?.value;
      try {
        if (!this.config.registry || !this.config.packageName) return previous;
        const signal = AbortSignal.any([this.abort.signal, AbortSignal.timeout(30_000)]);
        const metadata = await abortableLookup(() => packageMetadata(this.config, 'latest', signal), signal);
        const target = metadata.version;
        const update = newerVersion(target, this.current) ? await manualWorkaUpdate(this.root, this.config, target) : undefined;
        const state = update ? { current: this.current, target, packageName: update.packageName, command: update.command, status: 'manual' as const, checkedAt: Date.now() }
          : { current: this.current, status: 'current' as const, checkedAt: Date.now() };
        await this.core.writeRecord('records', RECORD, state); return this.view();
      } catch (error) {
        this.abort.signal.throwIfAborted();
        const state = { ...(saved ?? previous), error: error instanceof Error ? error.message : String(error), checkedAt: Date.now() };
        await this.core.writeRecord('records', RECORD, state); return this.view();
      }
    })().finally(() => { this.activeCheck = undefined; });
    return this.activeCheck;
  }
  private armTimer(runImmediate: boolean) {
    if (process.env.WORKA_DESKTOP === '1' || this.closed || this.paused) return;
    const check = () => {
      if (this.paused) { this.dirtyCheck = true; return; }
      void this.check().catch(error => { if (!this.abort.signal.aborted) this.log(String(error)); });
    };
    if (runImmediate) check();
    if (!this.timer) {
      this.timer = setInterval(check, INTERVAL);
      this.timer.unref?.();
    }
  }
  start() {
    if (process.env.WORKA_DESKTOP === '1' || this.closed) return;
    this.started = true;
    if (this.paused) { this.dirtyCheck = true; return; }
    this.armTimer(true);
  }
  pause(): void {
    this.paused = true;
    if (this.timer) { clearInterval(this.timer); this.timer = undefined; }
  }
  async parkSnapshot(): Promise<{ idle: boolean; nextWakeAt: number | null }> {
    return { idle: !this.activeCheck, nextWakeAt: null };
  }
  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    if (this.closed) { this.dirtyCheck = false; return; }
    const flush = this.dirtyCheck;
    this.dirtyCheck = false;
    if (this.started) this.armTimer(flush);
    else if (flush) void this.check().catch(error => { if (!this.abort.signal.aborted) this.log(String(error)); });
  }
  async close() { this.closed = true; clearInterval(this.timer); this.timer = undefined; this.abort.abort(); await this.activeCheck?.catch(() => {}); }
}
