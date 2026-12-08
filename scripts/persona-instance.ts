/** Disposable, isolated DSH Web instance for persona acceptance. */
import { spawnSync } from 'node:child_process';
import { closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parse } from 'yaml';
import { withPersonaStartLock } from './persona-start-lock';
import { webDshEntry } from './link-dsh-deps';
import { preparePersonaDesktop } from './persona-desktop';
import { personaReady, waitForPersonaPortRelease, waitForPersonaHost } from './persona-readiness';
import { defaultPersonaModel, parsePersonaModel } from './persona-model';
import { resolvePersonaBun, spawnPersonaHost } from './persona-bun';
import { personaRelayEnvironment } from './persona-relay';
import { preparePersonaHostEnvironment } from './persona-git-environment';
import { assertPersonaInstanceLocation } from './persona-instance-path';
import { clockPath } from './verification/personas/clock';

const root = resolve(import.meta.dir, '..');
interface Instance { version: 1; instance: string; pid: number; started: string; port: number; model: string; checkout?: string }

function readMeta(dir: string): Instance | undefined {
  const path = join(dir, 'instance.json');
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : undefined;
}
function running(meta: Instance): boolean {
  if (!Number.isInteger(meta.pid) || meta.pid <= 1) return false;
  const ps = spawnSync('ps', ['-p', String(meta.pid), '-o', 'lstart=', '-o', 'command='], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } });
  return ps.status === 0 && !!meta.started && ps.stdout.startsWith(meta.started) && ps.stdout.includes('scripts/start.ts') && ps.stdout.includes(join(meta.instance, 'development.patch.json'));
}
function ownedDirectory(path: string) {
  if (existsSync(path) && lstatSync(path).isSymbolicLink()) throw new Error(`Instance directory must not be a symlink: ${path}`);
  mkdirSync(path, { recursive: true, mode: 0o700 });
}
function prepareHome(dir: string) {
  const home = join(dir, 'dsh-home');
  const live = resolve(process.env.DSH_HOME ?? join(homedir(), '.dsh'));
  if (resolve(home) === live) throw new Error('Instance DSH home must differ from the Web profile home');
  const source = join(live, 'profiles/web');
  if (!existsSync(source)) throw new Error(`Web profile not found: ${source}`);
  const manifest = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'));
  const bundles: unknown = manifest.dsh?.profile?.bundles;
  if (!Array.isArray(bundles) || bundles.some(name => !['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'].includes(name)))
    throw new Error('Web profile has extra bundles; use a local-only Web profile for persona instances');
  for (const file of ['cordis.yml', 'cordis.patch.yml']) {
    if (!existsSync(join(source, file))) continue;
    const entries = parse(readFileSync(join(source, file), 'utf8'));
    // Even an id-targeted override may redirect session storage outside this
    // instance. Do not inherit unreviewed profile configuration paths.
    if (!Array.isArray(entries) || entries.length !== 0)
      throw new Error(`Web profile ${file} is not empty; use a separate local-only Web profile without overrides for persona instances`);
  }
  const profile = join(home, 'profiles/web');
  ownedDirectory(home); ownedDirectory(join(home, 'profiles')); ownedDirectory(profile);
  // Profile configuration is copied. Writable sessions, stores and attachments
  // always originate in the isolated home.
  for (const item of readdirSync(source, { withFileTypes: true })) {
    const from = join(source, item.name), to = join(profile, item.name);
    if (item.isFile() && item.name !== 'package.json') {
      if (existsSync(to) && lstatSync(to).isSymbolicLink()) throw new Error(`Profile file must not be a symlink: ${to}`);
      copyFileSync(from, to);
    }
  }
  for (const name of ['sessions', 'storages', 'attachments']) ownedDirectory(join(home, name));
  return home;
}
function patchFor(dir: string, model: string, desktopPatch: string, port: number) {
  const { provider, name, effort } = parsePersonaModel(model);
  const patch = [
    ...JSON.parse(readFileSync(desktopPatch, 'utf8')),
    { id: 'webserver', config: { host: '127.0.0.1', port } },
    { id: 'agent-default-model', config: { provider, model: name, ...(effort ? { reasoningEffort: effort } : {}) } },
    { insert: [{id:'persona-inbound',name:join(root,'scripts/verification/personas/inbound-fixture.mjs')}] },
  ];
  const path = join(dir, 'development.patch.json');
  writeFileSync(path, JSON.stringify(patch, null, 2) + '\n', { mode: 0o600 });
  return path;
}
async function stop(dir: string) {
  const meta = readMeta(dir);
  if (meta && meta.instance !== dir) throw new Error('Instance metadata belongs to another directory');
  if (!meta || !running(meta)) return;
  process.kill(-meta.pid, 'SIGTERM');
  for (let n = 0; n < 240 && running(meta); n++) await Bun.sleep(250);
  if (running(meta)) throw new Error(`Instance ${dir} did not stop (PID ${meta.pid})`);
  await waitForPersonaPortRelease(meta.port, port => Boolean(spawnSync('lsof', ['-ti', `tcp:${port}`, '-sTCP:LISTEN'], { encoding: 'utf8' }).stdout.trim()), ms => Bun.sleep(ms));
}
async function main() {
  const [command, ...args] = process.argv.slice(2);
  let dir = '', port: number | undefined, model: string | undefined, checkout: string | undefined, build = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--instance') dir = resolve(args[++i] ?? '');
    else if (arg === '--port') port = Number(args[++i]);
    else if (arg === '--model') model = args[++i];
    else if (arg === '--checkout') { const value = args[++i]; if (!value) throw new Error('--checkout needs a directory'); checkout = resolve(value); }
    else if (arg === '--build') build = true;
    else throw new Error(`Unknown option ${arg}`);
  }
  if (!dir || !['start', 'stop'].includes(command ?? '')) throw new Error('Usage: persona-instance.ts start|stop --instance DIR [--port N] [--model provider/model/effort] [--build]');
  if (command === 'stop') { await stop(dir); return; }
  assertPersonaInstanceLocation(dir);
  const existing = readMeta(dir);
  checkout ??= process.env.WORKA_PERSONA_CHECKOUT ? resolve(process.env.WORKA_PERSONA_CHECKOUT) : existing?.checkout ?? root;
  if (!existsSync(join(checkout, 'package.json')) || !existsSync(join(checkout, 'node_modules/@deepseek-ai'))) throw new Error(`Invalid checkout or missing dependencies: ${checkout}`);
  ownedDirectory(dir);
  await withPersonaStartLock(join(dir, '.startup-lock'), async () => {
    const previous = readMeta(dir);
    if (previous && running(previous)) throw new Error(`Instance already running at PID ${previous.pid}`);
    const activePort = port ?? previous?.port ?? 4281, activeModel = model ?? previous?.model ?? defaultPersonaModel;
    parsePersonaModel(activeModel);
    if (!Number.isInteger(activePort) || activePort < 1 || activePort > 65535) throw new Error('Invalid port');
    if (previous && previous.instance !== dir) throw new Error('Instance metadata belongs to another directory');
    const bun = resolvePersonaBun();
    ownedDirectory(join(dir, 'runtime'));
    const dsh = realpathSync(process.env.WORKBENCH_DSH ? resolve(process.env.WORKBENCH_DSH) : webDshEntry(checkout));
    const home = prepareHome(dir);
    const loginHome = mkdtempSync(join(dir, 'home-'));
    const hostEnvironment = preparePersonaHostEnvironment(dir, loginHome, bun, process.env);
    writeFileSync(join(loginHome, '.gitconfig'), '[user]\n\tname = Worka Persona\n\temail = persona@example.invalid\n', { mode: 0o600 });
    const claudeHome = join(dir, 'claude-home'); ownedDirectory(claudeHome);
    ownedDirectory(join(dir, 'relay'));
    const desktop = await preparePersonaDesktop(checkout, dir, dsh, bun);
    const patch = patchFor(dir, activeModel, desktop.patch, activePort);
    await withPersonaStartLock(join(checkout, 'node_modules', '.worka-persona-start.lock'), () => launch(patch, desktop.runtime, dsh, bun, home, hostEnvironment, claudeHome, checkout, activePort, activeModel));
  });
  async function launch(patch: string, runtime: string, dsh: string, bun: string, home: string, hostEnvironment: NodeJS.ProcessEnv, claudeHome: string, checkout: string, port: number, model: string) {
    const holders = spawnSync('lsof', ['-ti', `tcp:${port}`, '-sTCP:LISTEN'], { encoding: 'utf8' });
    if (holders.stdout.trim()) throw new Error(`Port ${port} is already in use`);
    const launchedAt = Date.now();
    const clockFile = clockPath(dir), fakeClock = existsSync(clockFile) ? join(root, 'scripts/verification/personas/fake-clock-preload.cjs') : undefined;
    const log = openSync(join(dir, 'host.log'), 'a', 0o600);
    const child = spawnPersonaHost(bun, join(root, 'scripts/start.ts'), ['--dsh', dsh, '--patch', patch, '--port', String(port), '--no-open', '--cwd', join(dir, 'workspace'), ...(build ? ['--build'] : [])], {
      cwd: root, detached: true, stdio: ['ignore', log, log], env: { ...personaRelayEnvironment(dir, hostEnvironment), DSH_HOME: home, WORKA_DEVELOPMENT_STATE_ROOT: join(dir, 'runtime'), WORKA_DEVELOPMENT_CHECKOUT: checkout,
        CLAUDE_CONFIG_DIR: claudeHome, WORKA_DESKTOP: '1', WORKA_DESKTOP_RUNTIME: runtime, WORKA_DIAGNOSTICS_ONLY: process.env.WORKA_DIAGNOSTICS_ONLY,
        DSH_NODE: process.env.DSH_NODE,
        ...(fakeClock ? { WORKA_PERSONA_CLOCK_FILE: clockFile, WORKA_PERSONA_CLOCK_INSTANCE: dir, WORKA_PERSONA_NODE_PRELOAD: fakeClock } : {}) },
    });
    closeSync(log);
    if (!child.pid) throw new Error('Could not start host');
    const started = spawnSync('ps', ['-p', String(child.pid), '-o', 'lstart='], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } }).stdout.trim();
    if (!started) throw new Error('Could not verify host process identity');
    const meta: Instance = { version: 1, instance: dir, pid: child.pid, started, port, model, checkout };
    writeFileSync(join(dir, 'instance.json'), JSON.stringify(meta, null, 2) + '\n', { mode: 0o600 });
    child.unref();
    const cancelled = new AbortController();
    const cancel = () => cancelled.abort();
    process.once('SIGINT', cancel); process.once('SIGTERM', cancel);
    try {
      await waitForPersonaHost(() => running(meta), async () => {
        try {
          const connection = join(dir, 'data/connection.json');
          const info = JSON.parse(readFileSync(connection, 'utf8'));
          return statSync(connection).mtimeMs >= launchedAt && await personaReady(info, meta.port, checkout);
        } catch { return false; }
      }, ms => Bun.sleep(ms), cancelled.signal);
      console.log(`Instance ${dir} listening on ${port} (PID ${meta.pid})`);
    } catch (error) {
      await stop(dir);
      throw new Error(`${error instanceof Error ? error.message : String(error)}; see ${join(dir, 'host.log')}`);
    } finally {
      process.removeListener('SIGINT', cancel); process.removeListener('SIGTERM', cancel);
    }
  }
}
main().catch(error => { console.error(`persona-instance: ${error instanceof Error ? error.message : error}`); process.exitCode = 1; });
