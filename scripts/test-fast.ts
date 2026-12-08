import { spawn } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// First run needs a real sandbox for official notes and runs in macos-process-confinement.
// The benchmark is manual; confinement and real Compose also have dedicated CI coverage.
export const excluded = new Set([
  'tests/integration/first-run.test.ts',
  'tests/benchmarks/file-candidate-memory.test.ts',
  'tests/runtime/process-confinement.test.ts',
  'tests/runtime/process-confinement.real.test.ts',
  'tests/runtime/wechat-bootstrap-harness.real.test.ts',
]);
const roots = ['tests', 'apps/desktop/tests', 'apps/desktop/connection-client', 'apps/ios', 'vendor/dsh-session-persistence-jsonl/tests'];
const testFile = /\.test\.(?:ts|tsx|js|mjs|cjs|py)$/;

export function parseShard(value: string): { index: number; count: number } {
  const match = /^(\d+)\/([1-9]\d*)$/.exec(value);
  const index = Number(match?.[1]), count = Number(match?.[2]);
  if (!match || !Number.isSafeInteger(index) || !Number.isSafeInteger(count) || index >= count) throw new Error('Use --shard index/count with 0 <= index < count');
  return { index, count };
}

export async function selectTests(root: string, index: number, count: number) {
  const files: string[] = [];
  async function visit(directory: string): Promise<void> {
    let entries;
    try { entries = await readdir(directory, { withFileTypes: true }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
    for (const entry of entries) {
      const absolute = join(directory, entry.name);
      if (entry.isDirectory()) await visit(absolute);
      else if (testFile.test(entry.name)) {
        let file = entry.isFile();
        if (entry.isSymbolicLink()) {
          try { file = (await stat(absolute)).isFile(); }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
        }
        if (file) {
          const name = relative(root, absolute).split('\\').join('/');
          if (!excluded.has(name)) files.push(name);
        }
      }
    }
  }
  for (const name of roots) await visit(join(root, name));
  files.sort();
  return { files, selected: files.filter((_, position) => position % count === index) };
}

export function testRunner(name: string, source: string): 'python' | 'node' | 'bun' {
  if (name.endsWith('.py')) return 'python';
  return /from\s*['"]node:test['"]/.test(source) && !/from\s*['"]bun:test['"]/.test(source) ? 'node' : 'bun';
}

// Node source tests use extensionless imports, directory indexes and CSS text.
const loader = `import { registerHooks } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
registerHooks({
  resolve(specifier, context, nextResolve) {
    try { return nextResolve(specifier, context); }
    catch (error) {
      if (!['ERR_MODULE_NOT_FOUND', 'ERR_UNSUPPORTED_DIR_IMPORT'].includes(error.code) || !(specifier.startsWith('.') || specifier.startsWith('/'))) throw error;
      for (const suffix of ['.ts', '.js', '/index.ts', '/index.js']) {
        try { return nextResolve(specifier + suffix, context); }
        catch (nextError) { if (nextError.code !== 'ERR_MODULE_NOT_FOUND') throw nextError; }
      }
      throw error;
    }
  },
  load(url, context, nextLoad) {
    if (url.endsWith('.css')) return { format: 'module', shortCircuit: true, source: 'export default ' + JSON.stringify(readFileSync(fileURLToPath(url), 'utf8')) };
    if (url.endsWith('.json') && context.importAttributes && !context.importAttributes.type) return nextLoad(url, { ...context, importAttributes: { ...context.importAttributes, type: 'json' } });
    return nextLoad(url, context);
  },
});\n`;

async function runFile(root: string, name: string, loaderPath: string): Promise<string | undefined> {
  const path = resolve(root, name), source = name.endsWith('.py') ? '' : await readFile(path, 'utf8');
  const runner = testRunner(name, source);
  const command = runner === 'python' ? ['python3', path] : runner === 'node' ? ['node', '--test', path] : [process.execPath, 'test', path];
  const env = { ...process.env };
  if (runner === 'node') env.NODE_OPTIONS = `${env.NODE_OPTIONS ?? ''} --experimental-transform-types --disable-warning=ExperimentalWarning --import=${pathToFileURL(loaderPath).href}`.trim();
  console.log(`::group::${name}`);
  try {
    const result = await new Promise<{ code: number | null; timedOut: boolean }>((done, fail) => {
      const child = spawn(command[0]!, command.slice(1), { cwd: root, env, stdio: 'inherit', detached: process.platform !== 'win32' });
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        try { if (process.platform === 'win32') child.kill('SIGKILL'); else if (child.pid) process.kill(-child.pid, 'SIGKILL'); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') fail(error); }
      }, 120_000);
      child.once('error', error => { clearTimeout(timer); fail(error); });
      child.once('close', code => { clearTimeout(timer); done({ code, timedOut }); });
    });
    return result.timedOut ? `${name}: exceeded 120 seconds` : result.code === 0 ? undefined : `${name}: exit ${result.code}`;
  } catch (error) { return `${name}: ${error instanceof Error ? error.message : String(error)}`; }
  finally { console.log('::endgroup::'); }
}

export async function main(args: string[]): Promise<number> {
  const listOnly = args.includes('--list');
  const option = args.indexOf('--shard');
  if (option < 0 || !args[option + 1] || args.some((arg, index) => arg !== '--list' && index !== option && index !== option + 1)) throw new Error('Use --shard index/count [--list]');
  const { index, count } = parseShard(args[option + 1]!);
  const root = process.cwd(), { files, selected } = await selectTests(root, index, count);
  if (!selected.length) throw new Error('No tests selected');
  console.log(`Shard ${index}/${count}: ${selected.length} of ${files.length} files; excluded: ${[...excluded].sort().join(', ')}`);
  if (listOnly) { for (const name of selected) console.log(name); return 0; }
  const directory = await mkdtemp(join(tmpdir(), 'worka-fast-tests-'));
  try {
    const loaderPath = join(directory, 'resolve.mjs'); await writeFile(loaderPath, loader);
    const failures: string[] = [], started = performance.now();
    for (const name of selected) { const error = await runFile(root, name, loaderPath); if (error) failures.push(error); }
    console.log(`Finished ${selected.length} files in ${((performance.now() - started) / 1000).toFixed(1)}s`);
    if (failures.length) { console.error(`Failed files:\n${failures.join('\n')}`); return 1; }
    return 0;
  } finally { await rm(directory, { recursive: true, force: true }); }
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; }, error => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });
}
