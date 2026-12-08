import { randomUUID } from 'node:crypto';
import { link, lstat, mkdir, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { atomicJson, defaults, initialize, withProjectsLock } from '../runtime/scripts/core';

const FEATURE_FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.md$/;
const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---((?:\r?\n|$)[\s\S]*)$/;
const MAX_PORTABLE_FEATURES = 5000;
const MAX_PORTABLE_BYTES = 64 * 1024 * 1024;
const PORTABLE_NOTE_REF_PREFIX = '$workaNoteKey:';

export interface PortableTrackerFeature {
  text: string;
  execution?: { noteId: string; delegationId: string };
}

export interface PortableTrackerLedger {
  version: 1;
  config?: { intervalSeconds?: number; deployingIntervalSeconds?: number };
  projects?: {
    repos: Record<string, Record<string, unknown>>;
    targets: Record<string, Record<string, unknown>>;
  };
  features?: Record<string, PortableTrackerFeature>;
}

function isPlainObject(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isContainedIn(root: string, target: string): boolean {
  const rel = relative(resolve(root), resolve(target));
  return rel !== '' && !rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel);
}

function isPortableRepo(repo: unknown): repo is Record<string, unknown> {
  if (!isPlainObject(repo)) return false;
  if (repo.kind === 'local' || typeof repo.path === 'string') return false;
  return typeof repo.host === 'string' && typeof repo.owner === 'string' && typeof repo.name === 'string';
}

function resolveContainedMappingPath(home: string, settings: Record<string, unknown> | undefined): string {
  if (typeof settings?.projectMap === 'string' && settings.projectMap.trim() && !isAbsolute(settings.projectMap)) {
    const candidate = resolve(home, settings.projectMap);
    if (isContainedIn(home, candidate)) return candidate;
  }
  return join(home, 'projects.json');
}

// Only the initial lookup is optional. A later ENOENT means the ledger changed during export.
function ignoreMissing(error: NodeJS.ErrnoException): undefined {
  if (error.code === 'ENOENT') return undefined;
  throw error;
}

export async function exportTrackerHome(home: string, signal?: AbortSignal): Promise<PortableTrackerLedger | undefined> {
  signal?.throwIfAborted();
  const homeStat = await stat(home).catch(ignoreMissing);
  if (!homeStat?.isDirectory()) return undefined;
  const resolvedHome = await realpath(home);

  let settings: Record<string, unknown> | undefined;
  const configPath = join(resolvedHome, 'config.json');
  const cfgInfo = await lstat(configPath).catch(ignoreMissing);
  if (cfgInfo?.isFile()) {
    const rawConfig = JSON.parse(await readFile(configPath, 'utf8'));
    if (isPlainObject(rawConfig)) settings = rawConfig;
  }

  let portableConfig: PortableTrackerLedger['config'];
  if (settings) {
    const intervalSeconds = typeof settings.intervalSeconds === 'number' && settings.intervalSeconds >= 10 && settings.intervalSeconds !== defaults.intervalSeconds
      ? settings.intervalSeconds
      : undefined;
    const deployingIntervalSeconds = typeof settings.deployingIntervalSeconds === 'number' && settings.deployingIntervalSeconds >= 10 && settings.deployingIntervalSeconds !== defaults.deployingIntervalSeconds
      ? settings.deployingIntervalSeconds
      : undefined;
    if (intervalSeconds !== undefined || deployingIntervalSeconds !== undefined) {
      portableConfig = {
        ...(intervalSeconds !== undefined ? { intervalSeconds } : {}),
        ...(deployingIntervalSeconds !== undefined ? { deployingIntervalSeconds } : {}),
      };
    }
  }

  const portableRepos: Record<string, Record<string, unknown>> = {};
  const portableTargets: Record<string, Record<string, unknown>> = {};
  const mappingPath = resolveContainedMappingPath(resolvedHome, settings);
  const mappingInfo = await lstat(mappingPath).catch(ignoreMissing);
  if (mappingInfo?.isFile()) {
    const rawProjects = JSON.parse(await readFile(mappingPath, 'utf8'));
    if (isPlainObject(rawProjects)) {
      if (isPlainObject(rawProjects.repos)) {
        for (const [id, repo] of Object.entries(rawProjects.repos)) {
          if (isPortableRepo(repo)) portableRepos[id] = structuredClone(repo);
        }
      }
      if (isPlainObject(rawProjects.targets)) {
        for (const [id, target] of Object.entries(rawProjects.targets)) {
          if (!isPlainObject(target)) continue;
          if (typeof target.repo === 'string' && !Object.hasOwn(portableRepos, target.repo)) continue;
          portableTargets[id] = structuredClone(target);
        }
      }
    }
  }

  const features: Record<string, PortableTrackerFeature> = {};
  const featuresDir = join(resolvedHome, 'features');
  let totalBytes = 0;
  const dirInfo = await lstat(featuresDir).catch(ignoreMissing);
  if (dirInfo?.isDirectory()) {
    const names = (await readdir(featuresDir)).filter(name => FEATURE_FILE_NAME.test(name) && !name.includes('..')).sort();
    for (const name of names) {
      signal?.throwIfAborted();
      if (Object.keys(features).length >= MAX_PORTABLE_FEATURES) throw new Error('Feature Tracker 导出记录数量超过上限');
      const filePath = join(featuresDir, name);
      const fileInfo = await lstat(filePath);
      if (!fileInfo.isFile() || fileInfo.isSymbolicLink()) continue;
      const text = await readFile(filePath, 'utf8');
      totalBytes += Buffer.byteLength(text, 'utf8');
      if (totalBytes > MAX_PORTABLE_BYTES) throw new Error('Feature Tracker 导出内容大小超过上限');
      const match = FRONTMATTER.exec(text);
      let execution: PortableTrackerFeature['execution'];
      if (match) {
        try {
          const meta = parseYaml(match[1]!);
          if (
            isPlainObject(meta)
            && isPlainObject(meta.execution)
            && typeof meta.execution.noteId === 'string'
            && meta.execution.noteId.length > 0
            && typeof meta.execution.delegationId === 'string'
            && meta.execution.delegationId.length > 0
          ) {
            execution = { noteId: meta.execution.noteId, delegationId: meta.execution.delegationId };
          }
        } catch {}
      }
      features[name] = { text, ...(execution ? { execution } : {}) };
    }
  }

  const hasProjects = Object.keys(portableRepos).length > 0 || Object.keys(portableTargets).length > 0;
  const hasFeatures = Object.keys(features).length > 0;
  if (!portableConfig && !hasProjects && !hasFeatures) return undefined;

  return {
    version: 1,
    ...(portableConfig ? { config: portableConfig } : {}),
    ...(hasProjects ? { projects: { repos: portableRepos, targets: portableTargets } } : {}),
    ...(hasFeatures ? { features } : {}),
  };
}

function rewriteFeatureFrontmatterExecution(
  rawText: string,
  execution: PortableTrackerFeature['execution'],
): { id: string; text: string } {
  const match = FRONTMATTER.exec(rawText);
  if (!match) throw new Error('Feature 记录缺少有效 YAML frontmatter');
  const meta = parseYaml(match[1]!);
  if (!isPlainObject(meta) || typeof meta.id !== 'string' || !meta.id || typeof meta.title !== 'string' || !meta.title) {
    throw new Error('Feature 记录缺少有效的 id 或 title');
  }
  if (!execution) {
    return { id: meta.id, text: rawText };
  }
  const resolvedNoteId = execution.noteId;
  if (resolvedNoteId.startsWith(PORTABLE_NOTE_REF_PREFIX)) {
    const { execution: _unresolved, ...withoutExec } = meta;
    return { id: meta.id, text: `---\n${stringifyYaml(withoutExec).trimEnd()}\n---${match[2]!}` };
  }
  if (isPlainObject(meta.execution) && meta.execution.noteId === resolvedNoteId && meta.execution.delegationId === execution.delegationId) {
    return { id: meta.id, text: rawText };
  }
  const updatedMeta = { ...meta, execution: { noteId: resolvedNoteId, delegationId: execution.delegationId } };
  return { id: meta.id, text: `---\n${stringifyYaml(updatedMeta).trimEnd()}\n---${match[2]!}` };
}

export async function importTrackerHome(home: string, raw: unknown, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  if (!isPlainObject(raw) || raw.version !== 1) throw new Error('无效的 Feature Tracker 导入数据格式');

  const existingLink = await lstat(home).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return undefined;
    throw err;
  });
  let resolvedHome: string;
  if (existingLink?.isSymbolicLink()) {
    const targetInfo = await stat(home).catch(() => undefined);
    if (!targetInfo?.isDirectory()) throw new Error('Feature Tracker 数据目录符号链接目标无效');
    resolvedHome = await realpath(home);
  } else {
    await mkdir(home, { recursive: true });
    const homeInfo = await lstat(home);
    if (!homeInfo.isDirectory() || homeInfo.isSymbolicLink()) throw new Error('Feature Tracker 数据目录无效');
    resolvedHome = await realpath(home);
  }
  await initialize(resolvedHome);

  if (isPlainObject(raw.config)) {
    const configPath = join(resolvedHome, 'config.json');
    const existingCfg = await readFile(configPath, 'utf8').then(text => JSON.parse(text)).catch(() => ({}));
    if (isPlainObject(existingCfg)) {
      let changed = false;
      const nextCfg: Record<string, unknown> = { ...existingCfg };
      if (typeof raw.config.intervalSeconds === 'number' && raw.config.intervalSeconds >= 10 && nextCfg.intervalSeconds === defaults.intervalSeconds) {
        nextCfg.intervalSeconds = raw.config.intervalSeconds;
        changed = true;
      }
      if (typeof raw.config.deployingIntervalSeconds === 'number' && raw.config.deployingIntervalSeconds >= 10 && nextCfg.deployingIntervalSeconds === defaults.deployingIntervalSeconds) {
        nextCfg.deployingIntervalSeconds = raw.config.deployingIntervalSeconds;
        changed = true;
      }
      if (changed) await atomicJson(configPath, nextCfg);
    }
  }

  if (isPlainObject(raw.projects)) {
    await withProjectsLock(resolvedHome, async () => {
      const projectsPath = join(resolvedHome, 'projects.json');
      const existingProjects = JSON.parse(await readFile(projectsPath, 'utf8'));
      const currentRepos = isPlainObject(existingProjects?.repos) ? existingProjects.repos : {};
      const currentTargets = isPlainObject(existingProjects?.targets) ? existingProjects.targets : {};
      const incomingRepos: Record<string, unknown> = {};
      if (isPlainObject(raw.projects.repos)) {
        for (const [id, repo] of Object.entries(raw.projects.repos)) {
          if (!id || id === '__proto__' || id === 'constructor' || id === 'prototype') continue;
          if (isPortableRepo(repo)) incomingRepos[id] = structuredClone(repo);
        }
      }
      const mergedRepos = { ...incomingRepos, ...currentRepos };
      const incomingTargets: Record<string, unknown> = {};
      if (isPlainObject(raw.projects.targets)) {
        for (const [id, target] of Object.entries(raw.projects.targets)) {
          if (!id || id === '__proto__' || id === 'constructor' || id === 'prototype' || !isPlainObject(target)) continue;
          if (typeof target.repo === 'string' && !Object.hasOwn(mergedRepos, target.repo)) continue;
          incomingTargets[id] = structuredClone(target);
        }
      }
      const mergedTargets = { ...incomingTargets, ...currentTargets };
      await atomicJson(projectsPath, {
        ...(isPlainObject(existingProjects) ? existingProjects : {}),
        repos: mergedRepos,
        targets: mergedTargets,
      });
    });
  }

  if (isPlainObject(raw.features)) {
    const entries = Object.entries(raw.features);
    if (entries.length > MAX_PORTABLE_FEATURES) throw new Error('Feature Tracker 导入记录数量超过上限');
    const featuresDir = join(resolvedHome, 'features');
    const dirInfo = await lstat(featuresDir);
    if (!dirInfo.isDirectory() || dirInfo.isSymbolicLink()) throw new Error('Feature Tracker features 目录无效');

    const existingIds = new Set<string>();
    const existingFiles = new Set(await readdir(featuresDir));
    for (const name of existingFiles) {
      if (!name.endsWith('.md')) continue;
      // An unreadable file may own an incoming ID under a different filename.
      const text = await readFile(join(featuresDir, name), 'utf8').catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'EISDIR') return '';
        throw error;
      });
      const match = FRONTMATTER.exec(text);
      if (!match) continue;
      try {
        const meta = parseYaml(match[1]!);
        if (isPlainObject(meta) && typeof meta.id === 'string' && meta.id) existingIds.add(meta.id);
      } catch {}
    }

    let totalBytes = 0;
    for (const [fileName, rawEntry] of entries) {
      signal?.throwIfAborted();
      if (!FEATURE_FILE_NAME.test(fileName) || fileName.includes('..')) {
        throw new Error(`无效的 Feature 文件名：${fileName}`);
      }
      const rawText = typeof rawEntry === 'string'
        ? rawEntry
        : isPlainObject(rawEntry) && typeof rawEntry.text === 'string'
          ? rawEntry.text
          : undefined;
      if (rawText === undefined) throw new Error(`无效的 Feature 记录内容：${fileName}`);
      totalBytes += Buffer.byteLength(rawText, 'utf8');
      if (totalBytes > MAX_PORTABLE_BYTES) throw new Error('Feature Tracker 导入内容大小超过上限');

      const execution = isPlainObject(rawEntry)
        && isPlainObject(rawEntry.execution)
        && typeof rawEntry.execution.noteId === 'string'
        && typeof rawEntry.execution.delegationId === 'string'
        ? { noteId: rawEntry.execution.noteId, delegationId: rawEntry.execution.delegationId }
        : undefined;

      const prepared = rewriteFeatureFrontmatterExecution(rawText, execution);
      if (existingFiles.has(fileName) || existingIds.has(prepared.id)) continue;

      const dest = join(featuresDir, fileName);
      const temp = `${dest}.${randomUUID()}.tmp`;
      try {
        await writeFile(temp, prepared.text, 'utf8');
        // A local save can claim this name after the scan. On EEXIST, retry with fresh names and IDs.
        await link(temp, dest);
      } finally {
        await rm(temp, { force: true }).catch(() => {});
      }
      existingFiles.add(fileName);
      existingIds.add(prepared.id);
    }
  }
}

export async function importTrackerPayload(
  home: string,
  content: unknown,
  allowedNoteKeys?: ReadonlySet<string>,
  signal?: AbortSignal,
): Promise<void> {
  if (!isPlainObject(content) || content.version !== 1) {
    throw new Error('无效的 Feature Tracker 导入数据格式');
  }
  if (isPlainObject(content.notes)) {
    for (const [noteKey, ledger] of Object.entries(content.notes)) {
      if (allowedNoteKeys && allowedNoteKeys.size > 0 && !allowedNoteKeys.has(noteKey)) continue;
      await importTrackerHome(home, ledger, signal);
    }
    return;
  }
  await importTrackerHome(home, content, signal);
}
