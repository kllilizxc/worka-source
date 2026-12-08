import { MANAGED_DEPENDENCIES } from '../src/build-cache';
import { parseNoteBuildLock, portableBusinessLock } from '../src/note-build-lock';
import { assertPublicReleaseLock } from './build-note-package-lock';
import { completePublicationSource } from '../src/publication-source-files';
import { NOTE_CAPABILITY_ABI } from '@dsh-workbench/runtime/internal';
import { createHash } from 'node:crypto';
import { access, cp, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { basename, resolve } from 'node:path';
import { BunNoteBuilder } from '../src/runtime/build';
import { officialSourceHash, type OfficialArtifact } from '../src/runtime/official-artifacts';
import { validateTemplate } from '../src/desktop-template';
import { publishedOfficialSources } from './official-source';
import { copyPublication, readNotePublication } from '../src/note-publication';
import { copyPublishedOutput, packagePublishedArtifact, PREBUILT, readPublishedArtifact } from '../src/runtime/published-artifact';
import { nodeRuntimeTarget } from './node-runtime-target';

/** Stable update identities survive a change to the first-use desktop edition. */
export async function officialBuildInputs(root: string, templates: string) {
  const standard = resolve(root, 'templates');
  const baseline = validateTemplate(JSON.parse(await readFile(resolve(standard, 'official-desktop/desktop.json'), 'utf8')));
  const selected = templates === standard ? baseline : validateTemplate(JSON.parse(await readFile(resolve(templates, 'official-desktop/desktop.json'), 'utf8')));
  const notes = new Map(baseline.notes.map(note => [note.key, { ...note, templates: standard, onboarding: true }]));
  for (const note of selected.notes) notes.set(note.key, { ...note, templates, onboarding: true });
  const catalog = ['execution-list-note', 'starter-note', 'worka-weekly-note', 'file-cabinet', 'pinned-card'].filter(key => !notes.has(key));
  return [...notes.values(), ...catalog.map(key => ({ key, source: { path: key, repository: undefined }, templates: standard, onboarding: false }))];
}

async function computeOfficialCacheStamp(root: string, distribution: string, target: unknown): Promise<string | undefined> {
  try {
    const hash = createHash('sha256');
    hash.update(String(NOTE_CAPABILITY_ABI)).update('\0').update(JSON.stringify(target)).update('\0');
    hash.update(await readFile(resolve(root, 'bun.lock'))).update('\0');
    for (const file of [
      'tailwind-helper.mjs', 'build-note-contract.mjs', 'validate-note-publication.mjs',
      'worker.js', 'record-worker.js', 'record-worker-runtime.js',
      'execution-worker.js', 'execution-worker-runtime.js',
    ]) {
      hash.update(file).update('\0').update(await readFile(resolve(distribution, file))).update('\0');
    }
    return hash.digest('hex').slice(0, 24);
  } catch {
    return undefined;
  }
}

/** Release inputs resolve against the repository's installed, locked dependencies. */
export async function buildOfficial(
  root: string,
  distribution = resolve(root, 'dist'),
  templates = resolve(root, 'templates'),
  options: { cacheDirectory?: string } = {},
) {
  const target = await nodeRuntimeTarget();
  const output = resolve(distribution, 'official');
  await rm(output, { recursive: true, force: true });
  await mkdir(output, { recursive: true });
  await mkdir(resolve(root, '.tmp'), { recursive: true });
  const stage = await mkdtemp(resolve(root, '.tmp/official-'));
  const cacheDirectory = options.cacheDirectory ? resolve(options.cacheDirectory) : undefined;
  const compilerStamp = cacheDirectory ? await computeOfficialCacheStamp(root, distribution, target) : undefined;
  if (cacheDirectory && compilerStamp) await mkdir(cacheDirectory, { recursive: true });
  let rootLockPromise: Promise<ReturnType<typeof parseNoteBuildLock>> | undefined;
  const getRootLock = () => rootLockPromise ??= readFile(resolve(root, 'bun.lock'), 'utf8').then(parseNoteBuildLock);
  try {
    const publishedSource = await publishedOfficialSources(root, stage, true);
    const notes = await officialBuildInputs(root, templates);
    const standardTemplates = resolve(root, 'templates');
    const concurrency = Math.max(1, Math.min(availableParallelism(), 6, notes.length));
    let next = 0;
    const buildOne = async (note: (typeof notes)[number]) => {
      if (!note.source || note.source.repository) throw new Error(`官方便笺必须使用随包源码：${note.key}`);
      const directory = resolve(stage, note.key);
      const noteOutputRoot = resolve(output, note.key);
      const outputDirectory = resolve(noteOutputRoot, 'output');
      const sourceDirectory = resolve(note.templates, note.source.path);
      const definition = await readNotePublication(sourceDirectory);
      const published = note.templates !== standardTemplates || definition.files.includes(PREBUILT + 'manifest.json');
      const expected = published ? await readPublishedArtifact(sourceDirectory, target) : undefined;
      const publication = published ? definition : await completePublicationSource(sourceDirectory, definition);
      if (note.onboarding && !publication.onboarding?.steps.length) throw new Error(`官方便笺 ${note.key} 缺少首次使用说明和步骤`);
      await copyPublication(sourceDirectory, directory, publication);
      const sourceHash = await officialSourceHash(directory);
      const source = note.templates === standardTemplates ? await publishedSource(note.source.path, sourceHash) : undefined;
      const cacheEntry = !published && cacheDirectory && compilerStamp && note.templates === standardTemplates
        ? resolve(cacheDirectory, `${note.key}-${createHash('sha256').update(`${compilerStamp}:${sourceHash}`).digest('hex').slice(0, 24)}`)
        : undefined;
      if (cacheEntry) {
        try {
          const cachedRaw = await readFile(resolve(cacheEntry, 'artifact.json'), 'utf8');
          const cachedManifest = JSON.parse(cachedRaw) as OfficialArtifact;
          if (cachedManifest.sourceHash === sourceHash && cachedManifest.capabilityAbi === NOTE_CAPABILITY_ABI) {
            await cp(cacheEntry, noteOutputRoot, { recursive: true });
            const nextManifest: OfficialArtifact = {
              ...cachedManifest,
              ...(source ? { source } : {}),
            };
            if (!source) delete nextManifest.source;
            if (JSON.stringify(nextManifest) !== cachedRaw) {
              await writeFile(resolve(noteOutputRoot, 'artifact.json'), JSON.stringify(nextManifest));
            }
            console.log(`Built official note: ${note.key} (cached)`);
            return;
          }
        } catch { /* Cache miss or stale entry; rebuild below. */ }
      }
      const prebuilt = published ? await copyPublishedOutput(directory, outputDirectory, expected, target) : undefined;
      const candidateOutput = prebuilt ? outputDirectory : resolve(directory, 'output');
      const builder = new BunNoteBuilder({
        bunExecutable: process.execPath, installDependencies: false,
        tailwindHelper: resolve(distribution, 'tailwind-helper.mjs'), contractHelper: resolve(distribution, 'build-note-contract.mjs'),
        fileSystem: {
          exists: async path => { try { await access(path); return true; } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false; throw e; } },
          readFile: path => readFile(path, 'utf8'),
          writeFile: async (path, content) => { await writeFile(path, content); },
          mkdir: async path => { await mkdir(path, { recursive: true }); },
        },
        commandRunner: { run: async command => {
          const child = Bun.spawn([command.command, ...command.args], { cwd: command.cwd, stdout: 'pipe', stderr: 'pipe' });
          const [exitCode, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
          return { exitCode, stdout, stderr };
        } },
      });
      const built = prebuilt ? { ...(prebuilt.viewEntry ? {viewEntry:resolve(outputDirectory,prebuilt.viewEntry)} : {}), ...(prebuilt.actionsEntry ? {actionsEntry:resolve(outputDirectory,prebuilt.actionsEntry)} : {}) }
        : await builder.build({ noteId: note.key, version: sourceHash, directory, outputDirectory: candidateOutput });
      const authored = JSON.parse(await readFile(resolve(directory, 'package.json'), 'utf8'));
      // Publications already carry their own source lock and verified runtime
      // closure. Never manufacture a second business graph from the build repo.
      const buildLock = prebuilt ? undefined : portableBusinessLock(await getRootLock(), authored, MANAGED_DEPENDENCIES, {workspaces:false});
      if (buildLock) assertPublicReleaseLock(buildLock);
      let contract: OfficialArtifact['contract'];
      if (built.actionsEntry) {
        const validation = Bun.spawn([process.env.WORKA_VALIDATION_NODE??'node',resolve(distribution,'validate-note-publication.mjs')],{stdin:'pipe',stdout:'pipe',stderr:'pipe'});
        validation.stdin.write(JSON.stringify({worker:{command:process.env.WORKA_VALIDATION_NODE??'node',workerEntry:resolve(distribution,'worker.js')},noteId:note.key,stateRef:`${note.key}:state`,
          candidate:{directory,version:sourceHash,sourceVersion:sourceHash,outputDirectory:candidateOutput,viewEntry:built.viewEntry,actionsEntry:built.actionsEntry}}));
        validation.stdin.end();
        const [code,stdout,stderr]=await Promise.all([validation.exited,new Response(validation.stdout).text(),new Response(validation.stderr).text()]);
        if(code!==0)throw Error(`Official note validation failed (${note.key}): ${stderr}`);
        contract=JSON.parse(stdout).contract;
      }
      if (!prebuilt) {
        // Compiler inputs never enter the release namespace. Reuse publication's
        // immutable byte/closure checks while keeping its transport metadata
        // separate from the original authoring source and provenance below.
        const frozen = await mkdtemp(resolve(stage, 'frozen-output-'));
        await copyPublication(directory, frozen, await readNotePublication(directory));
        await packagePublishedArtifact(directory, frozen);
        await copyPublishedOutput(frozen, outputDirectory, undefined, target);
      }
      await copyPublication(directory, resolve(noteOutputRoot, 'source'), await readNotePublication(directory));
      const manifest: OfficialArtifact = { templatePath: note.source.path, ...(buildLock && Object.keys(buildLock.packages).length ? {buildLock} : {}), capabilityAbi: NOTE_CAPABILITY_ABI, sourceHash, ...(contract ? {contract} : {}), ...(source ? { source } : {}), ...(built.viewEntry ? { viewEntry: basename(built.viewEntry) } : {}), ...(built.actionsEntry ? { actionsEntry: basename(built.actionsEntry) } : {}) };
      await writeFile(resolve(noteOutputRoot, 'artifact.json'), JSON.stringify(manifest));
      if (cacheEntry && cacheDirectory) {
        const tempCache = `${cacheEntry}.tmp-${crypto.randomUUID()}`;
        try {
          await cp(noteOutputRoot, tempCache, { recursive: true });
          await rm(cacheEntry, { recursive: true, force: true });
          await rename(tempCache, cacheEntry);
          const prefix = `${note.key}-`;
          for (const existing of await readdir(cacheDirectory).catch(() => [] as string[])) {
            if (existing.startsWith(prefix) && resolve(cacheDirectory, existing) !== cacheEntry && !existing.includes('.tmp-')) {
              await rm(resolve(cacheDirectory, existing), { recursive: true, force: true });
            }
          }
        } catch {
          await rm(tempCache, { recursive: true, force: true });
        }
      }
      console.log(`Built official note: ${note.key}`);
    };
    const workers = await Promise.allSettled(Array.from({ length: concurrency }, async () => {
      for (;;) {
        const index = next++;
        if (index >= notes.length) return;
        await buildOne(notes[index]!);
      }
    }));
    const failed = workers.find(worker => worker.status === 'rejected');
    if (failed?.status === 'rejected') throw failed.reason;
  } catch (error) {
    await rm(output, { recursive: true, force: true });
    throw error;
  } finally { await rm(stage, { recursive: true, force: true }); }
}
if (import.meta.main) await buildOfficial(resolve(import.meta.dir, '..'));
