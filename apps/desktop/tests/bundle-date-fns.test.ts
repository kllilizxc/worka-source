import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { bundleNoteDateFns, pruneRuntimePayload } from '../scripts/runtime-payload.mjs';

test('bundled date-fns preserves all package exports, declarations and tree-shaken note behavior', async () => {
 const root = await mkdtemp(join(tmpdir(), 'worka-date-fns-test-'));
 try {
  const source = dirname(createRequire(import.meta.url).resolve('date-fns/package.json'));
  const target = join(root, 'runtime/node_modules/date-fns');
  await mkdir(dirname(target), { recursive: true });
  await cp(source, target, { recursive: true });
  await mkdir(join(root, 'runtime/bin'), { recursive: true });
  const bun = Bun.which('bun'); if (!bun) throw new Error('Bun required');
  if (process.platform === 'win32') await cp(bun, join(root, 'runtime/bin/bun.exe'));
  else await symlink(bun, join(root, 'runtime/bin/bun'));
  const sourceManifest = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'));
  await pruneRuntimePayload(join(root, 'runtime'));
  const result = await bundleNoteDateFns(join(root, 'runtime'));
  if (!result) throw new Error('date-fns bundle missing');
  expect(result.exports).toBe(740);
  expect(result.after.bytes).toBeLessThan(result.before.bytes);
  const bundled = JSON.parse(await readFile(join(target, 'package.json'), 'utf8'));
  const sourceRequire = createRequire(join(source, 'package.json')), targetRequire = createRequire(join(target, 'package.json'));
  for (const [name, raw] of Object.entries(sourceManifest.exports)) {
   if (name === './package.json') continue;
   const item = raw as any, targetItem = bundled.exports[name];
   const oldModule = await import(pathToFileURL(resolve(source, item.import.default)).href);
   const newModule = await import(pathToFileURL(resolve(target, targetItem.import.default)).href);
   expect(Object.keys(newModule).sort()).toEqual(Object.keys(oldModule).sort());
   expect(Object.keys(targetRequire(resolve(target, targetItem.require.default))).sort()).toEqual(Object.keys(sourceRequire(resolve(source, item.require.default))).sort());
   for (const condition of ['import', 'require'])
    expect(await readFile(resolve(target, targetItem[condition].types))).toEqual(await readFile(resolve(source, item[condition].types)));
  }
  const oldDate = sourceRequire(resolve(source, sourceManifest.exports['.'].require.default));
  const newDate = targetRequire(resolve(target, bundled.exports['.'].require.default));
  expect(newDate.format(newDate.addDays(new Date(2024, 0, 2), 3), 'yyyy-MM-dd')).toBe(oldDate.format(oldDate.addDays(new Date(2024, 0, 2), 3), 'yyyy-MM-dd'));
  expect(newDate.addDays).toBe(targetRequire(resolve(target, bundled.exports['./addDays'].require.default)).addDays);
  const note = `import {format,addDays} from 'date-fns'; import {zhCN} from 'date-fns/locale/zh-CN'; import {addDays as fp} from 'date-fns/fp/addDays'; console.log(JSON.stringify([format(addDays(new Date(2024,0,2),3),'PPPP',{locale:zhCN}),format(fp(4)(new Date(2024,0,2)),'yyyy-MM-dd')]));`;
  const outputs: string[] = [], sizes: number[] = [];
  for (const [label, pkg] of [['old', source], ['new', target]]) {
   const dir = join(root, label); await mkdir(join(dir, 'node_modules'), { recursive: true });
   await symlink(pkg, join(dir, 'node_modules/date-fns'), process.platform === 'win32' ? 'junction' : 'dir');
   await writeFile(join(dir, 'view.ts'), note);
   const built = await Bun.build({ entrypoints: [join(dir, 'view.ts')], target: 'browser', minify: true, outdir: dir, naming: 'view.js' });
   expect(built.success).toBe(true);
   sizes.push(built.outputs[0]!.size);
   outputs.push(execFileSync(Bun.which('node')!, [join(dir, 'view.js')], { encoding: 'utf8' }));
  }
  expect(outputs[1]).toBe(outputs[0]);
  expect(sizes[1]!).toBeLessThan(sizes[0]! * 1.1);
 } finally { await rm(root, { recursive: true, force: true }); }
}, 60_000);
