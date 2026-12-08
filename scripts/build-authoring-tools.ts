import { resolve } from 'node:path';
import { protectJavaScriptFile } from './protect-javascript';
import { prepareCoreBuildOutput } from './prepare-build-output';

export const authoringToolNames = ['prepare-note', 'merge-update', 'plugin-manifest'] as const;

/** Publish executable authoring utilities at their existing paths without shipping implementation sources. */
export async function buildAuthoringTools(root: string, output: string, options: { obfuscate?: boolean } = {}): Promise<void> {
  const destination = resolve(output, 'authoring-tools');
  // Main builds already clear dist; standalone calls may only use new/empty output.
  await prepareCoreBuildOutput(root, destination);
  await Promise.all(authoringToolNames.map(async name => {
    const result = await Bun.build({
      entrypoints: [resolve(root, `skills/workbench/scripts/${name}.mjs`)],
      outdir: destination, naming: `${name}.mjs`, target: 'node', format: 'esm',
      packages: 'external', minify: true, sourcemap: 'none',
      // Keep the shared public manifest module and direct-entry import.meta checks
      // at their original file boundaries. There are no bundled npm dependencies.
      plugins: [{name:'authoring-tool-imports',setup(build) {
        build.onResolve({filter:/^\.\/plugin-manifest\.mjs$/}, () => ({path:'./plugin-manifest.mjs',external:true}));
      }}],
    });
    if (!result.success) throw new AggregateError(result.logs, `Authoring tool ${name} build failed`);
    // This key is outside the cold-path string-array allowlist: rename-only.
    if (options.obfuscate !== false) {
      await protectJavaScriptFile(resolve(destination, `${name}.mjs`), `authoring-tools/${name}.mjs`);
    }
  }));
}

if (import.meta.main) await buildAuthoringTools(resolve(import.meta.dir, '..'), resolve(process.env.WORKA_BUILD_OUTPUT ?? 'dist'));
