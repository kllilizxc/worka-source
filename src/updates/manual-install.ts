import { readFile } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { installedPackageKey } from './install-key';
import { validateConfig } from './sources';
import type { UpdateConfig } from './types';

const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
export interface ManualWorkaUpdate { command: string; packageName: string; version: string }

/** Describe the native CLI operation. Never discover other profiles or execute it. */
export async function manualWorkaUpdate(packageRoot: string, input: UpdateConfig, version: string,
  environment = process.env, argv = process.argv): Promise<ManualWorkaUpdate> {
  const config = validateConfig(input), { packageName, registry } = config;
  if (!packageName || !registry || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.test(version)) throw new Error('缺少固定的 Worka 包名、版本或 registry');
  const home = environment.DSH_HOME && isAbsolute(environment.DSH_HOME) ? resolve(environment.DSH_HOME) : undefined;
  let profile: string | undefined, installName = packageName;
  // The current package path may prove its profile even when DSH has stripped argv.
  if (home) {
    const path = relative(resolve(home, 'profiles'), resolve(packageRoot)), parts = path.split(sep);
    if (!isAbsolute(path) && parts[0] !== '..' && parts[1] === 'node_modules') profile = parts[0];
  }
  if (!profile) {
    const index = argv.indexOf('--profile', 2);
    if (index >= 0) profile = argv[index + 1];
    else if (argv[2] && !argv[2].startsWith('-') && argv[2] !== 'plugin') profile = argv[2];
  }
  if (profile && !/^[\w][\w.-]*$/.test(profile)) profile = undefined;
  if (home && profile) {
    const directory = resolve(home, 'profiles', profile);
    try {
      const manifest = JSON.parse(await readFile(resolve(directory, 'package.json'), 'utf8'));
      installName = await installedPackageKey(directory, packageName, packageRoot, manifest.dependencies);
    } catch (error) {
      // A CLI argument alone cannot prove which dependency key owns this Worka.
      // Leave both choices explicit rather than risk installing a second alias.
      profile = undefined;
    }
  }
  const target = installName === packageName ? `${packageName}@${version}` : `${installName}@npm:${packageName}@${version}`;
  const selectedProfile = profile ? quote(profile) : '"${WORKA_PROFILE:?请先设置当前DSH的profile}"';
  const scope = packageName.startsWith('@') ? [`--${packageName.split('/')[0]}:registry=${registry}`] : [];
  const args = [target, '--save-exact', '--config.auto-install-peers=false', `--registry=${registry}`, ...scope].map(quote).join(' ');
  return { packageName, version, command: `${home ? `DSH_HOME=${quote(home)} ` : ''}dsh plugin --profile ${selectedProfile} add ${args}` };
}
