import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { NATIVE_EMBEDDED_EXCLUDED_ENTRIES, NATIVE_REQUIRED_ENTRIES } from '../native-client-package';
import { NativeClientAssets, sendNativeAsset, warmNativeAsset } from './native-client-assets';

const BATCH_PREFIX = '/worka-native-batches/';
const ACCOUNT_ENTRY_ID = '@deepseek-ai/dsh-client-ui-settings-account';
const MAX_RECIPES = 16;
const MAX_ASSEMBLED_BUFFERS = 4;
const MAX_ASSEMBLED_BYTES = 24 * 1024 * 1024;

interface BootEntryWire {
  id: string;
  url: string;
  rev: string;
  inject?: string[];
  external?: string[];
  immediately?: boolean;
}

interface BootBatchWire {
  phase: 'bootstrap' | 'application';
  url: string;
  rev: string;
  entries: string[];
}

interface BootGraphWire {
  rev: string;
  release?: unknown;
  entries: BootEntryWire[];
  batches: BootBatchWire[];
  [key: string]: unknown;
}

interface BatchRecipe {
  entries: ReadonlyArray<{ id: string; url: string; rev: string }>;
  immutable: boolean;
}

export function computeRequiredEntryClosure(
  entries: readonly BootEntryWire[],
  requiredSeed: readonly string[] = NATIVE_REQUIRED_ENTRIES,
): Set<string> {
  const rows = new Map(entries.map(row => [row.id, row]));
  // The shell awaits prefetchImmediateTier() for all immediately:true entries
  // before entries.start() begins, so every immediate entry and its closure
  // must reside in the required batch rather than the deferred optional batch.
  const selected = new Set<string>(requiredSeed);
  for (const row of entries) {
    if (row.immediately === true) selected.add(row.id);
  }
  const pending = [...selected];
  for (let index = 0; index < pending.length; index++) {
    const row = rows.get(pending[index]!);
    if (!row) continue;
    for (const request of [...(row.inject ?? []), ...(row.external ?? [])]) {
      const id = request.endsWith('/client') ? request.slice(0, -7) : request;
      if (!rows.has(id) || selected.has(id)) continue;
      selected.add(id);
      pending.push(id);
    }
  }
  return selected;
}

export function computeEmbeddedAllowedClosure(
  entries: readonly BootEntryWire[],
  requiredSeed: Iterable<string> = NATIVE_REQUIRED_ENTRIES,
  excludedCandidates: Iterable<string> = NATIVE_EMBEDDED_EXCLUDED_ENTRIES,
): Set<string> {
  const rows = new Map(entries.map(row => [row.id, row]));
  const excluded = new Set(excludedCandidates);
  const selected = new Set<string>(requiredSeed);
  for (const row of entries) {
    if (row.immediately === true || !excluded.has(row.id)) selected.add(row.id);
  }
  const pending = [...selected];
  for (let index = 0; index < pending.length; index++) {
    const row = rows.get(pending[index]!);
    if (!row) continue;
    for (const request of [...(row.inject ?? []), ...(row.external ?? [])]) {
      const id = request.endsWith('/client') ? request.slice(0, -7) : request;
      if (!rows.has(id) || selected.has(id)) continue;
      selected.add(id);
      pending.push(id);
    }
  }
  return selected;
}

function safeInlineJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

const OPTIONAL_DEFERRAL_SCRIPT = `(()=>{const l=window.__ModuleLoader__;if(!l||typeof l.create!=="function")return;let e=false;try{e=window.parent!==window&&!/^worka-native:[A-Za-z0-9._-]{1,128}\\|(?:en|zh)\\|1(?::[a-z0-9][a-z0-9-]{0,63})?$/.test(window.name||"")&&!new URLSearchParams(location.search).has("worka-model-settings")}catch{}if(!e)return;let r;const g=new Promise(x=>{r=x});globalThis.__workaSessionSettled=()=>r();const c=l.create,s=u=>new Promise((a,b)=>{const n=document.createElement("script");n.async=true;n.src=u;n.addEventListener("load",()=>{n.remove();a()},{once:true});n.addEventListener("error",()=>{n.remove();b(new Error("client-modules: bundle script "+u+" failed to load"))},{once:true});document.head.append(n)});l.create=function(o){const base=o&&o.loadBundle?o.loadBundle:s;return c.call(this,Object.assign({},o,{loadBundle(u){if(typeof u==="string"&&(u.includes("worka-native-batches/conversation.js")||u.includes("worka-native-batches/optional.js")))return g.then(()=>base(u));return base(u)}}))}})()`;

function stripSourceMapComment(source: string): string {
  return source.replace(/\n\/\/# sourceMappingURL=[^\n]*\s*$/, '');
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (nextIndex < items.length) {
      const current = nextIndex++;
      results[current] = await worker(items[current]!, current);
    }
  });
  await Promise.all(runners);
  return results;
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('Aborted'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error('Aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value); },
      error => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

export class NativeBootBatches {
  private readonly recipes = new Map<string, BatchRecipe>();
  private readonly assembled = new Map<string, Buffer>();
  private readonly inFlight = new Map<string, Promise<Buffer>>();
  private assembledBytes = 0;
  private readonly shutdown = new AbortController();

  constructor(private readonly assets: NativeClientAssets) {}

  rewriteDocument(html: string, onWarm?: (paths: string[]) => void): string {
    const marker = '<script>globalThis["__DSH_BOOT__"] = ';
    const start = html.indexOf(marker);
    if (start < 0) return html;
    const jsonStart = start + marker.length;
    const end = html.indexOf('</script>', jsonStart);
    if (end < 0) return html;
    let boot: BootGraphWire;
    try {
      boot = JSON.parse(html.slice(jsonStart, end)) as BootGraphWire;
    } catch {
      return html;
    }
    if (!boot || typeof boot !== 'object' || !Array.isArray(boot.entries) || !Array.isArray(boot.batches)) {
      return html;
    }
    const entryIds = new Set(boot.entries.map(entry => entry?.id).filter((id): id is string => typeof id === 'string'));
    for (const requiredId of NATIVE_REQUIRED_ENTRIES) {
      if (!entryIds.has(requiredId)) return html;
    }
    const requiredClosure = computeRequiredEntryClosure(boot.entries, NATIVE_REQUIRED_ENTRIES);
    const embeddedAllowed = computeEmbeddedAllowedClosure(boot.entries, requiredClosure, NATIVE_EMBEDDED_EXCLUDED_ENTRIES);
    const bootstrapBatches = boot.batches.filter(batch => batch?.phase === 'bootstrap' && Array.isArray(batch.entries));
    const bootstrapIds = new Set(bootstrapBatches.flatMap(batch => batch.entries));
    const requiredEntries = boot.entries.filter(entry => !bootstrapIds.has(entry.id) && requiredClosure.has(entry.id));
    const conversationEntries = boot.entries.filter(entry => !bootstrapIds.has(entry.id) && !requiredClosure.has(entry.id) && embeddedAllowed.has(entry.id));
    const settingsEntries = boot.entries.filter(entry => !bootstrapIds.has(entry.id) && !embeddedAllowed.has(entry.id));
    if (requiredEntries.length === 0 || (conversationEntries.length === 0 && settingsEntries.length === 0)) return html;

    const batchRev = (list: readonly BootEntryWire[]) => createHash('sha256')
      .update(list.map(entry => `${entry.id}@${entry.rev}:${entry.url}`).join('\n'))
      .digest('hex')
      .slice(0, 24);

    const reqRev = batchRev(requiredEntries);
    const reqRelUrl = `worka-native-batches/required.js?rev=${reqRev}`;
    const reqPath = `/${reqRelUrl}`;
    this.registerRecipe(reqPath, {
      entries: requiredEntries.map(({ id, url, rev }) => ({ id, url, rev })),
      immutable: !requiredEntries.some(entry => entry.id === ACCOUNT_ENTRY_ID),
    });

    const applicationBatches: BootBatchWire[] = [
      { phase: 'application', url: reqRelUrl, rev: reqRev, entries: requiredEntries.map(entry => entry.id) },
    ];
    const warmPaths = [reqPath];

    if (conversationEntries.length > 0) {
      const convRev = batchRev(conversationEntries);
      const convRelUrl = `worka-native-batches/conversation.js?rev=${convRev}`;
      const convPath = `/${convRelUrl}`;
      this.registerRecipe(convPath, {
        entries: conversationEntries.map(({ id, url, rev }) => ({ id, url, rev })),
        immutable: !conversationEntries.some(entry => entry.id === ACCOUNT_ENTRY_ID),
      });
      applicationBatches.push({ phase: 'application', url: convRelUrl, rev: convRev, entries: conversationEntries.map(entry => entry.id) });
      warmPaths.push(convPath);
    }

    if (settingsEntries.length > 0) {
      const optRev = batchRev(settingsEntries);
      const optRelUrl = `worka-native-batches/optional.js?rev=${optRev}`;
      const optPath = `/${optRelUrl}`;
      this.registerRecipe(optPath, {
        entries: settingsEntries.map(({ id, url, rev }) => ({ id, url, rev })),
        immutable: !settingsEntries.some(entry => entry.id === ACCOUNT_ENTRY_ID),
      });
      applicationBatches.push({ phase: 'application', url: optRelUrl, rev: optRev, entries: settingsEntries.map(entry => entry.id) });
    }

    if (html.includes('__workaSessionSettled')) {
      return html;
    }

    const nextBoot: BootGraphWire = {
      ...boot,
      batches: [
        ...bootstrapBatches,
        ...applicationBatches,
      ],
    };

    const replacementScript = `${marker}${safeInlineJson(nextBoot)}</script><script>${OPTIONAL_DEFERRAL_SCRIPT}</script>`;
    let nextHtml = html.slice(0, start) + replacementScript + html.slice(end + '</script>'.length);

    let replacedFirstPreload = false;
    nextHtml = nextHtml.replace(
      /<link\s+rel="preload"\s+as="script"\s+href="plugins\/\?\?[^"]*"\s*\/?>/g,
      () => {
        if (!replacedFirstPreload) {
          replacedFirstPreload = true;
          return `<link rel="preload" as="script" href="${reqRelUrl}">`;
        }
        return '';
      },
    );

    onWarm?.(warmPaths);
    return nextHtml;
  }

  warm(
    paths: readonly string[],
    fetchEntry: (entryUrl: string, signal: AbortSignal) => Promise<string>,
  ): void {
    void (async () => {
      for (const path of paths) {
        const recipe = this.recipes.get(path);
        if (!recipe || this.shutdown.signal.aborted) continue;
        try {
          const body = await this.assemble(path, recipe, fetchEntry);
          await warmNativeAsset(body, 'text/javascript; charset=utf-8');
        } catch {}
      }
    })();
  }

  async handle(
    request: IncomingMessage,
    response: ServerResponse,
    signal: AbortSignal,
    fetchEntry: (entryUrl: string, signal: AbortSignal) => Promise<string>,
  ): Promise<boolean> {
    const url = new URL(request.url ?? '/', 'http://native.invalid');
    if (!url.pathname.startsWith(BATCH_PREFIX)) return false;
    signal.throwIfAborted();
    if (this.shutdown.signal.aborted) throw new Error('Native boot batches closed');
    if (!['GET', 'HEAD'].includes(request.method ?? '')) {
      response.writeHead(405, { 'Cache-Control': 'no-store', Allow: 'GET, HEAD' }).end();
      request.resume();
      return true;
    }
    const key = url.pathname + url.search;
    const recipe = this.recipes.get(key);
    if (!recipe) {
      response.writeHead(404, { 'Cache-Control': 'no-store' }).end();
      request.resume();
      return true;
    }
    const body = await raceAbort(this.assemble(key, recipe, fetchEntry), signal);
    await sendNativeAsset(request, response, body, 'text/javascript; charset=utf-8', signal, recipe.immutable);
    return true;
  }

  close(): void {
    this.shutdown.abort();
    this.recipes.clear();
    this.assembled.clear();
    this.inFlight.clear();
    this.assembledBytes = 0;
  }

  private registerRecipe(path: string, recipe: BatchRecipe): void {
    this.recipes.delete(path);
    this.recipes.set(path, recipe);
    while (this.recipes.size > MAX_RECIPES) {
      const oldest = this.recipes.keys().next().value;
      if (oldest === undefined) break;
      this.recipes.delete(oldest);
    }
  }

  private rememberAssembled(path: string, body: Buffer): void {
    if (body.length > MAX_ASSEMBLED_BYTES / 2) return;
    this.assembledBytes -= this.assembled.get(path)?.length ?? 0;
    this.assembled.delete(path);
    this.assembled.set(path, body);
    this.assembledBytes += body.length;
    while (this.assembled.size > MAX_ASSEMBLED_BUFFERS || this.assembledBytes > MAX_ASSEMBLED_BYTES) {
      const oldest = this.assembled.keys().next().value;
      if (oldest === undefined) break;
      this.assembledBytes -= this.assembled.get(oldest)?.length ?? 0;
      this.assembled.delete(oldest);
    }
  }

  private assemble(
    path: string,
    recipe: BatchRecipe,
    fetchEntry: (entryUrl: string, signal: AbortSignal) => Promise<string>,
  ): Promise<Buffer> {
    const cached = this.assembled.get(path);
    if (cached) return Promise.resolve(cached);
    let pending = this.inFlight.get(path);
    if (!pending) {
      pending = (async () => {
        const parts = await mapWithConcurrency(recipe.entries, 8, async entry => {
          const raw = await fetchEntry(entry.url, this.shutdown.signal);
          const stripped = stripSourceMapComment(raw);
          const rewritten = entry.id === ACCOUNT_ENTRY_ID ? this.assets.rewrite(stripped) : stripped;
          return `${rewritten};\n`;
        });
        const buffer = Buffer.from(parts.join(''), 'utf8');
        this.rememberAssembled(path, buffer);
        return buffer;
      })().finally(() => {
        this.inFlight.delete(path);
      });
      this.inFlight.set(path, pending);
    }
    return pending;
  }
}
