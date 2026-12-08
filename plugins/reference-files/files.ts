import { dirname, extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { defaultExternalFs, type ExternalFsIsolation } from '../../src/external-fs';
import type { DocumentRead, ReadInput, Resource } from '../../templates/reference-note/model';

function within(root: string, path: string) {
  const local = relative(root, path);
  return local !== '..' && !local.startsWith(`..${sep}`) && !isAbsolute(local);
}

/** Repositories may use either a documentation index or their usual README. */
async function readingEntry(path: string, fs: ExternalFsIsolation, signal?: AbortSignal) {
  if (!(await fs.stat(path, 5_000, signal)).isDirectory) return path;
  for (const name of ['index.md', 'README.md']) {
    try { return await fs.realpath(resolve(path, name), 5_000, signal); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  throw new Error('目录没有 index.md 或 README.md；请添加目录中的一份具体文档。');
}

/** Files are served only from the registered source, including after symlink resolution, via the isolated fs worker. */
export async function resolveFile(resource: Resource, input: ReadInput, fs: ExternalFsIsolation = defaultExternalFs(), signal?: AbortSignal) {
  const entry = await fs.realpath(resource.path, 5_000, signal);
  const root = resource.root ? await fs.realpath(resource.root, 5_000, signal) : undefined;
  const allowed = (path: string) => root ? within(root, path) : path === entry;
  if (!allowed(entry)) throw new Error('资料入口不在登记目录内');
  const from = await readingEntry(input.from ? await fs.realpath(input.from, 5_000, signal) : entry, fs, signal);
  if (!allowed(from)) throw new Error('来源文件不在登记目录内');
  const rawHref = input.path ? input.path.split('#')[0]! : '';
  let decodedHref = rawHref;
  if (rawHref) {
    try { decodedHref = decodeURIComponent(rawHref); }
    catch { decodedHref = rawHref; }
  }
  for (const item of [rawHref, decodedHref]) {
    if (/^[a-z][a-z\d+.-]*:/i.test(item) || item.startsWith('//')) throw new Error('只读取登记的本地资料');
  }
  const hrefCandidates = (href: string) => isAbsolute(href) ? [href] : [
    ...(resource.linkBase && !href.startsWith('.') ? [resolve(resource.linkBase, href)] : []),
    resolve(dirname(from), href),
  ];
  const candidates = !rawHref ? [from] : [
    ...hrefCandidates(decodedHref),
    ...(rawHref !== decodedHref ? hrefCandidates(rawHref) : []),
  ];
  for (const candidate of new Set(candidates)) {
    let path: string;
    try {
      path = await fs.realpath(candidate, 5_000, signal);
      if (!allowed(path)) throw new Error('链接超出登记的资料目录');
      path = await readingEntry(path, fs, signal);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    if (!allowed(path)) throw new Error('链接超出登记的资料目录');
    if (!['.md', '.markdown', '.json', '.txt'].includes(extname(path).toLowerCase())) {
      throw new Error('阅读器支持 Markdown、JSON 和文本；其他文件请在会话中查看');
    }
    if ((await fs.stat(path, 5_000, signal)).size > 2 * 1024 * 1024) throw new Error('文件超过 2 MB，请在会话中分段读取');
    return { path, displayPath: root ? relative(root, path) : resource.title };
  }
  throw new Error('未找到链接指向的资料，请核对原索引');
}

/** Whole bounded source is shared by every requested line range without touching host libuv threads. */
export async function readDocumentSource(
  resource: Resource,
  input: ReadInput,
  fs: ExternalFsIsolation = defaultExternalFs(),
  signal?: AbortSignal,
): Promise<Omit<DocumentRead, 'startLine' | 'endLine'>> {
  const { path, displayPath } = await resolveFile(resource, input, fs, signal);
  let read: { content: string; byteLength: number; sha256: string };
  try {
    read = await fs.readTextFile(path, 2 * 1024 * 1024, 5_000, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EFBIG') throw new Error('文件超过 2 MB，请在会话中分段读取');
    throw error;
  }
  return {
    resourcePath: resource.path,
    path,
    displayPath,
    content: read.content,
    format: extname(path).toLowerCase(),
    revision: read.sha256,
    totalLines: read.content.split(/\r?\n/).length,
  };
}

export async function readResource(resource: Resource, input: ReadInput, fs: ExternalFsIsolation = defaultExternalFs()): Promise<DocumentRead> {
  const startLine = input.startLine ?? 1, maxLines = input.maxLines ?? 240;
  if (!Number.isInteger(startLine) || startLine < 1 || !Number.isInteger(maxLines) || maxLines < 1 || maxLines > 500) throw new Error('startLine 必须为正整数，maxLines 范围为 1–500');
  const source = await readDocumentSource(resource, input, fs);
  return { ...source, content: source.content.split(/\r?\n/).slice(startLine - 1, startLine - 1 + maxLines).join('\n'), startLine, endLine: Math.min(source.totalLines, startLine - 1 + maxLines) };
}
