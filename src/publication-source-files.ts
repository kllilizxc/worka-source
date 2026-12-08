import { NOTE_RUNTIME_MODULES } from './note-runtime-contract';
import { authoredLockfiles } from './note-authored-locks';
import { localPublicationPackages } from './publication-local-packages';
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { lstat, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, extname, isAbsolute, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { publicationFile, publicationFileAliases, type NotePublication } from './note-publication';
import { extractStaticNoteAssets } from './portability-check';
import { privateRuntimeDependencyPath } from './runtime/prebuilt-dependencies';
import { readCompilerLines } from './publication-compiler';

const execute = promisify(execFile);
// JSONC used by tsconfig: retain quoted strings while removing comments/trailing commas.
const configJson = (text: string) => JSON.parse(text.replace(/"(?:\\.|[^"\\])*"|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g, part => part.startsWith('/') ? '' : part).replace(/"(?:\\.|[^"\\])*"|,(?=\s*[}\]])/g, part => part === ',' ? '' : part));
const require = createRequire(import.meta.url);
const code = /\.(?:[cm]?[jt]sx?)$/;
export const publicationMetafile = (name: string) => /^\.publication-(?:view|styles|worker|actions|tailwind)\.json$/.test(name);
const inside = (root: string, path: string) => { const name = relative(root, path).replaceAll('\\', '/'); return !isAbsolute(name) && name !== '..' && !name.startsWith('../'); };
async function exists(path: string) { try { await lstat(path); return true; } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false; throw e; } }

/** Expand authored inputs before review/hashing. Importers still copy only the frozen inventory.
 * Compiler resolution follows type-only imports as well as executable imports; it never executes
 * author modules or scans a directory for arbitrary shareable files. Dynamic data remains explicit.
 */
export async function completePublicationSource(directory: string, definition: NotePublication, options: { entrypoints?: readonly string[]; hostSdkRoot?: string } = {}): Promise<NotePublication> {
  const requestedDirectory = resolve(directory);
  const directoryStat = await lstat(requestedDirectory);
  if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) throw new Error('源码目录不能包含符号链接');
  // Compiler inputs may use physical paths (e.g. macOS /private/var) even when
  // the caller used an ancestor alias (/var). Keep one root for all comparisons,
  // while retaining relative paths and symlink checks within the authored tree.
  directory = await realpath(requestedDirectory);
  const sourceLocation = (path: string) => inside(requestedDirectory, path)
    ? resolve(directory, relative(requestedDirectory, path)) : path;
  const files = new Set(definition.files.filter(file => !file.startsWith('worka-prebuilt/')));
  const add = async (path: string) => {
    path = sourceLocation(path);
    const file = relative(directory, path).replaceAll('\\', '/');
    if (!inside(directory, path) || !publicationFile(file) || privateRuntimeDependencyPath(file) || file === 'output' || file.startsWith('output/'))
      throw new Error(`源码依赖不能发布：${file}`);
    let cursor = directory;
    for (const part of file.split('/')) {
      cursor = resolve(cursor, part);
      if ((await lstat(cursor)).isSymbolicLink()) throw new Error(`源码依赖不能包含符号链接：${file}`);
    }
    if (!inside(directory, await realpath(path))) throw new Error(`源码依赖不能发布：${file}`);
    if (!(await lstat(path)).isFile()) throw new Error(`源码依赖必须是具体文件：${file}`);
    files.add(file);
  };
  for (const file of files) await add(resolve(directory, file));
  for (const file of options.entrypoints ?? ['actions.ts', 'view.tsx', 'worker.ts', 'model.ts', 'package.json', 'tsconfig.json', 'SKILL.md', 'worka-source.json'])
    if (![...files].some(declared => declared !== file && publicationFileAliases(declared, file)) && await exists(resolve(directory, file))) await add(resolve(directory, file));

  for (const file of await authoredLockfiles(directory)) await add(resolve(directory, file));
  const localSourcePath = await localPublicationPackages(directory, add);
  const sourcePath = (path: string) => localSourcePath(sourceLocation(path));

  // Dependencies supplied by the host/package manager are not authored source. Workspace SDKs
  // can resolve outside the note during official builds; recognize only actual package roots.
  const dependencyRoots: string[] = [];
  if (options.hostSdkRoot) {
    for (const [part, expected] of [['ui', '@realiz3r/worka-ui'], ['react', '@realiz3r/worka-react'], ['runtime', '@realiz3r/worka-runtime']] as const) {
      const packageRoot = resolve(options.hostSdkRoot, part);
      const manifest = JSON.parse(await readFile(resolve(packageRoot, 'package.json'), 'utf8'));
      if (manifest.name !== expected) throw new Error(`Invalid host SDK package: ${part}`);
      dependencyRoots.push(packageRoot, await realpath(packageRoot));
    }
  }
  const localRequire = createRequire(resolve(directory, 'package.json'));
  const sdkNames: Record<string, readonly string[]> = {
    '@dsh-workbench/runtime': ['@dsh-workbench/runtime', '@realiz3r/worka-runtime'],
    '@realiz3r/worka-runtime': ['@dsh-workbench/runtime', '@realiz3r/worka-runtime'],
    '@dsh-workbench/react': ['@dsh-workbench/react', '@realiz3r/worka-react'],
    '@realiz3r/worka-react': ['@dsh-workbench/react', '@realiz3r/worka-react'],
    '@realiz3r/worka-ui': ['@realiz3r/worka-ui'],
  };
  for (const name of [...Object.keys(sdkNames), '@realiz3r/worka']) {
    for (const base of localRequire.resolve.paths(name) ?? []) {
      const path = resolve(base, name);
      if (!await exists(resolve(path, 'package.json'))) continue;
      const manifest = JSON.parse(await readFile(resolve(path, 'package.json'), 'utf8'));
      if (sdkNames[name]?.includes(manifest.name) || (name === '@realiz3r/worka' && manifest.name === '@dsh-workbench/runtime')) { dependencyRoots.push(path, await realpath(path)); break; }
      // A provider checkout may link the actual Worka peer next to a note. Trust
      // only its compiled pure SDK declarations, never the host source tree.
      const types = manifest.exports?.['./extension-contracts']?.types;
      if (name === '@realiz3r/worka' && manifest.name === name && typeof types === 'string' && /^\.\/dist\/types\/sdk\/runtime\/src\/extension-contracts\.d\.ts$/.test(types)) {
        const pure = dirname(resolve(path, types));
        if (await exists(resolve(path, types))) dependencyRoots.push(pure, await realpath(pure));
        break;
      }
    }
  }
  const dependency = (path: string) => path.split(/[\\/]/).some(part => part === 'node_modules' || part === '.sdk') || dependencyRoots.some(root => inside(root, path));
  const generated = (path: string) => path === resolve(directory, '.build/sandbox-entry.mjs') || inside(resolve(directory, 'output'), path) || /^\.dsh-tailwind(?:-input)?\.css$/.test(relative(directory, path));
  const input = async (path: string) => { path = sourcePath(path); if (!dependency(path) && !generated(path)) await add(path); };
  // Explicit entrypoints describe current authored inputs, not a previous build's graph.
  for (const kind of options.entrypoints ? [] : ['view', 'styles', 'worker', 'actions', 'tailwind']) {
    const path = resolve(directory, '.build', `.publication-${kind}.json`);
    if (!await exists(path)) continue; // Older activated builds use compiler resolution below.
    const graph = JSON.parse(await readFile(path, 'utf8'));
    if (!graph.inputs || typeof graph.inputs !== 'object' || Array.isArray(graph.inputs)) throw new Error('无效源码构建输入图');
    for (const name of Object.keys(graph.inputs)) await input(resolve(directory, name));
  }

  const compiler = resolve(dirname(require.resolve('typescript/package.json')), 'bin/tsc');
  const compilerOptions = { cwd: directory, timeout: 120_000, maxBuffer: 32 * 1024 * 1024 };
  let compilerPaths: Record<string, string[]> = {};
  if (files.has('tsconfig.json')) {
    // Without baseUrl, paths are relative to the config that declares them,
    // not the leaf config or our temporary compiler directory. Cache that
    // origin as well as visited files so shared/ordered extends keep precedence.
    const configs = new Map<string, string | undefined>();
    const visitConfig = async (path: string): Promise<string | undefined> => {
      if (configs.has(path)) return configs.get(path);
      configs.set(path, undefined);
      if (!dependency(path)) await add(path);
      const config = configJson(await readFile(path, 'utf8'));
      let pathsDirectory: string | undefined;
      for (const base of config.extends === undefined ? [] : Array.isArray(config.extends) ? config.extends : [config.extends]) {
        if (typeof base !== 'string') throw new Error('无效 tsconfig extends');
        let target = base.startsWith('.') || isAbsolute(base) ? resolve(dirname(path), base) : createRequire(path).resolve(base);
        if (!await exists(target) && await exists(target + '.json')) target += '.json';
        pathsDirectory = await visitConfig(target) ?? pathsDirectory;
      }
      if (Object.hasOwn(config.compilerOptions ?? {}, 'paths')) pathsDirectory = dirname(path);
      configs.set(path, pathsDirectory);
      return pathsDirectory;
    };
    const pathsDirectory = await visitConfig(resolve(directory, 'tsconfig.json'));
    const { stdout } = await execute(process.execPath, [compiler, '-p', resolve(directory, 'tsconfig.json'), '--showConfig', '--pretty', 'false'], compilerOptions);
    const effective = JSON.parse(stdout);
    const baseUrl = resolve(directory, effective.compilerOptions?.baseUrl ?? pathsDirectory ?? '.');
    compilerPaths = Object.fromEntries(Object.entries(effective.compilerOptions?.paths ?? {}).map(([name, targets]) => [name, (targets as string[]).map(target => resolve(baseUrl, target))]));
    for (const file of effective.files ?? []) if (/\.d\.[cm]?ts$/.test(file)) await input(resolve(directory, file));
  }
  const roots = [...files].filter(file => code.test(file));
  if (roots.length) {
    const stage = await mkdtemp(resolve(tmpdir(), 'worka-publication-inputs-'));
    try {
      const config = resolve(stage, 'tsconfig.json');
      // These exact UI aliases are host-provided runtime modules, not authored files.
      // Override only the reserved names; arbitrary @/ aliases still enter the closure.
      const frameworkTypes = resolve(stage, 'framework.d.ts');
      await writeFile(frameworkTypes, 'export {};\n');
      const frameworkPaths = Object.fromEntries(Object.keys(NOTE_RUNTIME_MODULES)
        .filter(name => name.startsWith('@/') || name === '@realiz3r/worka-ui' || name.startsWith('@realiz3r/worka-ui/'))
        .map(name => [name, [frameworkTypes]]));
      await writeFile(config, JSON.stringify({
        ...(files.has('tsconfig.json') ? { extends: resolve(directory, 'tsconfig.json') } : {}),
        compilerOptions: { target: 'ESNext', module: 'ESNext', moduleResolution: 'Bundler', jsx: 'react-jsx', allowJs: true, resolveJsonModule: true, skipLibCheck: true, noEmit: true, noCheck: true, types: [], paths: { ...compilerPaths, ...frameworkPaths } },
        files: roots.map(file => resolve(directory, file)), include: [], exclude: [],
      }));
      let localImport: { name: string; from: string } | undefined;
      let authoredImport = false;
      await readCompilerLines(process.execPath, [compiler, '-p', config, '--listFilesOnly', '--traceResolution', '--pretty', 'false', '--locale', 'en'], { cwd: directory, timeout: compilerOptions.timeout }, async line => {
        if (isAbsolute(line) && !inside(stage, line)) await input(line);
        // TypeScript does not list non-code resources. Its resolver still reports their
        // exact import sites, including imports erased from JavaScript.
        const match = /^======== Resolving module '(.*)' from '(.*)'\. ========$/.exec(line);
        if (match) {
          authoredImport = !dependency(sourcePath(match[2]!)) && inside(directory, sourcePath(match[2]!));
          localImport = authoredImport && match[1]!.startsWith('.') ? { name: match[1]!, from: match[2]! } : undefined;
        }
        // A paths alias can target a CSS/image file even though TS has no loader for it.
        const candidate = /^Loading module as file \/ folder, candidate module location '(.*)', target file types:/.exec(line);
        if (authoredImport && candidate && extname(candidate[1]!) && !code.test(candidate[1]!) && await exists(candidate[1]!) && (await lstat(candidate[1]!)).isFile()) await input(candidate[1]!);
        if (/^======== Module name .* was not resolved\. ========$/.test(line) && localImport) {
          const path = resolve(dirname(localImport.from), localImport.name);
          if (!await exists(path)) throw new Error(`发布源码缺少依赖：${relative(directory, localImport.from)} → ${localImport.name}`);
          await input(path);
        }
        if (!match || dependency(sourcePath(match[2]!)) || !inside(directory, sourcePath(match[2]!))) return;
        if (match[1]!.startsWith('.')) {
          const asset = resolve(dirname(match[2]!), match[1]!);
          if (!code.test(asset) && extname(asset) && await exists(asset)) await input(asset);
        }
      });
    } finally { await rm(stage, { recursive: true, force: true }); }
  }

  // Static `ctx.note.asset('...')` literals in authored JS/TS modules automatically join the package closure.
  for (const file of [...files].filter(name => code.test(name) && name !== 'model.ts' && !name.endsWith('.d.ts'))) {
    const text = await readFile(resolve(directory, file), 'utf8');
    for (const relAsset of extractStaticNoteAssets(text, file)) {
      const target = resolve(directory, relAsset);
      if (!await exists(target)) throw new Error(`源码文件 ${file} 引用的包内资源 "${relAsset}" 不存在`);
      await add(target);
    }
  }

  // Static stylesheet URLs and guide links are source inputs too. This follows references,
  // not directory contents; unrelated files and dynamically computed paths stay unshared.
  // A declared Markdown file can become a guide after its position in the inventory.
  const hasLinks = (file: string, fromGuide = false) =>
    file.endsWith('.css') || file === 'SKILL.md' || (fromGuide && file.endsWith('.md'));
  const linkSources = new Set([...files].filter(file => hasLinks(file)));
  for (const file of linkSources) {
    const text = await readFile(resolve(directory, file), 'utf8');
    const stylesheet = file.endsWith('.css');
    const links = stylesheet
      ? [...text.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/(?:url\(\s*|@import\s+(?:url\(\s*)?)(?:"([^"]+)"|'([^']+)'|([^\s;)]+))/g)].map(match => ({ value: match[1] ?? match[2] ?? match[3]!, packageImport: match[0]!.startsWith('@import') }))
      : [...text.matchAll(/\]\(([^\s)#]+)(?:#[^)]*)?\)/g)].map(match => ({ value: match[1]!, packageImport: false }));
    for (const { value: link, packageImport } of links) {
      if (/^(?:[a-z][a-z\d+.-]*:|\/\/|#)/i.test(link)) continue;
      const value = link.split(/[?#]/)[0]!;
      if (!value) continue;
      const path = resolve(directory, dirname(file), decodeURIComponent(value));
      const name = relative(directory, path).replaceAll('\\', '/');
      if (name === 'references/api.d.ts' || name.startsWith('references/types/')) continue; // generated contract
      if (packageImport && !value.startsWith('.') && !value.startsWith('/') && !await exists(path)) continue;
      await add(path);
      if (hasLinks(name, !stylesheet)) linkSources.add(name);
    }
  }
  return { ...definition, files: [...files].sort() };
}
