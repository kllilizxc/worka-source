import { parse } from 'es-module-lexer/js';
import { eagerNoteImport, NOTE_STARTUP_MAX_MODULES, noteStartupHeader, noteStartupName, type NoteStartupMode } from '../note-startup-contract';
import { NOTE_RUNTIME_MODULES } from '../note-runtime-contract';

export const NOTE_STARTUP_DISCOVERY_MS = 100;

export interface NoteStartupDiscovery {
  modules: string[];
  runtimeSpecifiers: string[];
}

/** Read-only discovery for existing compiled notes. No source evaluation,
 * author changes, remote imports or persistent business-data cache. */
export async function noteStartupDiscovery(read: (name: string) => Promise<Buffer>, mode: NoteStartupMode, signal: AbortSignal,
  deadlineMs = NOTE_STARTUP_DISCOVERY_MS, scanLazyRuntime = false): Promise<NoteStartupDiscovery> {
  const deadline = new AbortController();
  const bounded = AbortSignal.any([signal, deadline.signal]);
  let onAbort!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(bounded.reason);
    bounded.addEventListener('abort', onAbort, { once: true });
    if (bounded.aborted) onAbort();
  });
  const timer = setTimeout(() => deadline.abort(new Error('Note startup discovery timed out')), deadlineMs);
  try { return await Promise.race([discover(read, mode, bounded, scanLazyRuntime), aborted]); }
  finally { clearTimeout(timer); bounded.removeEventListener('abort', onAbort); }
}

export async function noteStartupModules(read: (name: string) => Promise<Buffer>, mode: NoteStartupMode, signal: AbortSignal,
  deadlineMs = NOTE_STARTUP_DISCOVERY_MS) {
  return (await noteStartupDiscovery(read, mode, signal, deadlineMs)).modules;
}

function modeDefinedNoteTargets(source: string, mode: NoteStartupMode): Set<string> {
  const targets = new Set<string>();
  if (!source.includes('defineNoteView')) return targets;
  const pattern = new RegExp(`\\b${mode}\\s*:\\s*\\(\\s*\\)\\s*=>\\s*import\\s*\\(\\s*(["'])\\.\\/([A-Za-z0-9_-]+-[a-z0-9]{8}\\.js)\\1\\s*\\)`, 'g');
  for (const match of source.matchAll(pattern)) {
    if (match[2]) targets.add(match[2]);
  }
  return targets;
}

async function discover(read: (name: string) => Promise<Buffer>, mode: NoteStartupMode, signal: AbortSignal, scanLazyRuntime = false): Promise<NoteStartupDiscovery> {
  const modules = new Set<string>(['entry-bundle.js']);
  const lazyRuntimeCandidates = new Set<string>();
  const runtimeSpecifiers = new Set<string>();
  let bytes = 0;
  // Sequential local reads bound peak allocation, independently of how many
  // children an authored module declares. Network reads can then start together.
  for (const name of modules) {
    signal.throwIfAborted();
    const body = await read(name); bytes += body.length;
    if (bytes > 24 * 1024 * 1024) throw new Error('Note startup graph too large');
    const source = body.toString('utf8');
    const definedModeTargets = /^view-[a-z0-9]{8}\.js$/.test(name) ? modeDefinedNoteTargets(source, mode) : undefined;
    const [imports] = parse(source);
    for (const item of imports) {
      if (item.d === -2 || !item.n) continue;
      if (Object.hasOwn(NOTE_RUNTIME_MODULES, item.n)) {
        runtimeSpecifiers.add(item.n);
        continue;
      }
      const url = new URL(item.n, 'https://note.invalid/view/' + name);
      const target = url.pathname.slice('/view/'.length);
      if (!eagerNoteImport(name, target, mode, item.d >= 0) && !definedModeTargets?.has(target)) {
        if (scanLazyRuntime && url.origin === 'https://note.invalid' && url.pathname.startsWith('/view/') && !url.search && !url.hash && noteStartupName(target) && lazyRuntimeCandidates.size < 12) {
          lazyRuntimeCandidates.add(target);
        }
        continue;
      }
      if (url.origin !== 'https://note.invalid' || !url.pathname.startsWith('/view/') || url.search || url.hash || !noteStartupName(target)) throw new Error('Unsupported startup module');
      modules.add(target);
      if (modules.size > NOTE_STARTUP_MAX_MODULES) throw new Error('Too many note startup modules');
    }
  }
  if (scanLazyRuntime) {
    for (const candidate of lazyRuntimeCandidates) {
      if (modules.has(candidate)) continue;
      signal.throwIfAborted();
      let body: Buffer;
      try { body = await read(candidate); } catch { continue; }
      bytes += body.length;
      if (bytes > 24 * 1024 * 1024) break;
      const [imports] = parse(body.toString('utf8'));
      for (const item of imports) {
        if (item.d !== -2 && item.n && Object.hasOwn(NOTE_RUNTIME_MODULES, item.n)) {
          runtimeSpecifiers.add(item.n);
        }
      }
    }
  }
  signal.throwIfAborted();
  return { modules: [...modules], runtimeSpecifiers: [...runtimeSpecifiers] };
}

/** Native module loading consumes these exact URLs, so preloads and later
 * imports share its module map and existing private HTTP asset cache. No
 * authenticated document, alternate code representation or ticket is stored. */
export function injectNoteStartupPreloads(html: string, modules: readonly string[]): string {
  noteStartupHeader(modules);
  const head = /<head\b[^>]*>/i.exec(html);
  if (!head || /<base\b/i.test(html)) return html;
  const existing = new Set<string>();
  for (const [tag] of html.matchAll(/<link\b[^>]*>/gi)) {
    const rel = /\brel\s*=\s*(["'])(.*?)\1/i.exec(tag)?.[2];
    const href = /\bhref\s*=\s*(["'])(.*?)\1/i.exec(tag)?.[2];
    if (rel?.split(/\s+/).some(value => value.toLowerCase() === 'modulepreload') && href)
      existing.add(href.replace(/^\.\//, ''));
  }
  const hints = modules.filter(name => !existing.has(name))
    .map(name => `<link rel="modulepreload" href="./${name}" crossorigin="anonymous">`).join('');
  const index = head.index! + head[0].length;
  return html.slice(0, index) + hints + html.slice(index);
}
