import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { sourceTextFile } from '../updates/source-tree';

export interface SourceTextEdit { path: string; oldText: string; newText: string }
/** Resolve every replacement before the source transaction starts. Repeated edits
 * to one path apply in order to its staged text, never to the live file. */
export async function exactSourceEdits(directory: string, edits: readonly SourceTextEdit[]) {
  if (!Array.isArray(edits)) throw new Error('edits 必须为数组');
  const files = new Map<string, { path: string; content: string; expectedHash: string }>();
  for (const edit of edits) {
    if (!edit || typeof edit.path !== 'string' || !edit.path.trim() || typeof edit.oldText !== 'string' || !edit.oldText.length || typeof edit.newText !== 'string')
      throw new Error('edits 需要 path、非空 oldText 和 newText');
    // Canonicalize harmless relative aliases before grouping. Reject traversal
    // rather than normalizing it away, so private/symlink checks keep their boundary.
    if (edit.path.startsWith('/') || edit.path.includes('\\') || edit.path.includes(':') || edit.path.split('/').includes('..'))
      throw new Error('edits path 必须为不含上级路径的相对路径');
    const path = posix.normalize(edit.path);
    let file = files.get(path);
    if (!file) {
      const content = await sourceTextFile(directory, path);
      if (content === undefined) throw new Error(`edits 只支持现有 UTF-8 文本文件：${edit.path}`);
      file = { path, content, expectedHash: createHash('sha256').update(content).digest('hex') };
      files.set(path, file);
    }
    const start = file.content.indexOf(edit.oldText);
    if (start < 0) throw new Error(`oldText 未匹配，未写入任何文件：${edit.path}`);
    if (file.content.indexOf(edit.oldText, start + 1) >= 0) throw new Error(`oldText 匹配多处，请提供唯一上下文：${edit.path}`);
    file.content = file.content.slice(0, start) + edit.newText + file.content.slice(start + edit.oldText.length);
  }
  // expectedHash also catches a filesystem writer between this read and the
  // transaction's snapshot. saveDraftFiles checks the whole batch before writes.
  return [...files.values()];
}
