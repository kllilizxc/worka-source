import { cp, lstat, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { PUBLICATION_SOURCE_FILE, isPrivateSourcePath, isPublicationSourcePath, parseNotePublication, publicationFileAliases, readNotePublication } from '../note-publication';
import { publicationHash, sourceReceiptCapabilities } from '../published-note-source';
import { PREBUILT, readPublishedArtifact } from '../runtime/published-artifact';
import { binaryToken, sourceFingerprint, sourceTextFiles } from './source-tree';
import { updateNoteSource } from './publication-source';
import { loadBaseAndTargetRevisions, loadTargetRevision, revisionPublicationHash, type SourceDownload } from './note-revision';
import { mergeUpdate } from '../../skills/workbench/scripts/merge-update.mjs';
import type { UpdateConfig, UpdateEntry } from './types';
export type { SourceDownload } from './note-revision';

export const PRIVATE_BODY = '<private: kept from the local copy>';
export function redactPrivate(files: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(files).map(([path, content]) => [path, isPrivateSourcePath(path) ? PRIVATE_BODY : content]));
}

async function copyPrivateFiles(sourceRoot: string, targetRoot: string, prefix = '') {
  const entries = await readdir(sourceRoot, { withFileTypes: true }).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  });
  for (const entry of entries) {
    if (!prefix && ['.git', 'node_modules', '.sdk', '.build', 'output', '.browser-profile', 'worka-prebuilt'].includes(entry.name)) continue;
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const from = resolve(sourceRoot, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      await copyPrivateFiles(from, targetRoot, rel);
      continue;
    }
    if (entry.isFile() && isPrivateSourcePath(rel)) {
      const to = resolve(targetRoot, rel);
      await mkdir(dirname(to), { recursive: true });
      await writeFile(to, await readFile(from), { mode: (await lstat(from)).mode & 0o777 });
    }
  }
}

function candidateChildPath(root: string, name: string) {
  if (!name || name.includes('\\') || name.startsWith('/')
    || name.split('/').some(part => !part || ['..', '.', 'node_modules', '.git', '.sdk', '.build', 'output'].includes(part))) {
    throw new Error('无效候选源码路径');
  }
  return resolve(root, name);
}

const stripPrebuiltFiles = (value: string) => {
  const parsed = JSON.parse(value);
  const files = parseNotePublication(parsed).files.filter(file => !file.startsWith(PREBUILT));
  return JSON.stringify({ ...parsed, files }, null, 2);
};

async function maybeCopyMatchingPrebuilt(incoming: { artifactDirectory?: string; prebuiltFiles?: string[] }, candidate: string): Promise<boolean> {
  if (!incoming.artifactDirectory || !incoming.prebuiltFiles?.length) return false;
  const fingerprint = await sourceFingerprint(incoming.artifactDirectory);
  const artifact = await readPublishedArtifact(incoming.artifactDirectory);
  if (artifact.sourceHash !== await publicationHash(candidate)) return false;
  await cp(resolve(incoming.artifactDirectory, PREBUILT), resolve(candidate, PREBUILT), { recursive: true });
  if (await sourceFingerprint(incoming.artifactDirectory) !== fingerprint) throw new Error('复制期间已验证发布产物已变化');
  const definition = await readNotePublication(candidate);
  await writeFile(resolve(candidate, 'worka-note.json'), JSON.stringify({
    ...definition,
    files: [...definition.files.filter(file => !file.startsWith(PREBUILT)), ...incoming.prebuiltFiles],
  }, null, 2));
  await readPublishedArtifact(candidate);
  return true;
}

async function hasNonDirectoryEntry(dir: string): Promise<boolean> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) return true;
    if (await hasNonDirectoryEntry(resolve(dir, entry.name))) return true;
  }
  return false;
}

/** Stage an immutable update candidate from the target revision while preserving local private files (and three-way merging customized tag subscribers). */
export async function prepareUpdate(
  root: string,
  config: UpdateConfig,
  item: UpdateEntry,
  localSource: string,
  environment?: NodeJS.ProcessEnv,
  download?: SourceDownload,
  signal?: AbortSignal,
): Promise<{ directory: string; candidateDirectory: string; targetSourceHash: string; prebuilt: boolean; conflicts: string[]; issues: string[] }> {
  item = structuredClone(item);
  const localPrebuilt = await lstat(resolve(localSource, PREBUILT)).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  });
  if (localPrebuilt) {
    const hasPrebuiltContent = !localPrebuilt.isDirectory() || localPrebuilt.isSymbolicLink()
      || await hasNonDirectoryEntry(resolve(localSource, PREBUILT));
    if (hasPrebuiltContent) {
      try {
        if (!localPrebuilt.isDirectory() || localPrebuilt.isSymbolicLink()) throw new Error('冻结产物必须是普通目录');
        await readPublishedArtifact(localSource, undefined, { allowSourceChanges: true });
      } catch (cause) {
        throw new Error('本地冻结产物完整性检查失败，保留原文件并核对', { cause });
      }
    }
  }

  const directory = resolve(item.recoveryPath!, 'prepared');
  const candidate = resolve(directory, 'candidate');

  const hasCustomBase = Boolean(
    item.customized
    && item.current
    && item.current !== item.target
    && (item.official ? /^[a-f0-9]{64}$/.test(item.current) : /^[a-f0-9]{40,64}$/i.test(item.current)),
  );
  const { base: baseRev, incoming } = hasCustomBase
    ? await loadBaseAndTargetRevisions(root, config, item, environment, download, signal)
    : { base: undefined, incoming: await loadTargetRevision(root, config, item, environment, download, signal) };
  for (const path of [...Object.keys(incoming.text), ...Object.keys(incoming.assets)].filter(name => publicationFileAliases(name, 'worka-source.json'))) {
    sourceReceiptCapabilities(JSON.parse(incoming.text[path] ?? incoming.assets[path]!.toString('utf8')));
  }
  const targetSourceHash = item.official ? item.target! : await revisionPublicationHash(incoming);
  const origin = JSON.stringify(updateNoteSource(item, targetSourceHash), null, 2) + '\n';
  if (hasCustomBase) {
    const localList = await sourceTextFiles(localSource, undefined, { unbounded: true, includePrivate: false, includeBinary: true });
    const localFiles: Record<string, string> = Object.fromEntries(
      localList
        .filter(file => !isPublicationSourcePath(file.path) && !file.path.startsWith(PREBUILT))
        .map(file => [file.path, file.content]),
    );
    if (localFiles['worka-note.json']) localFiles['worka-note.json'] = stripPrebuiltFiles(localFiles['worka-note.json']);
    sourceReceiptCapabilities(JSON.parse(localFiles['worka-source.json'] ?? '{}'));

    const base: Record<string, string> = baseRev ? { ...baseRev.text } : {};
    const theirs: Record<string, string> = { ...incoming.text };
    const binaryByToken: Record<string, Buffer> = {};
    for (const [files, binaries] of [...(baseRev ? [[base, baseRev.assets] as const] : []), [theirs, incoming.assets] as const]) {
      for (const [path, bytes] of Object.entries(binaries)) {
        const token = binaryToken(bytes);
        files[path] = token;
        binaryByToken[token] = bytes;
      }
    }
    for (const entry of localList) {
      if (entry.content.startsWith('\0sha256:') && !binaryByToken[entry.content]) {
        const raw = await readFile(resolve(localSource, entry.path)).catch(() => undefined);
        if (raw) binaryByToken[entry.content] = raw;
      }
    }

    const authoredReceipt = [...Object.keys(base), ...Object.keys(localFiles), ...Object.keys(theirs)].some(path => publicationFileAliases(path, 'worka-source.json'));
    const definitions = [base, localFiles, theirs].map(files => files['worka-note.json'] && JSON.parse(files['worka-note.json']));
    const lists = definitions.every(Boolean) ? definitions.map(definition => definition.files as string[]) : undefined;
    const hadLocalOnDisk = new Set(Object.keys(localFiles));
    if (lists) {
      const [before, ours, next] = lists.map(list => new Set(list));
      for (const path of before!) {
        if (!ours!.has(path)) delete localFiles[path];
        if (!next!.has(path)) delete theirs[path];
      }
      for (const [index, files] of [base, localFiles, theirs].entries()) {
        files['worka-note.json'] = JSON.stringify({ ...definitions[index], files: [] }, null, 2);
      }
    }

    const merged = mergeUpdate(base, localFiles, theirs, { includeSourceReceipt: authoredReceipt });
    if (lists) {
      const [before, ours, next] = lists.map(list => new Set(list));
      const mergedPaths = new Set(merged.files.map((file: { path: string }) => file.path));
      const conflictPaths = new Set<string>(merged.conflicts);
      const deletedPaths = new Set<string>(merged.deleteFiles);
      for (const path of before!) {
        if (!mergedPaths.has(path) && !conflictPaths.has(path) && hadLocalOnDisk.has(path) && !deletedPaths.has(path)) {
          merged.deleteFiles.push(path);
          deletedPaths.add(path);
        }
      }
      const files = [...new Set(lists.flat())].filter(path => {
        if (deletedPaths.has(path)) return false;
        if (mergedPaths.has(path) || conflictPaths.has(path)) return true;
        const baseHas = before!.has(path), localHas = ours!.has(path), incomingHas = next!.has(path);
        const preferred = localHas === baseHas ? incomingHas : localHas;
        return preferred && (localHas ? hadLocalOnDisk.has(path) : path in theirs);
      });
      const definition = merged.files.find((file: { path: string; content: string }) => file.path === 'worka-note.json');
      if (definition) {
        try {
          definition.content = JSON.stringify({ ...JSON.parse(definition.content), files }, null, 2);
        } catch {
          merged.files.splice(merged.files.indexOf(definition), 1);
          merged.conflicts.push('worka-note.json');
        }
      }
      for (const [index, filesMap] of [base, localFiles, theirs].entries()) {
        filesMap['worka-note.json'] = JSON.stringify(definitions[index], null, 2);
      }
    }

    await rm(candidate, { recursive: true, force: true });
    await mkdir(candidate, { recursive: true });
    await copyPrivateFiles(localSource, candidate);

    // Resolved files already form the merged tree. Only conflicts need a starting copy for adaptation.
    const conflictFiles = merged.conflicts.map(path => ({ path, content: localFiles[path] ?? theirs[path] }));
    for (const { path, content } of [...merged.files, ...conflictFiles]) {
      if (isPublicationSourcePath(path) || path.startsWith(PREBUILT)) continue;
      const target = candidateChildPath(candidate, path);
      await mkdir(dirname(target), { recursive: true });
      const binary = binaryByToken[content];
      if (binary) await writeFile(target, binary);
      else await writeFile(target, content);
    }

    await writeFile(resolve(directory, 'comparison.json'), JSON.stringify({
      base: redactPrivate(base),
      local: redactPrivate(localFiles),
      incoming: redactPrivate(theirs),
    }, null, 2));
    await writeFile(resolve(directory, 'merge.json'), JSON.stringify({
      files: merged.files.map((file: { path: string; content: string }) => isPrivateSourcePath(file.path) ? { ...file, content: PRIVATE_BODY } : file),
      deleteFiles: merged.deleteFiles,
      conflicts: merged.conflicts,
      issues: [],
    }, null, 2));

    let prebuilt = false;
    if (merged.conflicts.length === 0) {
      prebuilt = await maybeCopyMatchingPrebuilt(incoming, candidate);
    }
    await writeFile(resolve(candidate, PUBLICATION_SOURCE_FILE), origin);
    return { directory, candidateDirectory: candidate, targetSourceHash, prebuilt, conflicts: merged.conflicts, issues: [] };
  }

  await rm(candidate, { recursive: true, force: true });
  await mkdir(candidate, { recursive: true });
  await copyPrivateFiles(localSource, candidate);
  for (const [path, content] of Object.entries(incoming.text)) {
    const target = candidateChildPath(candidate, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content);
  }
  for (const [path, bytes] of Object.entries(incoming.assets)) {
    const target = candidateChildPath(candidate, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, bytes);
  }
  const prebuilt = await maybeCopyMatchingPrebuilt(incoming, candidate);
  await writeFile(resolve(candidate, PUBLICATION_SOURCE_FILE), origin);
  return { directory, candidateDirectory: candidate, targetSourceHash, prebuilt, conflicts: [], issues: [] };
}
