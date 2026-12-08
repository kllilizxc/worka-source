import { nativeStockAgent } from './native-stock-agent';
import type { AgentSpec } from '../src/agent-runtimes';
import { internalRuntimeRegistry, assertInternalMarketHosts, assertInternalPackageSources } from '../../../scripts/internal-host-policy';
import { resolveOptionalRuntimePackages, writeAgentRuntimeManifest, writeRuntimeLaunchers } from './runtime-launchers';
import { publicGitHubHost } from '../../../src/github-repository';
import { tunnelSpec } from './optional-tunnel.mjs';
import { desktopTarget, assertNativeBuild } from './desktop-target';
import { runtimeExecutable, runtimeEnvironment } from '../src/platform';
import { auditRuntimeLinks } from './windows-runtime-links';
import { shareRuntimeZod } from './share-runtime-zod';
import { assertRuntimePluginCompatibility, assertAgentPluginCompatibility } from './runtime-plugin-compatibility.mjs';
import { cp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { addRuntimeExtensions, applyRuntimePackages, parseRuntimePackages, stageRuntimePackages } from './runtime-packages';
import { assertRuntimeLock, assertRuntimeBinaryLock } from './runtime-lock';
import { cachePublicRuntimeArchives, planPublicRuntimeArchives, publicRuntimePackageSources, stagePublicRuntimeArchives } from './public-runtime-archives.mjs';
import { prepareConnectionClient } from './prepare-connection-client.ts';
import { normalizeReleasePermissions } from '../../../scripts/release-payload.mjs';
import { auditReleasePayload, stripReleaseMaps } from '../../../scripts/release-audit.mjs';
import { verifyBundledRuntime } from '../../../providers/wechat/runtime/verify-release.mjs';
import { stageOfficialTemplates } from './worka-payload';
import { buildOfficial } from '../../../scripts/build-official';
import { editionInputs, readInternalMarketConfig, verifyMarketPayload, validateAgentManifest, validatePublicRuntimePackages, agentConfigDefaults } from '../../../scripts/release/app-edition';
const desktop = resolve(import.meta.dir, '..');
const root = resolve(desktop, '../..');
const runtime = resolve(desktop, '.runtime');
const cache = resolve(desktop, '.cache');
const target = desktopTarget();
const edition = process.env.WORKA_APP_EDITION;
if (edition !== 'internal' && edition !== 'external') throw new Error('准备运行时需要显式 WORKA_APP_EDITION=internal 或 external；请优先使用 app:build --edition。');
const runtimePackages = parseRuntimePackages(edition === 'internal' ? process.env.WORKA_RUNTIME_PACKAGES : process.env.WORKA_PUBLIC_RUNTIME_PACKAGES);
const inputs = editionInputs(edition, {
  agentManifest: process.env.WORKA_AGENT_MANIFEST, market: process.env.WORKA_MARKET_CONFIG,
  githubAuth: process.env.WORKA_GITHUB_AUTH_CONFIG, officialTemplates: process.env.WORKA_OFFICIAL_TEMPLATES,
  runtimeExtensions: edition === 'internal' ? parseRuntimePackages(process.env.WORKA_RUNTIME_EXTENSIONS) : undefined,
});
const marketConfig = edition === 'internal' ? await readInternalMarketConfig(inputs) : undefined;
let runtimeRegistry = 'https://registry.npmjs.org';
if (edition === 'internal') {
  const trustedHosts = JSON.parse(process.env.WORKA_INTERNAL_TRUSTED_HOSTS ?? '[]');
  assertInternalMarketHosts(marketConfig!.market, marketConfig!.hosts, trustedHosts);
  assertInternalPackageSources(runtimePackages, trustedHosts);
  assertInternalPackageSources(inputs.runtimeExtensions ?? {}, trustedHosts);
  runtimeRegistry = internalRuntimeRegistry(process.env.WORKA_RUNTIME_REGISTRY, trustedHosts);
}
if (edition === 'external' && process.env.WORKA_PUBLIC_GITHUB_CLIENT_ID) publicGitHubHost(process.env.WORKA_PUBLIC_GITHUB_CLIENT_ID);
assertNativeBuild(target);
if (edition === 'external') await validatePublicRuntimePackages(runtimePackages);
if (inputs.agentManifest) await validateAgentManifest(inputs.agentManifest);
const runtimeExtensions = inputs.runtimeExtensions ?? {};
const overridden = Object.keys(runtimePackages).length > 0 || Object.keys(runtimeExtensions).length > 0;
const manifest = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'));
const dataVersion = manifest.workaDesktop?.dataVersion;
if (!Number.isSafeInteger(dataVersion) || dataVersion < 1) throw new Error('Worka manifest requires a positive integer workaDesktop.dataVersion');
const runtimeManifestSource = JSON.parse(await readFile(resolve(desktop, 'runtime/package.json'), 'utf8'));
const packageLock = resolve(desktop, 'runtime/package-lock.json');
const frozen = await Bun.file(packageLock).exists();
if (!frozen) throw new Error('App builds require the committed desktop runtime lock.');
const lock = JSON.parse(await readFile(packageLock, 'utf8'));
assertRuntimeLock(manifest, runtimeManifestSource, lock);
// Public defaults are edition-independent. Explicit private/public replacements
// keep their validated sources; private extensions do not suppress the defaults.
const publicArchivePlan = planPublicRuntimeArchives(lock, {
  replacements: runtimePackages, dependencies: runtimeManifestSource.dependencies,
});
async function run(args: string[], cwd = root) {
  const child = Bun.spawn(args, { cwd, stdout: 'inherit', stderr: 'inherit', env: runtimeEnvironment(runtime) });
  if (await child.exited) throw new Error(`Failed: ${args[0]}`);
}
await mkdir(cache, { recursive: true });
// Fail before this preparation step mutates runtime resources; the App wrapper
// may already have cleared the previous generated runtime.
const publicArchives = await cachePublicRuntimeArchives(publicArchivePlan, resolve(cache, 'public-runtime-plugins'));
if (publicArchives.length) console.log(`Public runtime plugins (${edition}):`, publicArchives.map(item => `${item.name}@${item.version}`).join(', '));
await mkdir(resolve(runtime, 'bin'), { recursive: true });
// The release wrapper writes this build's explicit update target after preparation.
await rm(resolve(runtime, 'update-defaults.json'), {force: true});
const connectionClient = await prepareConnectionClient(runtime, { bundle: process.env.WORKA_CONNECTION_CLIENT_BUNDLE, target });
// Bun >=1.4.0 keeps denied resolver ancestors opaque (oven-sh/bun#33119).
// Pin the tested stable release; do not widen Seatbelt directory access for old Bun.
const bunVersion = '1.4.4';
async function download(url: string, name: string) {
  const path = resolve(cache, name);
  if (!await Bun.file(path).exists()) {
    console.log(`Downloading runtime asset: ${name}`);
    await run(['curl', '--fail', '--location', '--connect-timeout', '15', '--max-time', '900', '--retry', '2', '--retry-delay', '2', '--retry-max-time', '900', '--continue-at', '-', '--output', path + '.partial', url]);
    await (await import('node:fs/promises')).rename(path + '.partial', path);
  }
  return path;
}
const windows = target.platform === 'win32';
const desktopElectron = resolve(desktop, windows ? 'node_modules/electron/dist/electron.exe' : 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron');
const nodeVersion = execFileSync(desktopElectron, ['-p', 'process.versions.node'], {
  env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  encoding: 'utf8',
}).trim();
if (!/^\d+\.\d+\.\d+$/.test(nodeVersion)) throw new Error(`Unable to determine Electron embedded Node version (got "${nodeVersion}")`);
for (const name of ['node', 'node.exe', 'node.cmd', 'npm', 'npm.cmd', 'npx', 'npx.cmd', 'pnpm', 'pnpm.cmd', 'dsh', 'dsh.cmd', 'pkg-cli.mjs', 'node-preload.cjs', 'optional-package.mjs']) {
  await rm(resolve(runtime, 'bin', name), { force: true });
}
await rm(resolve(runtime, 'npm'), { recursive: true, force: true });
await rm(resolve(runtime, 'NODE-LICENSE'), { force: true });
await rm(resolve(runtime, 'bun.lock'), { force: true });
const bunDirectory = windows ? 'bun-windows-x64-baseline' : 'bun-darwin-aarch64';
const bunFile = await download(`https://github.com/oven-sh/bun/releases/download/bun-v${bunVersion}/${bunDirectory}.zip`, `${bunDirectory}-${bunVersion}.zip`);
// Exact upstream release archives are reviewed and pinned in binaries.json.
const lockPath = resolve(desktop, windows ? 'runtime/binaries-win32-x64.json' : 'runtime/binaries.json');
const digest = createHash('sha256').update(await readFile(bunFile)).digest('hex');
const locks = JSON.parse(await readFile(lockPath, 'utf8'));
assertRuntimeBinaryLock(locks, { bun: { version: bunVersion, sha256: digest } });

await run(windows ? ['tar', '-xf', bunFile, '-C', cache] : ['unzip', '-oq', bunFile, '-d', cache]);
await cp(resolve(cache, bunDirectory, windows ? 'bun.exe' : 'bun'), runtimeExecutable(runtime, 'bun'));
await cp(await download(`https://raw.githubusercontent.com/oven-sh/bun/bun-v${bunVersion}/LICENSE.md`, `bun-${bunVersion}-LICENSE.md`), resolve(runtime, 'BUN-LICENSE.md'));
await run([process.execPath, 'scripts/build.ts']);
const worka = resolve(runtime, 'worka');
await run(['node', resolve(root, 'scripts/release-payload.mjs'), root, worka]);
if (inputs.officialTemplates) {
  await stageOfficialTemplates(resolve(inputs.officialTemplates), resolve(worka, 'templates'));
  await buildOfficial(root, resolve(worka, 'dist'), resolve(worka, 'templates'));
  await writeFile(resolve(runtime, 'official-desktop-edition.json'), JSON.stringify({edition: 'internal'}));
} else await rm(resolve(runtime, 'official-desktop-edition.json'), {force: true});
applyRuntimePackages(runtimeManifestSource, runtimePackages);
await rm(resolve(runtime, 'packages'), {recursive: true, force: true});
await stagePublicRuntimeArchives(publicArchives, runtime);
const stagedPackages = await stageRuntimePackages(runtimePackages, runtime);
const stagedExtensions = await stageRuntimePackages(runtimeExtensions, runtime);
// Keep the original manifest for frozen npm ci. An explicit overlay uses npm
// install, so give every remaining public plugin a staged source, not a version
// that npm would try to find in the public or internal registry.
const publicSources = overridden ? publicRuntimePackageSources(publicArchives) : {};
await writeFile(resolve(runtime, 'package.json'), JSON.stringify(addRuntimeExtensions(applyRuntimePackages(runtimeManifestSource, { ...publicSources, ...stagedPackages }), stagedExtensions), null, 2) + '\n');
if (Object.keys(stagedExtensions).length) await writeFile(resolve(runtime, 'extensions.json'), JSON.stringify({ packages: Object.keys(stagedExtensions) }));
else await rm(resolve(runtime, 'extensions.json'), { force: true });
if (frozen && !overridden) await cp(packageLock, resolve(runtime, 'package-lock.json'));
// Re-resolve replacements against a clean copy of the committed baseline. Never
// reuse a previous edition's installed tree or mutable hidden lock. npm updates
// changed inputs under strict peer validation while retaining pinned dependencies.
if (overridden) {
  await rm(resolve(runtime, 'node_modules'), { recursive: true, force: true });
  if (frozen) await cp(packageLock, resolve(runtime, 'package-lock.json'));
  else await rm(resolve(runtime, 'package-lock.json'), { force: true });
}
const npm = [windows ? 'npm.cmd' : 'npm'];
const npmFlags = ['--strict-peer-deps', `--registry=${runtimeRegistry}`, '--no-audit', '--no-fund'];
if (overridden) {
  await run([...npm, 'install', '--package-lock-only', '--ignore-scripts', '--prefer-offline', ...npmFlags], runtime);
  await run([...npm, 'ci', ...npmFlags], runtime);
} else await run([...npm, frozen ? 'ci' : 'install', ...npmFlags], runtime);
const pluginCompatibility = await assertRuntimePluginCompatibility(runtime);
console.log(`DSH ${pluginCompatibility.runtimeVersion} admitted runtime plugins:`, pluginCompatibility.plugins.map(plugin => `${plugin.name}@${plugin.version} (${Object.hasOwn(runtimePackages, plugin.name) ? 'explicit replacement' : Object.hasOwn(runtimeExtensions, plugin.name) ? 'extension' : 'locked default'})`).join(', '));
// Keep local package links live through edition configuration and release metadata writes.
// Windows links are materialized only when afterPack copies the final runtime.
if (windows) await auditRuntimeLinks(runtime);
// Preserve npm's exact versions while giving identical host validators one module identity.
console.log('Shared runtime schema dependencies:', await shareRuntimeZod(runtime));
if (overridden) console.log('Runtime package sources replaced from local release config:', Object.keys(runtimePackages).join(', '));
// Agent runtimes (claude/codex native binaries) ship as on-demand downloads, not in the DMG.
// Fixed entries use the build lock; moving channels resolve at installation time.
// Prune all on-demand platform packages from the runtime.
const agentManifest = inputs.agentManifest ? resolve(inputs.agentManifest) : resolve(desktop, windows ? 'runtime/agents-win32-x64.json' : 'runtime/agents.json');
const parsedAgentManifest = JSON.parse(await readFile(agentManifest, 'utf8'));
const defaultPlatformManifest = JSON.parse(await readFile(resolve(desktop, windows ? 'runtime/agents-win32-x64.json' : 'runtime/agents.json'), 'utf8'));
const agents = parsedAgentManifest.agents.map((agent: AgentSpec) => nativeStockAgent(agent, target.platform));
const optionalPackages = structuredClone(parsedAgentManifest.optionalPackages ?? defaultPlatformManifest.optionalPackages ?? []);
await rm(resolve(runtime, 'agent-plugins'), {recursive: true, force: true});
await rm(resolve(runtime, 'agent-configs'), {recursive: true, force: true});
const installedLock = JSON.parse(await readFile(resolve(runtime, 'package-lock.json'), 'utf8'));
for (const agent of agents) {
  if (agent.kind === 'plugin') {
    if (agent.archive !== undefined) {
      // On-demand plugin agents ship as vendored tarballs and install into the profile on request.
      const source = resolve(dirname(agentManifest), agent.archive);
      if (!(await import('node:fs')).existsSync(source)) throw new Error(`Agent plugin archive missing: ${agent.archive}`);
      await assertAgentPluginCompatibility(runtime, agent, source);
      agent.integrity = `sha256-${createHash('sha256').update(await readFile(source)).digest('base64')}`;
      await mkdir(resolve(runtime, 'agent-plugins'), { recursive: true });
      await cp(source, resolve(runtime, agent.archive));
      const defaults = await agentConfigDefaults(agentManifest, agent);
      if (defaults) {
        agent.configDefaults = defaults.path;
        agent.configDefaultsIntegrity = `sha256-${createHash('sha256').update(defaults.bytes).digest('base64')}`;
        await mkdir(dirname(resolve(runtime, defaults.path)), { recursive: true });
        await writeFile(resolve(runtime, defaults.path), defaults.bytes);
      }
      continue;
    }
    if (agent.configDefaults !== undefined || agent.configProbe !== undefined) {
      throw new Error(`Public on-demand plugin ${agent.provider} cannot bundle configuration`);
    }
    if (typeof agent.resolved !== 'string' || new URL(agent.resolved).protocol !== 'https:'
      || typeof agent.integrity !== 'string' || !/^sha(?:256|512)-[A-Za-z0-9+/]+=*$/.test(agent.integrity)) {
      throw new Error(`Agent plugin ${agent.provider} requires a pinned HTTPS download URL and integrity`);
    }
    if ((await import('node:fs')).existsSync(resolve(runtime, 'node_modules', agent.package))) {
      throw new Error(`On-demand plugin ${agent.provider} must not be pre-bundled in runtime`);
    }
    continue;
  }
  if (agent.version === 'latest') {
    delete agent.resolved;
    delete agent.integrity;
  } else {
    const locked = installedLock.packages?.[`node_modules/${agent.package}`];
    if (!locked) throw new Error(`Agent runtime ${agent.package} is missing from the runtime lock`);
    if (locked.version !== agent.version) throw new Error(`Agent runtime ${agent.package} version drift: agents.json=${agent.version} lock=${locked.version}`);
    if (locked.os && !locked.os.includes(target.platform) || locked.cpu && !locked.cpu.includes(target.arch))
      throw new Error(`Agent runtime ${agent.package} does not support ${target.platform}/${target.arch}`);
    agent.resolved = locked.resolved;
    agent.integrity = locked.integrity;
  }
  await rm(resolve(runtime, 'node_modules', agent.package), { recursive: true, force: true });
  if ((await import('node:fs')).existsSync(resolve(runtime, 'node_modules', agent.package))) throw new Error(`Failed to prune agent runtime ${agent.package}`);
}
const resolvedOptionalPackages = resolveOptionalRuntimePackages(optionalPackages, installedLock, target);
for (const item of resolvedOptionalPackages) {
  const locked = installedLock.packages![`node_modules/${item.package}`]!;
  await rm(resolve(runtime, 'node_modules', item.package), { recursive: true, force: true });
  for (const binName of Object.keys(locked.bin ?? {})) {
    for (const prefix of ['node_modules/.bin', 'worka/node_modules/.bin']) {
      for (const suffix of ['', '.cmd', '.ps1']) {
        await rm(resolve(runtime, prefix, binName + suffix), { force: true });
      }
    }
  }
  if ((await import('node:fs')).existsSync(resolve(runtime, 'node_modules', item.package))) throw new Error(`Failed to prune optional runtime package ${item.package}`);
}
for (const inspectorPkg of ['@deepseek-ai/dsh-experimental-inspector', '@deepseek-ai/dsh-experimental-inspector-profile', '@deepseek-ai/dsh-experimental-session-inspector']) {
  await rm(resolve(runtime, 'node_modules', inspectorPkg), { recursive: true, force: true });
}
await writeRuntimeLaunchers(runtime, windows);
const desktopManifest = JSON.parse(await readFile(resolve(desktop, 'package.json'), 'utf8'));
const runtimeManifest = JSON.parse(await readFile(resolve(runtime, 'package.json'), 'utf8'));
await writeFile(resolve(runtime, 'release.json'), JSON.stringify({ version: manifest.version, edition, dataVersion, backupFormat: 2, ...target, node: nodeVersion, bun: bunVersion, electron: desktopManifest.devDependencies.electron, dependencies: runtimeManifest.dependencies, dependencyLockSha256: createHash('sha256').update(await readFile(resolve(runtime, 'package-lock.json'))).digest('hex'), binaries: locks, connectionClient: { binary: connectionClient.binary, sha256: connectionClient.sha256, sourceLockSha256: connectionClient.sourceLockSha256 } }, null, 2));
await writeAgentRuntimeManifest(runtime, { agents, optionalPackages: resolvedOptionalPackages, optionalBinaries: [await tunnelSpec(runtime)] });


if (marketConfig) {
  await writeFile(resolve(worka, 'dist/market.json'), JSON.stringify(marketConfig.market));
  await writeFile(resolve(worka, 'dist/internal-release.json'), JSON.stringify({edition: 'internal'}));
  await writeFile(resolve(runtime, 'github-auth.json'), JSON.stringify({hosts: marketConfig.hosts}, null, 2));
  await writeFile(resolve(worka, 'dist/github-auth.json'), JSON.stringify({hosts: marketConfig.hosts}, null, 2));
} else {
  for (const path of ['dist/market.json', 'dist/internal-release.json', 'dist/github-auth.json']) await rm(resolve(worka, path), {force: true});
  await rm(resolve(runtime, 'github-auth.json'), {force: true});
}
await verifyMarketPayload(worka, marketConfig, runtime, process.env.WORKA_PUBLIC_GITHUB_CLIENT_ID);

// Debugging metadata is removed only from generated release resources. Nested vendor
// archives are audited intact; a source-bearing archive must be rebuilt by its owner.
if (windows) {
  await run(['node', resolve(desktop, 'scripts/finalize-runtime.mjs'), runtime,
    ...(inputs.officialTemplates ? ['--internal-templates'] : [])]);
} else {
  await stripReleaseMaps(runtime);
  await normalizeReleasePermissions(runtime);
  const wechatRuntime = await verifyBundledRuntime(resolve(worka, 'dist/providers/wechat/runtime'));
  await auditReleasePayload(runtime, { allowDependencies: true, internalTemplates: !!inputs.officialTemplates,
    trustedWechatRuntimeSha256: wechatRuntime.release.sha256 });
}
console.log('Prepared and audited offline desktop runtime.');
