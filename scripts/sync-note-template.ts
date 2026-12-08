#!/usr/bin/env bun
/**
 * Bring a live note's code up to its template, without silently overwriting
 * edits made to the note since it was last synced.
 *
 *   bun scripts/sync-note-template.ts <note directory> <template directory> [--force] [--dry-run]
 *
 * Every file in the template's publication list (worka-note.json `files`) is
 * copied; the note keeps its own package.json (dependencies installed for it)
 * and its worka-note.json except for the file list. After a sync, the note's
 * file hashes are recorded in `.template-sync.json`; the next sync first checks
 * them and stops if any file changed since, naming the files, unless --force.
 * Activate the note afterwards (code.activate) for the code to run.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const MANIFEST = '.template-sync.json';
const KEEP = new Set(['package.json', 'worka-note.json']);

function hash(path: string): string | null {
  return existsSync(path) ? createHash('sha256').update(readFileSync(path)).digest('hex') : null;
}

export function syncNoteTemplate(noteDir: string, templateDir: string, options: { force?: boolean; dryRun?: boolean } = {}) {
  const template = JSON.parse(readFileSync(join(templateDir, 'worka-note.json'), 'utf8')) as { files: string[] };
  const files = template.files.filter(file => !KEEP.has(file));
  const manifestPath = join(noteDir, MANIFEST);
  const recorded = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, 'utf8')) as { files: Record<string, string | null> } : undefined;
  // Edits since the last sync belong to someone; overwriting them needs a decision.
  const drifted = recorded ? Object.entries(recorded.files).filter(([file, sum]) => hash(join(noteDir, file)) !== sum).map(([file]) => file) : [];
  if (drifted.length && !options.force) {
    throw new Error(`便笺代码在上次同步后被修改：${drifted.join('、')}。先把这些改动合进模板，或确认可以覆盖后加 --force。`);
  }
  const changed = files.filter(file => hash(join(noteDir, file)) !== hash(join(templateDir, file)));
  if (options.dryRun) return { changed, drifted, recorded: Boolean(recorded) };
  for (const file of changed) copyFileSync(join(templateDir, file), join(noteDir, file));
  const live = JSON.parse(readFileSync(join(noteDir, 'worka-note.json'), 'utf8'));
  writeFileSync(join(noteDir, 'worka-note.json'), JSON.stringify({ ...live, files: template.files }, null, 2) + '\n');
  writeFileSync(manifestPath, JSON.stringify({ template: resolve(templateDir), syncedAt: new Date().toISOString(), files: Object.fromEntries(files.map(file => [file, hash(join(noteDir, file))])) }, null, 2) + '\n');
  return { changed, drifted, recorded: Boolean(recorded) };
}

/** Record the note's current files as synced, after local additions (such as a note-specific link) were applied on top. */
export function recordNoteSync(noteDir: string) {
  const manifestPath = join(noteDir, MANIFEST);
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { files: Record<string, string | null> };
  for (const file of Object.keys(manifest.files)) manifest.files[file] = hash(join(noteDir, file));
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const [noteDir, templateDir] = args.filter(arg => !arg.startsWith('--'));
  if (!noteDir || !templateDir) { console.error('用法：bun scripts/sync-note-template.ts <便笺目录> <模板目录> [--force] [--dry-run]'); process.exit(2); }
  try {
    const result = args.includes('--record')
      ? (recordNoteSync(noteDir), { recorded: true })
      : syncNoteTemplate(noteDir, templateDir, { force: args.includes('--force'), dryRun: args.includes('--dry-run') });
    console.log(JSON.stringify(result));
  } catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exit(1); }
}
