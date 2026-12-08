import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execute = promisify(execFile);

/** On-demand plugins are not installed in runtime/node_modules, but their
 * archives must pass the same admission check before shipping. */
export async function assertAgentPluginCompatibility(runtime, agent, archive) {
  const require = createRequire(resolve(runtime, 'package.json'));
  const { evaluatePluginCompatibility, getDshRuntimeVersion } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-app-boot')).href);
  const { stdout } = await execute('tar', ['-xOzf', archive, 'package/package.json'], { maxBuffer: 4 * 1024 * 1024 });
  const plugin = JSON.parse(stdout);
  if (plugin.name !== agent.package || plugin.version !== agent.version)
    throw new Error(`Agent plugin archive does not match ${agent.package}@${agent.version}`);
  const runtimeVersion = getDshRuntimeVersion();
  const issue = evaluatePluginCompatibility(plugin, {}, runtimeVersion);
  if (issue) throw new Error(`Cannot bundle ${plugin.name}@${plugin.version}: DSH ${runtimeVersion} does not satisfy ${JSON.stringify(issue.requirements)}. Select a compatible agent plugin archive; DSH would reject its installation.`);
}

/** npm peer resolution is not DSH's startup admission check. Use the bundled
 * runtime's own validator so a successful build cannot silently omit a plugin. */
export async function assertRuntimePluginCompatibility(runtime) {
  const require = createRequire(resolve(runtime, 'package.json'));
  const { evaluatePluginCompatibility, getDshRuntimeVersion } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-app-boot')).href);
  const manifest = JSON.parse(await readFile(resolve(runtime, 'package.json'), 'utf8'));
  const runtimeVersion = getDshRuntimeVersion();
  const plugins = [];
  for (const name of Object.keys(manifest.dependencies ?? {})) {
    const plugin = JSON.parse(await readFile(resolve(runtime, 'node_modules', name, 'package.json'), 'utf8'));
    if (!plugin.dsh?.bundle && !plugin.dsh?.client) continue;
    const issue = evaluatePluginCompatibility(plugin, {}, runtimeVersion);
    if (issue) throw new Error(`Cannot bundle ${plugin.name}@${plugin.version}: DSH ${runtimeVersion} does not satisfy ${JSON.stringify(issue.requirements)}. Select a compatible plugin artifact; DSH would skip this plugin at startup.`);
    plugins.push({ name: plugin.name, version: plugin.version });
  }
  return { runtimeVersion, plugins };
}
