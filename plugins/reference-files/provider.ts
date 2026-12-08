import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import type { CoreStore } from '../../src/core/store';
import { ExternalFsIsolation, defaultExternalFs } from '../../src/external-fs';
import type { ResourceDefinition, ResourceScope, ResourceValue } from '../../src/resources/types';
import type { Data, ReadInput, Resource } from '../../templates/reference-note/model';
import { readDocumentSource, resolveFile } from './files';

type RootWatch = {
  handle: ReturnType<ExternalFsIsolation['watchDirectory']>;
  listeners: Set<(path: string | null, error?: Error) => void>;
};

/** One isolated watcher per registered root in the external-fs child process; host libuv threads never touch user mounts. */
export function registerReferenceResources(
  resources: { register(name: string, definition: ResourceDefinition): () => void },
  core: Pick<CoreStore, 'readRecord'>,
  externalFs: ExternalFsIsolation = defaultExternalFs(),
) {
  const roots = new Map<string, RootWatch>();
  const closeRoot = (key: string, entry: RootWatch) => {
    if (roots.get(key) !== entry) return;
    roots.delete(key);
    void entry.handle.then(watch => watch.close(), () => {});
  };
  const source = async (input: ReadInput, scope: ResourceScope) => {
    if (!scope.noteId) throw new Error('Reference files require a note');
    const config = await core.readRecord<Data>('states', `${scope.noteId}:config`);
    const resource = config?.value.resources?.find(item => item.path === input.resourcePath);
    if (!resource) throw new Error('资料入口未登记');
    return resource;
  };
  const load: ResourceDefinition['load'] = async (value, ctx) => {
    const input = value as unknown as ReadInput;
    return await readDocumentSource(await source(input, ctx.scope), input, externalFs, ctx.signal) as unknown as ResourceValue;
  };
  resources.register('extension.reference.file', {
    version: '2',
    access: 'owner',
    cacheScope: 'note',
    load,
    query: { load },
    async subscribe(value, invalidate, { scope, signal }) {
      const input = value as unknown as ReadInput, resource = await source(input, scope);
      const file = await resolveFile(resource, input, externalFs, signal).catch(() => undefined);
      signal.throwIfAborted();
      const lexicalRoot = resolve(resource.root ?? dirname(resource.path));
      const recursive = !!resource.root, key = JSON.stringify([lexicalRoot, recursive]);
      const href = input.path ? decodeURIComponent(input.path.split('#')[0]!) : '';
      let entry = roots.get(key);
      if (!entry) {
        const listeners: RootWatch['listeners'] = new Set();
        const handle = externalFs.watchDirectory(lexicalRoot, recursive, (changedPath, error) => {
          if (roots.get(key) !== opened) return;
          if (error) closeRoot(key, opened);
          for (const listener of listeners) listener(changedPath, error);
        }, { timeoutMs: 5_000 });
        const opened = { handle, listeners };
        roots.set(key, opened);
        entry = opened;
      }
      let affected: string[] | undefined;
      const listener = (path: string | null, error?: Error) => {
        if (signal.aborted) return;
        if (error) { invalidate(error); return; }
        if (affected && (path === null || affected.some(item => item === path || item.startsWith(path + sep)))) invalidate();
      };
      // Reserve the shared watcher before it opens so a cancelled subscriber can release its share.
      entry.listeners.add(listener);
      const release = () => {
        if (entry.listeners.delete(listener) && !entry.listeners.size) closeRoot(key, entry);
      };
      try {
        const { root } = await entry.handle;
        signal.throwIfAborted();
        affected = [...(file ? [file.path] : []), resolve(resource.path), ...(input.from ? [resolve(input.from)] : []), ...(href ? [resolve(dirname(input.from ?? resource.path), href), ...(resource.linkBase ? [resolve(resource.linkBase, href)] : [])] : [])].map(path => {
          const local = relative(lexicalRoot, path); return local !== '..' && !local.startsWith(`..${sep}`) ? resolve(root, local) : path;
        });
        return release;
      } catch (error) {
        release();
        throw error;
      }
    },
  });
  return () => { for (const [key, entry] of roots) closeRoot(key, entry); };
}

/** Validate registration inside the isolated filesystem worker so hung mounts never block the host. */
export async function inspectReferenceResource(input: { path: string; title?: string }, externalFs: ExternalFsIsolation = defaultExternalFs()): Promise<Resource> {
  const path = input.path?.trim();
  if (!path || !isAbsolute(path)) throw new Error('请填写本机文件或资料目录的绝对路径。');
  let actual: string;
  try {
    actual = await externalFs.realpath(path, 5_000);
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') throw new Error('找不到这个文件或目录，请检查路径。');
    if (code === 'EACCES' || code === 'EPERM') throw new Error('Worka 没有读取这个位置的权限，请检查文件权限或选择其他资料。');
    throw cause;
  }
  const info = await externalFs.stat(actual, 5_000);
  if (!info.isFile && !info.isDirectory) throw new Error('请选择普通文件或资料目录。');
  const resource: Resource = { path: actual, title: input.title?.trim() || basename(actual), ...(info.isDirectory ? { root: actual } : {}) };
  const entry = await readDocumentSource(resource, { resourcePath: actual }, externalFs);
  if (info.isDirectory) resource.entry = entry.path;
  return resource;
}
