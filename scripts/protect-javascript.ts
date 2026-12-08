import { createHash } from 'node:crypto';
import { readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import JavaScriptObfuscator, { type ObfuscatorOptions } from 'javascript-obfuscator';

// String tables add call overhead. Limit them to verified cold maintenance/CLI
// code and thin loaders; workers, UI, adapters and serialized browser callbacks
// use only local identifier mangling after Bun minification.
const stringIndirectionEntries = new Set([
  'tailwind-helper.mjs', 'build-note-contract.mjs',
  'native-conversation-loader.js', 'native-ui-loader.js', 'native-title-loader.js',
  'native-session-controller-loader.js', 'native-file-reference-loader.js',
  'native-session-persistence-loader.js', 'native-session-projection-cache-loader.js',
  'feature-tracker/cli.js',
]);

/** Build-time cost raising, not encryption. Wire keys, exports and host identities stay public. */
export function protectionOptions(key: string, target: 'node' | 'browser-no-eval' = 'node'): ObfuscatorOptions {
  return {
    // Specify safe defaults explicitly so a dependency upgrade cannot enable runtime traps.
    advertisement: false, compact: true, optionsPreset: 'default',
    controlFlowFlattening: false, controlFlowFlatteningThreshold: 0,
    deadCodeInjection: false, deadCodeInjectionThreshold: 0,
    debugProtection: false, debugProtectionInterval: 0, selfDefending: false,
    disableConsoleOutput: false, domainLock: [], domainLockRedirectUrl: 'about:blank',
    forceTransformStrings: [], identifierNamesCache: null,
    identifierNamesGenerator: 'mangled', identifiersDictionary: [], identifiersPrefix: '',
    ignoreImports: true, inputFileName: key, log: false, numbersToExpressions: false,
    renameGlobals: false, renameProperties: false, renamePropertiesMode: 'safe',
    reservedNames: [], reservedStrings: [],
    seed: createHash('sha256').update(`worka-core-v1:${key}`).digest().readUInt32BE(0) || 1,
    simplify: false, sourceMap: false, sourceMapBaseUrl: '', sourceMapFileName: '',
    sourceMapMode: 'separate', sourceMapSourcesMode: 'sources',
    splitStrings: false, splitStringsChunkLength: 10,
    stringArray: stringIndirectionEntries.has(key), stringArrayCallsTransform: false, stringArrayCallsTransformThreshold: 0,
    stringArrayEncoding: [], stringArrayIndexesType: ['hexadecimal-number'],
    stringArrayIndexShift: false, stringArrayRotate: false, stringArrayShuffle: false,
    stringArrayWrappersChainedCalls: false, stringArrayWrappersCount: 1,
    stringArrayWrappersParametersMaxCount: 2, stringArrayWrappersType: 'variable',
    stringArrayThreshold: 0.5, target, transformObjectKeys: false, unicodeEscapeSequence: false,
  };
}

export function stripSourceMapReference(source: string): string {
  return source.replace(/(?:\r?\n)?(?:\/\/[#@]\s*sourceMappingURL=[^\r\n]*|\/\*[#@]\s*sourceMappingURL=[^*]*\*\/)\s*$/, '\n');
}

export function protectJavaScript(source: string, key: string, target: 'node' | 'browser-no-eval' = 'node'): string {
  const notices = source.match(/\/\*![\s\S]*?\*\//g) ?? [];
  const code = JavaScriptObfuscator.obfuscate(stripSourceMapReference(source), protectionOptions(key, target)).getObfuscatedCode();
  return code + '\n' + (notices.length ? notices.join('\n') + '\n' : '');
}

export async function protectJavaScriptFile(file: string, key: string, target: 'node' | 'browser-no-eval' = 'node'): Promise<void> {
  const source = await readFile(file, 'utf8');
  const started = performance.now();
  const result = protectJavaScript(source, key, target);
  await writeFile(file, result);
  await rm(file + '.map', { force: true });
  console.log(`Protected ${key}: ${Buffer.byteLength(source)} -> ${Buffer.byteLength(result)} bytes in ${Math.round(performance.now() - started)} ms`);
}

/** Remove copied/stale maps as well as references, including inline data URLs. */
export async function removeSourceMaps(directory: string, excludes: readonly string[] = []): Promise<void> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (excludes.includes(entry.name)) continue;
    const file = resolve(directory, entry.name);
    if (entry.isDirectory()) await removeSourceMaps(file);
    else if (entry.isFile() && entry.name.endsWith('.map')) await rm(file);
    else if (entry.isFile() && /\.(?:[cm]?js|css)$/.test(entry.name)) {
      const source = await readFile(file, 'utf8');
      const clean = stripSourceMapReference(source);
      if (clean !== source) await writeFile(file, clean);
    }
  }
}

// Deliberately explicit: official note source/views and public SDK packages remain
// editable/minified respectively. Do not pass shared DSH browser libraries or the
// vendor-heavy web application through an obfuscator. Those builds already minify.
export const protectedCoreEntries = [
  'providers/wechat/index.js',
  'plugin.js', 'bundled.js', 'relay-presets.js', 'host.js', 'client.js',
  'desktop-extension-publication.js',
  'tailwind-helper.mjs', 'build-note-contract.mjs',
  'record-worker.js', 'record-worker-runtime.js', 'execution-worker.js', 'execution-worker-runtime.js',
  'worker.js', 'connection-worker.js', 'provider-worker.js',
  'native-conversation-loader.js', 'native-ui-loader.js', 'native-title-loader.js',
  'native-session-controller-loader.js', 'native-file-reference-loader.js',
  'native-session-persistence-loader.js', 'native-session-projection-cache-loader.js',
  'native-title/language.js',
  'feature-tracker/backend.js', 'feature-tracker/managed.js', 'feature-tracker/cli.js',
] as const;

const nativeAdapterEntries = [
  'native-title/policy/lib/index.js',
  'native-title/provider/lib/index.js',
  'native-locale/lib/client.js',
] as const;

async function minifyNativeAdapters(output: string): Promise<void> {
  // Keep copied native adapters minified as well; all freshly built Node/client
  // entries use Bun minify. Don't rewrite the exact upstream remote codec modules.
  await Promise.all(nativeAdapterEntries.map(async key => {
    const file = resolve(output, key);
    const built = await Bun.build({ entrypoints: [file], target: 'node', format: 'esm', external: ['*'], minify: true, sourcemap: 'none' });
    if (!built.success) throw new AggregateError(built.logs, `Native adapter minification failed: ${key}`);
    await writeFile(file, stripSourceMapReference(await built.outputs[0]!.text()));
  }));
}

export async function protectCoreBuild(output: string): Promise<void> {
  const concurrency = Math.max(1, Math.min(availableParallelism(), 6, protectedCoreEntries.length));
  if (concurrency <= 1) {
    for (const key of protectedCoreEntries) {
      await protectJavaScriptFile(resolve(output, key), key, key === 'client.js' ? 'browser-no-eval' : 'node');
    }
  } else {
    let next = 0;
    const workerUrl = fileURLToPath(import.meta.url);
    await Promise.all(Array.from({ length: concurrency }, () => new Promise<void>((done, reject) => {
      const worker = new Worker(workerUrl, { workerData: { workaProtectWorker: true } });
      let settled = false;
      const finish = (err?: unknown) => {
        if (settled) return;
        settled = true;
        void worker.terminate();
        if (err) reject(err); else done();
      };
      const dispatch = () => {
        const index = next++;
        if (index >= protectedCoreEntries.length) { finish(); return; }
        const key = protectedCoreEntries[index]!;
        worker.postMessage({ file: resolve(output, key), key, target: key === 'client.js' ? 'browser-no-eval' : 'node' });
      };
      worker.on('message', (msg: { ok: boolean; message?: string; error?: string }) => {
        if (!msg.ok) { finish(new Error(msg.error ?? 'Protection worker failed')); return; }
        if (msg.message) console.log(msg.message);
        dispatch();
      });
      worker.on('error', finish);
      worker.on('exit', code => { if (!settled && code !== 0) finish(new Error(`Protection worker exited with code ${code}`)); });
      dispatch();
    })));
  }
  await minifyNativeAdapters(output);
  await removeSourceMaps(output, ['official', 'sdk']);
}

export async function finalizeCoreBuild(output: string, options: { obfuscate?: boolean } = {}): Promise<void> {
  if (options.obfuscate !== false) {
    await protectCoreBuild(output);
    return;
  }
  await minifyNativeAdapters(output);
  await removeSourceMaps(output, ['official', 'sdk']);
}

if (!isMainThread && workerData?.workaProtectWorker && parentPort) {
  parentPort.on('message', async (job: { file: string; key: string; target: 'node' | 'browser-no-eval' }) => {
    try {
      const source = await readFile(job.file, 'utf8');
      const started = performance.now();
      const result = protectJavaScript(source, job.key, job.target);
      await writeFile(job.file, result);
      await rm(job.file + '.map', { force: true });
      parentPort!.postMessage({
        ok: true,
        message: `Protected ${job.key}: ${Buffer.byteLength(source)} -> ${Buffer.byteLength(result)} bytes in ${Math.round(performance.now() - started)} ms`,
      });
    } catch (error) {
      parentPort!.postMessage({ ok: false, error: error instanceof Error ? error.stack ?? error.message : String(error) });
    }
  });
}
