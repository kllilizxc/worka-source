import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';
import type { Fingerprints } from './file-memory';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
export const MAX_TOPIC_BYTES = 8_192;

export type WriteCitation = {
  sourceId: string;
  messageId?: string;
};

export type MemoryTextEdit = {
  old: string;
  new: string;
};

export type CompactSourceDetail = {
  id: string;
  file: string;
  sessionId?: string;
  hasHumanMessage?: boolean;
  caller?: 'user';
  humanMessages?: ReadonlyMap<string, { text: string; time?: number }>;
  allMessageIds?: ReadonlySet<string>;
};

export function collectMemoryMessageEvidence(messages: readonly { id: string; role: string; text: string; time?: number }[]) {
  const humanMessages = new Map<string, { text: string; time?: number }>();
  const allMessageIds = new Set<string>();
  for (const message of messages) {
    allMessageIds.add(message.id);
    if (message.role === 'user') humanMessages.set(message.id, { text: message.text, time: message.time });
  }
  return { humanMessages, allMessageIds };
}

export type CompactBrief = {
  sources: CompactSourceDetail[];
  files: Record<string, string>;
  pending?: string[];
  existing?: Readonly<Record<string, string>>;
  needsCompaction?: boolean;
};

export type CompactWrite =
  | { path: string; content: string; delete?: undefined; citations?: WriteCitation[] }
  | { path: string; delete: true; content?: undefined; citations?: WriteCitation[] };

export type CompactPlan = {
  processed: string[];
  writes: CompactWrite[];
  droppedCount: number;
};

export function stableSessionHref(sessionId: string): string {
  return `/~/session/${encodeURIComponent(sessionId)}`;
}

export function stableMessageCitation(sessionId: string, messageId: string): {
  href: string;
  seqLabel: string;
  markdown: string;
} {
  const href = stableSessionHref(sessionId);
  const prefix = `message:${sessionId}:`;
  const seq = messageId.startsWith(prefix) ? messageId.slice(prefix.length) : messageId;
  const seqLabel = /^\d+$/u.test(seq) ? `#${seq}` : seq;
  return { href, seqLabel, markdown: `[原话 ${seqLabel}](${href})` };
}

function memoryPath(path: string): boolean {
  if (path === 'core.md' || path === 'soul.md') return true;
  const parts = path.split('/');
  return parts[0] === 'topics' && parts.length >= 2 && parts.at(-1)!.endsWith('.md')
    && parts.slice(1).every(part => !!part && !part.startsWith('.') && !/[\\:\u0000-\u001f]/u.test(part));
}

export function linkedTopics(markdown: string): Set<string> {
  const links = new Set<string>();
  for (const match of markdown.matchAll(/\]\((topics\/[^)#?\s]+\.md)\)/gu)) {
    links.add(match[1]!);
  }
  return links;
}

/** Apply sequential exact-unique `old -> new` patches onto an already-loaded file. */
export function applyMemoryEdits(beforeContent: string, rawEdits: unknown): string | undefined {
  if (!Array.isArray(rawEdits) || rawEdits.length === 0 || rawEdits.length > 32) return undefined;
  let current = beforeContent;
  for (const item of rawEdits) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return undefined;
    const { old: oldStr, new: newStr } = item as { old?: unknown; new?: unknown };
    if (typeof oldStr !== 'string' || !oldStr || typeof newStr !== 'string') return undefined;
    const idx = current.indexOf(oldStr);
    if (idx < 0 || current.indexOf(oldStr, idx + oldStr.length) >= 0) return undefined;
    current = current.slice(0, idx) + newStr + current.slice(idx + oldStr.length);
  }
  return current;
}

function formatVerifiedContent(
  path: string,
  beforeContent: string,
  rawContent: string,
  citations: readonly WriteCitation[],
  permitted: ReadonlyMap<string, CompactSourceDetail>,
): string | undefined {
  let content = rawContent;
  let invalidPlaceholder = false;
  content = content.replace(/\{\{cite:([^:}]+):([^}]+)\}\}/gu, (_full, sid: string, mid: string) => {
    const detail = permitted.get(sid.trim());
    const cleanMid = mid.trim();
    if (!detail?.sessionId || !detail.humanMessages?.has(cleanMid)) {
      invalidPlaceholder = true;
      return '';
    }
    return stableMessageCitation(detail.sessionId, cleanMid).markdown;
  });
  if (invalidPlaceholder) return undefined;

  // Replace batch-only receipts `(source 1)` / `（来源：1）` with verified citations or strip bare batch numbers.
  const singleCiteBySource = new Map<string, string>();
  for (const cite of citations) {
    const detail = permitted.get(cite.sourceId);
    if (cite.messageId && detail?.sessionId && detail.humanMessages?.has(cite.messageId)) {
      if (!singleCiteBySource.has(cite.sourceId)) {
        singleCiteBySource.set(cite.sourceId, stableMessageCitation(detail.sessionId, cite.messageId).markdown);
      }
    }
  }
  content = content.replace(/[（(]\s*(?:source|来源)\s*[:：#]?\s*(\d+)\s*[)）]/giu, (full, sid: string) => {
    if (!permitted.has(sid)) return full;
    const replacement = singleCiteBySource.get(sid);
    return replacement ? `（${replacement}）` : '';
  });

  if (path === 'topics/preferences.md') {
    const sessionCites = citations.flatMap(cite => {
      const detail = permitted.get(cite.sourceId);
      if (!cite.messageId || !detail?.sessionId || !detail.humanMessages?.has(cite.messageId)) return [];
      return [{ ...stableMessageCitation(detail.sessionId, cite.messageId), messageId: cite.messageId }];
    });
    if (sessionCites.length > 0) {
      const beforeLines = new Set(
        beforeContent.split(/\r?\n/u).map(line => line.trim()).filter(Boolean),
      );
      const lines = content.split(/\r?\n/u);
      const addedLines: string[] = [];
      let targetIdx = -1;
      for (let i = 0; i < lines.length; i++) {
        const trimmed = lines[i]!.trim();
        if (!trimmed || /^#{1,6}\s/u.test(trimmed)) continue;
        if (!beforeLines.has(trimmed)) {
          addedLines.push(trimmed);
          targetIdx = i;
        }
      }
      if (targetIdx >= 0) {
        const addedText = addedLines.join('\n');
        const missing = sessionCites.filter(cite => {
          const hasHref = addedText.includes(`(${cite.href})`);
          const hasSeq = addedText.includes(cite.seqLabel) || addedText.includes(cite.messageId);
          return !(hasHref && hasSeq);
        });
        if (missing.length > 0) {
          const suffix = `（${missing.map(c => c.markdown).join('，')}）`;
          lines[targetIdx] = `${lines[targetIdx]!.trimEnd()}${suffix}`;
          content = lines.join('\n');
        }
      }
    }
  }

  return content;
}

/**
 * Validate memory edits/writes, verifying human message authors for preference edits
 * and dropping any invalid individual write while reporting `droppedCount`.
 */
export function parseCompactMemory(text: string, brief: CompactBrief): CompactPlan | undefined {
  const start = text.indexOf('{'), end = text.lastIndexOf('}');
  if (start < 0 || end < start) return;
  try {
    const value = JSON.parse(text.slice(start, end + 1));
    if (!Array.isArray(value.processed) || !Array.isArray(value.writes)
      || value.processed.some((v: unknown) => typeof v !== 'string')
      || new Set(value.processed).size !== value.processed.length) return;
    const permitted = new Map(brief.sources.map(s => [s.id, s]));
    if (value.processed.some((v: string) => !permitted.has(v))) return;
    if (value.writes.length && !value.processed.length) return;

    const processedIds = value.processed as string[];
    const processedSet = new Set(processedIds);

    const seen = new Set<string>();
    const written = new Set<string>();
    const deleted = new Set<string>();
    let kept: CompactWrite[] = [];
    let droppedCount = 0;
    let bytes = 0;

    for (const rawWrite of value.writes) {
      if (!rawWrite || typeof rawWrite !== 'object' || Array.isArray(rawWrite)) {
        droppedCount++;
        continue;
      }
      const w = rawWrite as Record<string, unknown>;
      if (kept.length >= 24 || typeof w.path !== 'string' || !memoryPath(w.path) || seen.has(w.path)) {
        droppedCount++;
        continue;
      }

      let parsedCitations: WriteCitation[] | undefined;
      let citationInvalid = false;
      if (w.citations !== undefined) {
        if (!Array.isArray(w.citations)) {
          citationInvalid = true;
        } else {
          parsedCitations = [];
          for (const item of w.citations) {
            if (!item || typeof item !== 'object' || Array.isArray(item)) {
              citationInvalid = true;
              break;
            }
            const { sourceId, messageId } = item as { sourceId?: unknown; messageId?: unknown };
            if (typeof sourceId !== 'string' || !processedSet.has(sourceId)) {
              citationInvalid = true;
              break;
            }
            const detail = permitted.get(sourceId)!;
            if (messageId !== undefined) {
              if (typeof messageId !== 'string' || !messageId) {
                citationInvalid = true;
                break;
              }
              if (detail.humanMessages?.has(messageId)) {
                parsedCitations.push({ sourceId, messageId });
              } else {
                parsedCitations.push({ sourceId });
              }
            } else {
              parsedCitations.push({ sourceId });
            }
          }
        }
      }
      if (w.sourceIds !== undefined && (!Array.isArray(w.sourceIds) || w.sourceIds.some(id => typeof id !== 'string' || !processedSet.has(id)))) {
        citationInvalid = true;
      }
      if (citationInvalid) {
        droppedCount++;
        continue;
      }

      if (w.delete === true) {
        if (w.content !== undefined || w.edits !== undefined || w.path === 'core.md' || w.path === 'soul.md' || w.path === 'topics/preferences.md') {
          droppedCount++;
          continue;
        }
        if (!brief.existing || !Object.hasOwn(brief.existing, w.path) || !Object.hasOwn(brief.files, w.path)) {
          droppedCount++;
          continue;
        }
        seen.add(w.path);
        deleted.add(w.path);
        kept.push({
          path: w.path,
          delete: true,
          ...(parsedCitations?.length ? { citations: parsedCitations } : {}),
        });
        continue;
      }

      if (w.delete !== undefined || (w.content !== undefined && w.edits !== undefined)) {
        droppedCount++;
        continue;
      }
      if (brief.existing && Object.hasOwn(brief.existing, w.path) && !Object.hasOwn(brief.files, w.path)) {
        droppedCount++;
        continue;
      }

      const beforeContent = brief.files[w.path] ?? '';
      let resolvedRawContent: string | undefined;
      if (w.edits !== undefined) {
        if (!Object.hasOwn(brief.files, w.path)) {
          droppedCount++;
          continue;
        }
        resolvedRawContent = applyMemoryEdits(beforeContent, w.edits);
      } else if (typeof w.content === 'string') {
        resolvedRawContent = w.content;
      }
      if (resolvedRawContent === undefined || Buffer.byteLength(resolvedRawContent, 'utf8') > 48_000) {
        droppedCount++;
        continue;
      }

      const formattedContent = formatVerifiedContent(
        w.path,
        beforeContent,
        resolvedRawContent,
        parsedCitations ?? [],
        permitted,
      );
      const cost = formattedContent === undefined ? Infinity : Buffer.byteLength(formattedContent, 'utf8');
      const isOrdinaryTopic = w.path !== 'core.md' && w.path !== 'soul.md' && w.path !== 'topics/preferences.md';
      const beforeBytes = Buffer.byteLength(beforeContent, 'utf8');
      const maxPathBytes = w.path === 'soul.md'
        ? 16_384
        : isOrdinaryTopic
          ? (beforeBytes > MAX_TOPIC_BYTES ? beforeBytes - 1 : MAX_TOPIC_BYTES)
          : 48_000;
      if (formattedContent === undefined || cost > maxPathBytes || bytes + cost > 96_000) {
        droppedCount++;
        continue;
      }

      bytes += cost;
      seen.add(w.path);
      written.add(w.path);
      kept.push({
        path: w.path,
        content: formattedContent,
        ...(parsedCitations?.length ? { citations: parsedCitations } : {}),
      });
    }

    if (brief.existing) {
      const coreIdx = kept.findIndex(w => w.path === 'core.md' && !w.delete);
      if (coreIdx >= 0) {
        const coreWrite = kept[coreIdx] as { path: string; content: string };
        for (const linked of linkedTopics(coreWrite.content)) {
          const existsAfter = (Object.hasOwn(brief.existing, linked) && !deleted.has(linked)) || written.has(linked);
          if (!existsAfter) {
            kept.splice(coreIdx, 1);
            written.delete('core.md');
            droppedCount++;
            break;
          }
        }
      }
      if (deleted.size > 0) {
        const effectiveCore = (kept.find(w => w.path === 'core.md' && !w.delete) as { content: string } | undefined)?.content
          ?? brief.files['core.md']
          ?? '';
        const activeLinks = linkedTopics(effectiveCore);
        if (activeLinks.size > 0) {
          kept = kept.filter(w => {
            if (w.delete && activeLinks.has(w.path)) {
              droppedCount++;
              return false;
            }
            return true;
          });
        }
      }
    }

    return {
      processed: droppedCount > 0 ? [] : processedIds.map(id => permitted.get(id)!.file),
      writes: kept,
      droppedCount,
    };
  } catch { return; }
}

async function safeParents(root: string, path: string, createMissing: boolean) {
  const pieces = path.split('/'); pieces.pop(); let current = root;
  for (const piece of pieces) {
    current = resolve(current, piece); if (!current.startsWith(root + sep)) throw Error('invalid memory path');
    try { const s = await lstat(current); if (!s.isDirectory() || s.isSymbolicLink()) throw Error('memory path is not a directory'); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      if (!createMissing) return;
      await mkdir(current, { mode: 0o700 });
    }
  }
}

export async function currentMemoryFileHash(path: string): Promise<string | undefined> {
  try { const s = await lstat(path); if (!s.isFile() || s.isSymbolicLink()) throw Error('memory path is not a regular file'); return hash(await readFile(path, 'utf8')); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return; throw e; }
}

/** Apply validated compact writes and deletes atomically while optionally saving an undo snapshot under `snapshotDir`. */
export async function writeCompactMemory(
  root: string,
  before: Fingerprints,
  writes: readonly CompactWrite[],
  signal: AbortSignal,
  loadedPaths?: ReadonlySet<string>,
  snapshotDir?: string,
) {
  if (!writes.length) return;
  root = resolve(root); signal.throwIfAborted();
  const topicsRoot = resolve(root, 'topics');
  const originalsToSnapshot: Array<{ path: string; content: string }> = [];
  for (const w of writes) {
    const { path } = w;
    if (!memoryPath(path)) throw Error(`invalid memory path: ${path}`);
    if (w.delete) {
      if (path === 'core.md' || path === 'soul.md' || path === 'topics/preferences.md') throw Error(`cannot delete required memory file: ${path}`);
      if (!Object.hasOwn(before, path)) throw Error(`cannot delete missing memory file: ${path}`);
      if (loadedPaths && !loadedPaths.has(path)) throw Error(`cannot delete unloaded memory file: ${path}`);
      await safeParents(root, path, false);
    } else {
      if (loadedPaths && Object.hasOwn(before, path) && !loadedPaths.has(path)) {
        throw Error(`cannot overwrite unloaded memory file: ${path}`);
      }
      await safeParents(root, path, true);
    }
    const targetPath = resolve(root, path);
    if (Object.hasOwn(before, path)) {
      const s = await lstat(targetPath).catch(e => {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw e;
      });
      if (!s || !s.isFile() || s.isSymbolicLink()) throw Error(`memory changed during review: ${path}`);
      const diskContent = await readFile(targetPath, 'utf8');
      if (hash(diskContent) !== before[path]) throw Error(`memory changed during review: ${path}`);
      if (snapshotDir && (w.delete || diskContent !== w.content)) {
        originalsToSnapshot.push({ path, content: diskContent });
      }
    } else if (await currentMemoryFileHash(targetPath) !== undefined) {
      throw Error(`memory changed during review: ${path}`);
    }
  }
  if (snapshotDir && originalsToSnapshot.length > 0) {
    const resolvedSnap = resolve(snapshotDir);
    await mkdir(resolvedSnap, { recursive: true, mode: 0o700 });
    for (const item of originalsToSnapshot) {
      const dest = resolve(resolvedSnap, item.path);
      if (!dest.startsWith(resolvedSnap + sep)) throw Error('invalid snapshot path');
      await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
      await writeFile(dest, item.content, { mode: 0o600 });
    }
  }
  const staged: Array<{ path: string; target: string; temp: string }> = [];
  const removals: Array<{ path: string; target: string }> = [];
  try {
    for (const w of writes) {
      signal.throwIfAborted();
      const target = resolve(root, w.path);
      if (w.delete) {
        removals.push({ path: w.path, target });
      } else {
        const temp = resolve(dirname(target), `.worka-${randomUUID()}.tmp`);
        staged.push({ path: w.path, target, temp });
        await writeFile(temp, w.content, { flag: 'wx', mode: 0o600 });
      }
    }
    for (const { path, target } of [...staged, ...removals]) {
      signal.throwIfAborted();
      if (await currentMemoryFileHash(target) !== before[path]) throw Error(`memory changed during review: ${path}`);
    }
    signal.throwIfAborted();
    for (const { target, temp } of staged) {
      await rename(temp, target);
    }
    for (const { target } of removals) {
      await rm(target);
      let dir = dirname(target);
      while (dir.startsWith(topicsRoot + sep)) {
        try { await rmdir(dir); } catch { break; }
        dir = dirname(dir);
      }
    }
  } finally {
    await Promise.allSettled(staged.map(({ temp }) => rm(temp, { force: true })));
  }
}
