import { readFile, lstat } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { NoteIcon } from '@dsh-workbench/runtime/internal';
import { parseNotePublication } from './note-publication';

/** Snapshot the active icon alongside code activation. Old notes need no manifest. */
export async function readPublicationIcon(directory: string): Promise<NoteIcon | null> {
  let source: string;
  try { source = await readFile(resolve(directory, 'worka-note.json'), 'utf8'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  const { icon } = parseNotePublication(JSON.parse(source));
  if (!icon) return null;
  if (icon.type === 'emoji') return { type: 'emoji', value: icon.value };
  let path = directory;
  for (const part of icon.path.split('/')) {
    path = resolve(path, part);
    if ((await lstat(path)).isSymbolicLink()) throw new Error('便笺图标不能是符号链接');
  }
  const file = await lstat(path);
  if (!file.isFile() || file.size > 64 * 1024) throw new Error('便笺 SVG 图标必须是 64 KiB 以内的文件');
  const svg = await readFile(path, 'utf8');
  if (!/<svg[\s>]/.test(svg)) throw new Error('便笺图标不是 SVG');
  return { type: 'svg', src: `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`, monochrome: icon.monochrome ?? false };
}
