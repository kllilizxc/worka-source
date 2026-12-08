import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { promisify } from 'node:util';
import { git, repositoryIdentity } from './git';

export interface AgentManifestSource {
  repository: string;
  ref: string;
  path: string;
}

function repositoryPath(value: unknown): value is string {
  return typeof value === 'string' && !!value && !/[\\\x00-\x1f\x7f:]/.test(value)
    && value.split('/').every(part => !!part && part !== '.' && part !== '..' && part.toLowerCase() !== '.git');
}

/** Private build configuration selects this source; public editions must discard it. */
export function parseAgentManifestSource(value: unknown): AgentManifestSource {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('agentManifestSource 必须包含 repository、ref 和 path');
  const source = value as Record<string, unknown>;
  if (Object.keys(source).some(key => !['repository', 'ref', 'path'].includes(key))) throw new Error('agentManifestSource 包含未知字段');
  if (typeof source.repository !== 'string' || !source.repository || /\s|\x00/.test(source.repository)) throw new Error('agentManifestSource.repository 需要 HTTPS 或 SSH 仓库地址');
  const identity = repositoryIdentity(source.repository);
  if (!identity.split('/').slice(1).every(Boolean) || !identity.includes('/')) throw new Error('agentManifestSource.repository 缺少仓库路径');
  if (typeof source.ref !== 'string' || source.ref !== 'main' && !/^(?:[a-f\d]{40}|[a-f\d]{64})$/i.test(source.ref)) throw new Error('agentManifestSource.ref 只允许 main 或完整提交 SHA');
  if (!repositoryPath(source.path) || source.path.split('/').at(-1) !== 'agents.json') throw new Error('agentManifestSource.path 必须是仓库内的 agents.json 路径');
  return { repository: source.repository, ref: source.ref, path: source.path };
}

const gitOptions = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false'];
const execute = promisify(execFile);

/** Fetch once, pin the resolved commit, and materialize only its self-contained manifest directory.
 * Reading blobs avoids checkout hooks, attribute filters and references to files on the builder. */
export async function fetchAgentManifestSource(value: AgentManifestSource, options: {
  git?: typeof git;
  temporaryRoot?: string;
} = {}): Promise<{ path: string; commit: string; cleanup: () => Promise<void> }> {
  const source = parseAgentManifestSource(value);
  const temporary = await mkdtemp(resolve(options.temporaryRoot ?? tmpdir(), 'worka-agent-manifest-'));
  const checkout = resolve(temporary, 'repository'), snapshot = resolve(temporary, 'snapshot');
  const cleanup = () => rm(temporary, { recursive: true, force: true });
  const command = (directory: string, ...args: string[]) => (options.git ?? git)(directory, ...gitOptions, ...args);
  try {
    await command(temporary, 'clone', '--no-checkout', '--no-tags', '--no-hardlinks', '--no-recurse-submodules', '--template=', '--depth', '1', '--', source.repository, checkout);
    await command(checkout, 'fetch', '--no-tags', '--depth', '1', '--', 'origin', source.ref);
    const commit = await command(checkout, 'rev-parse', '--verify', 'FETCH_HEAD^{commit}');
    if (!/^(?:[a-f\d]{40}|[a-f\d]{64})$/.test(commit) || source.ref !== 'main' && commit !== source.ref.toLowerCase()) throw new Error('接入插件来源未解析到声明的固定提交');
    const directory = dirname(source.path), prefix = directory === '.' ? '' : directory + '/';
    const entries = await command(checkout, 'ls-tree', '-r', '-z', '--full-tree', commit, '--', directory);
    const files = entries.split('\0').filter(Boolean).map(entry => {
      const match = /^(\d{6}) (\w+) ([a-f\d]+)\t([\s\S]+)$/.exec(entry);
      if (!match) throw new Error('接入插件来源包含无效 Git 文件记录');
      const [, mode, type, oid, path] = match;
      if ((mode !== '100644' && mode !== '100755') || type !== 'blob') throw new Error('接入插件来源不允许符号链接或子模块');
      if (!repositoryPath(path) || !path!.startsWith(prefix)) throw new Error('接入插件来源包含越界文件路径');
      return { path: path!, oid: oid!, executable: mode === '100755' };
    });
    if (!files.some(file => file.path === source.path)) throw new Error('固定提交内缺少 agents.json');
    for (const file of files) {
      const { stdout } = await execute('git', [...gitOptions, 'cat-file', 'blob', file.oid], {
        cwd: checkout, encoding: 'buffer', maxBuffer: 64 * 1024 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      });
      const destination = resolve(snapshot, file.path);
      await mkdir(dirname(destination), { recursive: true });
      await writeFile(destination, stdout, { mode: file.executable ? 0o700 : 0o600, flag: 'wx' });
    }
    return { path: resolve(snapshot, source.path), commit, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
