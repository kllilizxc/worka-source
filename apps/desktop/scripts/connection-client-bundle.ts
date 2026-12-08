import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { auditConnectionClient, installConnectionClientBundle, localBundlePath } from './prepare-connection-client.ts';

const usage = 'Usage: connection-client-bundle.ts export|install --from DIRECTORY --to DIRECTORY; audit --from DIRECTORY';

export function bundleOptions(args: string[]) {
  const [command, ...rest] = args;
  if (!['export', 'install', 'audit'].includes(command)) throw new Error(usage);
  const options: { from?: string; to?: string } = {};
  for (let i = 0; i < rest.length; i += 2) {
    const flag = rest[i], value = rest[i + 1];
    if (!['--from', '--to'].includes(flag) || !value || value.startsWith('--')) throw new Error(usage);
    const name = flag === '--from' ? 'from' : 'to';
    if (options[name]) throw new Error(`Duplicate ${flag}`);
    options[name] = localBundlePath(value);
  }
  if (!options.from || (command === 'audit' ? options.to !== undefined : !options.to)) throw new Error(usage);
  return { command, from: options.from, to: options.to };
}

export async function runBundleCommand(args: string[]) {
  const options = bundleOptions(args);
  const directory = options.command === 'audit' ? options.from : options.to!;
  const receipt = options.command === 'audit'
    ? await auditConnectionClient(directory)
    : await installConnectionClientBundle(options.from, directory);
  return { command: options.command, directory, platform: receipt.platform, arch: receipt.arch,
    sha256: receipt.sha256, sourceLockSha256: receipt.sourceLockSha256,
    receipt: resolve(directory, 'connection-client.json'),
    remoteConnectionBinary: resolve(directory, receipt.binary) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { console.log(JSON.stringify(await runBundleCommand(process.argv.slice(2)), null, 2)); }
  catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
}
