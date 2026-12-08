/** Desktop-only parent channel. Never mounted by the ordinary Web launcher. */
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileRefSchema } from '@dsh-workbench/runtime';
import { readFile, writeFile, rename, mkdtemp, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { appUpdateCredentialRef } from './github-repository';
import { recordFinishedRound } from './updates/disk-retention';

/** Only the signed App's configured GitHub repository determines the credential key. */
export async function saveGitHubUpdateCredential(runtime: string, token: unknown, native: Pick<import('./harness').HarnessAdapter, 'setCredential'>) {
  let source: any;
  try { source = JSON.parse(await readFile(resolve(runtime, 'app-updates.json'), 'utf8')); }
  catch { throw new Error('当前 App 没有可配置的 GitHub 私有更新源'); }
  if (source?.provider !== 'github' || typeof source.host !== 'string' || !/^[a-z\d.-]+(?::\d+)?$/i.test(source.host) || source?.requiresAuth !== true
    || typeof source.owner !== 'string' || !/^[\w.-]+$/.test(source.owner) || ['.', '..'].includes(source.owner) || typeof source.repo !== 'string' || !/^[\w.-]+$/.test(source.repo) || ['.', '..'].includes(source.repo)) throw new Error('当前 App 没有可配置的 GitHub 私有更新源');
  if (typeof token !== 'string' || !token || token.length > 4096 || !/^[\x21-\x7e]+$/.test(token)) throw new Error('请输入有效的 GitHub 只读令牌');
  const origin = new URL(`https://${source.host}`).origin;
  const ref = appUpdateCredentialRef(`${origin}/${source.owner}/${source.repo}`);
  try { await native.setCredential(ref, token); }
  catch { throw new Error('GitHub 凭据保存失败，请检查凭据存储权限。'); }
  return {saved: true};
}

/** Explicit service operations; no dependency on the composition root. */
export interface DesktopHostCapabilities {
  readonly core: import('./core/store').CoreStore;
  readonly native: import('./harness').HarnessAdapter;
  readonly noteFiles: import('./note-files').NoteFileHost;
  readonly updates: import('./updates/service').Updates;
  readonly workspaceRoot: string;
  readonly desktopTemplates: Pick<import('./desktop-template').DesktopTemplates, 'sources'>;
}

const corePackages = new Set(['@deepseek-ai/dsh', 'relay-dsh-plugin-codex', 'relay-dsh-plugin-claude']);
export function desktopManagedPackage(name: string): boolean { return process.env.WORKA_DESKTOP === '1' && (corePackages.has(name) || name === '@deepseek-ai/cordis' || name.startsWith('@deepseek-ai/dsh-')); }
/** Parent-only startup barrier, independent of advisory offers and note rounds. */
export async function verifyDesktopCandidate(app: Pick<DesktopHostCapabilities, 'updates' | 'native' | 'core'>,
  startup: import('./updates/desktop-startup').DesktopUpdateStartup | undefined, verifyNativeClient: () => Promise<void>, id: string) {
  const journal = JSON.parse(await readFile(resolve(process.env.DSH_HOME!, '../worka-maintenance.json'), 'utf8'));
  const release = JSON.parse(await readFile(resolve(process.env.WORKA_DESKTOP_RUNTIME!, 'release.json'), 'utf8'));
  if (!startup || startup.kind !== 'candidate' || journal.kind !== 'app' || !journal.started || journal.failed || journal.roundId !== id
    || release.version !== journal.plan.version || release.edition !== journal.plan.edition
    || app.updates.loadedVersion() !== journal.plan.version) throw new Error('实际 App 与固定更新目标不一致');
  await verifyNativeClient();
  const response = await fetch(`http://127.0.0.1:${app.native.webServerPort()}/workbench/`, { signal: AbortSignal.timeout(10_000) });
  if (!response.ok || !(await response.text()).includes('<script')) throw new Error('Worka 界面入口核验失败');
  await app.core.listNotes();
  // The journal protects this round until the shell commits; indexing before
  // releasing the barrier makes successful App backups eligible for retention.
  await recordFinishedRound(app.core, {id: journal.roundId, createdAt: Number.isFinite(journal.createdAt) ? journal.createdAt : Date.now(), phase: 'finished'});
  startup.confirm(journal.roundId);
  return { version: journal.plan.version, completed: true, releaseAcknowledgement: 1 };
}
/** Index a restored App backup before the shell removes its recovery journal. */
export async function recordRecoveredDesktopApp(app:Pick<DesktopHostCapabilities,'core'>, startup:import('./updates/desktop-startup').DesktopUpdateStartup | undefined, id:string) {
  const journal=JSON.parse(await readFile(resolve(process.env.DSH_HOME!,'../worka-maintenance.json'),'utf8'));
  const release=JSON.parse(await readFile(resolve(process.env.WORKA_DESKTOP_RUNTIME!,'release.json'),'utf8'));
  if(!startup || startup.kind!=='recovery' || !/^[a-f0-9-]{36}$/.test(id) || journal.kind!=='app' || journal.failed!==true || journal.roundId!==id
    || !/^\d+\.\d+\.\d+$/.test(release.version ?? '') || !/^\d+\.\d+\.\d+$/.test(journal.plan?.version ?? '')
    || !['internal','external'].includes(release.edition) || release.version===journal.plan.version || release.edition!==journal.plan.edition)
    throw new Error('恢复的 App 与维护记录不一致');
  await recordFinishedRound(app.core,{id,createdAt:Number.isFinite(journal.createdAt) ? journal.createdAt : Date.now(),phase:'finished'});
  startup.confirm(id);
  return {recorded:true};
}
export async function mountDesktopHost(app: DesktopHostCapabilities, closeWorkbench: () => Promise<void>, startup: import('./updates/desktop-startup').DesktopUpdateStartup | undefined, verifyNativeClient: () => Promise<void>, setStopReason: (reason: unknown) => void): Promise<() => void> {
  if (process.env.WORKA_DESKTOP !== '1' || !process.send) return () => {};
  const preferencesPath = resolve(process.env.DSH_HOME!, '../preferences.json');
  let preferences: { workspace?: string; modelSelected?: boolean } = {};
  try { preferences = JSON.parse(await readFile(preferencesPath, 'utf8')); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  async function save() { const temporary = preferencesPath + '.tmp'; await writeFile(temporary, JSON.stringify(preferences), { mode: 0o600 }); await rename(temporary, preferencesPath); }
  const fileDirectories = new Set<string>();
  const removeMaterializedFiles = () => {
    for (const directory of fileDirectories) rmSync(directory, { recursive: true, force: true });
    fileDirectories.clear();
  };
  process.once('exit', removeMaterializedFiles);
  const handlers: Record<string, (input: any) => Promise<unknown>> = {
    'noteFile.materialize': async input => {
      if (typeof input?.noteId !== 'string') throw new Error('Invalid note ID');
      const ref = fileRefSchema.parse(input.ref);
      const options = { access: { noteId: input.noteId, version: 'unknown', caller: { kind: 'user' as const } }, ownedOnly: true };
      const { name } = await app.noteFiles.info(ref, options);
      const { base64 } = await app.noteFiles.read(ref, options);
      const directory = await mkdtemp(resolve(tmpdir(), 'worka-note-file-'));
      fileDirectories.add(directory);
      try {
        const path = resolve(directory, name);
        await writeFile(path, Buffer.from(base64, 'base64'), { mode: 0o600, flag: 'wx' });
        return path;
      } catch (error) {
        await rm(directory, { recursive: true, force: true });
        fileDirectories.delete(directory);
        throw error;
      }
    },
    'desktop.source': async input => {
      if (typeof input?.desktopId !== 'string' || !input.desktopId.trim()) throw new Error('Invalid desktop ID');
      return app.desktopTemplates.sources.get(input.desktopId);
    },
    'desktop.appAuthorization': async () => app.updates.appAuthorization(),
    'github.updateCredential': async input => saveGitHubUpdateCredential(process.env.WORKA_DESKTOP_RUNTIME!, input?.token, app.native),
    'startup.verify': input => verifyDesktopCandidate(app, startup, verifyNativeClient, input?.roundId),
    'startup.released': async input => {
      if (!startup) throw new Error('当前没有 App 更新启动事务');
      return startup.waitReleased(input?.roundId);
    },
    'startup.recovered': input => recordRecoveredDesktopApp(app, startup, input?.roundId),
    activity: async () => ({ workaVersion: app.updates.loadedVersion(), active: app.native.hasRunningAgents() || (await app.core.queryExecutionMeta({ activeOnly: true, limit: 1 })).rows.length > 0 || await app.updates.hasPendingWork() }),
    status: async () => ({ workspace: app.workspaceRoot, modelSelected: preferences.modelSelected === true, defaultModel: app.native.defaultModel(), deepseek: (await app.native.describeCredential('DEEPSEEK_API_KEY')).configured, catalog: await app.native.modelCatalog(), active: (await app.core.queryExecutionMeta({ activeOnly: true, limit: 1 })).rows.length > 0 }),
    'deepseek.save': async input => {
      if (typeof input?.key !== 'string' || !/^[\x21-\x7e]+$/.test(input.key.trim())) throw new Error('请输入有效的 API Key');
      try { await app.native.setCredential('DEEPSEEK_API_KEY', input.key.trim()); }
      catch { throw new Error('API Key 保存失败，请检查凭据存储权限。'); }
      return { saved: true };
    },
    'deepseek.verify': async () => {
      const credential = await app.native.resolveCredential('DEEPSEEK_API_KEY');
      if (!credential) throw new Error('请先保存 API Key');
      // Explicit user action only; models endpoint does not generate a paid response.
      try {
        const response = await fetch('https://api.deepseek.com/models', { headers: { Authorization: `Bearer ${credential.value}` }, signal: AbortSignal.timeout(15_000) });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return { verified: true };
      } catch { throw new Error('连接验证失败，请检查 API Key 和网络。'); }
    },
    'model.select': async input => {
      const selection = { provider: input?.provider, model: input?.model, reasoningEffort: input?.reasoningEffort };
      try { await app.native.validateModelSelection(selection); }
      catch { throw new Error('请选择当前可用的模型或思考强度'); }
      if (input.provider === 'deepseek-official' && !(await app.native.describeCredential('DEEPSEEK_API_KEY')).configured) throw new Error('请先配置 API Key');
      await app.native.saveDefaultModel(selection);
      preferences.modelSelected = true; await save(); return { saved: true };
    },
  };
  // Serialize writes so a status read cannot observe half a preference mutation.
  let tail = Promise.resolve();
  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    // The resource scope stops admission, drains already running tools, and
    // only then cancels commands. Closing commands here would skip that grace.
    void closeWorkbench().then(() => app.native.shutdownHost()).then(() => process.exit(0), () => process.exit(1));
  };
  const listener = (message: any) => {
    if (message?.channel !== 'worka-desktop' || message.type !== 'request' || typeof message.id !== 'string') return;
    if (message.method === 'shutdown') { setStopReason(message.input?.reason); shutdown(); return; }
    tail = tail.then(async () => {
      try {
        if (!Object.hasOwn(handlers, message.method)) throw new Error('不支持的桌面操作');
        const value = await handlers[message.method]!(message.input);
        process.send?.({ channel: 'worka-desktop', type: 'response', id: message.id, value });
      } catch (error) { process.send?.({ channel: 'worka-desktop', type: 'response', id: message.id, error: error instanceof Error ? error.message : '操作失败' }); }
    });
  };
  process.on('message', listener);
  const disconnect = () => { shutdown(); setTimeout(() => process.exit(1), 15_000).unref(); };
  process.once('disconnect', disconnect);
  const ready = app.native.appReady();
  if (!ready) throw new Error('Desktop requires DSH application readiness');
  const unsubscribe = ready.onReady(() => process.send?.({ channel: 'worka-desktop', type: 'ready', port: app.native.webServerPort() }));
  return () => { unsubscribe(); process.off('message', listener); process.off('disconnect', disconnect); };
}
