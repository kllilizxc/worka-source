import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { DEFAULT_SCHEMA, Type, load } from 'js-yaml';

const execute = promisify(execFile);
const schema = DEFAULT_SCHEMA.extend([new Type('tag:yaml.org,2002:js', { kind: 'scalar', construct: value => value })]);

/** Extract package identities, including those in disabled/nested profile entries. */
export function runtimePluginIdentities(config) {
  const found = new Set();
  const visit = value => {
    if (!value || typeof value !== 'object') return;
    if (typeof value.id === 'string' && typeof value.name === 'string' && !value.name.startsWith('cordis:')) {
      if (!/^(?:@[^/\s]+\/)?[a-z\d][a-z\d._-]*(?:\/[^\s]+)*$/i.test(value.name)) throw new Error(`Invalid plugin identity: ${value.name}`);
      found.add(value.name);
    }
    for (const child of Object.values(value)) visit(child);
  };
  visit(load(config, { schema }));
  if (!found.has('@realiz3r/worka')) throw new Error('Runtime config did not include the Worka plugin');
  return [...found].sort();
}

/** Exercise real Electron worker imports from a workspace without node_modules. */
export async function verifyConnectionWorker({ electron, runtime, home, env, run = execute }) {
  for (const sdk of ['@dsh-workbench/runtime/connection', '@realiz3r/worka-runtime/connection', '@realiz3r/worka/connection']) {
    const connectionScript = resolve(home, 'connection.ts');
    await writeFile(connectionScript, `import {connectionRole, defineConnection, done} from '${sdk}';
      const source = connectionRole({events:['changed']});
      export default defineConnection({roles:{source},on:{'source.changed':()=>done('connection-startup-ok')}});`);
    const driver = `const {spawn}=require('node:child_process'), readline=require('node:readline');
      const child=spawn(process.execPath,[process.argv[1],process.argv[2]],{stdio:['pipe','pipe','pipe']});
      let stderr='', completed=false; child.stderr.on('data',chunk=>stderr+=chunk);
      child.on('error',error=>{console.error(error);process.exitCode=1});
      const lines=readline.createInterface({input:child.stdout});
      lines.on('line',line=>{const message=JSON.parse(line);
        if(message.type==='request'&&message.method==='describe')child.stdin.write(JSON.stringify({type:'response',id:message.id,result:[{noteId:'source',name:'Source',capabilities:{queries:[],actions:[],events:['changed']}}]})+'\\n');
        else if(message.type==='response'&&message.id==='test'){completed=true;if(message.error||message.result?.summary!=='connection-startup-ok'){console.error(JSON.stringify(message));process.exitCode=1;}child.kill();}
      });
      child.on('close',()=>{if(!completed){console.error(stderr);process.exitCode=1;}});
      child.stdin.write(JSON.stringify({type:'request',id:'test',method:'run',params:{event:{id:'event',noteId:'source',name:'changed',payload:{}}}})+'\\n');`;
    await run(electron, ['-e', driver, resolve(runtime, 'node_modules/@realiz3r/worka/dist/connection-worker.js'), connectionScript], { cwd: home, env, timeout: 30_000 });
  }
}

/** Run the packaged launcher, resolve every declared profile plugin and worker,
 * and boot the actual App in an isolated profile before accepting artifacts. */
export async function verifyRuntimeStartup({ appPath, projectDir, platform = process.platform, electron = process.execPath, run = execute }) {
  const windows = platform === 'win32';
  const runtime = resolve(appPath, windows ? 'resources/runtime' : 'Contents/Resources/runtime');
  const manifest = JSON.parse(await readFile(resolve(runtime, 'package.json'), 'utf8'));
  const patches = [];
  for (const name of Object.keys(manifest.dependencies ?? {})) {
    const root = resolve(runtime, 'node_modules', name);
    const pkg = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'));
    const patch = pkg.dsh?.bundle?.patch;
    if (typeof patch !== 'string') continue;
    const target = resolve(root, patch), rel = relative(root, target);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new Error(`Invalid plugin patch for ${name}`);
    await stat(target);
    patches.push(target);
  }
  const home = await mkdtemp(resolve(tmpdir(), 'worka-package-startup-'));
  try {
    const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1', DSH_HOME: home };
    delete env.NODE_OPTIONS; delete env.NODE_PATH;
    const cli = resolve(runtime, 'node_modules/@deepseek-ai/dsh/lib/bin.js');
    const preload = resolve(runtime, 'bin/node-preload.cjs');
    const { stdout } = await run(electron, ['--require', preload, cli, '--profile', 'web', ...patches.flatMap(path => ['--patch', path]), '--dump-config'], { cwd: runtime, env, timeout: 90_000, maxBuffer: 8 * 1024 * 1024 });
    const names = runtimePluginIdentities(stdout);
    const probe = `import {statSync} from 'node:fs'; import {fileURLToPath} from 'node:url';
      for(const name of JSON.parse(process.argv[1])) { const url=import.meta.resolve(name); if(!url.startsWith('file:')) throw Error('Non-file plugin: '+name); if(!statSync(fileURLToPath(url)).isFile()) throw Error('Invalid plugin: '+name); await import(name); }`;
    await run(electron, ['--input-type=module', '-e', probe, JSON.stringify(names)], { cwd: runtime, env, timeout: 90_000, maxBuffer: 1024 * 1024 });
    const workers = ['record-worker.js', 'record-worker-runtime.js', 'execution-worker.js', 'execution-worker-runtime.js', 'worker.js', 'connection-worker.js'];
    for (const worker of workers) await run(electron, ['--check', resolve(runtime, 'node_modules/@realiz3r/worka/dist', worker)], { cwd: runtime, env, timeout: 30_000 });
    await verifyConnectionWorker({ electron, runtime, home, env, run });
    // The smoke test creates an isolated desktop, exercises SQLite workers and
    // note compilation, and checks rendered output before it closes the App.
    const smoke = resolve(projectDir, 'scripts/smoke-local-startup.mjs');
    await run(electron, [smoke, `--app=${appPath}`, '--app-upgrade'], { cwd: projectDir,
      env: { ...env, WORKA_TEST_NOTE_OFFLINE: windows ? undefined : '1' }, timeout: 240_000, maxBuffer: 4 * 1024 * 1024 });
    console.log(`RUNTIME_STARTUP_GATE_OK { plugins: ${names.length}, workers: ${workers.length} }`);
  } finally { await rm(home, { recursive: true, force: true }); }
}
