import { IFRAME_BRIDGE_VERSION, IFRAME_PRESENTATION_VERSION } from '@dsh-workbench/runtime/internal';
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { realpathSync } from "node:fs";
import { builtinModules, createRequire } from "node:module";
import type { NoteId } from "./types";
import type { RuntimeTarget } from "./prebuilt-dependencies";
import { createSandboxEntrySource } from "./sandbox-source";
import { NOTE_RUNTIME_MODULES } from '../note-runtime-contract';

export interface NoteBuildRequest {
  noteId: NoteId;
  version: string;
  /** Author controlled directory containing view.tsx/actions.ts. */
  directory: string;
  /** Host managed build cache directory for this version. */
  outputDirectory: string;
}

export interface NoteBuildResult {
  noteId: NoteId;
  version: string;
  directory: string;
  outputDirectory: string;
  /** HTML entry that bootstraps the isolated iframe view. */
  viewEntry?: string;
  viewScript?: string;
  viewStylesheet?: string;
  /** Optional dedicated browser worker entry (reserved source name worker.ts). */
  workerEntry?: string;
  actionsEntry?: string;
  installedDependencies: boolean;
  /** Informational diagnostics; they do not prevent activation. */
  typeErrors?: string[];
  commands: Array<{ command: string; args: string[]; exitCode: number }>;
}

export interface NoteBuildFileSystem {
  exists(path: string): boolean | Promise<boolean>;
  readFile(path: string): string | Promise<string>;
  mkdir?(path: string): void | Promise<void>;
  writeFile?(path: string, contents: string): void | Promise<void>;
}

export interface NoteBuildCommand {
  command: string;
  args: string[];
  cwd: string;
  env?: Record<string, string | undefined>;
  confine?: boolean;
}

export interface NoteBuildCommandResult {
  exitCode: number;
  stdout?: string;
  stderr?: string;
}

export interface NoteBuildCommandRunner {
  run(command: NoteBuildCommand): Promise<NoteBuildCommandResult>;
}

export interface BunNoteBuilderOptions {
  fileSystem: NoteBuildFileSystem;
  commandRunner: NoteBuildCommandRunner;
  /** Explicit configured Bun executable; no global runtime is assumed. */
  bunExecutable: string;
  /** Managed Bun helper that invokes @tailwindcss/node and @tailwindcss/oxide. */
  tailwindHelper?: string;
  /** Optional documentation compiler; errors never block executable code. */
  contractHelper?: string;
  /** Keep optional declarations outside executable output until activation finishes. */
  contractOutputDirectory?: string;
  /** Executable bundles are complete; diagnostics still drain before build returns. */
  onBundlesReady?: (result: NoteBuildResult) => Promise<void>;
  /** Arguments placed before the helper path when the host needs a Bun prefix. */
  tailwindPrefixArgs?: string[];
  /** If omitted, Bun's default cache is used by the injected command runner. */
  cacheDirectory?: string;
  installDependencies?: boolean;
  prepareDependencies?: () => Promise<void>;
  extraViewArgs?: string[];
  extraActionArgs?: string[];
  /** Actual action worker Node target; normally this builder runs in that same Node host. */
  runtimeTarget?: RuntimeTarget;
  /** Runs after dependency installation, concurrently with bundling. */
  checkTypes?: (request: NoteBuildRequest) => Promise<string[]>;
}

export class NoteBuildError extends Error {
  readonly stage: "install" | "view" | "actions" | "filesystem";
  readonly command?: NoteBuildCommand;
  readonly exitCode?: number;

  constructor(
    message: string,
    stage: NoteBuildError["stage"],
    details?: { command?: NoteBuildCommand; exitCode?: number },
  ) {
    super(message);
    this.name = "NoteBuildError";
    this.stage = stage;
    this.command = details?.command;
    this.exitCode = details?.exitCode;
  }
}

function joinPath(directory: string, file: string): string {
  return `${directory.replace(/[\\/]$/, "")}/${file}`;
}

function outputPath(directory: string, file: string): string {
  return `${directory.replace(/[\\/]$/, "")}/${file}`;
}

export function createViewBootstrapSource(viewSource: string): string {
  // The source is intentionally tiny and generated into the managed build
  // directory. It waits for the parent init message so state is never placed
  // in a URL or exposed to an arbitrary frame.
  return `import "./zod-config.mjs";


const parentWindow = globalThis.parent;
const url = new URL(globalThis.location.href);
const token = url.searchParams.get("token") ?? "";
const expectedOrigin = url.searchParams.get("origin") || globalThis.location.origin;
if (!token) throw new Error("Missing note bridge token");

let mounted = false;
let active = true;
let runtime;
let locale;
let dispose;
function leave(event) {
  if (event.persisted) return;
  active = false;
  globalThis.removeEventListener("message", initialize);
  globalThis.removeEventListener("pagehide", leave);
  dispose?.();
  dispose = undefined;
  runtime = undefined;
  delete globalThis.__DSH_WORKBENCH_CONTEXT__;
}
globalThis.addEventListener("pagehide", leave);
function initialize(event) {
  if (!active || event.source !== parentWindow || event.origin !== expectedOrigin) return;
  const message = event.data;
  if (!message || message.bridge !== "dsh-workbench-parent" || message.version !== ${IFRAME_BRIDGE_VERSION} || message.kind !== "init" || message.token !== token) return;
  if (typeof message.locale === "string") {
    locale = message.locale;
    runtime?.setLocale(locale);
  }
  if (mounted) {
    const context = globalThis.__DSH_WORKBENCH_CONTEXT__;
    if ((message.mode === "compact" || message.mode === "expanded") && context.mode !== message.mode) {
      context.mode = message.mode;
      globalThis.dispatchEvent(new Event("dsh-widget-mode"));
    }
    if (typeof message.focus === "string" || message.focus === null) {
      const focus = message.focus ?? undefined;
      if (context.focus !== focus || typeof message.focus === "string") {
        context.focus = focus;
        context.focusRequestId = (context.focusRequestId ?? 0) + 1;
        globalThis.dispatchEvent(new Event("dsh-note-focus"));
      }
    }
    if (message.route && JSON.stringify(context.route) !== JSON.stringify(message.route)) {
      context.route = message.route;
      globalThis.dispatchEvent(new Event("dsh-note-route"));
    }
    if (message.metadata) {
      Object.assign(context.note, message.metadata, { name: message.metadata.name, icon: message.metadata.icon });
      globalThis.dispatchEvent(new Event("dsh-note-metadata"));
    }
    return;
  }
  const note = { id: message.noteId, stateRef: message.stateRef, ...message.metadata };
  globalThis.__DSH_WORKBENCH_CONTEXT__ = {
    token,
    parentOrigin: expectedOrigin,
    note,
    mode: message.mode === "compact" ? "compact" : "expanded",
    focus: typeof message.focus === "string" ? message.focus : message.focus === null ? undefined : url.searchParams.get("focus") ?? undefined,
    focusRequestId: 0,
    route: message.route,
  };
  // Install identity before the asynchronous import: repeated initialization
  // updates the latest mode/focus without creating a second root.
  mounted = true;
  // An async boundary keeps SDK schema initialization out of the entry's
  // static chunks, including on Bun 1.3.11. Preserve init updates while loading.
  void import("./view-runtime.mjs").then(module => {
    if (!active) return;
    runtime = module;
    runtime.setLocale(locale ?? runtime.DEFAULT_LOCALE);
    return import(${JSON.stringify(viewSource)});
  }).then(module => {
    if (!active || !module) return;
    const { default: View } = module;
    const context = globalThis.__DSH_WORKBENCH_CONTEXT__;
    dispose = runtime.mountWidget(View, {
      note: context.note,
      mode: context.mode,
      focus: context.focus,
    });
  }).catch(error => {
    if (!active) return;
    parentWindow.postMessage({ bridge: "dsh-workbench-iframe", version: ${IFRAME_BRIDGE_VERSION}, kind: "notification", token,
      method: "ui.frontendFatal", params: { generation: url.searchParams.get("frontendGeneration") ?? "", phase: "module",
        message: String(error instanceof Error ? error.message : error).slice(0, 2048) } }, expectedOrigin);
    const root = document.getElementById("root");
    if (root) { root.textContent = "The note view could not be loaded. Reopen it from the host."; root.setAttribute("role", "alert"); }
  });
}
globalThis.addEventListener("message", initialize);
`;
}

/**
 * Bun's parser is deliberately run in the configured Bun process instead of
 * the host. The plugin's normal host is Node, so referencing Bun.Transpiler
 * from this module would make the host bundle Bun-specific. scanImports also
 * gives us the useful property we need here: type-only imports are absent,
 * while value, dynamic and require imports remain in the result.
 *
 * The helper walks the local module graph, so an author cannot hide a value
 * import of actions.ts behind a view helper. It is a build guard, not the
 * process boundary: actions still execute in the managed child worker.
 */
/** The dialog diagnostic is optional; a missing parser must not fail every build. */
let dialogParser: string | undefined;
function dialogParserPath(): string {
  if (dialogParser === undefined) {
    try { dialogParser = createRequire(import.meta.url).resolve("acorn"); } catch { dialogParser = ""; }
  }
  return dialogParser;
}

const bunImportScanScript = [
  'import { realpathSync } from "node:fs";',
  'import { dirname, extname, isAbsolute, relative, resolve } from "node:path";',
  'function canonical(file) { try { return realpathSync(file); } catch { return resolve(file); } }',
  'const entries = JSON.parse(Bun.argv[2]);',
  'const root = canonical(process.cwd());',
  'const sourceExtensions = [".tsx", ".ts", ".jsx", ".js", ".mts", ".cts", ".mjs", ".cjs"];',
  'const actionPaths = new Set(["actions", "model"].flatMap(name => sourceExtensions.map((extension) => canonical(resolve(root, name + extension)))));',
  'const seen = new Set();',
  'const errors = [];',
  'const findings = [];',
  'const styles = [];',
  'function loaderFor(file) {',
  '  const extension = extname(file).toLowerCase();',
  '  if (extension === ".tsx") return "tsx";',
  '  if (extension === ".jsx") return "jsx";',
  '  if (extension === ".ts" || extension === ".mts" || extension === ".cts") return "ts";',
  '  return "js";',
  '}',
  'function isLocalSource(file) {',
  '  const path = canonical(file);',
  '  const suffix = relative(root, path);',
  '  const extension = extname(path).toLowerCase();',
  '  return sourceExtensions.includes(extension) && (suffix === "" || (!suffix.startsWith("..") && !isAbsolute(suffix) && !suffix.split(/[\\\\/]/).includes("node_modules")));',
  '}',
  'function resolveImport(specifier, from) {',
  '  if (specifier.startsWith("node:") || specifier.startsWith("bun:")) return undefined;',
  '  try { return Bun.resolveSync(specifier, dirname(from)); } catch { return undefined; }',
  '}',
  'function importOffset(source, specifier) {',
  '  for (let i = 0; i < source.length; i++) {',
  '    if (source[i] === "/" && source[i + 1] === "/") { const end = source.indexOf("\\n", i + 2); i = end < 0 ? source.length : end; continue; }',
  '    if (source[i] === "/" && source[i + 1] === "*") { const end = source.indexOf("*/", i + 2); i = end < 0 ? source.length : end + 1; continue; }',
  '    const quote = source[i];',
  '    if (quote !== "\\\"" && quote !== "\'" && quote !== "`") continue;',
  '    let end = i + 1;',
  '    while (end < source.length && source[end] !== quote) { if (source[end] === "\\\\") end++; end++; }',
  '    if (source.slice(i + 1, end) === specifier && /(?:\\bfrom\\s*|\\bimport\\s*|\\b(?:import|require)\\s*\\(\\s*)$/.test(source.slice(0, i))) return i + 1;',
  '    i = end;',
  '  }',
  '  return -1;',
  '}',
  // Bun resolves lexical bindings while erasing JSX/TS. Mark only ambient
  // globals in a disposable transform, then look for calls to their dialog APIs.
  // The actual bundle is built from the original source.
  'const dialogRemedy = {',
  '  alert: "Render a visible in-note status message.",',
  '  confirm: "Render a visible in-note confirmation with accept and cancel controls. Run the action only after the user accepts.",',
  '  prompt: "Render a visible in-note input with submit and cancel controls.",',
  '};',
  'const dialogNames = Object.keys(dialogRemedy);',
  'const browserGlobal = "__worka_global_" + crypto.randomUUID().replaceAll("-", "");',
  'const dialogDefines = Object.fromEntries([...["window", "self", "globalThis"].map(name => [name, browserGlobal]), ...dialogNames.map(name => [name, browserGlobal + "." + name])]);',
  'function calledDialog(node) {',
  '  if (!node || typeof node !== "object") return;',
  '  if (node.type === "CallExpression" && node.callee.type === "MemberExpression" && node.callee.object.name === browserGlobal) {',
  '    const { computed, property } = node.callee;',
  '    const name = computed ? property.value : property.name;',
  '    if (dialogNames.includes(name)) return name;',
  '  }',
  '  for (const child of Object.values(node)) { const name = calledDialog(child); if (name) return name; }',
  '}',
  'function checkViewDialogs(source, file) {',
  '  if (!dialogNames.some(name => source.includes(name))) return;',
  '  const js = new Bun.Transpiler({ loader: loaderFor(file), define: dialogDefines }).transformSync(source);',
  '  if (!js.includes(browserGlobal) || !Bun.argv[3]) return;',
  // Resolve from the framework, not the author-controlled directory.
  '  const { parse } = require(Bun.argv[3]);',
  '  let ast;',
  // This diagnostic must not reject a valid Bun module just because the
  // auxiliary JS parser does not support a newer syntax yet.
  '  try { ast = parse(js, { ecmaVersion: "latest", sourceType: "module", allowReturnOutsideFunction: true }); }',
  '  catch (error) { if (error instanceof SyntaxError) return; throw error; }',
  '  const name = calledDialog(ast);',
  '  if (name) errors.push({ file: relative(root, file), message: `The note iframe blocks the native ${name}() dialog. ${dialogRemedy[name]}` });',
  '}',
  'async function visit(file, isView) {',
  '  const absolute = canonical(file);',
  '  const key = absolute + (isView ? ":view" : ":backend");',
  '  if (seen.has(key)) return;',
  '  seen.add(key);',
  '  const source = await Bun.file(absolute).text();',
  '  let imports;',
  '  try { imports = new Bun.Transpiler({ loader: loaderFor(absolute) }).scanImports(source); } catch (error) {',
  '    try { new Bun.Transpiler({ loader: loaderFor(absolute) }).transformSync(source); } catch (cause) { error = cause.errors?.[0] ?? cause; }',
  '    const pos = error.position;',
  '    errors.push({ file: relative(root, absolute), line: pos?.line, column: pos?.column, message: error.message || String(error) });',
  '    return;',
  '  }',
  '  if (isView) checkViewDialogs(source, absolute);',
  '  for (const dependency of imports) {',
  '    const target = resolveImport(dependency.path, absolute);',
  '    if (!target) {',
  '      if (dependency.path.startsWith("./") || dependency.path.startsWith("../")) {',
  '        const index = importOffset(source, dependency.path);',
  '        const before = source.slice(0, Math.max(index, 0));',
  '        errors.push({ file: relative(root, absolute), line: index < 0 ? undefined : before.split("\\n").length, column: index < 0 ? undefined : before.length - before.lastIndexOf("\\n"), message: `Could not resolve ${JSON.stringify(dependency.path)}` });',
  '      }',
  '      continue;',
  '    }',
  '    const resolved = canonical(target);',
  '    if (extname(resolved).toLowerCase() === ".css") {',
  '      if (isView) styles.push({ path: dependency.path, resolved });',
  '      continue;',
  '    }',
  '    if (isView && actionPaths.has(resolved)) {',
  '      findings.push({ file: absolute, path: dependency.path, kind: dependency.kind });',
  '      continue;',
  '    }',
  '    if (isLocalSource(resolved)) await visit(resolved, isView);',
  '  }',
  '}',
  'for (const entry of entries) await visit(entry.path, entry.view);',
  'await Bun.write(Bun.file(Bun.argv[4]), JSON.stringify({ findings, styles, errors }));',
].join("\n");

interface BunImportScanFinding {
  file?: string;
  path?: string;
  kind?: string;
}

interface BunImportScanStyle {
  path?: string;
  resolved?: string;
}

async function assertNoRuntimeActionImport(
  fileSystem: NoteBuildFileSystem,
  runner: NoteBuildCommandRunner,
  bunExecutable: string,
  entries: Array<{ path: string; view: boolean }>,
  cwd: string,
  commands: Array<{ command: string; args: string[]; exitCode: number }>,
): Promise<BunImportScanStyle[]> {
  if (!fileSystem.writeFile) throw new NoteBuildError("Import scan requires a managed filesystem writer", "filesystem");
  const scanScript = outputPath(cwd, ".build/import-scan.mjs");
  const scanResult = outputPath(cwd, ".build/import-scan.json");
  await fileSystem.writeFile(scanScript, bunImportScanScript);
  const command: NoteBuildCommand = {
    command: bunExecutable,
    // Scan authored imports without letting Bun auto-install missing packages.
    // Dependencies are prepared only after this safety scan has completed.
    args: ["--no-install", scanScript, JSON.stringify(entries), dialogParserPath(), scanResult],
    // This host-owned static parser never executes authored modules.
    confine: process.platform === 'win32' ? false : undefined,
    cwd,
  };
  const result = await runner.run(command);
  commands.push({ command: command.command, args: [...command.args], exitCode: result.exitCode });
  if (result.exitCode !== 0) {
    const detail = result.stderr?.trim() || result.stdout?.trim() || `exit code ${result.exitCode}`;
    throw new NoteBuildError(`Note view import scan failed: ${detail}`, "view", { command, exitCode: result.exitCode });
  }

  let payload: { findings?: BunImportScanFinding[]; styles?: BunImportScanStyle[]; errors?: Array<{ file: string; line?: number; column?: number; message: string }> };
  try {
    payload = JSON.parse((await fileSystem.readFile(scanResult)).trim()) as typeof payload;
  } catch (error) {
    throw new NoteBuildError(
      `Note view import scan returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
      "view",
      { command, exitCode: result.exitCode },
    );
  }
  if (payload.errors?.length) {
    const error = payload.errors[0];
    const file = error.file;
    const location = `${file}${error.line ? `:${error.line}` : ""}${error.column ? `:${error.column}` : ""}`;
    throw new NoteBuildError(Buffer.from(`Note source error: ${location}: ${error.message}`).subarray(0, 4000).toString("utf8"), "view", { command, exitCode: 1 });
  }
  const finding = Array.isArray(payload.findings) ? payload.findings[0] : undefined;
  if (finding) {
    const source = finding.file ? ` from ${finding.file}` : "";
    const specifier = finding.path ? ` (${finding.path})` : "";
    throw new NoteBuildError(
      `view.tsx cannot import runtime values from actions.ts${source}${specifier}; use the type-only binding useNote<typeof import("./actions")>().actions from @dsh-workbench/react (see AUTHORING.md)`,
      "view",
      { command, exitCode: result.exitCode },
    );
  }
  return Array.isArray(payload.styles)
    ? payload.styles.filter((style): style is BunImportScanStyle => typeof style === "object" && style !== null && typeof style.path === "string")
    : [];
}

function createViewHtml(stylesheets: readonly string[]): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="worka-iframe-protocol" content="${IFRAME_BRIDGE_VERSION}" />
    <meta name="worka-iframe-presentation" content="${IFRAME_PRESENTATION_VERSION}" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    ${stylesheets.map(stylesheet => `<link rel="stylesheet" href="./${stylesheet}" />`).join("\n    ")}
    <style>html,body,#root{margin:0;min-height:100%;width:100%;}body{font-family:system-ui,sans-serif;background:transparent;}#root{box-sizing:border-box;}</style>
  </head>
  <body><div id="root"></div><script type="module" src="./entry-bundle.js"></script></body>
</html>
`;
}

function cssImportSpecifier(directory: string, style: BunImportScanStyle): string | undefined {
  if (style.resolved) {
    const suffix = relative(directory, style.resolved).replace(/[\\\\]/g, "/");
    if (suffix && suffix !== ".." && !suffix.startsWith("../") && !isAbsolute(suffix)) return `./${suffix}`;
  }
  return style.path;
}

function createTailwindInput(directory: string, styles: BunImportScanStyle[]): string {
  const imports = new Set(["tailwindcss", "@realiz3r/worka-ui/styles.css", "@realiz3r/worka-react/styles.css"]);
  for (const style of styles) {
    // Check the authored package name before a local dependency becomes a
    // relative path. The managed stylesheet already includes these once.
    if (style.path && imports.has(style.path)) continue;
    const specifier = cssImportSpecifier(directory, style);
    if (specifier) imports.add(specifier);
  }
  return [...imports].map((specifier) => `@import ${JSON.stringify(specifier)};`).join("\n") + "\n";
}

function assertCompiledStylesheet(source: string): void {
  if (/@(?:apply|theme)\b/.test(source)) {
    throw new NoteBuildError("Compiled view stylesheet still contains unprocessed Tailwind directives", "view");
  }
}

const cssUrlPattern = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)/gi;
const cssImportPattern = /@import\s+(?:url\(\s*)?(?:"([^"]+)"|'([^']+)'|([^\s);]+))/gi;

function cssUrlParts(value: string): { path: string; suffix: string } | undefined {
  const raw = value.trim();
  if (!raw || raw.startsWith("#") || raw.startsWith("//") || /^(?:data|https?|mailto|blob):/i.test(raw)) return undefined;
  const match = raw.match(/^([^?#]*)([?#].*)?$/);
  if (!match?.[1]) return undefined;
  return { path: match[1], suffix: match[2] ?? "" };
}

function cssUrlKey(value: string): string {
  return value.replace(/^\.\//, "");
}

function addCssAssetCandidate(candidates: Map<string, Set<string>>, value: string, target: string): void {
  const key = cssUrlKey(value);
  const paths = candidates.get(key) ?? new Set<string>();
  paths.add(target);
  candidates.set(key, paths);
  if (key !== value) {
    const aliases = candidates.get(value) ?? new Set<string>();
    aliases.add(target);
    candidates.set(value, aliases);
  }
}

async function collectCssAssetCandidates(
  fs: NoteBuildFileSystem,
  styles: BunImportScanStyle[],
): Promise<Map<string, Set<string>>> {
  const candidates = new Map<string, Set<string>>();
  const seen = new Set<string>();

  const visit = async (file: string): Promise<void> => {
    if (seen.has(file)) return;
    seen.add(file);
    let source: string;
    try {
      source = await fs.readFile(file);
    } catch {
      return;
    }
    for (const match of source.matchAll(cssUrlPattern)) {
      const value = match[1] ?? match[2] ?? match[3] ?? "";
      const parts = cssUrlParts(value);
      if (!parts || isAbsolute(parts.path)) continue;
      const target = resolve(dirname(file), parts.path);
      if (await fs.exists(target)) addCssAssetCandidate(candidates, parts.path, target);
    }
    for (const match of source.matchAll(cssImportPattern)) {
      const value = match[1] ?? match[2] ?? match[3] ?? "";
      const parts = cssUrlParts(value);
      if (!parts || isAbsolute(parts.path)) continue;
      const target = resolve(dirname(file), parts.path);
      if (await fs.exists(target)) await visit(target);
    }
  };

  for (const style of styles) if (style.resolved) await visit(style.resolved);
  return candidates;
}

function rewriteCssAssetUrls(source: string, candidates: Map<string, Set<string>>): string {
  return source.replace(cssUrlPattern, (whole, doubleQuoted, singleQuoted, unquoted) => {
    const value = String(doubleQuoted ?? singleQuoted ?? unquoted ?? "").trim();
    const parts = cssUrlParts(value);
    if (!parts) return whole;
    const paths = candidates.get(cssUrlKey(parts.path));
    if (!paths || paths.size !== 1) return whole;
    return `url(${JSON.stringify(`${[...paths][0]}${parts.suffix}`)})`;
  });
}

function hasDependencies(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"].some((key) => {
    const dependencies = record[key];
    return typeof dependencies === "object" && dependencies !== null && Object.keys(dependencies).length > 0;
  });
}

async function readJson(fs: NoteBuildFileSystem, path: string): Promise<unknown | undefined> {
  if (!(await fs.exists(path))) return undefined;
  let source: string;
  try {
    source = await fs.readFile(path);
  } catch (error) {
    throw new NoteBuildError(`Unable to read ${path}: ${error instanceof Error ? error.message : String(error)}`, "filesystem");
  }
  try {
    return JSON.parse(source);
  } catch (error) {
    throw new NoteBuildError(`Invalid package.json in note: ${error instanceof Error ? error.message : String(error)}`, "filesystem");
  }
}

async function runChecked(
  runner: NoteBuildCommandRunner,
  command: NoteBuildCommand,
  stage: NoteBuildError["stage"],
  commands: Array<{ command: string; args: string[]; exitCode: number }>,
): Promise<void> {
  const result = await runner.run({ ...command, ...(stage !== 'install' && process.platform === 'win32' ? { confine: false } : {}) });
  commands.push({ command: command.command, args: [...command.args], exitCode: result.exitCode });
  if (result.exitCode !== 0) {
    const output = result.stderr?.trim() || result.stdout?.trim() || `exit code ${result.exitCode}`;
    // Bun often emits thousands of CSS warnings before the useful error.
    // Keep error lines and their locations; fall back to the original output for
    // other tools, which may not use Bun's diagnostic format.
    const lines = output.split(/\r?\n/);
    const errors = lines.flatMap((line, index) => /(?:^|\s)error:/.test(line)
      ? [line, ...(lines[index + 1] && /^\s*at\s/.test(lines[index + 1]) ? [lines[index + 1]] : [])] : []);
    let canonicalCwd = command.cwd;
    try { canonicalCwd = realpathSync(command.cwd); } catch { /* Injected filesystems may not exist on the host. */ }
    const clean = (errors.length ? errors.join("\n") : output)
      .split(canonicalCwd + "/").join("").split(command.cwd + "/").join("");
    const detail = Buffer.from(clean).subarray(0, 4000).toString("utf8");
    throw new NoteBuildError(`Note ${stage} failed: ${detail}`, stage, { command, exitCode: result.exitCode });
  }
}

/**
 * Builds a note from its source directory into a host managed cache.  The
 * note's own package manifest controls whether install runs; the workbench
 * root is never used as the install cwd.
 */
export class BunNoteBuilder {
  private readonly options: BunNoteBuilderOptions;

  constructor(options: BunNoteBuilderOptions) {
    this.options = options;
  }

  async build(request: NoteBuildRequest): Promise<NoteBuildResult> {
    if (!request.directory || !request.outputDirectory) throw new NoteBuildError("Note build directories are required", "filesystem");
    await this.options.fileSystem.mkdir?.(request.outputDirectory);
    const inputsDirectory = joinPath(request.directory, ".build");
    await this.options.fileSystem.mkdir?.(inputsDirectory);
    const commands: NoteBuildResult["commands"] = [];
    const packageManifest = await readJson(this.options.fileSystem, joinPath(request.directory, "package.json"));
    const hasPackageDependencies = hasDependencies(packageManifest);
    const installedDependencies = this.options.installDependencies !== false && hasPackageDependencies;
    const viewSource = joinPath(request.directory, "view.tsx");
    const workerSource = joinPath(request.directory, "worker.ts");
    const actionsSource = joinPath(request.directory, "actions.ts");
    const hasView = await this.options.fileSystem.exists(viewSource);
    const hasWorker = await this.options.fileSystem.exists(workerSource);
    const hasActions = await this.options.fileSystem.exists(actionsSource);
    const entries = [
      ...(hasView ? [{ path: viewSource, view: true }] : []),
      ...(hasWorker ? [{ path: workerSource, view: false }] : []),
      ...(hasActions ? [{ path: actionsSource, view: false }] : []),
    ];
    let viewStyles = entries.length ? await assertNoRuntimeActionImport(this.options.fileSystem, this.options.commandRunner, this.options.bunExecutable, entries, request.directory, commands) : [];

    await this.options.prepareDependencies?.();
    if (installedDependencies) {
      const installArgs = ["install", "--no-progress"];
      const lockExists =
        (await this.options.fileSystem.exists(joinPath(request.directory, "bun.lock"))) ||
        (await this.options.fileSystem.exists(joinPath(request.directory, "bun.lockb")));
      if (lockExists) installArgs.push("--frozen-lockfile");
      if (this.options.cacheDirectory) installArgs.push("--cache-dir", this.options.cacheDirectory);
      await runChecked(
        this.options.commandRunner,
        { command: this.options.bunExecutable, args: installArgs, cwd: request.directory },
        "install",
        commands,
      );
    }

    // Package styles cannot be resolved until installation completes.
    if ((installedDependencies || this.options.prepareDependencies) && hasView) {
      viewStyles = await assertNoRuntimeActionImport(this.options.fileSystem, this.options.commandRunner, this.options.bunExecutable, [{ path: viewSource, view: true }], request.directory, commands);
    }
    const typeCheck = this.options.checkTypes
      ? Promise.resolve().then(() => this.options.checkTypes!(request)).catch(error => [`Type check unavailable: ${String(error).slice(0, 500)}`])
      : undefined;
    let viewEntry: string | undefined;
    let viewScript: string | undefined;
    let viewStylesheet: string | undefined;
    let workerEntry: string | undefined;
    let actionsEntry: string | undefined;
    const viewBuild = async () => {
      if (!hasView) return;
      if (!this.options.fileSystem.writeFile) {
        throw new NoteBuildError("View build requires a managed filesystem writer for the iframe bootstrap", "view");
      }
      const bootstrapSource = outputPath(request.outputDirectory, "entry.tsx");
      // The entry configures Zod before dynamically loading any SDK module.
      // A first static import alone is insufficient with Bun 1.3.11 splitting.
      await this.options.fileSystem.writeFile(outputPath(request.outputDirectory, "zod-config.mjs"), 'import { config } from "zod";\nconfig({ jitless: true });\n');
      await this.options.fileSystem.writeFile(outputPath(request.outputDirectory, "view-runtime.mjs"), 'export { mountWidget } from "@dsh-workbench/react/internal";\nexport { setLocale, DEFAULT_LOCALE } from "@dsh-workbench/runtime/view";\n');
      await this.options.fileSystem.writeFile(bootstrapSource, createViewBootstrapSource(viewSource));
      const entryScript = outputPath(request.outputDirectory, "entry-bundle.js");
      await runChecked(
        this.options.commandRunner,
        {
          command: this.options.bunExecutable,
          args: ["build", bootstrapSource, "--bundle", "--splitting", "--format", "esm", "--target", "browser", "--production", "--define", 'process.env.NODE_ENV="production"', "--outdir", request.outputDirectory, "--entry-naming", "[name]-bundle.[ext]", "--asset-naming", "[name]-[hash].[ext]", `--metafile=${outputPath(inputsDirectory, ".publication-view.json")}`, ...Object.keys(NOTE_RUNTIME_MODULES).map(name => `--external=${name}`), ...(this.options.extraViewArgs ?? [])],
          cwd: request.directory,
        },
        "view",
        commands,
      );
      if (!(await this.options.fileSystem.exists(entryScript))) {
        throw new NoteBuildError(`View bootstrap did not create ${entryScript}`, "view");
      }
      viewScript = entryScript;
    };
    const styleBuild = async () => {
      if (!hasView) return;
      if (!this.options.fileSystem.writeFile) throw new NoteBuildError("View styles require a managed filesystem writer", "view");
      if (!this.options.tailwindHelper) {
        throw new NoteBuildError("View styles require a configured Tailwind compiler helper", "view");
      }
      const tailwindInput = outputPath(request.directory, ".dsh-tailwind-input.css");
      await this.options.fileSystem.writeFile(tailwindInput, createTailwindInput(request.directory, viewStyles));
      // Tailwind preserves url() references relative to the input CSS.  Keep
      // its intermediate file beside the author's CSS, then let Bun bundle
      // that file into the managed output so fonts/images are resolved from
      // their original locations and rewritten (or inlined) for the iframe.
      const tailwindStylesheet = outputPath(request.directory, ".dsh-tailwind.css");
      await runChecked(
        this.options.commandRunner,
        {
          command: this.options.bunExecutable,
          args: [
            ...(this.options.tailwindPrefixArgs ?? []),
            this.options.tailwindHelper,
            "-i",
            tailwindInput,
            "-o",
            tailwindStylesheet,
            "--cwd",
            request.directory,
            "--metafile", outputPath(inputsDirectory, ".publication-tailwind.json"),
          ],
          cwd: request.directory,
        },
        "view",
        commands,
        );
      if (!(await this.options.fileSystem.exists(tailwindStylesheet))) {
        throw new NoteBuildError(`Tailwind did not create ${tailwindStylesheet}`, "view");
      }
      try {
        const candidates = await collectCssAssetCandidates(this.options.fileSystem, viewStyles);
        const source = await this.options.fileSystem.readFile(tailwindStylesheet);
        const rewritten = rewriteCssAssetUrls(source, candidates);
        if (rewritten !== source) await this.options.fileSystem.writeFile(tailwindStylesheet, rewritten);
      } catch (error) {
        throw new NoteBuildError(`Unable to prepare view stylesheet assets: ${error instanceof Error ? error.message : String(error)}`, "filesystem");
      }
      const compiledStylesheet = outputPath(request.outputDirectory, "entry-bundle.tailwind.css");
      await runChecked(
        this.options.commandRunner,
        {
          command: this.options.bunExecutable,
          args: [
            "build",
            tailwindStylesheet,
            "--bundle",
            "--minify",
            "--target",
            "browser",
            "--outfile",
            compiledStylesheet,
            "--asset-naming",
            "[name]-[hash].[ext]",
            `--metafile=${outputPath(inputsDirectory, ".publication-styles.json")}`,
          ],
          cwd: request.directory,
        },
        "view",
        commands,
        );
      if (!(await this.options.fileSystem.exists(compiledStylesheet))) {
        throw new NoteBuildError(`Bun did not create ${compiledStylesheet}`, "view");
      }
      try {
        assertCompiledStylesheet(await this.options.fileSystem.readFile(compiledStylesheet));
      } catch (error) {
        if (error instanceof NoteBuildError) throw error;
        throw new NoteBuildError(`Unable to read compiled view stylesheet: ${error instanceof Error ? error.message : String(error)}`, "filesystem");
      }
      viewStylesheet = compiledStylesheet;
    };
    // A note may provide a dedicated browser worker entry.  Keeping this as a
    // separate bundle is important for libraries such as MapLibre: their
    // worker imports shared code and cannot be loaded from the view bundle's
    // page context.  The reserved name keeps the authoring contract small
    // while still allowing third-party workers to be packaged immutably.
    const workerBuild = async () => {
      if (!hasWorker) return;
      workerEntry = outputPath(request.outputDirectory, "worker-bundle.js");
      await runChecked(
        this.options.commandRunner,
        {
          command: this.options.bunExecutable,
          args: ["build", workerSource, "--bundle", "--format", "esm", "--target", "browser", "--outfile", workerEntry, `--metafile=${outputPath(inputsDirectory, ".publication-worker.json")}`],
          cwd: request.directory,
        },
        "view",
        commands,
      );
      if (!(await this.options.fileSystem.exists(workerEntry))) {
        throw new NoteBuildError(`Worker build did not create ${workerEntry}`, "view");
      }
    };
    const actionBuild = async () => {
      if (!hasActions) return;
      actionsEntry = outputPath(request.outputDirectory, "actions.mjs");
      if (!this.options.fileSystem.writeFile) throw new NoteBuildError('Action build requires a managed filesystem writer', 'actions');
      const entry = outputPath(inputsDirectory, 'sandbox-entry.mjs');
      await this.options.fileSystem.writeFile(entry, createSandboxEntrySource(actionsSource));
      const extra = this.options.extraActionArgs ?? [];
      if (extra.some(arg => /^(?:--(?:target|format|external|packages|splitting|outfile|outdir|no-bundle)|-e)(?:=|$)/.test(arg)))
        throw new NoteBuildError('Action build cannot override the isolated bundle format', 'actions');
      const metafile = outputPath(inputsDirectory, ".publication-actions.json");
      await runChecked(this.options.commandRunner, {
        command: this.options.bunExecutable,
        args: ["build", entry, "--bundle", "--format", "esm", "--target", "browser", "--outfile", actionsEntry, ...extra, `--metafile=${metafile}`],
        cwd: request.directory,
      }, "actions", commands);
      if (!(await this.options.fileSystem.exists(actionsEntry))) throw new NoteBuildError(`Action build did not create ${actionsEntry}`, "actions");
      // Bun can stub Node builtins on its browser target. Inspect input imports
      // too, so that unsupported dependencies fail explicitly rather than at runtime.
      const graph = JSON.parse(await this.options.fileSystem.readFile(metafile)) as {inputs?: Record<string, {imports?: {external?: boolean; path: string}[]}>; outputs?: Record<string, {imports?: {external?: boolean; path: string}[]}>};
      const builtins = new Set(builtinModules);
      const external = [...Object.values(graph.outputs ?? {}).flatMap(output => output.imports ?? []).filter(dependency => dependency.external),
        ...Object.values(graph.inputs ?? {}).flatMap(input => input.imports ?? []).filter(dependency => dependency.external && (dependency.path.startsWith('node:') || dependency.path.startsWith('bun:') || builtins.has(dependency.path)))];
      if (external.length) throw new NoteBuildError(`Actions must bundle all dependencies; use a host capability for runtime imports: ${[...new Set(external.map(dependency => dependency.path || '(computed import)'))].join(', ')}`, 'actions');
    };
    let contractTypeErrors: string[] | undefined;
    const contractBuild = async () => {
      if (!this.options.contractHelper) return;
      try {
        const result = await this.options.commandRunner.run({ command: this.options.bunExecutable, args: [this.options.contractHelper, request.directory, this.options.contractOutputDirectory ?? outputPath(request.outputDirectory, 'contract'), request.version], confine: process.platform === 'win32' ? false : undefined, cwd: request.directory });
        if (result.exitCode !== 0) throw Error(result.stderr || `compiler helper exited ${result.exitCode}`);
        contractTypeErrors = JSON.parse(result.stdout ?? '{}').typeErrors;
      } catch (error) { contractTypeErrors = [`Type check unavailable: ${String(error).slice(0, 500)}`]; }
    };
    const result: NoteBuildResult = {
      noteId: request.noteId, version: request.version, directory: request.directory,
      outputDirectory: request.outputDirectory, installedDependencies, commands,
    };
    const executableBuild = async () => {
      const outcomes = await Promise.allSettled([viewBuild(), styleBuild(), workerBuild(), actionBuild()]);
      const failed = outcomes.find(outcome => outcome.status === 'rejected');
      if (failed?.status === 'rejected') throw failed.reason;
      if (hasView) {
        viewEntry = outputPath(request.outputDirectory, 'index.html');
        // Bun emits CSS imported by JavaScript dependencies separately from the
        // Tailwind/author stylesheet. Load it first so note styles can override it.
        const dependencyCss = outputPath(request.outputDirectory, 'entry-bundle.css');
        const stylesheets = [await this.options.fileSystem.exists(dependencyCss) ? 'entry-bundle.css' : undefined,
          viewStylesheet?.split(/[\\/]/).pop()].filter((name): name is string => !!name);
        await this.options.fileSystem.writeFile!(viewEntry, createViewHtml(stylesheets));
      }
      Object.assign(result, { viewEntry, viewScript, viewStylesheet, workerEntry, actionsEntry });
      await this.options.onBundlesReady?.(result);
    };
    // Activation may finish before advisory diagnostics. Every branch must still
    // drain before returning or letting a caller remove an unpublished directory.
    const outcomes = await Promise.allSettled([executableBuild(), contractBuild(), typeCheck]);
    const failed = outcomes.find(outcome => outcome.status === 'rejected');
    if (failed?.status === 'rejected') throw failed.reason;
    return { ...result, typeErrors: typeCheck ? await typeCheck : contractTypeErrors ?? [] };
  }
}
