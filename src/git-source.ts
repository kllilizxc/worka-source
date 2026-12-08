import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { realpath } from 'node:fs/promises';
import { resolve, relative, isAbsolute } from 'node:path';
import { gt, parse } from 'semver';
const execute = promisify(execFile);

/** Plain package links follow stable root releases. Publishers also inspect prerelease tags for conflicts. */
export function highestReleaseTag(tags: Iterable<string>, includePrerelease = false) {
  let latest: string | undefined;
  for (const tag of tags) {
    if (!tag.startsWith('v')) continue;
    const version = parse(tag.slice(1));
    if (!version || version.version !== tag.slice(1) || (!includePrerelease && version.prerelease.length)) continue;
    if (!latest || gt(tag.slice(1), latest.slice(1))) latest = tag;
  }
  return latest;
}
export interface GitHubTag { name: string; commit: {sha: string} }
export async function latestGitHubReleaseTag(readPage: (page: number) => Promise<GitHubTag[]>, includePrerelease = false) {
  let latest: GitHubTag | undefined;
  for (let page = 1; ; page++) {
    const tags = await readPage(page);
    if (!Array.isArray(tags)) throw new Error('GitHub 返回的版本标签无效');
    const name = highestReleaseTag(tags.map(tag => tag.name), includePrerelease);
    if (name && (!latest || gt(name, latest.name))) latest = tags.find(tag => tag.name === name);
    if (tags.length < 100) return latest;
  }
}
/** Resolve a public package without using GitHub's anonymous REST quota. */
export async function remotePackageRef(repository: string, requested?: string, signal?: AbortSignal) {
  const {stdout} = await execute('git', ['-c','http.followRedirects=false','ls-remote','--symref','--',repository,'HEAD','refs/tags/v*',...(requested ? ['refs/heads/'+requested,'refs/tags/'+requested,'refs/tags/'+requested+'^{}'] : [])], {
    signal, timeout:30_000, maxBuffer:8*1024*1024, env:{...process.env,GIT_TERMINAL_PROMPT:'0'},
  });
  const refs = new Map<string,string>();
  let branch: string | undefined;
  for (const line of stdout.split('\n')) {
    const [value, name] = line.trim().split('\t');
    if (name === 'HEAD' && value?.startsWith('ref: refs/heads/')) branch = value.slice('ref: refs/heads/'.length);
    if (value && name && /^[a-f0-9]{40}$/.test(value)) refs.set(name,value);
  }
  const tag = requested ?? highestReleaseTag([...refs.keys()].filter(name=>name.startsWith('refs/tags/')).map(name=>name.slice(10)));
  if (tag) {
    const sha = refs.get('refs/tags/'+tag+'^{}') ?? refs.get('refs/tags/'+tag);
    if (sha) return {ref:tag,commit:sha,pinned:!!requested,...(!requested ? {trackTags:true as const} : {})};
    if (requested && highestReleaseTag([requested],true)) throw new Error('找不到固定的版本标签');
  }
  const ref = requested ?? branch, commit = requested ? refs.get('refs/heads/'+requested) : refs.get('HEAD');
  if (!ref || !commit) throw new Error('找不到指定分支或版本');
  return {ref,commit,pinned:false,...(!requested ? {trackTags:true as const} : {})};
}

export function checkoutPackage(address: string, dest: string, ref?: string, signal?: AbortSignal, path?: string) {
  return checkout(address, dest, ref, signal, true, path);
}

export function parseRepository(address: string) {
  const url = new URL(address);
  if (
    url.protocol !== "https:" ||
    url.port ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error("仅支持 GitHub / GitHub Enterprise HTTPS 仓库地址");
  const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  const [owner, rawRepo, ...tail] = parts;
  if (
    !owner ||
    !rawRepo ||
    !/^[\w.-]+$/.test(owner) ||
    !/^[\w.-]+$/.test(rawRepo) ||
    (tail.length && tail[0] !== "tree")
  )
    throw new Error("无效仓库地址");
  const repo = rawRepo.replace(/\.git$/, "");
  return {
    repository: `https://${url.hostname}/${owner}/${repo}`,
    git: `https://${url.hostname}/${owner}/${repo}.git`,
    tree: tail.slice(1),
  };
}
export async function contained(root: string, path: string) {
  if (isAbsolute(path) || path.split(/[\\/]/).includes(".."))
    throw new Error("代码目录越界");
  const realRoot = await realpath(root),
    target = await realpath(resolve(root, path));
  if (
    relative(realRoot, target).startsWith("..") ||
    isAbsolute(relative(realRoot, target))
  )
    throw new Error("代码目录越界");
  return target;
}
export async function checkout(address: string, dest: string, explicitRef?: string, signal?: AbortSignal, packageLink = false, memberPath?: string) {
  signal?.throwIfAborted();
  const parsed = parseRepository(address);
  await execute("git", ["clone", "--filter=blob:none", "--no-checkout", "--", parsed.git, dest], {
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    timeout: 120_000,
    signal,
    maxBuffer: 1024 * 1024,
  });
  let ref = explicitRef ?? "HEAD",
    path = memberPath ?? ".";
  let tag: string | undefined;
  if (packageLink && !explicitRef && !parsed.tree.length) {
    const tags = await execute('git', ['for-each-ref', '--format=%(refname:strip=2)', 'refs/tags/v*'], {cwd: dest, signal});
    tag = highestReleaseTag(tags.stdout.split('\n'));
    if (tag) ref = 'refs/tags/' + tag;
  }
  if (!explicitRef && parsed.tree.length) {
    let found = false;
    for (let count = parsed.tree.length; count >= 1; count--) {
      const candidate = parsed.tree.slice(0, count).join("/");
      for (const name of [
        `refs/remotes/origin/${candidate}`,
        `refs/tags/${candidate}`,
        candidate,
      ]) {
        try {
          await execute(
            "git",
            ["rev-parse", "--verify", "--end-of-options", `${name}^{commit}`],
            { cwd: dest, signal, timeout: 120_000 },
          );
          ref = name;
          path = parsed.tree.slice(count).join("/") || ".";
          found = true;
          break;
        } catch {}
      }
      if (found) break;
    }
    if (!found) throw new Error("找不到指定分支或版本");
  }
  if (packageLink && explicitRef && highestReleaseTag([explicitRef],true)) {
    ref = 'refs/tags/'+explicitRef;
  } else if (explicitRef) {
    try {
      await execute(
        "git",
        ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`],
        { cwd: dest, signal, timeout: 120_000 },
      );
    } catch {
      ref = `refs/remotes/origin/${explicitRef}`;
    }
  }
  const { stdout } = await execute(
    "git",
    ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`],
    { cwd: dest, signal, timeout: 120_000 },
  );
  const commit = stdout.trim();
  let branch: string | undefined;
  const branchRef = ref === 'HEAD' ? 'refs/remotes/origin/HEAD' : ref.startsWith('refs/remotes/origin/') ? ref : `refs/remotes/origin/${ref}`;
  try {
    const result = await execute('git', ['rev-parse', '--symbolic-full-name', '--verify', '--end-of-options', branchRef], { cwd: dest, signal });
    const symbolic = result.stdout.trim();
    if (symbolic.startsWith('refs/remotes/origin/')) branch = symbolic.slice('refs/remotes/origin/'.length);
  } catch {}
  if (branch === 'HEAD') {
    const result = await execute('git', ['symbolic-ref', 'refs/remotes/origin/HEAD'], { cwd: dest, signal });
    branch = result.stdout.trim().slice('refs/remotes/origin/'.length);
  }
  if (path !== '.' && !isAbsolute(path) && !path.split(/[\\/]/).includes('..')) {
    await execute("git", ["sparse-checkout", "set", "--cone", "--", path], { cwd: dest, signal, timeout: 30_000 }).catch(() => {});
  }
  await execute("git", ["checkout", "--detach", commit], { cwd: dest, signal, timeout: 120_000 });
  return {
    root: await contained(dest, path),
    source: { repository: parsed.repository, commit, path, ref: tag ?? branch ?? ref.replace(/^refs\/tags\//, ''), pinned: !branch && !tag, ...(packageLink && !explicitRef && !parsed.tree.length ? { trackTags: true as const } : {}) },
  };
}
