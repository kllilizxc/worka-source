import { resolve } from 'node:path';
import type { BunPlugin } from 'bun';

/** Core bundles compile the development SDK; release notes use its compiled package. */
export function nodeBuildOptions(root: string) {
  const runtimeSdk: BunPlugin = { name: 'bundled-runtime-sdk', setup(build) {
    build.onResolve({ filter: /^@dsh-workbench\/runtime(?:\/internal)?$/ }, args => ({
      path: resolve(root, args.path.endsWith('/internal') ? 'sdk/runtime/src/internal.ts' : 'sdk/runtime/src/index.ts'), external: false,
    }));
  } };
  return { target: 'node' as const, packages: 'external' as const, plugins: [runtimeSdk], minify: true, sourcemap: 'none' as const };
}

/** plugin.js is the host owner; workers remain independent processes. */
export function sharedHostContracts(root: string): BunPlugin {
  return { name: 'shared-host-contracts', setup(build) {
    build.onResolve({ filter: /(?:^|\/)(?:capability-validation|note-capabilities)(?:\.[cm]?[jt]s)?$/ }, args => {
      const source = resolve(args.resolveDir, args.path).replace(/\.[cm]?[jt]s$/, '');
      if (source === resolve(root, 'src/runtime/capability-validation') || source === resolve(root, 'src/note-capabilities'))
        return { path: './plugin.js', external: true };
    });
  } };
}
