/** Disposable Worka host for the simulator. Never loads a personal DSH profile. */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, writeFile, open } from 'node:fs/promises';
import { createServer } from 'node:net';
import { resolve, join } from 'node:path';

const root = resolve(import.meta.dir, '../../..');
if (!existsSync(join(root, 'dist/plugin.js'))) throw new Error('Run bun run build first');
const directory = join(root, '.verification');
await mkdir(directory, { recursive: true });
const base = await mkdtemp(join(directory, 'ios-host-'));
const home = join(base, 'dsh-home'), workspace = join(base, 'workspace'), data = join(base, 'data');
for (const path of [home, workspace, data]) await mkdir(path, { recursive: true });
const port = await new Promise<number>((done, reject) => {
  const server = createServer(); server.on('error', reject);
  server.listen(0, '127.0.0.1', () => { const port = (server.address() as {port: number}).port; server.close(() => done(port)); });
});
const patch = join(base, 'patch.json');
const mobileEntry = process.argv[2] ? resolve(process.argv[2]) : undefined;
if (mobileEntry && !existsSync(mobileEntry)) throw new Error('Mobile plugin entry does not exist');
await writeFile(patch, JSON.stringify([{ insert: [
  { id: 'workbench-sqlite', name: join(root, 'node_modules/@deepseek-ai/dsh-storage-sqlite/lib/index.js'), config: { path: join(data, 'state.sqlite') } },
  { id: 'workbench', name: join(root, 'dist/plugin.js'), config: { dataRoot: data, workspaceRoot: workspace, bunPath: process.execPath, desktopNotifications: false } },
  { id: 'workbench-extensions', name: join(root, 'dist/bundled.js'), config: { bunPath: process.execPath } },
  ...(mobileEntry ? [{ id: 'worka-mobile', name: mobileEntry }] : []),
] }]));
const log = await open(join(base, 'host.log'), 'a', 0o600);
const child = spawn('node', [join(root, 'node_modules/@deepseek-ai/dsh/lib/bin.js'), '--profile', 'web', '--patch', patch, '--port', String(port), '--no-open'], {
  cwd: workspace, detached: true, stdio: ['ignore', log.fd, log.fd],
  env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, LANG: process.env.LANG,
    DSH_HOME: home, WORKA_UPDATE_DEFAULTS: join(base, 'no-update-defaults.json'), WORKA_REPLAY: '' },
});
const isRunning = () => child.exitCode === null && child.signalCode === null;
let closing = false;
async function stop() {
  if (closing) return; closing = true;
  if (child.pid && isRunning()) {
    try { process.kill(-child.pid, 'SIGTERM'); } catch {}
    const deadline = Date.now() + 10_000;
    while (isRunning() && Date.now() < deadline) await Bun.sleep(100);
    if (isRunning()) try { process.kill(-child.pid, 'SIGKILL'); } catch {}
  }
  await log.close();
}
process.on('SIGINT', () => { void stop(); }); process.on('SIGTERM', () => { void stop(); });
try {
  const deadline = Date.now() + 120_000;
  let ready = false;
  while (Date.now() < deadline && !closing) {
    if (!isRunning()) throw new Error(`Host exited ${child.exitCode}; inspect ${base}/host.log`);
    const file = join(data, 'connection.json');
    if (existsSync(file)) {
      const connection = JSON.parse(await readFile(file, 'utf8'));
      const response = await fetch(connection.url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-workbench-token': connection.token }, body: JSON.stringify({ protocolVersion: connection.protocolVersion, method: 'desktop.list', input: {} }) }).catch(() => undefined);
      if (response?.ok) { ready = true; break; }
    }
    await Bun.sleep(250);
  }
  if (!ready) throw new Error(`Host did not become ready; inspect ${base}/host.log`);
  await writeFile(join(base, 'session.json'), JSON.stringify({ pid: child.pid, base, url: `http://127.0.0.1:${port}/workbench/` }));
  console.log(JSON.stringify({ base, url: `http://127.0.0.1:${port}/workbench/`, pid: child.pid }));
  console.log('Disposable host ready. Ctrl-C stops only this process group; data stays under .verification.');
  while (isRunning() && !closing) await Bun.sleep(1000);
} finally { await stop(); }
