import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, realpath } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { writeFileAtomic } from '../atomic-file';
import type { PluginMetadata } from './plugins';
import type { RepositorySource } from './types';
import { parseRepositorySource } from './repository-source';
import { repositoryHost } from './sources';
import { pluginManifest } from '../../skills/workbench/scripts/plugin-manifest.mjs';

export interface PluginOrigin extends RepositorySource { commit: string }
/** Explicit local installation provenance, never a claim about current source bytes. */
export function pluginOrigin(value: PluginOrigin): PluginOrigin {
  if (!value || typeof value.repository !== 'string' || typeof value.commit !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(value.commit)) throw new Error('后台来源需要完整 Git commit');
  if (value.ref !== undefined && typeof value.ref !== 'string' || value.pinned !== undefined && typeof value.pinned !== 'boolean') throw new Error('无效后台更新来源');
  repositoryHost(value.repository);
  const source = parseRepositorySource(value);
  return { ...source, ...(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(source.ref!) ? { pinned: true } : {}), commit: value.commit.toLowerCase() };
}

export interface InstalledPluginReceipt {
  schemaVersion: 2;
  kind: 'installed-backend';
  directory: string;
  packageName: string;
  packageHash: string;
  metadata: PluginMetadata;
  /** Historical installation evidence, never a claim about the current working tree. */
  originCommit: string;
  /** Selected upstream for discovery; originCommit stays historical evidence. */
  source?: RepositorySource;
}
const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
export const pluginReceiptFile = (dataRoot: string, directory: string) => resolve(dataRoot, 'updates/plugin-receipts', `${hash(directory)}.json`);

/** Missing is distinct from malformed; invalid receipts fail closed. */
export async function loadPluginReceipt(dataRoot: string, directory: string): Promise<InstalledPluginReceipt | undefined> {
  const file = pluginReceiptFile(dataRoot, directory);
  let value: InstalledPluginReceipt;
  try {
    if (!(await lstat(file)).isFile()) throw new Error('后台安装回执必须是普通文件');
    value = JSON.parse(await readFile(file, 'utf8'));
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
  const metadata = value.metadata;
  if (value.schemaVersion !== 2 || value.kind !== 'installed-backend' || value.directory !== directory
    || typeof value.packageName !== 'string' || !value.packageName || !/^[a-f0-9]{64}$/.test(value.packageHash)
    || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value.originCommit) || !metadata || typeof metadata.id !== 'string' || !/^[a-z0-9][a-z0-9._-]*$/.test(metadata.id)
    || typeof metadata.title !== 'string' || !metadata.title.trim()
    || metadata.icon !== undefined && (!metadata.icon || !['emoji', 'svg'].includes(metadata.icon.type)
      || metadata.icon.type === 'emoji' && typeof metadata.icon.value !== 'string'
      || metadata.icon.type === 'svg' && typeof metadata.icon.src !== 'string')
    || metadata.capabilities !== undefined && (!Array.isArray(metadata.capabilities) || metadata.capabilities.some(name => typeof name !== 'string')))
    throw new Error('无效后台安装回执');
  if (value.source !== undefined) {
    if (!value.source || typeof value.source.repository !== 'string' || value.source.ref !== undefined && typeof value.source.ref !== 'string'
      || value.source.pinned !== undefined && typeof value.source.pinned !== 'boolean') throw new Error('无效后台更新来源');
    repositoryHost(value.source.repository);
    const source = parseRepositorySource(value.source);
    if (source.repository !== value.source.repository || source.ref !== value.source.ref) throw new Error('无效后台更新来源');
  }
  return value;
}

export async function readPluginReceipt(dataRoot: string, directory: string, packageName: string): Promise<InstalledPluginReceipt | undefined> {
  const receipt = await loadPluginReceipt(dataRoot, directory);
  if (receipt && receipt.packageName === packageName && await realpath(directory) === receipt.directory
    && hash(await readFile(resolve(directory, 'package.json'))) === receipt.packageHash) return receipt;
}

export async function recordPluginReceipt(dataRoot: string, directory: string, packageName: string, metadata: PluginMetadata, originCommit: string, source?: RepositorySource) {
  const receipt: InstalledPluginReceipt = { schemaVersion: 2, kind: 'installed-backend', directory: await realpath(directory), packageName,
    packageHash: hash(await readFile(resolve(directory, 'package.json'))), metadata, originCommit, ...(source ? { source } : {}) };
  const file = pluginReceiptFile(dataRoot, receipt.directory);
  await mkdir(dirname(file), { recursive: true });
  await writeFileAtomic(file, JSON.stringify(receipt));
}

/** Approved local imports record their selected origin directly. */
export async function recordImportedPluginSource(dataRoot: string, directory: string, packageName: string, input: PluginOrigin) {
  const { commit, ...source } = pluginOrigin(input);
  const manifest = pluginManifest(JSON.parse(await readFile(resolve(directory, 'worka.json'), 'utf8')));
  if (manifest.backend?.packageName !== packageName) throw new Error('后台来源与导入包身份不一致');
  await recordPluginReceipt(dataRoot, directory, packageName, { id: manifest.id, title: manifest.title,
    icon: manifest.icon, capabilities: manifest.capabilities }, commit, source);
}
