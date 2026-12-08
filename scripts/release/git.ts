import { execFile, spawn } from 'node:child_process';
import { repositoryIdentity } from '../../src/updates/repository-source';
export { repositoryIdentity };
export function run(file: string, args: string[], cwd: string, env?: Record<string, string>): Promise<string> {
  return new Promise((done, reject) => execFile(file, args, { cwd, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, ...env, GIT_TERMINAL_PROMPT: '0' } }, (error, stdout, stderr) => error ? reject(new Error(`${file} ${args[0]} failed: ${stderr.trim() || error.message}`)) : done(stdout.trim())));
}
export const git = (directory: string, ...args: string[]) => run('git', args, directory);
export function assertContentSafe(text: string, label: string, forbidden: string[]) {
  if (forbidden.some(value => value && text.toLowerCase().includes(value.toLowerCase()))) throw new Error(`禁止发布内部资料：${label}`);
  if (/-----BEGIN [\w ]*PRIVATE KEY-----|\bgh[pousr]_[A-Za-z0-9]{30,}|\bsk-[A-Za-z0-9_-]{32,}/.test(text)) throw new Error(`疑似凭据，停止发布：${label}`);
}
export async function preflight(directory: string, expectedOrigin: string, clean = true, branch = 'main') {
  if (branch !== 'main' && !/^e2e-[a-f0-9]{32}$/.test(branch)) throw new Error('无效测试分支');
  const urls = (await git(directory, 'remote', 'get-url', '--push', '--all', 'origin')).split('\n');
  if (urls.length !== 1 || repositoryIdentity(urls[0]!) !== repositoryIdentity(expectedOrigin) || repositoryIdentity(await git(directory,'remote','get-url','origin')) !== repositoryIdentity(expectedOrigin)) throw new Error(`origin 与声明的上游不匹配：${directory}`);
  if (await git(directory, 'branch', '--show-current') !== branch) throw new Error(`请先切换到 ${branch}：${directory}`);
  if (clean && await git(directory, 'status', '--porcelain')) throw new Error(`工作区有未提交改动，请先处理：${directory}`);
}
export async function hasCommit(directory: string, revision: string) {
  try { await git(directory, 'cat-file', '-e', `${revision}^{commit}`); return true; } catch { return false; }
}
/**
 * A resume finishes artifacts and a tag that are fixed to the recorded release commit.
 * Later local commits are outside this release, so they are allowed; a rewritten or diverged base is not.
 */
export async function assertReleaseBase(directory: string, head: string): Promise<'same' | 'ahead'> {
  const current = await git(directory, 'rev-parse', 'HEAD');
  if (current === head) return 'same';
  if (!await hasCommit(directory, head)) throw new Error(`本地找不到原发布提交 ${head}；请先同步 origin/main 后重试`);
  if (!await git(directory, 'merge-base', '--is-ancestor', head, current).then(() => true).catch(() => false))
    throw new Error(`续跑必须基于原发布提交 ${head}；当前 HEAD 已不再包含该提交，请恢复后再试`);
  return 'ahead';
}
export async function updateMain(directory: string) {
  await git(directory, 'fetch', 'origin', 'main');
  const remote = await git(directory, 'rev-parse', 'FETCH_HEAD');
  const local = await git(directory, 'rev-parse', 'HEAD');
  const base = await git(directory, 'merge-base', local, remote);
  if (base === local) await git(directory, 'merge', '--ff-only', remote);
  else if (base !== remote) throw new Error(`main 已分叉，请手动合并后重试：${directory}`);
  return remote;
}
/** Audit object bytes without the command-output buffer limit, including split tokens. */
async function auditObject(directory: string, oid: string, label: string, forbidden: string[]) {
  const child = spawn('git', ['cat-file', '-p', oid], {cwd: directory, env: {...process.env, GIT_TERMINAL_PROMPT: '0'}, stdio: ['ignore', 'pipe', 'pipe']});
  let failure: Error | undefined;
  const closed = new Promise<number | null>(done => {
    child.once('error', error => { failure = error; });
    child.once('close', done);
  });
  let diagnostic = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', text => { diagnostic = (diagnostic + text).slice(-4096); });
  child.stdout.setEncoding('utf8');
  const overlap = Math.max(256, ...forbidden.map(value => value.length + 1));
  let tail = '';
  try {
    for await (const chunk of child.stdout) {
      const text = tail + chunk;
      assertContentSafe(text, label, forbidden);
      // A PEM header permits an arbitrarily long word/space label. Preserve its
      // start while retaining only the suffix needed by the remaining patterns.
      const header = /-----BEGIN [\w ]*$/.test(text);
      tail = text.slice(-overlap);
      if (header && !tail.includes('-----BEGIN ')) tail = '-----BEGIN ' + tail;
    }
    if (await closed !== 0 || failure) throw failure ?? new Error(`git cat-file failed: ${diagnostic.trim()}`);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  }
}
/** Inspect every outgoing object, including files deleted in a later commit. */
export async function auditOutgoing(directory: string, remote: string, forbidden: string[]) {
  const objects = await git(directory, 'rev-list', '--objects', `${remote}..HEAD`);
  for (const line of objects.split('\n').filter(Boolean)) {
    const [oid, ...path] = line.split(' ');
    const type = await git(directory, 'cat-file', '-t', oid!);
    assertContentSafe(path.join(' '), oid!, forbidden);
    if (type === 'blob' || type === 'commit') await auditObject(directory, oid!, path.join(' ') || oid!, forbidden);
  }
}
export async function commitChanges(directory: string, message: string, paths: string[] = ['.'], options: {includeIgnored?: boolean} = {}) {
  await git(directory, 'add', '-A', ...(options.includeIgnored ? ['--force'] : []), '--', ...paths);
  if (!await git(directory, 'diff', '--cached', '--name-only')) return;
  await git(directory, 'commit', '-m', `${message}\n\nGeneration-Mode: AI-Pure`);
}
export async function pushMain(directory: string, expectedOrigin: string, forbidden: string[], expectedHead?: string) {
  await preflight(directory, expectedOrigin);
  const remote = await updateMain(directory);
  await auditOutgoing(directory, remote, forbidden);
  const head = await git(directory, 'rev-parse', 'HEAD');
  if (expectedHead && head !== expectedHead) throw new Error('发布提交在推送前发生变化，请重新检查标签');
  await git(directory, 'push', 'origin', `${head}:refs/heads/main`);
  const actual = (await git(directory, 'ls-remote', 'origin', 'refs/heads/main')).split(/\s/)[0];
  if (actual !== head) throw new Error(`远端 main 未确认目标提交：${directory}`);
  console.log(`PUSHED ${directory} ${head}`);
}
/** Reserve a unique test branch without ever replacing an existing remote ref. */
export async function reserveTestBranch(directory:string, expectedOrigin:string, branch:string) {
  if (!/^e2e-[a-f0-9]{32}$/.test(branch)) throw new Error('无效测试分支');
  await preflight(directory,expectedOrigin);
  await git(directory,'checkout','-b',branch);
  const ref=`refs/heads/${branch}`;
  await git(directory,'push',`--force-with-lease=${ref}:`,'origin',`HEAD:${ref}`);
  const remote=(await git(directory,'ls-remote','origin',ref)).split(/\s/)[0];
  if (remote!==await git(directory,'rev-parse','HEAD')) throw new Error('测试分支未确认');
}
export async function updateTestBranch(directory:string, branch:string) {
  if (!/^e2e-[a-f0-9]{32}$/.test(branch)) throw new Error('无效测试分支');
  await git(directory,'fetch','origin',branch);
  const remote=await git(directory,'rev-parse','FETCH_HEAD'), local=await git(directory,'rev-parse','HEAD');
  const base=await git(directory,'merge-base',local,remote);
  if (base===local) await git(directory,'merge','--ff-only',remote);
  else if (base!==remote) throw new Error('测试分支已分叉');
  return remote;
}
export async function pushTestBranch(directory:string, expectedOrigin:string, branch:string, forbidden:string[], expectedHead?:string) {
  if (!/^e2e-[a-f0-9]{32}$/.test(branch)) throw new Error('无效测试分支');
  await preflight(directory,expectedOrigin,true,branch);
  const remote=await updateTestBranch(directory,branch);
  await auditOutgoing(directory,remote,forbidden);
  const head=await git(directory,'rev-parse','HEAD');
  if (expectedHead && head!==expectedHead) throw new Error('发布提交在推送前发生变化，请重新检查标签');
  await git(directory,'push','origin',`${head}:refs/heads/${branch}`);
  const actual=(await git(directory,'ls-remote','origin',`refs/heads/${branch}`)).split(/\s/)[0];
  if (actual!==head) throw new Error('测试分支未确认目标提交');
}

export async function assertTagAvailable(directory: string, tag: string, commit: string) {
  if (!/^v\d+\.\d+\.\d+$/.test(tag) || !/^[a-f0-9]{40,64}$/.test(commit)) throw new Error('发行标签或提交无效');
  const read = async () => (await git(directory, 'ls-remote', 'origin', `refs/tags/${tag}`, `refs/tags/${tag}^{}`)).split('\n').filter(Boolean).map(line => line.split(/\s/)[0]);
  const before = await read();
  if (before.length && !before.includes(commit)) throw new Error(`远端标签 ${tag} 已指向其他提交，禁止移动`);
  const local = await git(directory, 'rev-parse', '--verify', `refs/tags/${tag}^{commit}`).catch(() => '');
  if (local && local !== commit) throw new Error(`本地标签 ${tag} 已指向其他提交，禁止移动`);
  return {before, local};
}
export async function pushTag(directory: string, tag: string, commit: string) {
  const {before, local} = await assertTagAvailable(directory, tag, commit);
  if (!before.length) {
    if (!local) await git(directory, 'tag', tag, commit);
    await git(directory, 'push', 'origin', `refs/tags/${tag}`);
  }
  const actual = (await git(directory, 'ls-remote', 'origin', `refs/tags/${tag}`, `refs/tags/${tag}^{}`)).split('\n').filter(Boolean).map(line => line.split(/\s/)[0]);
  if (!actual.includes(commit)) throw new Error(`远端标签 ${tag} 未确认目标提交`);
  console.log(`TAGGED ${tag} ${commit}`);
}
