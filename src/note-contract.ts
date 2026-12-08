import { privateLast, schemaSummary } from './capability-discovery';
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, realpath, rename, rm, writeFile, cp, mkdtemp } from 'node:fs/promises';
import { dirname, resolve, relative, isAbsolute, parse, sep } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import type { CoreStore } from './core/store';
import type { NoteRecord } from './core/types';
import type { NoteDescription, NoteContractRead } from '@dsh-workbench/runtime/internal';
import type { ActionContract } from '@dsh-workbench/runtime/internal';
import { activeExecutableContract, readableExecutableContract } from './note-capabilities';
import { parseSkillGuide, snapshotSkillGuide } from './skill-artifact';
import { formatNoteTypeDiagnostic } from './note-type-diagnostics';
import { HttpError } from './http/status-error';

const execute = promisify(execFile);
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
export const noteSkillName = (id: string) => `worka-note-${hash(id).slice(0, 40)}`;
export interface NoteContractManifest {
  schemaVersion: 1;
  codeVersion: string | null;
  status: 'ready' | 'partial' | 'missing';
  skill?: { name: string; description: string };
  files: string[];
  diagnostics: string[];
  typeErrors?: string[];
}
export const parseNoteSkill = parseSkillGuide;
async function exists(path: string) { try { await readFile(path); return true; } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false; throw e; } }
async function filesIn(root: string, prefix = ''): Promise<string[]> {
  const result: string[] = [];
  for (const entry of await readdir(resolve(root, prefix), { withFileTypes: true })) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isSymbolicLink()) throw new Error(`Contract resources cannot be symlinks: ${path}`);
    if (entry.isDirectory()) result.push(...await filesIn(root, path));
    else if (entry.isFile()) result.push(path);
  }
  return result.sort();
}
function contractPath(root: string, path: string) {
  const target = resolve(root, path), suffix = relative(root, target);
  if (suffix === '..' || suffix.startsWith(`..${sep}`) || isAbsolute(suffix)) throw new Error(`Declaration output escapes contract staging: ${path}`);
  return target;
}

/** Generate documentation without importing or executing note code. */
export async function buildNoteContract(directory: string, output: string, codeVersion: string | null): Promise<NoteContractManifest> {
  directory = await realpath(directory);
  output = resolve(output);
  await mkdir(dirname(output), { recursive: true });
  const stage = await mkdtemp(resolve(dirname(output), '.contract-'));
  const manifest: NoteContractManifest = { schemaVersion: 1, codeVersion, status: 'missing', files: [], diagnostics: [] };
  try {
    if (await exists(resolve(directory, 'SKILL.md'))) {
      try {
        const skill = parseNoteSkill(await readFile(resolve(directory, 'SKILL.md'), 'utf8'));
        manifest.skill = { name: skill.name, description: skill.description };
        await snapshotSkillGuide(directory, stage);
      } catch (e) { manifest.diagnostics.push(String(e)); }
    }
    if (!manifest.skill) {
      manifest.diagnostics.push('No valid published SKILL.md');
    }
    {
      const entries = (await Promise.all(['actions.ts', 'model.ts'].map(async name => await exists(resolve(directory, name)) ? name : undefined))).filter((name): name is string => !!name);
      if (!entries.includes('model.ts')) manifest.diagnostics.push('No model.ts executable data model');
      await mkdir(resolve(stage, 'references/types'), { recursive: true });
      if (entries.length || await exists(resolve(directory, 'view.tsx'))) {
        const config = resolve(stage, 'tsconfig.contract.json');
        const sourceRoot = parse(directory).root;
        const stageRoot = await realpath(stage);
        const emitted = contractPath(stageRoot, await realpath(await mkdtemp(resolve(stage, '.declarations-'))));
        // tsc can emit imports outside rootDir beside their original sources, even
        // with outDir set. A filesystem-root layout confines every supported input
        // to staging; only the note's own subtree is published in the usual layout.
        // Resolve all SDK references through the same release, including imports
        // originating in linked React declarations. This avoids duplicate symbol identities.
        const paths: Record<string, string[]> = {};
        // Preserve the note's own aliases; reserve only the shared authoring paths.
        const authorConfig = resolve(directory, 'tsconfig.json');
        if (await exists(authorConfig)) {
          const compiler = resolve(dirname(createRequire(import.meta.url).resolve('typescript/package.json')), 'bin/tsc');
          const shown = await execute(process.execPath, [compiler, '--showConfig', '-p', authorConfig], { cwd: directory, timeout: 30_000, maxBuffer: 1024 * 1024 });
          const options = JSON.parse(shown.stdout).compilerOptions ?? {};
          const base = resolve(directory, options.baseUrl ?? '.');
          for (const [name, targets] of Object.entries(options.paths ?? {}))
            if (!name.startsWith('@/components/ui/') && name !== '@/components/charts' && name !== '@/lib/utils' && Array.isArray(targets)) paths[name] = targets.filter((target): target is string => typeof target === 'string').map(target => resolve(base, target));
        }
        for (const name of ['@dsh-workbench/runtime', '@dsh-workbench/react', '@realiz3r/worka-runtime', '@realiz3r/worka-react', '@realiz3r/worka-ui', '@realiz3r/worka']) {
          const root = resolve(directory, 'node_modules', name);
          if (!await exists(resolve(root, 'package.json'))) continue;
          const pkg = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'));
          for (const [entry, value] of Object.entries(pkg.exports ?? {})) {
            const types = (value as { types?: string }).types;
            if (types) {
              paths[name + (entry === '.' ? '' : entry.slice(1))] = [resolve(root, types)];
              if (name === '@realiz3r/worka-ui' && ['./components/ui/*', './components/charts', './lib/utils'].includes(entry)) paths['@/' + entry.slice(2)] = [resolve(root, types)];
            }
          }
        }
        for (const name of ['react', 'react-dom']) {
          paths[name] = [resolve(directory, 'node_modules/@types', name, 'index.d.ts')];
          paths[name + '/*'] = [resolve(directory, 'node_modules/@types', name, '*')];
        }
        // TypeScript's config glob parser requires forward slashes on Windows.
        const globPath = (pattern: string) => resolve(directory, pattern).replaceAll('\\', '/');
        await writeFile(config, JSON.stringify({ compilerOptions: { target: 'ESNext', module: 'ESNext', moduleResolution: 'Bundler', jsx: 'react-jsx', declaration: true, emitDeclarationOnly: true, removeComments: false, skipLibCheck: true, strict: true, paths, noEmitOnError: false, noUncheckedSideEffectImports: false, allowJs: true, allowImportingTsExtensions: true, rootDir: sourceRoot, outDir: emitted, types: [], typeRoots: [resolve(directory, 'node_modules/@types')], lib: ['ESNext', 'DOM', 'DOM.Iterable'] }, include: [globPath('**/*.ts'), globPath('**/*.tsx'), globPath('**/*.mts'), globPath('**/*.cts')], exclude: [resolve(directory, 'node_modules'), resolve(directory, '.build'), resolve(directory, 'output'), resolve(directory, '.sdk')] }));
        try {
          const require = createRequire(import.meta.url);
          const compiler = resolve(dirname(require.resolve('typescript/package.json')), 'bin/tsc');
          const options = { cwd: directory, timeout: 120_000, maxBuffer: 1024 * 1024 };
          let stdout = '', compilerFailure: string | undefined;
          try { ({ stdout } = await execute(process.execPath, [compiler, '-p', config, '--listFiles', '--pretty', 'false'], options)); }
          catch (error) { stdout = String((error as { stdout?: string }).stdout || error); compilerFailure = String(error); }
          manifest.typeErrors = stdout.split(/\r?\n/).filter(line => /\berror TS\d+:/.test(line)).slice(0, 20)
            .map(line => formatNoteTypeDiagnostic(line, directory).slice(0, 2000));
          if (compilerFailure && !manifest.typeErrors.length) manifest.typeErrors = ['Type check unavailable: ' + formatNoteTypeDiagnostic(compilerFailure, directory).slice(0, 500)];
          const ownedDeclarations = new Set<string>();
          for (const file of stdout.trim().split(/\r?\n/).filter(file => isAbsolute(file) && !/error TS\d+:/.test(file))) {
            if (!isAbsolute(file)) throw new Error(`Cannot verify declaration source path: ${file}`);
            const source = await realpath(file);
            if (isAbsolute(relative(sourceRoot, source)) || relative(sourceRoot, source).split(sep).includes('..')) {
              throw new Error(`Declaration source is on a different filesystem root: ${file}. Move it onto the note's volume or import published declarations.`);
            }
            const owned = relative(directory, file), actual = relative(directory, source);
            if ([owned, actual].every(path => !isAbsolute(path) && !path.split(sep).includes('..')) && !/\.d\.[cm]?ts$/.test(owned)) {
              ownedDeclarations.add(owned.replace(/\.(?:([cm])?[tj]s|[tj]sx)$/, (_extension, kind?: string) => `.d.${kind ?? ''}ts`).split(sep).join('/'));
            }
          }
          const emittedRoot = contractPath(stageRoot, await realpath(emitted));
          const authored = contractPath(emittedRoot, relative(sourceRoot, directory));
          const types = contractPath(stageRoot, await realpath(resolve(stage, 'references/types')));
          let declarations: string[] = [];
          try { declarations = await filesIn(contractPath(emittedRoot, await realpath(authored))); }
          catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
          for (const path of declarations) {
            if (!ownedDeclarations.has(path)) continue;
            const source = contractPath(emittedRoot, await realpath(resolve(authored, path)));
            const target = contractPath(types, path);
            await mkdir(dirname(target), { recursive: true });
            contractPath(types, await realpath(dirname(target)));
            await cp(source, target, { force: false, errorOnExist: true });
          }
        } catch (e) { manifest.diagnostics.push('Declaration generation: ' + formatNoteTypeDiagnostic(String((e as { stdout?: string }).stdout || e), directory).slice(0, 6000)); }
        await rm(config);
        await rm(emitted, { recursive: true, force: true });
      }
      const exports: string[] = [];
      for (const entry of entries) {
        const target = entry.replace(/\.ts$/, '.d.ts');
        if (await exists(resolve(stage, 'references/types', target))) exports.push(`export * from './types/${target.replace(/\.d\.ts$/, '')}';`);
        else manifest.diagnostics.push(`Missing declaration: ${target}`);
      }
      await writeFile(resolve(stage, 'references/api.d.ts'), '/** Generated public declarations. ctx is supplied by the host; input is the caller payload. Runtime schemas come from model-bound note.action/note.query definitions in the active worker. */\n' + exports.join('\n') + '\n');
      manifest.status = manifest.skill ? (manifest.diagnostics.length ? 'partial' : 'ready') : 'missing';
    }
    manifest.files = await filesIn(stage);
    await writeFile(resolve(stage, 'manifest.json'), JSON.stringify(manifest, null, 2));
    await rm(output, { recursive: true, force: true });
    await rename(stage, output);
    return manifest;
  } finally { await rm(stage, { recursive: true, force: true }); }
}

export class NoteContracts {
  constructor(private readonly core: CoreStore) {}
  private async location(note: NoteRecord) {
    return typeof note.activeOutput === 'string' ? resolve(note.activeOutput, 'contract') : undefined;
  }
  async describe(noteId: string, options: { includePrivate?: boolean } = {}): Promise<NoteDescription> {
    const note = (await this.core.getNote(noteId))?.value;
    if (!note) throw new HttpError(404, '找不到便笺');
    const directory = await this.location(note);
    let manifest: NoteContractManifest | undefined;
    if (directory) try { manifest = JSON.parse(await readFile(resolve(directory, 'manifest.json'), 'utf8')); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
    if (manifest && manifest.codeVersion !== (note.codeVersion ?? null)) manifest = undefined;
    let executable: ReturnType<typeof activeExecutableContract>;
    let contractError: string | undefined;
    try { executable = activeExecutableContract(note); }
    catch (error) { contractError = error instanceof Error ? error.message : String(error); }
    const capabilities = executable && { actions: privateLast(executable.actions), queries: privateLast(executable.queries), events: privateLast(executable.events) };
    return { noteId, name: note.name, stateRef: note.stateRef, codeVersion: note.codeVersion ?? null, archived: note.archived, followingPaused: note.followingPaused,
      status: !executable && note.actionsEntry ? 'missing' : manifest?.status ?? 'missing', actions: executable?.actions.map(action => action.name) ?? [],
      diagnostics: [...manifest?.diagnostics ?? ['No contract for current code version'], ...(contractError ? [contractError] : !executable && note.actionsEntry ? ['Executable capability contract missing; rebuild with the current SDK'] : [])],
      ...(capabilities ? { capabilities } : {}),
      skill: manifest?.skill ? { ...manifest.skill, name: noteSkillName(noteId), authoredName: manifest.skill.name } : undefined,
      files: manifest?.files ?? [], read: { method: 'note.contract.read', input: { noteId } } };
  }
  /** Active executable schemas; declaration files remain optional human documentation. */
  async actions(noteId: string): Promise<ActionContract[]> {
    const note = (await this.core.getNote(noteId))?.value;
    if (!note) throw new HttpError(404, '找不到便笺');
    const contract = readableExecutableContract(note);
    return (contract?.actions ?? []).map(({ name, inputSchema }) => ({ name, input: schemaSummary(inputSchema) }));
  }
  /** Absolute SKILL.md of the current contract snapshot, if it has a guide. */
  async guidePath(noteId: string) {
    const note = (await this.core.getNote(noteId))?.value;
    const directory = note && (await this.describe(noteId)).skill ? await this.location(note) : undefined;
    return directory && resolve(directory, 'SKILL.md');
  }
  async read(noteId: string, path = 'SKILL.md', offset = 0, limit = 16000): Promise<NoteContractRead> {
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1) throw new HttpError(400, 'Invalid contract read range');
    const description = await this.describe(noteId);
    if (!description.files.includes(path)) throw new HttpError(404, 'File is not in the current contract');
    const note = (await this.core.getNote(noteId))!.value;
    if ((note.codeVersion ?? null) !== description.codeVersion) throw new HttpError(409, 'Note version changed; describe again');
    const directory = (await this.location(note))!;
    const root = await realpath(directory), file = await realpath(resolve(directory, path));
    if (relative(root, file).startsWith('..') || isAbsolute(relative(root, file))) throw new Error('Contract resource escapes snapshot');
    const content = await readFile(file, 'utf8');
    const end = Math.min(content.length, offset + Math.min(limit, 64000));
    return { noteId, codeVersion: description.codeVersion, path, content: content.slice(offset, end), nextOffset: end < content.length ? end : null };
  }
  async skill(noteId: string) {
    const description = await this.describe(noteId);
    if (!description.skill) return undefined;
    const note = (await this.core.getNote(noteId))!.value;
    const directory = (await this.location(note))!;
    const guide = parseNoteSkill(await readFile(resolve(directory, 'SKILL.md'), 'utf8'));
    return { name: description.skill.name, description: `${note.name}: ${guide.description}`, source: 'worka-note', provider: 'worka-notes', invocation: { modelInvocable: true, userInvocable: true }, path: resolve(directory, 'SKILL.md'), resourceBase: { kind: 'directory' as const, path: directory }, content: `当前便笺实例：${JSON.stringify({ noteId, stateRef: note.stateRef, codeVersion: note.codeVersion ?? null, archived: note.archived, followingPaused: note.followingPaused })}\n动作用 action.invoke，查询用 note.query（要外部最新结果用 note.query.revalidate），note.read 查看元信息与查询目录（无模型便笺返回持久 state）。先用 note.describe({noteId}) 列出接口，再用 note.interface({noteId,kind,name}) 读取单项 schema；写入带当前 revision，冲突时重读再算。\n\n${guide.content}` };
  }
}
