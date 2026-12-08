import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';
import type { WorkaExtensionHost } from '../../src/host';
import type { Caller } from '../../src/application/contracts';
import type { DiscoveryCandidate, DiscoveryNotes } from '../../src/domain-ports/discovery';
import type { Data } from '../../templates/reference-note/model';

const MAX_FILES = 10000, MAX_NODES = 30000, MAX_BYTES = 64 * 1024 * 1024, MAX_RESULTS = 200;
const extensions = new Set(['.md', '.markdown', '.txt', '.json']);
const ignored = new Set(['.git', 'node_modules']);
function pathScore(path: string, query: string) {
  const parts = path.toLowerCase().split(/[\\/]/);
  return (parts.includes(query) ? 4 : path.toLowerCase().includes(query) ? 2 : 0) + (/^(index|readme)\.md$/i.test(parts.at(-1) ?? '') ? 1 : 0);
}
const within = (root: string, path: string) => { const p = relative(root, path); return p !== '..' && !p.startsWith(`..${sep}`) && !isAbsolute(p); };

/** Scan only explicitly registered roots. Return references, never source bytes. */
export async function searchReferenceFiles(host: Pick<WorkaExtensionHost, 'app'>, query: string, caller: Caller, notes: DiscoveryNotes) {
  const found: DiscoveryCandidate[] = [];
  let files = 0, nodes = 0, bytes = 0, incomplete = false;
  for (const note of notes) {
    if (note.authoredName !== 'worka-reference') continue;
    if (!note.queries.includes('document')) { incomplete = true; continue; }
    // Reference registrations are trusted desktop data. The host already scoped
    // the notes to the caller's desktop before this provider is invoked.
    const config = await host.app.core.readRecord<Data>('states', `${note.id}:config`);
    const registered = Array.isArray(config?.value.resources) ? config.value.resources : [];
    for (const resource of registered) {
      if (!resource || typeof resource.path !== 'string') continue;
      try {
        const root = await realpath(resource.root ?? resource.path);
        const rootInfo = await stat(root);
        const entry = await realpath(resource.path);
        if (resource.root && !within(root, entry)) { incomplete = true; continue; }
        // A missing root grants the entry alone, never a recursive directory.
        if (!resource.root && rootInfo.isDirectory()) { incomplete = true; continue; }
        const pending = [root];
        while (pending.length) {
          const path = pending.pop()!;
          if (++nodes > MAX_NODES) { incomplete = true; break; }
          try {
            const actualPath = await realpath(path);
            if (!(rootInfo.isDirectory() ? within(root, actualPath) : actualPath === root)) continue;
            const info = path === root ? rootInfo : await stat(actualPath);
            if (info.isDirectory()) {
              // Sorted traversal makes caps deterministic; hidden knowledge trees are included.
              const entries = await readdir(actualPath, { withFileTypes: true });
              for (const entry of entries.sort((a,b) => b.name.localeCompare(a.name))) {
                if (entry.isSymbolicLink() || ignored.has(entry.name)) continue;
                if (entry.isDirectory() || entry.isFile()) pending.push(resolve(path, entry.name));
              }
              continue;
            }
            if (!info.isFile() || !extensions.has(extname(path).toLowerCase())) continue;
            if (++files > MAX_FILES || bytes + info.size > MAX_BYTES) { incomplete = true; break; }
            if (info.size > 2 * 1024 * 1024) { incomplete = true; continue; }
            const actual = await realpath(path);
            if (!(rootInfo.isDirectory() ? within(root, actual) : actual === root)) continue;
            bytes += info.size;
            const content = await readFile(actual, 'utf8');
            const displayPath = rootInfo.isDirectory() ? relative(root, actual) : resource.title;
            const pathMatches = displayPath.toLowerCase().includes(query);
            if (!pathMatches && !content.toLowerCase().includes(query)) continue;
            if (found.length >= MAX_RESULTS) {
              incomplete = true;
              // Keep filename matches even when many earlier file bodies match.
              const score = pathScore(displayPath, query);
              const replace = found.findIndex(item => pathScore(item.title, query) < score);
              if (replace < 0) continue;
              found.splice(replace, 1);
            }
            found.push({kind:'document', noteId:note.id, title:displayPath,
              resourcePath:resource.path, path:actual,
              read:{method:'call',input:{noteId:note.id,kind:'query',name:'document',input:{resourcePath:resource.path,path:encodeURIComponent(actual)}}}});
          } catch { incomplete = true; }
        }
      } catch { incomplete = true; }
      if (files > MAX_FILES || nodes > MAX_NODES || bytes >= MAX_BYTES) break;
    }
    if (files > MAX_FILES || nodes > MAX_NODES || bytes >= MAX_BYTES) break;
  }
  found.sort((a,b) => pathScore(b.title, query) - pathScore(a.title, query) || a.path.localeCompare(b.path));
  return {candidates:found,incomplete};
}
