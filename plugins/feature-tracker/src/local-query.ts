import { createHash } from 'node:crypto';
import { watch, type FSWatcher } from 'node:fs';
import { lstat, readFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { defaults, emptySnapshot, loadConfig, loadFeatures, message, parseFeature, repoKey, restoreSnapshot, type Config, type Snapshot } from '../runtime/scripts/core';
import { bodyPage, directoryPage } from '../runtime/scripts/paging';
import { projectFeature, projectTrackerSummary } from '../runtime/scripts/projection';
import { trackerViewPage } from '../runtime/scripts/view-page';
import { resourceState } from './resource-state';

async function loadLocalConfig(home: string): Promise<{ config: Config; mappingPath: string }> {
  let settings: Record<string, any>;
  try {
    settings = JSON.parse(await readFile(join(home, 'config.json'), 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { config: { ...defaults, repos: {}, targets: {} }, mappingPath: join(home, 'projects.json') };
    }
    throw error;
  }
  const mappingPath = settings.projectMap ? resolve(home, settings.projectMap) : join(home, 'projects.json');
  try {
    return { config: await loadConfig(home), mappingPath };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !settings.projectMap) {
      return { config: { ...defaults, ...settings, repos: {}, targets: {} }, mappingPath };
    }
    throw error;
  }
}

async function loadLocalFeatures(home: string, config: Config) {
  try {
    return await loadFeatures(home, config);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { features: [], errors: [] };
    throw error;
  }
}

async function loadLocalSnapshot(home: string): Promise<{ snapshot: Snapshot; runtimeError: string | null }> {
  try {
    const raw = JSON.parse(await readFile(join(home, 'snapshot.json'), 'utf8'));
    return { snapshot: restoreSnapshot(raw), runtimeError: null };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { snapshot: emptySnapshot(), runtimeError: null };
    return { snapshot: emptySnapshot(), runtimeError: `旧快照无法读取，将重新查询：${message(error)}` };
  }
}

export function attachLocalQueries(backend: any) {
  async function fullState() {
    const [{ config }, { snapshot, runtimeError }] = await Promise.all([
      loadLocalConfig(backend.home),
      loadLocalSnapshot(backend.home),
    ]);
    const { features, errors } = await loadLocalFeatures(backend.home, config);
    const context = {
      plugin: backend.resourceName,
      home: backend.home,
      guide: resolve(backend.root, 'runtime/SKILL.md'),
      cli: backend.cliEntry,
    };
    const nextSyncAt = snapshot.finishedAt ? Date.parse(snapshot.finishedAt) + config.intervalSeconds * 1000 : Date.now();
    const serverUrl = backend.serverUrl ?? `http://127.0.0.1:${config.port}`;
    return {
      config,
      rawFeatures: features,
      snapshot,
      state: {
        context,
        projects: Object.entries(config.repos).map(([id, repo]) => ({ id, name: repo.name ?? id })),
        home: backend.home,
        startedAt: snapshot.startedAt ?? new Date(0).toISOString(),
        syncing: false,
        nextSyncAt: new Date(nextSyncAt).toISOString(),
        runtimeError,
        finishedAt: snapshot.finishedAt,
        intervalSeconds: config.intervalSeconds,
        deployingIntervalSeconds: config.deployingIntervalSeconds,
        errors,
        features: features.map(feature => projectFeature(feature, config, snapshot)),
        serverUrl,
      },
      diagnostics: {
        syncing: false,
        runtimeError,
        nextSyncAt,
        ci: snapshot.ci ?? {},
      },
    };
  }

  async function readFeatureRecord(input: any, data: Awaited<ReturnType<typeof fullState>>) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('需要 feature id');
    const id = input.id;
    if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,127}$/i.test(id)) throw Error('无效的 feature id');
    if (data.state.errors.some((item: any) => item.error === `重复 feature id: ${id}`)) throw Error(`重复 feature id: ${id}`);
    const found = data.rawFeatures.find(item => item.id === id);
    if (!found) return { id, revision: null, record: null };
    const info = await lstat(found.file);
    if (!info.isFile()) throw Error('功能记录必须是普通文件');
    const text = await readFile(found.file, 'utf8');
    const parsed = parseFeature(text, found.file, data.config);
    if (parsed.id !== id) throw Error('功能记录 ID 与文件冲突');
    const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/.exec(text)!;
    return {
      id,
      revision: createHash('sha256').update(text).digest('hex'),
      registered: true,
      changed: false,
      record: {
        ...(parsed.execution ? { execution: parsed.execution } : {}),
        id,
        title: parsed.title,
        summary: parsed.summary,
        next: parsed.next,
        body: match[2]!,
        links: parsed.links.map(link => ({ repo: link.repo, branches: link.branches ?? [] })),
      },
    };
  }

  async function subscribe(_input: unknown, invalidate: () => void, context: { signal: AbortSignal }) {
    context.signal.throwIfAborted();
    if (backend.closed) throw Error('Feature Tracker 插件已卸载');
    const watchers: FSWatcher[] = [];
    const releaseObserve = backend.observe(invalidate, context.signal);
    const changed = (_event: string, file?: string | Buffer | null) => {
      const name = String(file ?? '');
      if (!name || ['config.json', 'projects.json', 'snapshot.json'].includes(name) || (name.startsWith('features') && name.endsWith('.md')) || name.endsWith('.md')) {
        invalidate();
      }
    };
    try {
      const { mappingPath } = await loadLocalConfig(backend.home).catch(() => ({ mappingPath: join(backend.home, 'projects.json') }));
      try {
        watchers.push(watch(backend.home, { recursive: true }, changed));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      if (resolve(dirname(mappingPath)) !== resolve(backend.home)) {
        try {
          watchers.push(watch(dirname(mappingPath), (_event, file) => {
            if (!file || String(file) === basename(mappingPath)) invalidate();
          }));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      }
      for (const watcher of watchers) watcher.on('error', () => invalidate());
      context.signal.throwIfAborted();
      return () => {
        releaseObserve();
        for (const watcher of watchers) watcher.close();
      };
    } catch (error) {
      releaseObserve();
      for (const watcher of watchers) watcher.close();
      throw error;
    }
  }

  const projections: Record<string, (input: any, data: Awaited<ReturnType<typeof fullState>>) => unknown> = {
    state: (_input, data) => ({ ...resourceState(data.state), serverUrl: data.state.serverUrl }),
    summary: (_input, data) => {
      const { summary, intervalMs } = projectTrackerSummary(data.rawFeatures, data.config, data.snapshot, data.state.errors, data.state.runtimeError);
      return { ...summary, serverUrl: data.state.serverUrl, pollIntervalMs: intervalMs };
    },
    diagnostics: (_input, data) => data.diagnostics,
    page: (input, data) => ({ ...trackerViewPage(data.state, input), serverUrl: data.state.serverUrl }),
    projects: (_input, data) => ({ items: data.state.projects }),
    directory: (input, data) => {
      if (data.state.errors.length) throw Error('功能目录存在解析错误，请先修复');
      const entries = data.rawFeatures.map(feature => ({
        id: feature.id,
        title: feature.title,
        summary: feature.summary,
        links: feature.links.map(link => ({ repo: link.repo, repository: repoKey(data.config.repos[link.repo]!), branches: link.branches ?? [] })),
      }));
      return directoryPage(entries, input?.search, input?.cursor);
    },
    feature: async (input, data) => readFeatureRecord(input, data),
    body: async (input, data) => {
      const result = await readFeatureRecord({ id: input?.id }, data);
      if (!result.record || !result.revision) throw Error('未找到功能记录');
      return bodyPage(input.id, result.record.body, result.revision, input?.cursor);
    },
    record: async (input, data) => {
      const result = await readFeatureRecord({ id: input?.id }, data);
      const entries = data.rawFeatures.map(feature => ({
        id: feature.id,
        title: feature.title,
        summary: feature.summary,
        links: feature.links.map(link => ({ repo: link.repo, repository: repoKey(data.config.repos[link.repo]!), branches: link.branches ?? [] })),
      }));
      const directory = directoryPage(entries, '', input?.existingCursor);
      const record = result.record && Buffer.byteLength(result.record.body) > 120_000
        ? { ...result.record, body: undefined, bodyRef: { query: 'featureBody', id: result.id, revision: result.revision } }
        : result.record;
      return {
        ...result,
        record,
        context: data.state.context,
        existingFeatures: directory.items,
        directoryErrors: data.state.errors,
        ...(directory.next ? { existingFeaturesNext: directory.next } : {}),
      };
    },
  };

  for (const [name, project] of Object.entries(projections)) {
    backend.resources[name].query = {
      subscribe,
      async load(input: any, context: { signal: AbortSignal }) {
        context.signal.throwIfAborted();
        if (backend.closed) throw Error('Feature Tracker 插件已卸载');
        const result = await project(input, await fullState());
        context.signal.throwIfAborted();
        return result;
      },
    };
  }
}
