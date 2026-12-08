import type { Extensions } from './extensions';
import type { RunNarrator } from './run-narrator';

export interface LoaderEntriesLike {
  entries(): Iterable<{
    id?: string;
    disabled?: boolean;
    options?: { id?: string; name?: string; disabled?: boolean };
  }>;
}

export const BUNDLED_EXTENSIONS_FAILURE = 'Worka 内置扩展未能加载';
export const REQUIRED_BUNDLED_EXTENSIONS = [
  'execution-list-note',
  'candidate-preview',
  'reference',
  'weather',
  'skill-connection-recipes',
] as const;

const BUNDLED_IDS = new Set(['workbench-extensions', 'workbench-local-extensions']);

function isBundledExtensionEntry(entry: { id?: string; disabled?: boolean; options?: { id?: string; name?: string; disabled?: boolean } }): boolean {
  if (entry.disabled || entry.options?.disabled) return false;
  if ((entry.id && BUNDLED_IDS.has(entry.id)) || (entry.options?.id && BUNDLED_IDS.has(entry.options.id))) return true;
  const name = entry.options?.name ?? '';
  return name === '@realiz3r/worka/extensions'
    || name.endsWith('/dist/bundled.js')
    || name.endsWith('/workbench-local-extensions/index.js');
}

export function bundledExtensionsConfigured(loader: LoaderEntriesLike | undefined): boolean {
  if (!loader) return false;
  for (const entry of loader.entries()) {
    if (isBundledExtensionEntry(entry)) return true;
  }
  return false;
}

export function missingBundledExtensions(extensions: Pick<Extensions, 'has'>): string[] {
  return REQUIRED_BUNDLED_EXTENSIONS.filter(name => !extensions.has(name));
}

export function assertBundledExtensions(
  loader: LoaderEntriesLike | undefined,
  extensions: Pick<Extensions, 'has'>,
): void {
  if (!bundledExtensionsConfigured(loader)) return;
  const missing = missingBundledExtensions(extensions);
  if (missing.length > 0) {
    throw new Error(`${BUNDLED_EXTENSIONS_FAILURE}（缺少 ${missing.join('、')}）`);
  }
}

export function monitorBundledExtensionHealth(options: {
  readonly loader: LoaderEntriesLike | undefined;
  readonly extensions: Pick<Extensions, 'has' | 'subscribe'>;
  readonly narrator: Pick<RunNarrator, 'internalFailure' | 'resolveInternal'>;
  readonly onError: (message: string) => void;
  readonly graceMs?: number;
}): () => void {
  const { loader, extensions, narrator, onError, graceMs = 30_000 } = options;
  let closed = false;
  let reported = false;

  const checkHealthy = () => {
    if (closed) return;
    if (missingBundledExtensions(extensions).length === 0) {
      reported = false;
      void narrator.resolveInternal({ textPrefix: BUNDLED_EXTENSIONS_FAILURE }, 'Worka 内置扩展已恢复就绪').catch(() => undefined);
    }
  };

  const unsubscribe = extensions.subscribe(checkHealthy);
  checkHealthy();

  const timer = bundledExtensionsConfigured(loader) ? setTimeout(() => {
    if (closed || !bundledExtensionsConfigured(loader)) return;
    const missing = missingBundledExtensions(extensions);
    if (missing.length === 0 || reported) return;
    reported = true;
    const error = new Error(`缺少内置扩展：${missing.join('、')}。请运行 bun run build 重新构建并重启 Worka，或检查启动日志。`);
    onError(`${BUNDLED_EXTENSIONS_FAILURE}：${error.message}`);
    void narrator.internalFailure({}, BUNDLED_EXTENSIONS_FAILURE, error).catch(() => undefined);
  }, graceMs) : undefined;
  timer?.unref?.();

  return () => {
    closed = true;
    if (timer !== undefined) clearTimeout(timer);
    unsubscribe();
  };
}
