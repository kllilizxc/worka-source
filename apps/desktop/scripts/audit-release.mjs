import { tunnelSpec } from './optional-tunnel.mjs';
import { nativeStockAgent } from './native-stock-agent.ts';
import { isDeepStrictEqual } from 'node:util';
import { createRequire } from 'node:module';
import { WORKA_PACKAGE_PATH } from './canonical-worka.mjs';
import { readdir, readFile, stat, readlink, realpath } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { resolve, dirname, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { auditReleasePayload } from '../../../scripts/release-audit.mjs';
import { validateBundledRuntimeRelease, verifyBundledRuntime } from '../../../providers/wechat/runtime/verify-release.mjs';
import { auditConnectionClient } from './prepare-connection-client.ts';
import { auditRuntimeLinks } from './windows-runtime-links.ts';
import { assertAgentPluginCompatibility } from './runtime-plugin-compatibility.mjs';
const desktop = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const preparedWindowsRuntime = process.argv.includes('--prepared-windows');
const root = resolve(process.argv.slice(2).find(arg => !['--internal', '--prepared-windows'].includes(arg)) ?? resolve(desktop, '../../artifacts/desktop/mac-arm64/Worka.app/Contents/Resources/runtime'));
const linkRoot = await realpath(root);
const problems = [], licenses = [];
const forbiddenFiles = /^(?:\.env(?:\..*)?|\.npmrc|\.pnpmfile\.cjs|auth\.json|credentials\.json|desktop\.log|connection\.json|state\.sqlite)$/;
// Inspect our authored resources for developer paths and private company endpoints.
const forbiddenText = /\/Users\/[^/\s]+\/|(?:[a-z0-9-]+\.)*(?:corp|pie)\.[a-z0-9.-]+|npm\.[a-z0-9.-]+|sk-desktop-(?:smoke|test)/;
const internalDesktop = existsSync(resolve(root, 'official-desktop-edition.json'))
  && JSON.parse(await readFile(resolve(root, 'official-desktop-edition.json'), 'utf8')).edition === 'internal';
if (['github-auth.json', `${WORKA_PACKAGE_PATH}/dist/github-auth.json`, `${WORKA_PACKAGE_PATH}/dist/market.json`].some(path => existsSync(resolve(root, path))) && !process.argv.includes('--internal')) throw new Error('Private GitHub configuration cannot pass the public release audit');
if (internalDesktop && !process.argv.includes('--internal')) throw new Error('Internal desktop cannot pass the public release audit');
if (existsSync(resolve(root, 'provider-defaults.json')) && !process.argv.includes('--internal')) throw new Error('Private provider defaults cannot pass the public release audit');
if (existsSync(resolve(root, 'extensions.json')) && !process.argv.includes('--internal')) throw new Error('Internal extensions cannot pass the public release audit');
if (existsSync(resolve(root, 'agent-configs')) && !process.argv.includes('--internal')) throw new Error('Private agent configuration cannot pass the public release audit');
async function walk(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = resolve(directory, entry.name);
    // Keep application-owned policy checks after the package moves into node_modules.
    const rel = relative(root, path).replaceAll('\\', '/').replace(/^node_modules\/@realiz3r\/worka\//, 'worka/');
    if (/^(?:bin\/(?:worka-relay|tunwg)(?:$|\.)|services\/connection(?:\/|$)|relay-overlay(?:\/|$))/.test(rel)) problems.push(rel + ': relay server/source must not ship in the desktop');
    if (entry.isSymbolicLink()) {
      const link = await readlink(path), target = relative(linkRoot, await realpath(path)).replaceAll('\\', '/');
      if ((isAbsolute(link) && !preparedWindowsRuntime) || target === '..' || target.startsWith('../') || isAbsolute(target)) problems.push(rel + ': external symlink');
    } else if (entry.isDirectory()) await walk(path);
    else {
      if (/^(?:LICENSE|COPYING|NOTICE)(?:[.-]|$)/i.test(entry.name)) licenses.push(rel);
      // Dependencies may include example dotenv files; application-owned configuration must never do so.
      if (!rel.includes('node_modules/') && !rel.startsWith('npm/') && forbiddenFiles.test(entry.name)) problems.push(rel + ': private configuration filename');
      if (rel.startsWith('worka/') && !rel.endsWith('.map') && (await stat(path)).size < 15_000_000 && /\.(?:json|js|mjs|md|ts|tsx|yml|yaml|html|css)$/.test(path)) {
        const internalSource = process.argv.includes('--internal') && (rel === 'worka/dist/github-auth.json' || rel === 'worka/dist/market.json'
          || internalDesktop && /^worka\/(?:templates\/(?:installed-desktop|official-desktop)\/|dist\/official\/)/.test(rel));
        const pattern = internalSource ? /\/Users\/[^/\s]+\/|sk-desktop-(?:smoke|test)/ : forbiddenText;
        let content = await readFile(path, 'utf8');
        if (process.argv.includes('--internal') && rel === 'worka/package.json') {
          const manifest = JSON.parse(content);
          for (const key of ['registry', 'github', 'workaRepository']) {
            const value = manifest.workaUpdates?.[key];
            if (typeof value !== 'string') continue;
            if (value.startsWith('git@')) {
              manifest.workaUpdates[key] = value.replace(/^git@[^/:]+:/, 'git@redacted.invalid:');
            } else {
              try {
                const url = new URL(value);
                if (url.protocol === 'https:') {
                  url.hostname = 'redacted.invalid';
                  manifest.workaUpdates[key] = url.href;
                }
              } catch { /* Leave malformed values intact for the normal audit. */ }
            }
          }
          content = JSON.stringify(manifest);
        }
        if (pattern.test(content)) problems.push(rel + ': developer/private content');
      }
    }
  }
}
const release = JSON.parse(await readFile(resolve(root, 'release.json'), 'utf8'));
const wechatDirectory = resolve(root, WORKA_PACKAGE_PATH, 'dist/providers/wechat/runtime');
let wechatRuntime;
if (preparedWindowsRuntime || release.platform === 'darwin') {
  wechatRuntime = await verifyBundledRuntime(wechatDirectory);
} else {
  const metadata = JSON.parse(await readFile(resolve(wechatDirectory, 'release.json'), 'utf8'));
  validateBundledRuntimeRelease(metadata);
  if (existsSync(resolve(wechatDirectory, metadata.archive))) throw new Error(`WeChat ${metadata.platform}/${metadata.arch} archive must not ship on ${release.platform}/${release.arch}`);
  wechatRuntime = { release: metadata };
}
if (preparedWindowsRuntime) await auditRuntimeLinks(root);
await auditReleasePayload(root, { allowDependencies: true, preparedWindowsRuntime, internalTemplates: process.argv.includes('--internal') && internalDesktop,
  trustedWechatRuntimeSha256: wechatRuntime.release.sha256 });
await walk(root);
try {
  const spec = await tunnelSpec(root);
  const optional = !existsSync(resolve(root, 'bin', spec.executable));
  const agentsFile = JSON.parse(await readFile(resolve(root, 'agents.json'), 'utf8'));
  if (JSON.stringify(agentsFile.optionalBinaries) !== JSON.stringify([spec])) throw new Error('Optional tunnel manifest mismatch');
  const client = await auditConnectionClient(root, undefined, undefined, { optionalBinary: optional });
  if (release.platform !== client.platform || release.arch !== client.arch
    || release.connectionClient?.binary !== client.binary || release.connectionClient?.sha256 !== client.sha256
    || release.connectionClient?.sourceLockSha256 !== client.sourceLockSha256) problems.push('release.json: connection client manifest mismatch');
} catch (error) { problems.push(`Connection client: ${error.message}`); }
if (!licenses.includes('BUN-LICENSE.md') && !(await stat(resolve(root, 'BUN-LICENSE.md'))).isFile()) problems.push('Missing Bun license');
const suffix = release.platform === 'win32' ? '.exe' : '';
const cmdSuffix = release.platform === 'win32' ? '.cmd' : '';
for (const forbidden of ['npm', 'node_modules/pnpm']) {
  if (existsSync(resolve(root, forbidden))) problems.push(`${forbidden}: standalone npm/pnpm must not ship alongside Electron`);
}
if (existsSync(resolve(root, 'bin/node.exe'))) {
  problems.push('bin/node.exe: standalone Node binary must not ship alongside Electron');
}
if (release.platform !== 'win32' && existsSync(resolve(root, 'bin/node')) && (await stat(resolve(root, 'bin/node'))).size > 65536) {
  problems.push('bin/node: standalone Node binary must not ship alongside Electron');
}
for (const name of [`bin/bun${suffix}`, 'bin/node-preload.cjs', 'bin/pkg-cli.mjs', `bin/node${cmdSuffix}`, `bin/dsh${cmdSuffix}`, `bin/pnpm${cmdSuffix}`, `bin/npm${cmdSuffix}`, `bin/npx${cmdSuffix}`, 'node_modules/@deepseek-ai/dsh/lib/bin.js', 'node_modules/@openai/codex/bin/codex.js', 'agents.json']) await stat(resolve(root, name));
// Validate the libraries Worka actually resolves, not npm's private copies.
const workaRequire = createRequire(resolve(root, WORKA_PACKAGE_PATH, 'package.json'));
for (const name of ['semver', 'yaml']) {
  const file = await realpath(workaRequire.resolve(name)), child = relative(linkRoot, file);
  if (child === '..' || child.startsWith('../') || child.startsWith('..\\') || isAbsolute(child)) throw new Error(`Worka library resolves outside the runtime: ${name}`);
  await stat(file);
}
const { agents, optionalPackages = [] } = JSON.parse(await readFile(resolve(root, 'agents.json'), 'utf8'));
if (existsSync(resolve(root, 'node_modules/@deepseek-ai/dsh-experimental-inspector'))) {
  problems.push('dsh-experimental-inspector must not ship in release builds');
}
for (const item of optionalPackages) {
  if (!item.resolved || !item.integrity) problems.push(`agents.json: missing pinned download for optional package ${item.id}`);
  if (existsSync(resolve(root, 'node_modules', item.package))) problems.push(`agents.json: on-demand optional package bundled for ${item.id}`);
}
for (const agent of agents) {
  if (agent.kind === 'plugin') {
    if (agent.archive !== undefined) {
      await stat(resolve(root, agent.archive));
      if (agent.configProbe && !agent.configDefaults) throw new Error('Agent plugin configuration must be bundled; prepare again with configDefaults.');
      if (agent.configDefaults) {
        if (!process.argv.includes('--internal')) throw new Error('Private agent configuration cannot pass the public release audit');
        if (typeof agent.configDefaults !== 'string' || !agent.configDefaults.startsWith('agent-configs/') || isAbsolute(agent.configDefaults)
          || relative('agent-configs', agent.configDefaults).startsWith('..')) throw new Error('Invalid agent default configuration path.');
        await stat(resolve(root, agent.configDefaults));
      }
      await assertAgentPluginCompatibility(root, agent, resolve(root, agent.archive));
    } else {
      if (agent.configDefaults !== undefined || agent.configProbe !== undefined) {
        throw new Error('Private agent configuration cannot pass the public release audit');
      }
      const validHttps = typeof agent.resolved === 'string' && (() => { try { return new URL(agent.resolved).protocol === 'https:'; } catch { return false; } })();
      const validIntegrity = typeof agent.integrity === 'string' && /^sha(?:256|512)-[A-Za-z0-9+/]+=*$/.test(agent.integrity);
      if (!validHttps || !validIntegrity) problems.push(`agents.json: missing pinned download for ${agent.provider}`);
      if (existsSync(resolve(root, 'node_modules', agent.package))) problems.push(`agents.json: on-demand plugin bundled for ${agent.provider}`);
    }
  }
  else {
    if (!isDeepStrictEqual(nativeStockAgent(agent, release.platform), agent)) problems.push(`agents.json: stock binary does not match the ${release.platform} manifest for ${agent.provider}`);
    if (agent.version !== 'latest' && (!agent.resolved || !agent.integrity)) problems.push(`agents.json: missing pinned download for ${agent.provider}`);
    if (existsSync(resolve(root, 'node_modules', agent.package))) problems.push(`agents.json: on-demand binary bundled for ${agent.provider}`);
  }
}
if (problems.length) throw new Error(problems.join('\n'));
console.log('RELEASE_AUDIT_OK', { licenses: licenses.length, release });
