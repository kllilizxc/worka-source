#!/usr/bin/env node
// Evaluates a preview project module (contract: preview-spec.ts) in its own
// process. Input: JSON on stdin {context, surface?}. Output: the last stdout
// line is {ok, result} or {ok:false, error}. Project logs may precede it.
import {existsSync, readFileSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {definePreview} from './preview-project.mjs';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';

const [modulePath, operation] = process.argv.slice(2);
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const input = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};

function localConfig() {
  const path = join(dirname(modulePath), 'local.json');
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
}

try {
  const project = definePreview((await import(pathToFileURL(modulePath).href)).default);
  if (!project || typeof project.plan !== 'function') throw Error('预览项目模块需要默认导出 {name, repos, plan}');
  const context = {options: {}, ...input.context, local: localConfig()};
  let result;
  if (operation === 'info') {
    const hash = createHash('sha256');
    for (const file of [modulePath, fileURLToPath(new URL('./preview-project.mjs', import.meta.url)), ...(project.files ?? []), ...(existsSync(join(dirname(modulePath), 'local.json')) ? [join(dirname(modulePath), 'local.json')] : [])]) {
      const path = resolve(dirname(modulePath), file);
      hash.update(path).update(readFileSync(path));
    }
    result = {name: project.name, version: project.version, fingerprint: hash.digest('hex'), repos: project.repos ?? {}, portRange: project.portRange, verify: typeof project.verify === 'function'};
  }
  else if (operation === 'plan') result = await project.plan(context);
  else if (operation === 'check') result = typeof project.check === 'function' ? await project.check(context) : [];
  else if (operation === 'verify') result = typeof project.verify === 'function' ? await project.verify(context, input.surface) : [];
  else if (operation === 'validate') {
    if (project.version !== 3) throw Error('新预览项目必须使用 version: 3，声明 isolation 与 verify hook');
    const plan = await project.plan(context);
    const checks = await project.check(context);
    result = {name: project.name, version: 3, surfaces: plan.surfaces.map(s => s.name),
      services: 'services' in plan ? plan.services.map(s => s.name) : 'compose', checks};
    if (checks.some(check => !check.ok)) process.exitCode = 1;
  }
  else throw Error('未知预览操作：' + operation);
  process.stdout.write('\n' + JSON.stringify({ok: true, result}) + '\n');
} catch (error) {
  process.stdout.write('\n' + JSON.stringify({ok: false, error: String(error?.stack ?? error).slice(0, 4000)}) + '\n');
  process.exitCode = 1;
}
