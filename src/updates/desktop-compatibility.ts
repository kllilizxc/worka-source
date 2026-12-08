import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { readFile } from 'node:fs/promises';

export { assertDesktopUpdateDependencies } from './desktop-dependencies';

export class DesktopCompatibilityError extends Error {
  constructor(readonly component: 'protocol' | 'node' | 'host', message: string) { super(message); }
}

export async function assertDesktopCompatibility(manifest: any, runtime: string) {
  const release = JSON.parse(await readFile(resolve(runtime, 'release.json'), 'utf8'));
  if (manifest.workaDesktop?.protocolVersion !== 1 || manifest.workaDesktop?.dataVersion !== release.dataVersion) throw new DesktopCompatibilityError('protocol', '此 Worka 版本与当前桌面运行环境不兼容，请更新 App。');
  const require = createRequire(resolve(runtime, 'node_modules/@realiz3r/worka/package.json'));
  const semver = require('semver');
  if (!semver.valid(manifest.version) || (manifest.engines?.node && !semver.satisfies(release.node, manifest.engines.node))) throw new DesktopCompatibilityError('node', '此 Worka 版本需要不同的 Node 运行环境，请更新 App。');
  for (const [name, range] of Object.entries(manifest.peerDependencies ?? {})) {
    if (name === '@deepseek-ai/cordis' || name.startsWith('@deepseek-ai/dsh')) {
      const installed = JSON.parse(await readFile(resolve(runtime, 'node_modules', name, 'package.json'), 'utf8'));
      if (!semver.satisfies(installed.version, String(range))) throw new DesktopCompatibilityError('host', `此 Worka 版本需要不同的 DSH 运行环境，请更新 App。${name}: 需要 ${range}，App 内置 ${installed.version}。`);
    }
  }
}
