import {mkdir, copyFile, writeFile, readFile} from 'node:fs/promises';
import {resolve, join} from 'node:path';
import {createHash} from 'node:crypto';

const output = process.argv[2];
if (!output) throw Error('Usage: bun scripts/build-preview-runtime.ts <output-directory>');
const root = resolve(import.meta.dir, '..'), target = resolve(output);
await mkdir(target, {recursive: true});
const build = await Bun.build({entrypoints: [join(root, 'src/preview/standalone.ts')], target: 'node', format: 'esm', minify: true,
  plugins: [{name: 'portable-preview-progress', setup(build) {
    build.onResolve({filter: /^@dsh-workbench\/runtime\/internal$/}, () => ({path: join(root, 'sdk/runtime/src/preview-progress.ts')}));
  }}]});
if (!build.success) throw new AggregateError(build.logs, 'Preview runtime build failed');
await writeFile(join(target, 'preview-runtime.mjs'), await build.outputs[0]!.text());
for (const name of ['preview-runner.mjs', 'preview-project.mjs']) await copyFile(join(root, 'sdk/runtime/src', name), join(target, name));
await copyFile(join(root, 'LICENSE'), join(target, 'LICENSE'));
const files = ['src/preview.ts', 'src/preview/standalone.ts', 'src/preview/engine.ts', 'src/preview/compose.ts', 'src/preview/ports.ts', 'src/preview/workspaces.ts', 'src/preview/failure.ts', 'sdk/runtime/src/preview-runner.mjs', 'sdk/runtime/src/preview-project.mjs', 'sdk/runtime/src/preview-progress.ts'];
const sources = Object.fromEntries(await Promise.all(files.map(async path => [path, createHash('sha256').update(await readFile(join(root, path))).digest('hex')])));
await writeFile(join(target, 'provenance.json'), JSON.stringify({schemaVersion: 1, entry: 'src/preview/standalone.ts', sources}, null, 2) + '\n');
console.log(JSON.stringify({output: target, files: 5, hostDependency: false}));
