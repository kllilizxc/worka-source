import { createHash } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { brotliCompress, constants } from 'node:zlib';
import { parse } from 'es-module-lexer/js';
import {
  NOTE_RUNTIME_CHUNK_PREFIX,
  NOTE_RUNTIME_PACK_FILE,
  NOTE_RUNTIME_PACK_PREFIX,
  NOTE_RUNTIME_ROOT,
} from './note-runtime-contract';

export const NOTE_RUNTIME_GRAPH_FILE = 'runtime-graph.json';

export interface NoteRuntimePack {
  raw: Buffer;
  br: Buffer;
  etag: string;
}

const compressBrotli = promisify(brotliCompress);
const packCache = new Map<string, Promise<NoteRuntimePack>>();

export function rewriteNoteRuntimeChunks(source: string): { rewritten: string; deps: string[] } {
  const [imports] = parse(source);
  const deps = new Set<string>();
  const replacements: { start: number; end: number; text: string }[] = [];
  for (const item of imports) {
    if (item.d === -2 || !item.n || !item.n.startsWith('./') || !item.n.endsWith('.js')) continue;
    const file = item.n.slice(2);
    if (!/^[A-Za-z0-9_-]+\.js$/.test(file)) continue;
    deps.add(file);
    const raw = source.slice(item.s, item.e);
    const quoted = item.d >= 0 && (raw.startsWith('"') || raw.startsWith("'") || raw.startsWith('`'));
    const next = `${NOTE_RUNTIME_CHUNK_PREFIX}${file}`;
    replacements.push({
      start: item.s,
      end: item.e,
      text: quoted ? `${raw[0]}${next}${raw[0]}` : next,
    });
  }
  let rewritten = source;
  for (let i = replacements.length - 1; i >= 0; i--) {
    const patch = replacements[i]!;
    rewritten = rewritten.slice(0, patch.start) + patch.text + rewritten.slice(patch.end);
  }
  return { rewritten, deps: [...deps].sort() };
}

export async function currentNoteRuntimeVersion(web: string): Promise<string | undefined> {
  try {
    const manifest = JSON.parse(await readFile(resolve(web, 'note-runtime/current.json'), 'utf8')) as { version?: unknown };
    return typeof manifest.version === 'string' && /^v[a-f0-9]{16}$/.test(manifest.version) ? manifest.version : undefined;
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '') || error instanceof SyntaxError) return;
    throw error;
  }
}

/** Only public, generated browser modules may cross a note's opaque origin. */
export async function resolveNoteRuntimeAsset(web: string, pathname: string): Promise<{ file: string } | undefined> {
  if (!pathname.startsWith(NOTE_RUNTIME_ROOT)) return;
  const match = /^(v[a-f0-9]{16})\/([A-Za-z0-9_-]+\.(?:js|css))$/.exec(pathname.slice(NOTE_RUNTIME_ROOT.length));
  if (!match) return;
  try {
    const root = await realpath(resolve(web, 'note-runtime'));
    const file = await realpath(resolve(root, match[1]!, match[2]!));
    const tail = relative(root, file).replaceAll('\\', '/');
    if (isAbsolute(tail) || tail !== `${match[1]}/${match[2]}` || !(await stat(file)).isFile()) return;
    return { file };
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '') || error instanceof SyntaxError) return;
    throw error;
  }
}

async function readContainedRuntimeFile(versionDir: string, fileName: string): Promise<string> {
  if (!/^[A-Za-z0-9_-]+\.(?:js|css)$/.test(fileName)) throw new Error(`Invalid note runtime file: ${fileName}`);
  const resolved = await realpath(resolve(versionDir, fileName));
  if (relative(versionDir, resolved).replaceAll('\\', '/') !== fileName || !(await stat(resolved)).isFile()) {
    throw new Error(`Note runtime file escaped version root: ${fileName}`);
  }
  return readFile(resolved, 'utf8');
}

/** Synthesize and memoize the broker pack from existing runtime files so releases never duplicate 1+ MB of JS on disk. */
export async function resolveNoteRuntimePack(web: string, pathname: string): Promise<NoteRuntimePack | undefined> {
  if (!pathname.startsWith(NOTE_RUNTIME_ROOT)) return;
  const match = /^(v[a-f0-9]{16})\/([A-Za-z0-9_.-]+)$/.exec(pathname.slice(NOTE_RUNTIME_ROOT.length));
  if (!match || match[2] !== NOTE_RUNTIME_PACK_FILE) return;
  let graphFile: string;
  try {
    const root = await realpath(resolve(web, 'note-runtime'));
    graphFile = await realpath(resolve(root, match[1]!, NOTE_RUNTIME_GRAPH_FILE));
    const tail = relative(root, graphFile).replaceAll('\\', '/');
    if (isAbsolute(tail) || tail !== `${match[1]}/${NOTE_RUNTIME_GRAPH_FILE}` || !(await stat(graphFile)).isFile()) return;
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '')) return;
    throw error;
  }
  let cached = packCache.get(graphFile);
  if (!cached) {
    if (packCache.size >= 4) {
      const oldest = packCache.keys().next().value;
      if (oldest) packCache.delete(oldest);
    }
    const versionDir = dirname(graphFile);
    cached = (async () => {
      const parsed = JSON.parse(await readFile(graphFile, 'utf8')) as { core?: unknown; graph?: unknown };
      if (!Array.isArray(parsed.core) || !parsed.graph || typeof parsed.graph !== 'object' || Array.isArray(parsed.graph)) {
        throw new Error('Invalid note runtime graph manifest');
      }
      const coreNames = parsed.core.filter((item): item is string => typeof item === 'string');
      const [css, ...sources] = await Promise.all([
        readContainedRuntimeFile(versionDir, 'design.css'),
        ...coreNames.map(name => readContainedRuntimeFile(versionDir, name)),
      ]);
      const modules: Record<string, string> = {};
      for (let i = 0; i < coreNames.length; i++) {
        modules[coreNames[i]!] = rewriteNoteRuntimeChunks(sources[i]!).rewritten;
      }
      const raw = Buffer.from(`${NOTE_RUNTIME_PACK_PREFIX}${JSON.stringify({ css, modules, graph: parsed.graph })};\n`, 'utf8');
      const br = await compressBrotli(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 9 } });
      const etag = `W/"${createHash('sha256').update(raw).digest('hex')}"`;
      return { raw, br, etag };
    })();
    cached.catch(() => {
      if (packCache.get(graphFile) === cached) packCache.delete(graphFile);
    });
    packCache.set(graphFile, cached);
  }
  return cached;
}
