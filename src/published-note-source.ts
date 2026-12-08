import { createHash, randomUUID } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { publicationFileAliases, readNotePublication, type NotePublication } from './note-publication';

// Frozen publication encoding, independent of the current build toolchain.
// These values preserve hashes already published by every ABI 4 host.
const PUBLICATION_BASE = { zod: '4.6.1', react: '19.3.0', 'react-dom': '19.3.0', 'radix-ui': '1.8.1', recharts: '3.8.0' };
const PUBLICATION_SDK = { '@dsh-workbench/react': 'file:./.sdk/react', '@dsh-workbench/runtime': 'file:./.sdk/runtime' };
const BUILD_ONLY = { 'react-router': '7.18.4', '@realiz3r/worka': 'file:./.sdk/runtime/contracts', '@realiz3r/worka-react': 'file:./.sdk/react', '@realiz3r/worka-runtime': 'file:./.sdk/runtime', '@realiz3r/worka-ui': 'file:./.sdk/ui' };
export function noteSourceManifest(manifest: Record<string, any>) {
  const dependencies = { ...manifest.dependencies }, overrides = { ...manifest.overrides };
  for (const entries of [dependencies, overrides])
    for (const [name, spec] of Object.entries(BUILD_ONLY)) if (entries[name] === spec) delete entries[name];
  return { ...manifest, dependencies: { ...PUBLICATION_BASE, ...dependencies, ...PUBLICATION_SDK }, overrides: { ...overrides, ...PUBLICATION_SDK } };
}

export interface PublishedNoteSource {
  noteId: string;
  source: { repository: string; ref: string; path: string };
  /** Hash of the reusable definition and files confirmed at the remote commit. */
  publicationHash?: string;
}

/** Extension requirements are a list of names, never executable capability definitions. */
export function sourceReceiptCapabilities(receipt: unknown): string[] {
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) throw new Error('无效 worka-source.json');
  const capabilities = (receipt as Record<string, unknown>).capabilities;
  if (capabilities === undefined) return [];
  if (!Array.isArray(capabilities) || !capabilities.every(name => typeof name === 'string' && !!name.trim()))
    throw new Error('worka-source.json capabilities 需要扩展名称列表');
  return capabilities;
}

export function authoredSourceReceipt(receipt: Record<string, unknown>) {
  sourceReceiptCapabilities(receipt);
  return receipt;
}

function canonical(value: any): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
  return JSON.stringify(value);
}

export async function publicationHashFromFiles(original: NotePublication, read: (path: string) => Promise<string | Buffer>): Promise<string> {
  const definition = { ...original, files: original.files.filter(file => !file.startsWith('worka-prebuilt/')) };
  const hash = createHash('sha256');
  for (const path of [...new Set(['worka-note.json', ...definition.files])].sort()) {
    let content: string | Buffer = path === 'worka-note.json'
      ? canonical({ ...definition, files: [...definition.files].sort() }) : await read(path);
    if (path === 'package.json') content = canonical(noteSourceManifest(JSON.parse(content.toString())));
    if (publicationFileAliases(path, 'worka-source.json')) {
      const receipt = JSON.parse(content.toString());
      sourceReceiptCapabilities(receipt);
      if (path === 'worka-source.json') content = canonical(authoredSourceReceipt(receipt));
    }
    hash.update(JSON.stringify([path, Buffer.byteLength(content)]) + '\n').update(content);
  }
  return hash.digest('hex');
}

/** Normalize only host-added build dependencies and installation provenance. */
export async function publicationHash(directory: string, original?: NotePublication): Promise<string> {
  original ??= await readNotePublication(directory);
  return publicationHashFromFiles(original, path => readFile(resolve(directory, path)));
}

export async function readPublishedNotes(dataRoot: string): Promise<PublishedNoteSource[]> {
  try { return JSON.parse(await readFile(resolve(dataRoot, 'note-sources.json'), 'utf8')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; return []; }
}

/** Save after each confirmed push so a later repository failure remains resumable. */
export async function recordPublishedNotes(dataRoot: string, notes: PublishedNoteSource[]) {
  const existing = await readPublishedNotes(dataRoot);
  const ids = new Set(notes.map(note => note.noteId));
  const path = resolve(dataRoot, 'note-sources.json');
  const temp = `${path}.${randomUUID()}.tmp`;
  await writeFile(temp, JSON.stringify([...existing.filter(note => !ids.has(note.noteId)), ...notes], null, 2) + '\n');
  await rename(temp, path);
}
