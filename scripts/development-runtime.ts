import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { basename, delimiter, dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { NOTE_CAPABILITY_ABI } from '../sdk/runtime/src/contracts';
import { AgentRuntimes } from '../apps/desktop/src/agent-runtimes';
import { codexRuntimeSpec } from '../apps/desktop/src/codex-runtime';
import { auditConnectionClient, prepareConnectionClient } from '../apps/desktop/scripts/prepare-connection-client';

interface Entry {
  id: string;
  name?: string;
  disabled?: boolean;
  config?: unknown;
  group?: boolean;
  [key: string]: unknown;
}
interface Patch extends Partial<Entry> { insert?: Entry[] }

function isCodexRelayEntry(entry: Entry): boolean {
  if (entry.name === 'relay-dsh-plugin-codex' || ['relay-codex', 'relay-codex-host'].includes(entry.id)) return true;
  if (typeof entry.name !== 'string') return false;
  let path: string | undefined;
  if (entry.name.startsWith('file://')) {
    try { path = fileURLToPath(entry.name); } catch { return false; }
  } else if (isAbsolute(entry.name)) {
    path = entry.name;
  }
  if (!path) return false;
  let directory = dirname(path);
  while (true) {
    const manifest = resolve(directory, 'package.json');
    if (existsSync(manifest)) {
      try {
        const name = JSON.parse(readFileSync(manifest, 'utf8')).name;
        if (typeof name === 'string') return name === 'relay-dsh-plugin-codex';
      } catch { return false; }
    }
    const parent = dirname(directory);
    if (parent === directory) return false;
    directory = parent;
  }
}

export function developmentCodexPatches(profile: Entry[], command: string): Patch[] {
  const patches: Patch[] = [];
  for (const entry of profile) {
    if (entry.disabled) continue;
    if (entry.group && Array.isArray(entry.config)) patches.push(...developmentCodexPatches(entry.config, command));
    else if (isCodexRelayEntry(entry)) {
      const config = entry.config && typeof entry.config === 'object' && !Array.isArray(entry.config) ? entry.config : {};
      patches.push({ id: entry.id, config: { ...config, codexCommand: command } });
    }
  }
  return patches;
}

/** Pick a supported Node already on PATH, keeping an explicit DSH_NODE authoritative. */
export function resolveDevelopmentNode(configured = process.env.DSH_NODE, path = process.env.PATH ?? '', probe = (node: string) => {
  const result = Bun.spawnSync([node, '-p', 'process.versions.node'], { stdout: 'pipe', stderr: 'ignore' });
  return result.exitCode === 0 ? Number(result.stdout.toString().trim().split('.')[0]) : 0;
}): string {
  const candidates = configured ? [configured] : [...new Set(path.split(delimiter).filter(Boolean).map(directory => resolve(directory, process.platform === 'win32' ? 'node.exe' : 'node')))];
  for (const node of candidates) if ((configured || existsSync(node)) && probe(node) >= 24) return node;
  throw new Error(configured ? `DSH_NODE (${configured}) 需要 Node.js 24+；现有宿主未停止。` : '启动需要 Node.js 24+；请安装或通过 DSH_NODE 指定。现有宿主未停止。');
}

/** Shim package path behind one mounted Worka subpath export. */
export function developmentMountPath(root: string, id: string, stateRoot = resolve(root, '.workbench')): string {
  return resolve(stateRoot, 'dev-mounts', id, 'index.js');
}

/** Local targets of the mounted Worka subpath exports, keyed by their generated entry id. */
export function developmentMounts(root: string, bundle: Patch[], exports: Record<string, unknown>): { id: string; target: string }[] {
  const mounts: { id: string; target: string }[] = [];
  for (const definition of bundle.flatMap(patch => patch.insert ?? [])) {
    const name = definition.name;
    if (typeof name !== 'string' || !name.startsWith('@realiz3r/worka/')) continue;
    const localName = exports['./' + name.slice('@realiz3r/worka/'.length)];
    if (typeof localName !== 'string') throw new Error(`Missing development export: ${name}`);
    mounts.push({ id: definition.id.replace(/^workbench/, 'workbench-local'), target: resolve(root, localName) });
  }
  return mounts;
}

/**
 * Materialize the shim packages behind developmentMountPath. The client module
 * table rejects one package resolving from several active Loader entries, so a
 * mounted subpath module must not inherit the checkout manifest's client
 * declaration; the shim manifest keeps the entry outside every client package
 * while forwarding the real module unchanged.
 */
export async function materializeDevelopmentMounts(root: string, mounts: { id: string; target: string }[], stateRoot = resolve(root, '.workbench')): Promise<void> {
  const directory = resolve(stateRoot, 'dev-mounts');
  await rm(directory, { recursive: true, force: true });
  for (const mount of mounts) {
    const target = JSON.stringify(pathToFileURL(mount.target).href);
    const mountDir = resolve(directory, mount.id);
    await mkdir(mountDir, { recursive: true });
    await writeFile(resolve(mountDir, 'package.json'), JSON.stringify({ name: `@worka-dev-mounts/${mount.id}`, private: true, type: 'module' }) + '\n');
    await writeFile(resolve(mountDir, 'index.js'),
      `export * from ${target};\nimport * as forwarded from ${target};\nexport default ('default' in forwarded ? forwarded.default : forwarded);\n`);
  }
}

/** The shim is created only for an explicitly configured development process. */
export async function materializeDevelopmentMarket(root: string, market: { market: import('../src/market/settings').MarketSettings; hosts: import('../src/github-repository').GitHubHost[] }): Promise<string> {
  const directory = await mkdtemp(resolve(tmpdir(), 'worka-dev-market-'));
  const target = JSON.stringify(pathToFileURL(resolve(root, 'dist/plugin.js')).href);
  await writeFile(resolve(directory, 'package.json'), JSON.stringify({ name: '@worka-dev-mounts/workbench-local', private: true, type: 'module' }) + '\n');
  await writeFile(resolve(directory, 'index.js'),
    `import * as plugin from ${target};\nexport * from ${target};\nexport async function apply(ctx, config) { return plugin.apply(ctx, config, { developmentMarket: ${JSON.stringify(market)} }); }\n`, { mode: 0o600 });
  return resolve(directory, 'index.js');
}

/** Rebind the bundle as a whole, preserving the profile's effective entry options. */
export function localRuntimePatches(root: string, bundle: Patch[], profile: Entry[], exports: Record<string, string | unknown>, stateRoot = resolve(root, '.workbench')): Patch[] {
  const entries: Entry[] = [];
  function visit(rows: Entry[]) {
    for (const row of rows) {
      entries.push(row);
      if (row.group && Array.isArray(row.config)) visit(row.config);
    }
  }
  visit(profile);
  const patches = bundle.filter(patch => !patch.insert).map(patch => ({ ...patch }));
  const local: Entry[] = [];
  for (const definition of bundle.flatMap(patch => patch.insert ?? [])) {
    const devId = definition.id.replace(/^workbench/, 'workbench-dev');
    const matches = entries.filter(entry => entry.id === definition.id || entry.id === devId);
    const source = matches.find(entry => !entry.disabled) ?? matches[0];
    for (const entry of matches) patches.push({ id: entry.id, disabled: true });
    const name = definition.name!;
    const localName = name === '@realiz3r/worka' ? exports['.']
      : name.startsWith('@realiz3r/worka/') ? exports['./' + name.slice('@realiz3r/worka/'.length)] : undefined;
    if (name.startsWith('@realiz3r/worka') && typeof localName !== 'string') throw new Error(`Missing development export: ${name}`);
    const localId = definition.id.replace(/^workbench/, 'workbench-local');
    local.push({
      ...definition, ...source,
      id: localId,
      name: name === '@deepseek-ai/dsh-storage-sqlite' ? name
        : typeof localName !== 'string' ? source?.name ?? name
        : name === '@realiz3r/worka' ? resolve(root, localName) : developmentMountPath(root, localId, stateRoot),
      disabled: source?.disabled ?? definition.disabled,
    });
  }
  return [...patches, { insert: local }];
}

/** Check existing publication metadata before replacing a working host. */
export function assertDevelopmentDataCompatible(patches: Patch[], node = resolveDevelopmentNode()) {
  const config = patches.flatMap(patch => patch.insert ?? []).find(entry => entry.id === 'workbench-local')?.config as { dataRoot?: string; stateStoragePath?: string } | undefined;
  const path = typeof config?.stateStoragePath === 'string' ? config.stateStoragePath
    : typeof config?.dataRoot === 'string' ? resolve(config.dataRoot, 'state.sqlite') : undefined;
  if (!path || !existsSync(path)) return;
  // Use the selected host's SQLite reader. A stopped WAL database can lack
  // sidecars, which Bun's read-only opener cannot initialize on macOS.
  const inspect = `
    const {DatabaseSync}=require('node:sqlite');
    const db=new DatabaseSync(process.argv[1],{readOnly:true});
    try {
      const exists=db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='u_workbench_notes'").get();
      const count=exists ? db.prepare(\`SELECT count(*) AS count FROM u_workbench_notes
        WHERE json_extract(value, '$.value.codeVersion') IS NOT NULL
        AND (coalesce(json_extract(value, '$.value.capabilityContract.schemaVersion'), 0) != ? OR coalesce(json_extract(value, '$.value.capabilityContract.codeVersion'), '') != json_extract(value, '$.value.codeVersion'))\`).get(Number(process.argv[2])).count : 0;
      process.stdout.write(String(count));
    } finally { db.close(); }
  `;
  const result = Bun.spawnSync([node, '-e', inspect, path, String(NOTE_CAPABILITY_ABI)], { stdout: 'pipe', stderr: 'pipe' });
  if (result.exitCode !== 0) throw new Error(`无法读取本地便笺发布信息：${result.stderr.toString().trim()}`);
  const count = Number(result.stdout.toString());
  if (count) throw new Error(`本地 ${count} 张已发布便笺与当前 SDK ABI ${NOTE_CAPABILITY_ABI} 不兼容；请使用当前格式的数据目录。现有宿主未停止，源码和数据未改写。`);
}

/** Resolve or prepare the audited production tunnel client for standalone Web development. */
export async function resolveDevelopmentTunnel(root: string, stateRoot = resolve(root, '.workbench'), prepare = true): Promise<string | undefined> {
  const candidates = [
    resolve(stateRoot, 'connection-client'),
    resolve(root, 'apps/desktop/.runtime'),
  ];
  const clientSource = resolve(root, 'apps/desktop/connection-client');
  for (const directory of candidates) {
    try {
      const receipt = await auditConnectionClient(directory, clientSource);
      return resolve(directory, receipt.binary);
    } catch { /* try next or prepare */ }
  }
  if (!prepare) return undefined;
  try {
    const targetDir = resolve(stateRoot, 'connection-client');
    const receipt = await prepareConnectionClient(targetDir);
    return resolve(targetDir, receipt.binary);
  } catch (error) {
    console.warn(`start: 远程连接客户端自动准备未完成，本机工作台仍可正常使用：${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

/** A final overlay binds local modules without rewriting the user's patch or profile. */
export async function ensureDevelopmentRuntimePatch(root: string, dsh: string, patch: string, node: string, updateAgents = true, internalMarket?: { market: import('../src/market/settings').MarketSettings; hosts: import('../src/github-repository').GitHubHost[] }, prepareTunnel = true): Promise<string> {
  const stateRoot = process.env.WORKA_DEVELOPMENT_STATE_ROOT ? resolve(process.env.WORKA_DEVELOPMENT_STATE_ROOT) : resolve(root, '.workbench');
  const result = Bun.spawnSync([node, dsh, '--profile', 'web', '--patch', patch, '--dump-config'], { cwd: root, stdout: 'pipe', stderr: 'pipe' });
  if (result.exitCode !== 0) throw new Error(`Cannot compose development profile: ${result.stderr.toString()}`);
  const require = createRequire(dsh);
  const { entryListSchema } = await import(pathToFileURL(require.resolve('@deepseek-ai/cordis-plugin-include')).href);
  const yaml = require('js-yaml');
  const profile = yaml.load(result.stdout.toString(), { schema: entryListSchema }) as Entry[];
  const bundle = yaml.load(readFileSync(resolve(root, 'cordis.patch.yml'), 'utf8'), { schema: entryListSchema }) as Patch[];
  const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
  const patches = localRuntimePatches(root, bundle, profile, manifest.exports, stateRoot);
  await materializeDevelopmentMounts(root, developmentMounts(root, bundle, manifest.exports), stateRoot);
  assertDevelopmentDataCompatible(patches, node);
  if (internalMarket) {
    const host = patches.flatMap(patch => patch.insert ?? []).find(entry => entry.id === 'workbench-local');
    if (!host || host.disabled) throw new Error('当前开发配置没有启用 Worka 宿主');
    host.name = await materializeDevelopmentMarket(root, internalMarket);
  }
  if (!process.env.WORKA_DESKTOP_RUNTIME && !process.env.WORKA_TUNNEL_BINARY) {
    const host = patches.flatMap(patch => patch.insert ?? []).find(entry => entry.id === 'workbench-local');
    const hostConfig = host && !host.disabled && host.config && typeof host.config === 'object' && !Array.isArray(host.config)
      ? host.config as Record<string, unknown>
      : undefined;
    if (host && hostConfig && typeof hostConfig.remoteConnectionBinary !== 'string') {
      const tunnelBinary = await resolveDevelopmentTunnel(root, stateRoot, updateAgents && prepareTunnel);
      if (tunnelBinary) host.config = { ...hostConfig, remoteConnectionBinary: tunnelBinary };
    }
  }
  if (!process.env.WORKA_DESKTOP_RUNTIME && developmentCodexPatches(profile, 'auto').length) {
    const agents = new AgentRuntimes(stateRoot, root, { specs: [codexRuntimeSpec()] });
    if (updateAgents) {
      try { await agents.install('relay-codex'); }
      catch (error) { console.warn(`start: Codex 自动更新未完成，继续使用现有运行时：${error}`); }
    }
    const command = await agents.resolve('relay-codex');
    if (command) patches.push(...developmentCodexPatches(profile, command));
  }
  const directory = stateRoot;
  // Another instance's patch (its own data, its own DSH_HOME) gets its own
  // runtime patch, never the default instance's. Storage always loads from
  // this checkout, including when the default profile has no package installed.
  const own = resolve(patch) === resolve(directory, 'development.patch.yml');
  for (const entry of patches.flatMap(patch => patch.insert ?? []))
    if (entry.name === '@deepseek-ai/dsh-storage-sqlite') entry.name = createRequire(resolve(root, 'package.json')).resolve(entry.name);
  const runtimePatch = own ? resolve(directory, 'development.runtime.patch.yml')
    : resolve(directory, 'instances', `${basename(patch).replace(/(\.patch)?\.(ya?ml|json)$/, '')}-${createHash('sha256').update(resolve(patch)).digest('hex').slice(0, 8)}.runtime.patch.yml`);
  mkdirSync(dirname(runtimePatch), { recursive: true });
  writeFileSync(runtimePatch, yaml.dump(patches, { schema: entryListSchema }));
  return runtimePatch;
}
