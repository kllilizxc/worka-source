/** Bundle the desktop DSH launcher and independent Worka worker entry points. */
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

if (Bun.version !== '1.4.4') throw new Error('Runtime entry bundling requires the locked Bun 1.4.4');
const runtime = resolve(process.argv[2] ?? '');
const host = resolve(runtime, 'node_modules/@deepseek-ai/dsh/lib/bin.js');
const worka = resolve(runtime, 'node_modules/@realiz3r/worka/dist');
const dsh = JSON.parse(await readFile(resolve(runtime, 'node_modules/@deepseek-ai/dsh/package.json'), 'utf8'));
if (dsh.name !== '@deepseek-ai/dsh' || dsh.version !== '0.2.1-rc.5') throw new Error('Unsupported DSH launcher; update the runtime bundle contract');
const workers = ['record-worker.js', 'record-worker-runtime.js', 'execution-worker.js', 'execution-worker-runtime.js', 'worker.js', 'connection-worker.js'];
const scratch = await mkdtemp(resolve(runtime, '.worka-entries-'));
try {
 const outputs: { target: string; file: string }[] = [];
 for (const [index, target] of [host, ...workers.map(name => resolve(worka, name))].entries()) {
  const hostEntry = index === 0;
  const result = await Bun.build({ entrypoints: [target], target: 'node', format: 'esm', minify: true, sourcemap: 'none',
   outdir: resolve(scratch, String(index)), naming: 'bundle.js', plugins: [{ name: 'preserve-package-identities', setup(build) {
    build.onResolve({ filter: /^[^./][^:]*$/ }, args => {
     const name = hostEntry ? 'commander' : 'zod';
     return args.path === name || args.path.startsWith(name + '/') ? undefined : { path: args.path, external: true };
    });
   } }] });
  if (!result.success || result.outputs.length !== 1) throw new AggregateError(result.logs, `Bundling ${target} failed`);
  const file = result.outputs[0]!.path, source = (await readFile(file, 'utf8')).replace(/^#![^\n]*/, '');
  const imports = new Bun.Transpiler({ loader: 'js' }).scanImports(source);
  if (imports.some(item => hostEntry ? item.path === 'commander' || item.path.startsWith('commander/') : !item.path.startsWith('node:')))
   throw new Error(`Unexpected external dependency in ${target}`);
  outputs.push({ target, file });
 }
 // Stage every bundle before replacing any input, then atomically replace each file.
 for (const { target, file } of outputs) {
  const temporary = resolve(dirname(target), '.worka-bundle-' + crypto.randomUUID());
  await writeFile(temporary, await readFile(file), { mode: target === host ? 0o755 : 0o644 });
  await rename(temporary, target);
 }
 console.log(JSON.stringify({ host: '@deepseek-ai/dsh/lib/bin.js', workers }));
} finally { await rm(scratch, { recursive: true, force: true }); }
