import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { HttpError } from '../http/status-error';
import { ApiError, type GitHubPublicationClient } from '../github-repository';
import { isPrivateSourcePath, isPublicationSourcePath } from '../note-publication';
import { PREBUILT } from '../runtime/published-artifact';
import type { MarketKind } from './catalog';
import { gitBlob, readRepositorySubtree, replaceRepositorySubtree } from './source-release';

const enc = encodeURIComponent;
const MAX_DIFF_CELLS = 4_000_000;
const MAX_BLOB_BYTES = 8 * 1024 * 1024;

export interface ContributionHunk {
  index: number;
  header: string;
  lines: string[];
}

export interface ContributionFileChange {
  path: string;
  status: 'added' | 'modified' | 'deleted';
  binary?: boolean;
  hunks: ContributionHunk[];
}

export interface ContributionSelection {
  path: string;
  hunks?: number[];
}

export interface ContributionInspection {
  kind: MarketKind;
  objectId: string;
  repository: string;
  path: string;
  baseBranch: string;
  baseCommit: string;
  canPushUpstream: boolean;
  files: ContributionFileChange[];
}

export interface FrozenContribution {
  repository: string;
  path: string;
  baseBranch: string;
  baseCommit: string;
  author: string;
  title: string;
  description: string;
  /** Reviewed upstream blob SHA (or null when absent) for every touched/deleted path. */
  baseShas: Record<string, string | null>;
  /** Resulting base64 file bytes for added/modified paths, or null for deleted paths. */
  changes: Record<string, string | null>;
  /** Human-readable diff text per path for preview inspection. */
  diffs: Record<string, string>;
}

interface RawEdit {
  baseStart: number;
  baseEnd: number;
  localStart: number;
  localEnd: number;
}

function splitLines(text: string): string[] {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

function cleanLine(line: string): string {
  return line.replace(/\r?\n$/, '');
}

function computeRawEdits(baseLines: string[], localLines: string[]): RawEdit[] | null {
  let start = 0, endA = baseLines.length, endB = localLines.length;
  while (start < endA && start < endB && baseLines[start] === localLines[start]) start++;
  while (endA > start && endB > start && baseLines[endA - 1] === localLines[endB - 1]) { endA--; endB--; }
  const n = endA - start, m = endB - start;
  if (n === 0 && m === 0) return [];
  if (n * m > MAX_DIFF_CELLS) {
    return [{ baseStart: start, baseEnd: endA, localStart: start, localEnd: endB }];
  }
  const rows = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      rows[i]![j] = baseLines[start + i] === localLines[start + j]
        ? rows[i + 1]![j + 1]! + 1
        : Math.max(rows[i + 1]![j]!, rows[i]![j + 1]!);
    }
  }
  const raw: RawEdit[] = [];
  let i = 0, j = 0;
  let current: RawEdit | undefined;
  const flush = () => { if (current) raw.push(current); current = undefined; };
  while (i < n || j < m) {
    if (i < n && j < m && baseLines[start + i] === localLines[start + j]) {
      flush();
      i++;
      j++;
      continue;
    }
    current ??= { baseStart: start + i, baseEnd: start + i, localStart: start + j, localEnd: start + j };
    if (j < m && (i === n || rows[i]![j + 1]! >= rows[i + 1]![j]!)) {
      current.localEnd = start + ++j;
    } else {
      current.baseEnd = start + ++i;
    }
  }
  flush();
  // Merge only directly adjacent edit blocks so distinct logical hunks remain independently selectable.
  const merged: RawEdit[] = [];
  for (const edit of raw) {
    const prev = merged.at(-1);
    if (prev && edit.baseStart <= prev.baseEnd + 1) {
      prev.baseEnd = edit.baseEnd;
      prev.localEnd = edit.localEnd;
    } else {
      merged.push({ ...edit });
    }
  }
  return merged;
}

export function computeDiffHunks(baseText: string, localText: string, context = 2): { edits: RawEdit[]; hunks: ContributionHunk[] } {
  const baseLines = splitLines(baseText);
  const localLines = splitLines(localText);
  const edits = computeRawEdits(baseLines, localLines) ?? [];
  const hunks: ContributionHunk[] = edits.map((edit, index) => {
    const ctxBeforeStart = Math.max(0, edit.baseStart - context);
    const ctxAfterEnd = Math.min(baseLines.length, edit.baseEnd + context);
    const beforeCount = edit.baseStart - ctxBeforeStart;
    const afterCount = ctxAfterEnd - edit.baseEnd;
    const oldStart = ctxBeforeStart + 1;
    const oldCount = beforeCount + (edit.baseEnd - edit.baseStart) + afterCount;
    const newStart = Math.max(0, edit.localStart - beforeCount) + 1;
    const newCount = beforeCount + (edit.localEnd - edit.localStart) + afterCount;
    const header = `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`;
    const lines: string[] = [];
    for (let k = ctxBeforeStart; k < edit.baseStart; k++) lines.push(' ' + cleanLine(baseLines[k]!));
    for (let k = edit.baseStart; k < edit.baseEnd; k++) lines.push('-' + cleanLine(baseLines[k]!));
    for (let k = edit.localStart; k < edit.localEnd; k++) lines.push('+' + cleanLine(localLines[k]!));
    for (let k = edit.baseEnd; k < ctxAfterEnd; k++) lines.push(' ' + cleanLine(baseLines[k]!));
    return { index, header, lines };
  });
  return { edits, hunks };
}

export function applySelectedHunks(baseText: string, localText: string, selectedIndices?: readonly number[]): string {
  if (selectedIndices === undefined) return localText;
  const baseLines = splitLines(baseText);
  const localLines = splitLines(localText);
  const { edits } = computeDiffHunks(baseText, localText);
  const chosen = new Set(selectedIndices);
  const out: string[] = [];
  let cursor = 0;
  for (let index = 0; index < edits.length; index++) {
    const edit = edits[index]!;
    if (!chosen.has(index)) continue;
    out.push(...baseLines.slice(cursor, edit.baseStart));
    out.push(...localLines.slice(edit.localStart, edit.localEnd));
    cursor = edit.baseEnd;
  }
  out.push(...baseLines.slice(cursor));
  return out.join('');
}

export function renderUnifiedDiff(path: string, baseText: string | undefined, nextText: string | undefined): string {
  const before = baseText ?? '';
  const after = nextText ?? '';
  const { hunks } = computeDiffHunks(before, after, 3);
  const head = [
    `--- ${baseText === undefined ? '/dev/null' : 'a/' + path}`,
    `+++ ${nextText === undefined ? '/dev/null' : 'b/' + path}`,
  ];
  return [...head, ...hunks.flatMap(hunk => [hunk.header, ...hunk.lines])].join('\n') + '\n';
}

export function decodeUtf8Text(bytes: Uint8Array): string | undefined {
  if (bytes.length > 256 * 1024 || bytes.includes(0)) return undefined;
  const text = Buffer.from(bytes).toString('utf8');
  return Buffer.from(text, 'utf8').equals(bytes) ? text : undefined;
}

interface TreeRow { path: string; type: string; mode: string; sha: string; size?: number }

export const isPrivateContributionPath = (path: string) => isPrivateSourcePath(path) || isPublicationSourcePath(path);

async function optional<T>(request: Promise<T>, statuses = [404]): Promise<T | undefined> {
  try { return await request; }
  catch (error) { if (!(error instanceof ApiError) || !statuses.includes(error.status)) throw error; return undefined; }
}

/** Read the upstream files eligible for a contribution at the reviewed commit. */
export async function readUpstreamPackageFiles(
  client: GitHubPublicationClient,
  repository: string,
  commitSha: string,
  packagePath: string,
  kind: MarketKind,
): Promise<{ rootTreeSha: string; subtreeSha?: string; files: Record<string, Buffer>; shas: Record<string, string> }> {
  const api = '/repos' + new URL(repository).pathname;
  const commit = await client.request<{ tree: { sha: string } }>(`${api}/git/commits/${commitSha}`);
  const rootTreeSha = commit.tree.sha;
  const subtree = await readRepositorySubtree(client, api, rootTreeSha, packagePath);
  const files: Record<string, Buffer> = Object.create(null);
  const shas: Record<string, string> = Object.create(null);
  if (!subtree.exists || !subtree.treeSha) return { rootTreeSha, files, shas };

  async function walk(treeSha: string, prefix = '') {
    const listing = await client.request<{ truncated: boolean; tree: TreeRow[] }>(`${api}/git/trees/${treeSha}`);
    if (listing.truncated) throw new HttpError(409, '上游目录文件过多，无法构建贡献预览', 'publication-conflict');
    for (const entry of listing.tree) {
      const rel = prefix ? `${prefix}/${entry.path}` : entry.path;
      if (isPrivateContributionPath(rel)) continue;
      if (kind === 'note' && (rel === 'worka-prebuilt' || rel.startsWith(PREBUILT))) continue;
      if (entry.type === 'tree') {
        await walk(entry.sha, rel);
      } else if (entry.type === 'blob') {
        shas[rel] = entry.sha;
        const blob = await client.request<{ encoding: string; content: string }>(`${api}/git/blobs/${entry.sha}`);
        if (blob.encoding !== 'base64') throw new Error(`无法读取上游文件：${rel}`);
        const bytes = Buffer.from(blob.content, 'base64');
        if (bytes.length > MAX_BLOB_BYTES || gitBlob(bytes) !== entry.sha) throw new Error(`上游文件校验失败：${rel}`);
        files[rel] = bytes;
      }
    }
  }
  await walk(subtree.treeSha);
  return { rootTreeSha, subtreeSha: subtree.treeSha, files, shas };
}

/** Update a nested tree of entries by replacing/adding/deleting relative paths while keeping untouched subtrees intact. */
async function applyChangesToSubtree(
  client: GitHubPublicationClient,
  writeApi: string,
  readApi: string,
  baseSubtreeSha: string | undefined,
  changes: Record<string, { sha: string; content?: string } | null>,
): Promise<string> {
  async function updateDir(treeSha: string | undefined, scoped: Map<string, { sha: string; content?: string } | null>): Promise<string | undefined> {
    const existing = treeSha ? (await client.request<{ truncated: boolean; tree: TreeRow[] }>(`${readApi}/git/trees/${treeSha}`)).tree : [];
    const byName = new Map<string, { path: string; mode: string; type: string; sha?: string; content?: string }>();
    for (const { path, mode, type, sha } of existing) byName.set(path, { path, mode, type, sha });
    const childScopes = new Map<string, Map<string, { sha: string; content?: string } | null>>();
    const directFiles = new Map<string, { sha: string; content?: string }>();
    for (const [relPath, value] of scoped) {
      const slash = relPath.indexOf('/');
      if (slash < 0) {
        if (value === null) byName.delete(relPath);
        else directFiles.set(relPath, value);
      } else {
        const head = relPath.slice(0, slash), rest = relPath.slice(slash + 1);
        let group = childScopes.get(head);
        if (!group) { group = new Map(); childScopes.set(head, group); }
        group.set(rest, value);
      }
    }
    // A path can change kind only after the selected deletions clear the old file or directory.
    for (const [dirName, group] of childScopes) {
      const currentEntry = byName.get(dirName);
      if (currentEntry && currentEntry.type !== 'tree') throw new HttpError(409, `贡献会覆盖未选择删除的文件：${dirName}`, 'publication-conflict');
      const nextSubSha = await updateDir(currentEntry?.sha, group);
      if (!nextSubSha) byName.delete(dirName);
      else byName.set(dirName, { path: dirName, mode: '040000', type: 'tree', sha: nextSubSha });
    }
    for (const [name, value] of directFiles) {
      const current = byName.get(name);
      if (current?.type === 'tree') throw new HttpError(409, `贡献会覆盖未选择删除的目录内容：${name}`, 'publication-conflict');
      // The selected diff changes bytes. The upstream tree owns the executable bit.
      const mode = current?.mode === '100755' ? '100755' : '100644';
      byName.set(name, { path: name, mode, type: 'blob',
        ...(value.content !== undefined ? { content: value.content } : { sha: value.sha }) });
    }
    if (!byName.size) return undefined;
    const created = await client.request<{ sha: string }>(`${writeApi}/git/trees`, 'POST', { tree: [...byName.values()] });
    return created.sha;
  }
  const result = await updateDir(baseSubtreeSha, new Map(Object.entries(changes)));
  if (!result) throw new HttpError(400, '贡献提交不能清空整个作品目录', 'invalid-publication');
  return result;
}

export async function submitContribution(
  client: GitHubPublicationClient,
  contribution: FrozenContribution,
  signal: AbortSignal,
  inlineText: (bytes: Buffer) => string | undefined,
): Promise<{ prUrl: string; prNumber?: number }> {
  const upstreamPath = new URL(contribution.repository).pathname.slice(1);
  const [upstreamOwner, upstreamRepo] = upstreamPath.split('/') as [string, string];
  const api = `/repos/${upstreamOwner}/${upstreamRepo}`;
  const repoMeta = await client.request<{ default_branch: string; allow_forking?: boolean; permissions?: { push?: boolean } }>(api);
  const baseBranch = contribution.baseBranch || repoMeta.default_branch;
  const currentHead = await client.request<{ sha: string; commit: { tree: { sha: string } } }>(`${api}/commits/${enc(baseBranch)}`);

  const digest = createHash('sha256').update(JSON.stringify([
    upstreamPath.toLowerCase(),
    baseBranch,
    contribution.path,
    contribution.changes,
  ])).digest('hex');
  const branch = `worka/contribute/${digest.slice(0, 24)}`;
  const headOwner = repoMeta.permissions?.push ? upstreamOwner : contribution.author;
  const destination = `${headOwner}/${upstreamRepo}`;
  const destApi = `/repos/${destination}`;
  const headSpec = `${headOwner}:${branch}`;

  const findOpenPr = () => client.request<Array<{ number: number; html_url: string }>>(
    `${api}/pulls?state=open&head=${enc(headSpec)}&base=${enc(baseBranch)}`);
  const readBranch = () => optional(client.request<{ object: { sha: string } }>(`${destApi}/git/ref/heads/${enc(branch)}`));

  // Reconcile an interrupted prior attempt before checking concurrent edits: if the PR already opened, return it.
  const existingPr = (await findOpenPr())[0];
  if (existingPr && await readBranch()) {
    return { prUrl: existingPr.html_url, prNumber: existingPr.number };
  }

  // Check if upstream modified any of the touched/deleted files since preview.
  const currentSubtree = await readRepositorySubtree(client, api, currentHead.commit.tree.sha, contribution.path);
  if (currentHead.sha !== contribution.baseCommit) {
    for (const [relPath, reviewedSha] of Object.entries(contribution.baseShas)) {
      const fullPath = contribution.path === '.' ? relPath : `${contribution.path}/${relPath}`;
      const segments = fullPath.split('/');
      const fileName = segments.pop()!;
      const parentPath = segments.join('/') || '.';
      const parentTree = await readRepositorySubtree(client, api, currentHead.commit.tree.sha, parentPath);
      // A directory or submodule added at the reviewed file path also conflicts.
      const currentSha = parentTree.entries.find(entry => entry.path === fileName)?.sha ?? null;
      if (currentSha !== reviewedSha) {
        throw new HttpError(409, `上游仓库已更新同一文件（${relPath}），请先同步或重新预览后再提交`, 'publication-conflict');
      }
    }
  }

  if (!repoMeta.permissions?.push) {
    if (repoMeta.allow_forking === false) throw new HttpError(403, '上游仓库未开放 Fork，需要写入权限才能发起贡献 PR', 'publication-forbidden');
    const fork = await optional(client.request<{ parent?: { full_name?: string }; source?: { full_name?: string } }>(destApi));
    const parentName = fork?.parent?.full_name ?? fork?.source?.full_name;
    if (fork && parentName?.toLowerCase() !== upstreamPath.toLowerCase()) {
      throw new HttpError(409, '当前账号下存在同名非上游 Fork 仓库，请先处理后重试', 'publication-conflict');
    }
    if (!fork) await client.request(`${api}/forks`, 'POST', {});
    for (let attempt = 0; !await optional(client.request(`${destApi}/branches/${enc(repoMeta.default_branch)}`)); attempt++) {
      if (attempt >= 29) throw new Error('GitHub 仍在准备 Fork 仓库，请稍后重试');
      await delay(2000, undefined, { signal });
    }
  }

  // Upload changed blobs to destination repository (fork or upstream)
  let inlineBudget = 8 * 1024 * 1024;
  const preparedChanges: Record<string, { sha: string; content?: string } | null> = Object.create(null);
  for (const [relPath, encoded] of Object.entries(contribution.changes)) {
    if (encoded === null) {
      preparedChanges[relPath] = null;
      continue;
    }
    const bytes = Buffer.from(encoded, 'base64');
    const sha = gitBlob(bytes);
    const text = inlineText(bytes);
    if (text !== undefined && (inlineBudget -= bytes.length) >= 0) {
      preparedChanges[relPath] = { sha, content: text };
    } else {
      const uploaded = await client.request<{ sha: string }>(`${destApi}/git/blobs`, 'POST', { content: encoded, encoding: 'base64' });
      if (uploaded.sha !== sha) throw new Error('GitHub 返回的文件校验值不一致，请重试');
      preparedChanges[relPath] = { sha };
    }
  }

  const nextPackageTreeSha = await applyChangesToSubtree(client, destApi, api, currentSubtree.treeSha, preparedChanges);
  const nextRootTreeSha = contribution.path === '.'
    ? nextPackageTreeSha
    : await replaceRepositorySubtree(client, destApi, currentHead.commit.tree.sha, contribution.path, nextPackageTreeSha, api);

  const readBranchTree = async () => {
    const ref = await readBranch();
    if (!ref) return undefined;
    const commit = await client.request<{ tree: { sha: string } }>(`${destApi}/git/commits/${ref.object.sha}`);
    return commit.tree.sha;
  };
  const branchTree = await readBranchTree();
  if (branchTree !== nextRootTreeSha) {
    const messageBody = contribution.description.trim() ? `\n\n${contribution.description.trim()}` : '';
    const created = await client.request<{ sha: string }>(`${destApi}/git/commits`, 'POST', {
      message: `${contribution.title.trim()}${messageBody}\n\nGeneration-Mode: AI-Pure`,
      tree: nextRootTreeSha,
      parents: [currentHead.sha],
    });
    try {
      if (branchTree === undefined) {
        await client.request(`${destApi}/git/refs`, 'POST', { ref: `refs/heads/${branch}`, sha: created.sha });
      } else {
        await client.request(`${destApi}/git/refs/heads/${enc(branch)}`, 'PATCH', { sha: created.sha, force: false });
      }
    } catch (error) {
      if (!(error instanceof ApiError) || ![409, 422].includes(error.status)) throw error;
      // A concurrent submission may already have written the reviewed tree.
      const currentTree = await readBranchTree();
      if (currentTree === undefined) throw error;
      if (currentTree !== nextRootTreeSha) throw new HttpError(409, '贡献分支已变化，请检查分支上的修改后重试', 'publication-conflict');
    }
  }

  const reopened = (await findOpenPr())[0];
  if (reopened) return { prUrl: reopened.html_url, prNumber: reopened.number };

  try {
    const pr = await client.request<{ number: number; html_url: string }>(`${api}/pulls`, 'POST', {
      title: contribution.title.trim(),
      head: headSpec,
      base: baseBranch,
      body: contribution.description.trim() || contribution.title.trim(),
    });
    return { prUrl: pr.html_url, prNumber: pr.number };
  } catch (error) {
    const recovered = (await findOpenPr())[0];
    if (recovered) return { prUrl: recovered.html_url, prNumber: recovered.number };
    throw error;
  }
}
