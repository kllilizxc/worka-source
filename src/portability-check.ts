import { lstat, readdir, readFile } from 'node:fs/promises';
import { relative, resolve } from 'node:path';
import type { NoteExecutableContract } from '@dsh-workbench/runtime/internal';

const PERSONAL_PATH_LITERAL = /(?:^|["'`])((?:\/Users\/(?!Shared(?:\/|["'`]|$))[A-Za-z0-9._-]+\/[^\s"'`]+|\/home\/[A-Za-z0-9._-]+\/[^\s"'`]+|[A-Za-z]:\\Users\\(?!Public\\)[A-Za-z0-9._-]+\\[^\s"'`]+))/;
const HOST_FILESYSTEM_PATH = /^(?:~(?:\/|\\|$)|[A-Za-z]:[\\/]|\/(?:Users|home|opt|usr|bin|sbin|var|tmp|private|Library|Applications|System|Volumes|nix|snap|mnt|root|etc)(?:\/|$))/;
const JS_TS_FILE = /\.(?:[cm]?[jt]sx?)$/;
const PORTABILITY_CHECKED_FILE = /\.(?:[cm]?[jt]sx?|py|sh)$/;
const IGNORED_SOURCE_PATH = /(?:^|\/)(?:worka-prebuilt|node_modules|\.sdk|\.build|output)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|^preview\./;

function stripCodeComments(source: string, isLineHashComment: boolean): string {
  if (isLineHashComment) {
    return source.replace(/#[^\r\n]*/g, '');
  }
  // Preserve string literals while stripping // and /* */ comments so URLs in strings aren't mangled.
  return source.replace(
    /"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|`(?:\\.|[^`\\])*`|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g,
    match => (match.startsWith('//') || match.startsWith('/*') ? ' ' : match),
  );
}

function normalizeValidatedAssetPath(raw: string, sourceFile: string): string {
  const normalized = raw.replaceAll('\\', '/').trim();
  if (
    !normalized
    || normalized.startsWith('/')
    || /^[A-Za-z]:/.test(normalized)
    || normalized.startsWith('worka-prebuilt/')
    || normalized === 'worka-prebuilt'
    || normalized.split('/').some(seg => !seg || seg === '.' || seg === '..')
  ) {
    throw new Error(
      `源码文件 ${sourceFile} 调用 ctx.note.asset("${raw}") 路径不合法；必须为便笺源码目录内的相对文件路径。`,
    );
  }
  return normalized;
}

/**
 * Extract static `*.note.asset('relative/path')` references from JS/TS source,
 * rejecting dynamic expressions so build, activation, and export can guarantee asset closure.
 */
export function extractStaticNoteAssets(source: string, sourceFile = '<source>'): string[] {
  const uncommented = stripCodeComments(source, false);
  const assets = new Set<string>();
  const callPattern = /\.\s*note\s*\.\s*asset\s*\(\s*([^)]*)\)/g;
  for (const match of uncommented.matchAll(callPattern)) {
    const arg = (match[1] ?? '').trim();
    const singleOrDouble = /^(?:"((?:\\.|[^"\\\r\n])*)"|'((?:\\.|[^'\\\r\n])*)')$/.exec(arg);
    const plainTemplate = /^`([^`$\\\r\n]*)`$/.exec(arg);
    const rawValue = singleOrDouble ? (singleOrDouble[1] ?? singleOrDouble[2] ?? '') : plainTemplate?.[1];
    if (rawValue === undefined) {
      throw new Error(
        `源码文件 ${sourceFile} 调用 ctx.note.asset(${arg || '...'}) 必须使用静态字符串字面量，以便编译与导出自动校验包内文件闭环。`,
      );
    }
    const unescaped = rawValue.replace(/\\(['"\\])/g, '$1');
    assets.add(normalizeValidatedAssetPath(unescaped, sourceFile));
  }
  return [...assets].sort();
}

/** Scan authored note source files for hardcoded personal home-directory paths and non-literal `ctx.note.asset` calls. */
export function assertPortableNoteSources(files: ReadonlyArray<{ path: string; content: string }>): void {
  for (const file of files) {
    const normalizedPath = file.path.replaceAll('\\', '/');
    if (!PORTABILITY_CHECKED_FILE.test(normalizedPath) || IGNORED_SOURCE_PATH.test(normalizedPath)) continue;
    const isHashComment = normalizedPath.endsWith('.py') || normalizedPath.endsWith('.sh');
    const uncommented = stripCodeComments(file.content, isHashComment);
    for (const line of uncommented.split(/\r?\n/)) {
      const match = PERSONAL_PATH_LITERAL.exec(line);
      if (match?.[1]) {
        const snippet = match[1].slice(0, 120);
        throw new Error(
          `源码文件 ${normalizedPath} 包含硬编码的本机个人目录路径「${snippet}」；请改用 binding.path(...)、ctx.note.asset(...) 或运行时参数以保证跨机器可迁移。`,
        );
      }
    }
    if (JS_TS_FILE.test(normalizedPath) && normalizedPath !== 'model.ts' && !normalizedPath.endsWith('.d.ts')) {
      extractStaticNoteAssets(file.content, normalizedPath);
    }
  }
}

export function looksLikeHostFilesystemPath(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || /^worka:/i.test(trimmed)) return false;
  return HOST_FILESYSTEM_PATH.test(trimmed);
}

function findNestedHostPath(value: unknown, depth = 0): string | undefined {
  if (depth > 6 || value === null || value === undefined) return undefined;
  if (typeof value === 'string') {
    return looksLikeHostFilesystemPath(value) ? value.trim() : undefined;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = findNestedHostPath(item, depth + 1);
      if (hit) return hit;
    }
    return undefined;
  }
  if (typeof value === 'object') {
    for (const val of Object.values(value as Record<string, unknown>)) {
      const hit = findNestedHostPath(val, depth + 1);
      if (hit) return hit;
    }
  }
  return undefined;
}

/**
 * Enforce single-channel host path configuration during activation, config writes, and export:
 * 1. Top-level string or string-array host paths (such as `collectorArgv` or `repoRoot`) MUST be
 *    declared via `defineNote({ bindings: { <field>: binding.path(...) } })`, never hidden in
 *    `config` / `localFields`.
 * 2. Portable config fields (neither `bindings`, `localFields`, nor `config.scope === 'local'`)
 *    MUST NOT contain any host filesystem path at any nesting depth.
 */
export function assertPortableNoteConfig(contract: NoteExecutableContract | undefined, config: unknown): void {
  if (!contract?.model?.config || !config || typeof config !== 'object' || Array.isArray(config)) return;
  const declaredBindings = contract.model.bindings ?? {};
  const configDef = contract.model.config;
  const schemaProps = configDef.schema && typeof configDef.schema === 'object' && !Array.isArray(configDef.schema)
    && configDef.schema.properties && typeof configDef.schema.properties === 'object' && !Array.isArray(configDef.schema.properties)
    ? configDef.schema.properties as Record<string, unknown>
    : undefined;
  if (!schemaProps) return;
  const localFields = new Set(configDef.localFields ?? []);
  const configIsLocal = configDef.scope === 'local';

  for (const [field, rawVal] of Object.entries(config as Record<string, unknown>)) {
    if (field === 'connections' || rawVal === undefined || rawVal === null) continue;
    if (Object.hasOwn(declaredBindings, field)) continue;
    if (!Object.hasOwn(schemaProps, field)) continue;

    // Top-level scalar path or string-array of paths (e.g. argv) is unconditionally forbidden outside `binding.path(...)`.
    const scalarOrArgvPath = typeof rawVal === 'string' && looksLikeHostFilesystemPath(rawVal)
      ? rawVal.trim()
      : Array.isArray(rawVal)
        ? rawVal.find((item): item is string => typeof item === 'string' && looksLikeHostFilesystemPath(item))?.trim()
        : undefined;
    if (scalarOrArgvPath) {
      throw new Error(
        `配置字段 "${field}" 包含本机文件路径「${scalarOrArgvPath.slice(0, 120)}」；路径或命令路径数组禁止放在普通 config / localFields 中，请在 model.ts 中改用 binding.path(...) 声明外部依赖，或将脚本放入便笺目录改用 ctx.note.asset(...)。`,
      );
    }

    // Any portable field exported into `initialConfig` must be 100% free of host paths at every depth.
    if (!configIsLocal && !localFields.has(field)) {
      const nestedHit = findNestedHostPath(rawVal);
      if (nestedHit) {
        throw new Error(
          `便携配置字段 "${field}" 包含本机文件路径「${nestedHit.slice(0, 120)}」；请改用 binding.path(...) 声明本机路径依赖，避免导出桌面时泄漏本机路径。`,
        );
      }
    }
  }
}

/** Extract static `binding.service('name')` declarations from `model.ts` so `worka-source.json` stays synchronized automatically. */
export function extractStaticServiceBindings(modelSource: string): string[] {
  const uncommented = stripCodeComments(modelSource, false);
  const services = new Set<string>();
  for (const match of uncommented.matchAll(/\bbinding\s*\.\s*service\s*\(\s*(['"`])([a-z][a-z0-9-]*)\1/g)) {
    if (match[2]) services.add(match[2]);
  }
  return [...services].sort();
}

async function collectCheckedAuthorFiles(rootDir: string, currentDir = rootDir, out: Array<{ path: string; content: string }> = []): Promise<Array<{ path: string; content: string }>> {
  const entries = await readdir(currentDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const abs = resolve(currentDir, entry.name);
    const rel = relative(rootDir, abs).replaceAll('\\', '/');
    if (entry.isDirectory()) {
      if (['worka-prebuilt', 'node_modules', '.sdk', '.build', 'output', '.git'].includes(entry.name)) continue;
      await collectCheckedAuthorFiles(rootDir, abs, out);
      continue;
    }
    if (!entry.isFile() || !PORTABILITY_CHECKED_FILE.test(rel) || IGNORED_SOURCE_PATH.test(rel)) continue;
    const content = await readFile(abs, 'utf8').catch(() => undefined);
    if (content !== undefined) out.push({ path: rel, content });
  }
  return out;
}

/**
 * Full pre-activation directory gate: scans all authored code/scripts in `directory`
 * for hardcoded personal paths, validates literal `ctx.note.asset(...)` calls, and
 * verifies every referenced asset file exists inside `directory`.
 */
export async function assertNoteDirectoryPortability(directory: string): Promise<void> {
  const rootDir = resolve(directory);
  const files = await collectCheckedAuthorFiles(rootDir);
  assertPortableNoteSources(files);
  for (const file of files) {
    if (!JS_TS_FILE.test(file.path) || file.path === 'model.ts' || file.path.endsWith('.d.ts')) continue;
    for (const relAsset of extractStaticNoteAssets(file.content, file.path)) {
      const target = resolve(rootDir, relAsset);
      const st = await lstat(target).catch(() => undefined);
      if (!st || !st.isFile() || st.isSymbolicLink()) {
        throw new Error(
          `源码文件 ${file.path} 引用的包内资源 "${relAsset}" 在便笺目录中不存在（或为符号链接）；请将该文件放入便笺目录，或改用 binding.path(...) 声明本机外部路径。`,
        );
      }
    }
  }
}
