import { pluginManifest } from './plugin-manifest.mjs';
import { execFileSync } from 'node:child_process';
import { readFile, realpath, lstat } from 'node:fs/promises';
import { resolve, relative, isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';

const git = (root, ...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();

// Read a checked-out repository without executing its package scripts or actions.
export async function prepareNote(directory, stateFile, trackingRef = 'main') {
  const root = await realpath(directory);
  const spec = pluginManifest(JSON.parse(await readFile(resolve(root, 'worka.json'), 'utf8')));
  if (spec.status !== 'ready') throw new Error(`插件尚不能安装为便笺：${spec.reason || spec.status}`);
  if (!spec.title || !Array.isArray(spec.files) || !spec.files.length) throw new Error('worka.json 缺少 title 或 files');
  if (spec.capabilities !== undefined && (!Array.isArray(spec.capabilities) || !spec.capabilities.every(name => typeof name === 'string' && /^[a-z][a-z0-9-]*$/.test(name)))) throw new Error('capabilities 必须是扩展名称数组');
  const commit = git(root, 'rev-parse', 'HEAD');
  const repository = git(root, 'remote', 'get-url', 'origin');
  if (!repository) throw new Error('仓库没有 origin，无法记录来源');
  // Repository URLs are shared with the note. Never persist embedded credentials.
  if (/^https?:/.test(repository)) {
    const url = new URL(repository);
    if (url.username || url.password || url.search || url.hash) throw new Error('origin 必须是不含凭据和查询参数的仓库地址');
  }
  const paths = ['worka.json', ...spec.files, spec.initialState];
  if (git(root, 'status', '--porcelain', '--untracked-files=all', '--', ...paths)) throw new Error('模板有未提交修改；请先提交或明确处理，不能把工作区内容冒充已提交版本');
  async function readSource(path) {
    if (typeof path !== 'string' || !path.startsWith('template/') || path.split('/').includes('..')) throw new Error('模板文件必须位于 template/');
    const file = resolve(root, path);
    const real = await realpath(file);
    const rel = relative(root, real);
    if (isAbsolute(rel) || rel.startsWith('../') || (await lstat(file)).isSymbolicLink()) throw new Error(`模板文件不能链接到其他位置：${path}`);
    git(root, 'ls-files', '--error-unmatch', '--', path);
    return readFile(file, 'utf8');
  }
  const state = JSON.parse(stateFile ? await readFile(stateFile, 'utf8') : await readSource(spec.initialState));
  const files = [];
  const names = new Set();
  for (const path of spec.files) {
    if (path === spec.initialState) throw new Error('初始状态不能混入源码列表');
    const name = path.slice('template/'.length);
    if (names.has(name)) throw new Error('源码列表包含重复文件名');
    names.add(name);
    const content = await readSource(path);
    if (name === 'worka-publication.json') throw new Error('模板不能声明本地安装来源');
    files.push({ path: name, content });
  }
  const ref = trackingRef;
  if (!ref || ref.startsWith('-') || git(root, 'check-ref-format', '--branch', ref) !== ref) throw new Error('无效跟踪分支');
  const source = { schemaVersion: 2, kind: 'git-note', repository, commit, ref, template: 'template', pinned: false, capabilities: spec.capabilities ?? [] };
  files.push({ path: 'worka-publication.json', content: JSON.stringify(source, null, 2) + '\n' });
  return { name: spec.title, initialState: state, files, source, requirements: spec.requirements || [], verification: spec.verification || [] };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    if (!process.argv[2]) throw new Error('用法：node prepare-note.mjs <仓库目录> [配置后的初始状态.json] [跟踪分支，默认 main]');
    process.stdout.write(JSON.stringify(await prepareNote(process.argv[2], process.argv[3], process.argv[4]), null, 2) + '\n');
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
