import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const tar = promisify(execFile);
const options = { maxBuffer: 4 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C' } };

export interface AgentPluginConfig {
  bytes: Buffer;
  configProbe: string;
  /** The default configuration path relative to the plugin package. */
  packagePath: string;
}

function relativeFile(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value || /[\\\0\r\n:]/.test(value)
    || value.startsWith('/') || value.startsWith('~')
    || value.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new Error(`${label} must be a relative file path without traversal`);
  }
  return value;
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`);
  return value as Record<string, unknown>;
}

/** Read defaults from a versioned plugin archive without extraction or install hooks. */
export async function readAgentPluginConfig(archive: string, expected: {
  package?: string; version?: string; configProbe?: string; required?: boolean;
} = {}): Promise<AgentPluginConfig | undefined> {
  const listing = (await tar('tar', ['-tzf', archive], options)).stdout.trimEnd().split('\n');
  const details = (await tar('tar', ['-tvzf', archive], options)).stdout.trimEnd().split('\n');
  if (listing.length !== details.length) throw new Error('Agent plugin archive has ambiguous entries');
  const entries = new Map<string, string>();
  for (let index = 0; index < listing.length; index++) {
    const path = listing[index]!.replace(/\/$/, '');
    relativeFile(path, 'Agent plugin archive entry');
    if (path !== 'package' && !path.startsWith('package/')) throw new Error('Agent plugin archive entries must be inside package/');
    if (entries.has(path)) throw new Error('Agent plugin archive contains duplicate entries');
    const type = details[index]![0];
    if (type !== '-' && type !== 'd') throw new Error('Agent plugin archive must not contain links or special files');
    entries.set(path, type);
  }
  async function read(path: string): Promise<Buffer> {
    if (entries.get(path) !== '-') throw new Error(`Agent plugin archive is missing a regular file: ${path}`);
    const { stdout } = await tar('tar', ['-xOzf', archive, path], { ...options, encoding: 'buffer' });
    return stdout;
  }
  const manifest = object(JSON.parse((await read('package/package.json')).toString('utf8')), 'Agent plugin package.json');
  if (expected.package !== undefined && manifest.name !== expected.package
    || expected.version !== undefined && manifest.version !== expected.version) {
    throw new Error('Agent plugin archive package name/version does not match agents.json');
  }
  if (manifest.workaAgent === undefined) {
    if (expected.required || expected.configProbe !== undefined) {
      throw new Error('Agent plugin must bundle configDefaults in package.json workaAgent; user-local configuration is not a release input');
    }
    return undefined;
  }
  const metadata = object(manifest.workaAgent, 'Agent plugin workaAgent');
  const packagePath = relativeFile(metadata.configDefaults, 'Agent plugin configDefaults');
  const configProbe = relativeFile(metadata.configProbe, 'Agent plugin configProbe');
  if (expected.configProbe !== undefined && configProbe !== expected.configProbe) {
    throw new Error('Agent plugin configProbe does not match agents.json');
  }
  const bytes = await read(`package/${packagePath}`);
  const configuration = object(JSON.parse(bytes.toString('utf8')), 'Agent plugin default configuration');
  if (/\{(?:env|file):[^}]*\}/.test(JSON.stringify(configuration))) {
    throw new Error('Agent plugin default configuration must be self-contained; env/file references are not allowed');
  }
  return { bytes, configProbe, packagePath };
}
