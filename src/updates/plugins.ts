import type { NativePluginEntry } from '../harness';
import { pluginManifest } from '../../skills/workbench/scripts/plugin-manifest.mjs';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { readPluginReceipt } from './plugin-receipt';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { UpdateItem } from './types';

const workaPackageName = (name: string) => /^(?:@dsh-workbench\/|dsh-worka-)/.test(name);
export async function isWorkaPlugin(root: string, manifest: { name?: string; worka?: unknown; peerDependencies?: Record<string, string> }): Promise<boolean> {
  if (/^@deepseek-ai\//.test(manifest.name ?? '')) return false;
  if (manifest.worka || workaPackageName(manifest.name ?? '') || Object.keys(manifest.peerDependencies ?? {}).some(name => /^(?:@[^/]+\/)?worka$/.test(name))) return true;
  try { const spec = JSON.parse(await readFile(resolve(root, 'worka.json'), 'utf8')); return typeof spec.title === 'string' && Array.isArray(spec.files); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
}

export type PluginEntry = NativePluginEntry;
export interface PluginMetadata { id: string; title: string; icon?: UpdateItem['icon']; capabilities?: string[] }
export interface DiscoveredPlugin { entry: PluginEntry; root: string; manifest: { name: string; version?: string }; metadata?: PluginMetadata }
const disabled = (entry: PluginEntry) => entry.disabled ?? entry.options.disabled ?? false;
const rank = (entry: PluginEntry) => entry.id.startsWith('installed:') ? 2 : disabled(entry) ? 1 : 0;

/** Current package metadata supplies identity even after an immutable runtime moves. */
async function pluginMetadata(root: string, manifest: {name: string; version?: string}): Promise<PluginMetadata | undefined> {
  try {
    const value = JSON.parse(await readFile(resolve(root, 'worka.json'), 'utf8'));
    if (value.schemaVersion === 1) {
      const spec = pluginManifest(value);
      if (spec.backend) {
        if (spec.backend.packageName !== manifest.name) throw new Error('后台元数据与包身份不一致');
        return { id: spec.id, title: spec.title, icon: spec.icon, capabilities: spec.capabilities };
      }
    }
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  try {
    const file = resolve(root, 'worka-extension.json');
    if (!(await lstat(file)).isFile()) throw new Error('后台发布元数据必须是普通文件');
    const spec = JSON.parse(await readFile(file, 'utf8'));
    if (spec.schemaVersion !== 1 || spec.packageName !== manifest.name || spec.version !== manifest.version
      || !Array.isArray(spec.capabilities) || spec.capabilities.some((name: unknown) => typeof name !== 'string')) throw new Error('后台发布元数据与包身份不一致');
    return { id: manifest.name, title: manifest.name, capabilities: spec.capabilities };
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}

/** Use the composed loader tree, including disabled entries and local patch plugins. */
export async function discoverPlugins(entries: Iterable<PluginEntry>, workaRoot: string): Promise<Array<DiscoveredPlugin | UpdateItem>> {
  const results: Array<DiscoveredPlugin | UpdateItem> = [];
  const hostRoot = await realpath(workaRoot).catch(() => resolve(workaRoot));
  const discovered = [...entries];
  const profiles = new Set<string>();
  for (const entry of discovered.slice()) {
    const base = entry.ctx.baseUrl;
    if (!base) continue;
    let directory = dirname(base.startsWith('file:') ? fileURLToPath(base) : base);
    while (!profiles.has(directory)) {
      try {
        const manifest = JSON.parse(await readFile(resolve(directory, 'package.json'), 'utf8'));
        if (manifest.dsh?.profile) {
          profiles.add(directory);
          for (const name of Object.keys(manifest.dependencies ?? {})) discovered.push({
            id: `installed:${name}`, options: { name }, ctx: { baseUrl: pathToFileURL(resolve(directory, 'package.json')).href },
          });
          break;
        }
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      if (dirname(directory) === directory) break;
      directory = dirname(directory);
    }
  }
  // Installed-but-disabled history remains visible; only the current enabled
  // loader entries identify a runtime that can actually be replaced.
  for (const entry of discovered.sort((a,b)=>rank(a)-rank(b))) {
    if (entry.options.group) continue;
    const specifier = entry.options.name;
    let root: string | undefined;
    try {
      const base = entry.ctx.baseUrl ?? pathToFileURL(resolve('package.json')).href;
      const filename = specifier.startsWith('file:') ? fileURLToPath(specifier) : createRequire(base).resolve(specifier);
      let path = dirname(filename);
      while (true) {
        try { await readFile(resolve(path, 'package.json')); root = path; break; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
        if (dirname(path) === path) break;
        path = dirname(path);
      }
      if (!root) throw new Error('未找到插件安装信息');
      root = await realpath(root);
      const manifest = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'));
      if (/^@deepseek-ai\//.test(manifest.name ?? '') || root === hostRoot) continue;
      const metadata = await pluginMetadata(root, manifest);
      if (!metadata && !await isWorkaPlugin(root, manifest)) continue;
      results.push({ entry, root, manifest, metadata });
    } catch (error) {
      if (!workaPackageName(specifier) && !workaPackageName(entry.id)) continue;
      results.push({ id: `plugin-entry:${entry.id}`, kind: 'plugin', name: specifier,
        status: 'no-source', error: error instanceof Error ? error.message : String(error) });
    }
  }
  return results;
}

/** Runtime inventory consumes current metadata and host-owned receipts only. */
export async function installedPlugins(entries: Iterable<PluginEntry>, workaRoot: string, dataRoot?: string): Promise<UpdateItem[]> {
  const rows = new Map<string, UpdateItem>();
  for (const found of await discoverPlugins(entries, workaRoot)) {
    if (!('entry' in found)) { rows.set(found.id, found); continue; }
    const { entry, root, manifest } = found;
    try {
      const receipt = dataRoot ? await readPluginReceipt(dataRoot, root, manifest.name) : undefined;
      const metadata = found.metadata ?? receipt?.metadata;
      const id = `plugin:${metadata?.id ?? manifest.name ?? entry.id}:backend`;
      if (rows.has(id)) { if (!entry.id.startsWith('installed:') && !disabled(entry)) rows.get(id)!.plugin?.entryIds.push(entry.id); continue; }
      rows.set(id, { id, kind: 'plugin', name: metadata?.title ?? manifest.name ?? entry.id,
        ...(metadata ? { icon: metadata.icon, capabilities: metadata.capabilities } : {}),
        current: manifest.version, status: 'current',
        ...(receipt?.source ? { source: receipt.source } : {}),
        plugin: { packageName: manifest.name, directory: root, entryIds: entry.id.startsWith('installed:') || disabled(entry) ? [] : [entry.id], registry: false, hostManaged: false,
          ...(receipt?.originCommit ? { originCommit: receipt.originCommit } : {}) },
      });
    } catch (error) {
      rows.set(`plugin-entry:${entry.id}`, { id: `plugin-entry:${entry.id}`, kind: 'plugin', name: manifest.name,
        status: 'no-source', error: error instanceof Error ? error.message : String(error) });
    }
  }
  return [...rows.values()];
}
