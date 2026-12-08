import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// Line-based three-way merge. Overlapping changes remain semantic work.
function edits(before, after) {
  const a = before.match(/[^\n]*\n|[^\n]+$/g) ?? [], b = after.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  let start = 0, endA = a.length, endB = b.length;
  while (start < endA && start < endB && a[start] === b[start]) start++;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const n = endA - start, m = endB - start;
  // A huge architecture rewrite should go to adaptation, without quadratic memory.
  if (n * m > 4_000_000) return null;
  const rows = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--)
    rows[i][j] = a[start + i] === b[start + j] ? rows[i + 1][j + 1] + 1 : Math.max(rows[i + 1][j], rows[i][j + 1]);
  const result = []; let i = 0, j = 0, current;
  const flush = () => { if (current) result.push(current); current = undefined; };
  while (i < n || j < m) {
    if (i < n && j < m && a[start + i] === b[start + j]) { flush(); i++; j++; continue; }
    current ??= { start: start + i, end: start + i, lines: [] };
    if (j < m && (i === n || rows[i][j + 1] >= rows[i + 1][j])) current.lines.push(b[start + j++]);
    else current.end = start + ++i;
  }
  flush(); return { lines: a, changes: result };
}
function mergeText(before, ours, theirs) {
  const left = edits(before, ours), right = edits(before, theirs);
  if (!left || !right) return undefined;
  const changes = [...left.changes];
  for (const incoming of right.changes) {
    let duplicate = false;
    for (const local of left.changes) {
      if (local.start === incoming.start && local.end === incoming.end && local.lines.join('') === incoming.lines.join('')) { duplicate = true; break; }
      const overlap = local.start === local.end && incoming.start === incoming.end
        ? local.start === incoming.start
        : local.start === local.end ? incoming.start < local.start && local.start < incoming.end
        : incoming.start === incoming.end ? local.start < incoming.start && incoming.start < local.end
        : Math.max(local.start, incoming.start) < Math.min(local.end, incoming.end);
      if (overlap) return undefined;
    }
    if (!duplicate) changes.push(incoming);
  }
  changes.sort((a, b) => a.start - b.start || a.end - b.end);
  const output = []; let offset = 0;
  for (const change of changes) { output.push(...left.lines.slice(offset, change.start), ...change.lines); offset = change.end; }
  output.push(...left.lines.slice(offset)); return output.join('');
}
export function mergeUpdate(base, local, incoming, { includeSourceReceipt = false } = {}) {
  const files = [], deleteFiles = [], conflicts = [];
  for (const path of new Set([...Object.keys(base), ...Object.keys(local), ...Object.keys(incoming)])) {
    if (path === 'worka-source.json' && !includeSourceReceipt) continue;
    const before = base[path], ours = local[path], theirs = incoming[path];
    let result;
    if (ours === theirs || theirs === before) result = ours;
    else if (ours === before) result = theirs;
    else if ([before, ours, theirs].every(value => typeof value === 'string' && !value.startsWith('\0sha256:'))) {
      result = mergeText(before, ours, theirs);
      if (result === undefined) { conflicts.push(path); continue; }
    } else { conflicts.push(path); continue; }
    if (result === undefined) { if (ours !== undefined) deleteFiles.push(path); }
    else files.push({ path, content: result });
  }
  return { files, deleteFiles, conflicts };
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const [base, local, incoming] = await Promise.all(process.argv.slice(2, 5).map(async path => JSON.parse(await readFile(path, 'utf8'))));
    if (!base || !local || !incoming) throw new Error('Usage: node merge-update.mjs base.json local.json incoming.json');
    process.stdout.write(JSON.stringify(mergeUpdate(base, local, incoming)) + '\n');
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
