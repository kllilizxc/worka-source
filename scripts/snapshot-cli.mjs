import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { delimiter, dirname, resolve } from 'node:path';
import { defaultStore, listSnapshots, restoreSnapshot, saveSnapshot, snapshotPath, validateSnapshot } from './snapshot-lib.mjs';
import { resolvePersonaBun } from './persona-bun.ts';
import { assertPersonaInstanceLocation } from './persona-instance-path.ts';
import { saveAppSnapshot, restoreAppSnapshot, validateAppSnapshot } from './app-snapshot-lib.mjs';
import { assertInstanceClosed, removeClosedTestPath } from './verification/personas/update-cleanup.mjs';
const root = resolve(import.meta.dirname, '..');
const argv=process.argv.slice(2);
const appMode=argv.includes('--app');
if (argv.filter(value=>value==='--app').length>1) throw new Error('Duplicate --app flag');
const [command, ...rest] = argv.filter(value=>value!=='--app');
const positional = [], options = {};
for (let i = 0; i < rest.length; i++) {
  if (rest[i].startsWith('--')) { const flag = rest[i].slice(2); if (!['instance', 'port', 'model', 'persona', 'step', 'note', 'parent', 'session-model', 'session-id'].includes(flag) || !rest[i + 1] || rest[i + 1].startsWith('--')) throw new Error(`Invalid option ${rest[i]}`); options[flag] = rest[++i]; }
  else positional.push(rest[i]);
}
if (!appMode && (options['session-model'] || options['session-id'])) throw new Error('--session-model and --session-id require --app');
const store = process.env.WORKA_SNAPSHOT_DIR ? resolve(process.env.WORKA_SNAPSHOT_DIR) : defaultStore;
function launcher(args) { const p = spawnSync(process.env.WORKA_PERSONA_BUN ?? 'bun', [resolve(root, appMode ? 'scripts/persona-app.ts' : 'scripts/persona-instance.ts'), ...args], { stdio: 'inherit' }); if (p.status !== 0) throw new Error('Instance launcher failed'); }
function usage() { throw new Error('Usage: snapshot save <name> --instance <dir> [--persona <name> --step <id> --note <text> --parent <name>] | load <name> --instance <dir> [--port N] | fork <name> <newInstance> [--port N] | list | rm <name>'); }
try {
  if (command === 'list' && positional.length === 0) for (const row of listSnapshots(store)) console.log(`${row.name}\t${row.createdAt}\t${row.persona ?? '-'}\t${row.step ?? '-'}`);
  else if (command === 'save' && positional.length === 1 && options.instance) {
    const manifest = await (appMode ? saveAppSnapshot : saveSnapshot)({ store, name: positional[0], ...options, sessionModel:options['session-model'], sessionId:options['session-id'] }); console.log(`Saved ${positional[0]} (${manifest.createdAt})`);
  } else if ((command === 'load' && positional.length === 1 && options.instance) || (command === 'fork' && positional.length === 2)) {
    // Validate before stopping or replacing any existing instance.
    const bun = resolvePersonaBun();
    process.env.WORKA_PERSONA_BUN = bun;
    process.env.PATH = [dirname(bun), process.env.PATH].filter(Boolean).join(delimiter);
    if (process.env.WORKA_PERSONA_CHECKOUT && resolve(process.env.WORKA_PERSONA_CHECKOUT) !== root) throw new Error('Cross-checkout snapshot restore is not supported');
    const name = positional[0], instance = assertPersonaInstanceLocation(resolve(command === 'fork' ? positional[1] : options.instance));
    const snapshot = snapshotPath(store, name);
    const manifest = await (appMode ? validateAppSnapshot : validateSnapshot)({ store, name });
    const previous = `${instance}.before-restore-${process.pid}`;
    let oldInfo;
    if (existsSync(instance)) {
      if (command === 'fork') throw new Error('Fork target already exists');
      oldInfo = JSON.parse(readFileSync(resolve(instance, 'instance.json'), 'utf8'));
      if (oldInfo.version !== 1 || resolve(oldInfo.instance) !== instance) throw new Error('Refusing to replace a directory without valid instance metadata');
      if (typeof oldInfo.checkout !== 'string' || !oldInfo.checkout) throw new Error('Refusing to replace an instance without a checkout owner');
      if (resolve(oldInfo.checkout) !== root) throw new Error('Cross-checkout snapshot restore is not supported');
      if (existsSync(previous)) throw new Error(`Restore staging directory exists: ${previous}`);
      launcher(['stop', '--instance', instance]);
      assertInstanceClosed(instance);
      renameSync(instance, previous);
    }
    try {
      await (appMode ? restoreAppSnapshot : restoreSnapshot)({ store, name, instance });
      const port = options.port ?? oldInfo?.port ?? 4281;
      launcher(appMode ? ['start','--instance',instance,'--app',manifest.appPath,...(oldInfo?.cdpPort ? ['--cdp-port',String(oldInfo.cdpPort)] : [])] : ['start', '--instance', instance, '--port', String(port), '--model', options.model ?? manifest.model]);
    } catch (error) {
      if (appMode && existsSync(resolve(instance,'.persona-app-starting')) && !existsSync(resolve(instance,'instance.json')))
        throw new Error(`Desktop startup may still be active; preserved ${instance}${oldInfo ? ` and ${previous}` : ''} for recovery: ${error.message}`);
      if (existsSync(resolve(instance, 'instance.json'))) launcher(['stop', '--instance', instance]);
      rmSync(instance, { recursive: true, force: true });
      if (oldInfo) renameSync(previous, instance);
      throw error;
    }
    if (oldInfo) {
      const cleanupLog=process.env.WORKA_UPDATE_E2E_CLEANUP_LOG;
      if(cleanupLog)removeClosedTestPath(previous,cleanupLog);
      else rmSync(previous, { recursive: true });
    }
    const port = options.port ?? oldInfo?.port ?? 4281;
    console.log(appMode ? `Restored ${name} to Desktop instance ${instance}` : `Restored ${name} to ${instance} on port ${port}`);
  } else if (command === 'rm' && positional.length === 1) {
    const path = snapshotPath(store, positional[0]);
    if (!existsSync(resolve(path, 'manifest.json'))) throw new Error(`Snapshot ${positional[0]} does not exist`);
    if (listSnapshots(store).some(row => row.name.startsWith(positional[0] + '/'))) throw new Error('Snapshot has descendants; remove them first');
    rmSync(path, { recursive: true }); console.log(`Removed ${positional[0]}`);
  } else usage();
} catch (error) { console.error(error.message); process.exitCode = 1; }
