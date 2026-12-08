import { makeTunnelOptional } from './optional-tunnel.mjs';
import { reduceRuntimeStartupWork } from './startup-work.mjs';
/** Packaging only. Never mutate the prepared tree or a user's profile. */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { cp, copyFile, lstat, mkdir, readFile, readdir, readlink, realpath, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { isBuiltin } from 'node:module';
import { assertCanonicalWorka, canonicalizeWorkaCopy, inside, maybeStat, planCanonicalWorka, WORKA_PACKAGE_PATH } from './canonical-worka.mjs';

export { inside, maybeStat };

const local = (root, path) => relative(root, path).split(sep).join('/');
async function json(path) { return JSON.parse(await readFile(path, 'utf8')); }
async function hashFile(path, algorithm = 'sha256') {
  const hash = createHash(algorithm);
  for await (const bytes of createReadStream(path)) hash.update(bytes);
  return hash.digest();
}
async function walk(root, visit, directory = root) {
  for (const name of (await readdir(directory)).sort()) {
    const path = resolve(directory, name), info = await lstat(path);
    await visit(path, info);
    if (info.isDirectory()) await walk(root, visit, path);
  }
}

/** Validate runtime symlinks/junctions for containment and cycles in one pass. */
export async function auditRuntimeLinks(runtime, { allowAbsoluteLinks = true } = {}) {
  runtime = await realpath(runtime);
  const visited = new Set(), active = new Set(), links = [];
  async function visit(directory) {
    directory = await realpath(directory);
    if (active.has(directory)) throw new Error(`Cyclic runtime link: ${directory}`);
    if (visited.has(directory)) return;
    active.add(directory);
    for (const name of (await readdir(directory)).sort()) {
      const path = resolve(directory, name), info = await lstat(path);
      if (info.isSymbolicLink()) {
        const link = await readlink(path), target = await realpath(path);
        if (!inside(runtime, target) || !allowAbsoluteLinks && isAbsolute(link)) throw new Error(`External runtime link: ${path}`);
        links.push({ path, link, target });
        if ((await lstat(target)).isDirectory()) await visit(target);
      } else if (info.isDirectory()) await visit(path);
    }
    active.delete(directory);
    visited.add(directory);
  }
  await visit(runtime);
  return { links };
}

/** Count regular file bytes, not filesystem allocation or hypothetical ZIP savings. */
export async function measureTree(root, { subtreePrefix } = {}) {
  const groups = new Map(), groupFiles = new Map(), packages = new Map(), largest = [];
  let fileBytes = 0, files = 0, links = 0, subtreeFileBytes = 0;
  await walk(root, (path, info) => {
    if (info.isSymbolicLink()) { links++; return; }
    if (!info.isFile()) return;
    const name = local(root, path);
    fileBytes += info.size; files++;
    if (subtreePrefix && (name === subtreePrefix || name.startsWith(`${subtreePrefix}/`))) subtreeFileBytes += info.size;
    const group = name.split('/')[0];
    groups.set(group, (groups.get(group) ?? 0) + info.size);
    groupFiles.set(group, (groupFiles.get(group) ?? 0) + 1);
    const match = /^node_modules\/(?:@[^/]+\/[^/]+|[^/]+)/.exec(name);
    if (match) {
      const current = packages.get(match[0]) ?? { bytes: 0, files: 0 };
      current.bytes += info.size; current.files++;
      packages.set(match[0], current);
    }
    largest.push({ path: name, bytes: info.size });
  });
  const result = { fileBytes, files, links,
    groups: Object.fromEntries([...groups].sort(([a], [b]) => a.localeCompare(b))),
    groupFiles: Object.fromEntries([...groupFiles].sort(([a], [b]) => a.localeCompare(b))),
    packages: Object.fromEntries([...packages].sort(([a], [b]) => a.localeCompare(b))),
    largest: largest.sort((a, b) => b.bytes - a.bytes || a.path.localeCompare(b.path)).slice(0, 30) };
  if (subtreePrefix) result.subtreeFileBytes = subtreeFileBytes;
  return result;
}

/** Only discard a local tarball whose exact locked bytes have already been installed.
 * Unrecognized inputs, live links, and on-demand agent archives remain available. */
export async function installedArchiveInputs(runtime, precollectedLinks) {
  runtime = await realpath(runtime);
  const directory = resolve(runtime, 'packages');
  if (!await maybeStat(directory)) return [];
  const directoryInfo = await lstat(directory);
  if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink()) throw new Error('Runtime packages must be a real build-input directory');
  const lockPath = resolve(runtime, 'package-lock.json');
  if (!await maybeStat(lockPath)) return [];
  const lock = await json(lockPath), omitted = new Map();
  const agentsPath = resolve(runtime, 'agents.json');
  const agents = await maybeStat(agentsPath) ? (await json(agentsPath)).agents ?? [] : [];
  const retained = new Set(agents.flatMap(agent => [agent.archive, agent.configDefaults])
    .filter(value => typeof value === 'string').map(value => resolve(runtime, value)));
  for (const [location, entry] of Object.entries(lock.packages ?? {})) {
    if (!location.includes('node_modules/') || typeof entry.resolved !== 'string' || !entry.resolved.startsWith('file:')) continue;
    const archive = resolve(runtime, entry.resolved.slice(5));
    if (dirname(archive) !== directory || !archive.endsWith('.tgz') || retained.has(archive)) continue;
    const installed = resolve(runtime, location);
    if (!inside(runtime, installed)) throw new Error(`Runtime lock escapes its root: ${location}`);
    const info = await maybeStat(archive);
    if (!info?.isFile() || info.isSymbolicLink()) continue;
    const manifestPath = resolve(installed, 'package.json');
    if (!await maybeStat(manifestPath)) continue; // Optional/uninstalled packages are not evidence.
    const actual = await realpath(installed);
    if (!inside(runtime, actual) || inside(directory, actual)) throw new Error(`Installed archive is not independent: ${location}`);
    const manifest = await json(manifestPath);
    if (typeof entry.version !== 'string' || manifest.version !== entry.version) continue;
    const integrity = String(entry.integrity ?? '').split(/\s+/).map(token => /^(sha512|sha384|sha256)-([A-Za-z0-9+/]+=*)$/.exec(token)).find(Boolean);
    if (!integrity) continue;
    if ((await hashFile(archive, integrity[1])).toString('base64') !== integrity[2]) throw new Error(`Build archive changed after installation: ${local(runtime, archive)}`);
    omitted.set(archive, { path: local(runtime, archive), bytes: info.size, installed: location, version: entry.version });
  }
  // Preserve any archive used as a live resource, even when it was also installed.
  if (omitted.size) {
    const links = precollectedLinks ?? (await auditRuntimeLinks(runtime)).links;
    for (const { target } of links) {
      for (const archive of omitted.keys()) if (inside(target, archive)) omitted.delete(archive);
    }
  }
  return [...omitted.values()].sort((a, b) => a.path.localeCompare(b.path));
}

// Packages whose .d.ts files are actually linked or resolved during offline note authoring
// (prepareNoteDependencies + buildNoteContract in src/note-dependencies.ts and src/note-contract.ts).
const NOTE_AUTHORING_TYPE_PACKAGES = new Set([
  'typescript',
  '@typescript/typescript-darwin-arm64',
  '@typescript/typescript-win32-x64',
  '@types/react',
  '@types/react-dom',
  '@types/prop-types',
  'csstype',
  'zod',
  'react',
  'react-dom',
  'react-router',
  'radix-ui',
  'recharts',
  'lucide-react',
  'class-variance-authority',
  'clsx',
  'tailwind-merge',
  'cmdk',
  'vaul',
  'react-day-picker',
  'date-fns',
  'mermaid',
  'elkjs',
  'cytoscape',
  'maplibre-gl',
  'react-aria',
  'react-aria-components',
  'react-stately',
  'type-fest',
  'dagre-d3-es',
  'dompurify',
  '@date-fns/tz',
  'tailwindcss',
  '@standard-schema/spec',
]);

function keepPackageDeclarations(pkgName) {
  if (!pkgName) return false;
  if (NOTE_AUTHORING_TYPE_PACKAGES.has(pkgName)) return true;
  return ['@realiz3r/', '@dsh-workbench/', '@radix-ui/', '@adobe/', '@spectrum-icons/', '@react-aria/', '@react-stately/', '@react-spectrum/', '@react-types/', '@internationalized/', '@mermaid-js/', '@iconify/', '@types/'].some(prefix => pkgName.startsWith(prefix));
}

function matchesPlatformField(values, actual) {
  if (!Array.isArray(values) || !values.length) return true;
  const positive = values.filter(item => typeof item === 'string' && !item.startsWith('!'));
  const negative = values.filter(item => typeof item === 'string' && item.startsWith('!')).map(item => item.slice(1));
  if (negative.includes(actual)) return false;
  return !positive.length || positive.includes(actual);
}

async function regularTreeBytes(path) {
  const info = await maybeStat(path);
  if (!info || info.isSymbolicLink()) return { bytes: 0, files: 0 };
  if (info.isFile()) return { bytes: info.size, files: 1 };
  if (!info.isDirectory()) return { bytes: 0, files: 0 };
  let bytes = 0, files = 0;
  await walk(path, (_entry, entryInfo) => {
    if (!entryInfo.isSymbolicLink() && entryInfo.isFile()) {
      bytes += entryInfo.size;
      files++;
    }
  });
  return { bytes, files };
}

/** Strip non-authoring declarations, TypeScript sources, markdown/test/docs/example trees,
 * sourcemaps, wasm fallbacks when native sharp is present, and off-platform packages/prebuilds. */
export async function pruneRuntimePayload(runtime, { platform, arch } = {}) {
  runtime = await realpath(runtime);
  const releasePath = resolve(runtime, 'release.json');
  if ((!platform || !arch) && await maybeStat(releasePath)) {
    try {
      const release = await json(releasePath);
      platform ??= release.platform;
      arch ??= release.arch;
    } catch {}
  }
  platform ??= process.platform;
  arch ??= process.arch;

  let removedBytes = 0, removedFiles = 0;
  const removedPackages = [];
  const removePath = async path => {
    const { bytes, files } = await regularTreeBytes(path);
    if (!files && !await maybeStat(path)) return;
    await rm(path, { recursive: true, force: true });
    removedBytes += bytes;
    removedFiles += files;
  };

  // 1. Remove standalone Node/npm/pnpm, experimental inspector, and on-demand optional packages.
  const agentsPath = resolve(runtime, 'agents.json');
  const optionalPkgNames = await maybeStat(agentsPath)
    ? ((await json(agentsPath)).optionalPackages ?? []).map(item => `node_modules/${item.package}`)
    : [];
  for (const standaloneNode of ['bin/node', 'bin/node.exe']) {
    const target = resolve(runtime, standaloneNode);
    const info = await maybeStat(target);
    if (!info) continue;
    if (standaloneNode === 'bin/node' && info.isFile() && info.size < 65536) {
      const content = await readFile(target, 'utf8').catch(() => '');
      if (content.startsWith('#!/bin/sh\n') && content.includes('ELECTRON_RUN_AS_NODE=1')) continue;
    }
    await removePath(target);
  }
  for (const legacyRuntimeItem of [
    'NODE-LICENSE',
    'bun.lock',
    'npm',
    'node_modules/pnpm',
    'node_modules/.bin/pnpm',
    'node_modules/.bin/pnpm.cmd',
    'node_modules/.bin/pnpm.ps1',
    'node_modules/.bin/pnpx',
    'node_modules/.bin/pnpx.cmd',
    'node_modules/.bin/pnpx.ps1',
    'node_modules/.bin/playwright-core',
    'node_modules/.bin/playwright-core.cmd',
    'node_modules/.bin/playwright-core.ps1',
    'node_modules/@realiz3r/worka/node_modules/.bin/playwright-core',
    'node_modules/@realiz3r/worka/node_modules/.bin/playwright-core.cmd',
    'node_modules/@realiz3r/worka/node_modules/.bin/playwright-core.ps1',
    'node_modules/@deepseek-ai/dsh-experimental-inspector',
    'node_modules/@deepseek-ai/dsh-experimental-inspector-profile',
    'node_modules/@deepseek-ai/dsh-experimental-session-inspector',
    ...optionalPkgNames,
  ]) {
    const target = resolve(runtime, legacyRuntimeItem);
    if (await maybeStat(target)) {
      await removePath(target);
      if (legacyRuntimeItem.startsWith('node_modules/')) removedPackages.push(legacyRuntimeItem);
    }
  }

  // Wire first-use download seams into @deepseek-ai/libreoffice-kit, dsh-office-to-pdf, sensevoice, and sherpa-onnx-node.
  // Fail the build explicitly if any present target package does not match its expected seam.
  const libreOfficeKitDir = resolve(runtime, 'node_modules/@deepseek-ai/libreoffice-kit/lib');
  const libreOfficeKitIndex = resolve(libreOfficeKitDir, 'index.js');
  if (await maybeStat(libreOfficeKitIndex)) {
    const upstreamIndex = resolve(libreOfficeKitDir, 'upstream-index.js');
    if (!await maybeStat(upstreamIndex)) {
      const src = await readFile(libreOfficeKitIndex, 'utf8');
      if (!src.includes('createConverter') || !src.includes('ConversionError')) {
        throw new Error('Optional-package seam mismatch in @deepseek-ai/libreoffice-kit/lib/index.js');
      }
      await writeFile(upstreamIndex, src);
    }
    await writeFile(libreOfficeKitIndex, `export * from "./upstream-index.js";
import { createRequire } from "node:module";
import { ConversionError, createConverter as upstreamCreateConverter, createConverterFactory as upstreamCreateConverterFactory, discoverRuntime as upstreamDiscoverRuntime } from "./upstream-index.js";
import { ensureOptionalRuntimePackage, optionalModulesRoot } from "../../../../bin/optional-package.mjs";

function registerOptionalPath() {
  const Module = createRequire(import.meta.url)("node:module");
  const optRoot = optionalModulesRoot();
  if (!Module.globalPaths.includes(optRoot)) Module.globalPaths.unshift(optRoot);
  if (!Module._workaOptionalHooked) {
    const orig = Module._nodeModulePaths;
    Module._nodeModulePaths = function (from) {
      const paths = orig.call(this, from);
      return paths.includes(optRoot) ? paths : [...paths, optRoot];
    };
    Module._workaOptionalHooked = true;
  }
}

async function ensureLibreOfficeEngine() {
  registerOptionalPath();
  try {
    await ensureOptionalRuntimePackage("libreoffice-kit");
  } catch (cause) {
    throw new ConversionError("unavailable", cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

export async function createConverter(options) {
  await ensureLibreOfficeEngine();
  return upstreamCreateConverter(options);
}

export async function createConverterFactory(options) {
  await ensureLibreOfficeEngine();
  return upstreamCreateConverterFactory(options);
}

export async function discoverRuntime() {
  await ensureLibreOfficeEngine();
  return upstreamDiscoverRuntime();
}
`);
  }

  const officeToPdfIndex = resolve(runtime, 'node_modules/@deepseek-ai/dsh-office-to-pdf/lib/index.js');
  if (await maybeStat(officeToPdfIndex)) {
    const src = await readFile(officeToPdfIndex, 'utf8');
    const unavailableNeedle = 'case "unavailable": throw new OfficeToPdfError(code, "LibreOffice conversion failed.", { cause });';
    const unavailableReplacement = 'case "unavailable": throw new OfficeToPdfError(code, cause?.message || "LibreOffice conversion failed.", { cause });';
    if (src.includes(unavailableNeedle)) {
      await writeFile(officeToPdfIndex, src.replace(unavailableNeedle, unavailableReplacement));
    } else if (!src.includes('cause?.message || "LibreOffice conversion failed."')) {
      throw new Error('Optional-package seam mismatch in @deepseek-ai/dsh-office-to-pdf/lib/index.js');
    }
  }

  const sensevoiceDir = resolve(runtime, 'node_modules/@deepseek-ai/dsh-experimental-speech-to-text-sensevoice/lib');
  const sensevoiceIndex = resolve(sensevoiceDir, 'index.js');
  if (await maybeStat(sensevoiceIndex)) {
    const src = await readFile(sensevoiceIndex, 'utf8');
    const prepNeedle = 'const { lock, modelRoot, paths } = resolveRuntime(config);';
    const prepHook = 'const { lock, modelRoot, paths } = resolveRuntime(config);\n\ttry { await import(new URL("../../../../bin/optional-package.mjs", import.meta.url)).then(m => m.ensureOptionalRuntimePackage("sherpa-onnx")); } catch (error) { throw new SpeechDownloadError({ resource: "sherpa-onnx", source: "https://registry.npmjs.org", reason: "network" }, { cause: error }); }';
    if (!src.includes('ensureOptionalRuntimePackage("sherpa-onnx")')) {
      if (!src.includes(prepNeedle)) {
        throw new Error('Optional-package seam mismatch in @deepseek-ai/dsh-experimental-speech-to-text-sensevoice/lib/index.js');
      }
      await writeFile(sensevoiceIndex, src.replace(prepNeedle, prepHook));
    }
    const sensevoiceWorker = resolve(sensevoiceDir, 'worker.js');
    if (await maybeStat(sensevoiceWorker)) {
      const upstreamWorker = resolve(sensevoiceDir, 'upstream-worker.js');
      if (!await maybeStat(upstreamWorker)) {
        const workerSrc = await readFile(sensevoiceWorker, 'utf8');
        if (!workerSrc.includes('sherpa-onnx-node')) {
          throw new Error('Optional-package seam mismatch in @deepseek-ai/dsh-experimental-speech-to-text-sensevoice/lib/worker.js');
        }
        await writeFile(upstreamWorker, workerSrc);
      }
      await writeFile(sensevoiceWorker, `import { createRequire } from "node:module";
import { ensureOptionalRuntimePackage, optionalModulesRoot } from "../../../../bin/optional-package.mjs";

const Module = createRequire(import.meta.url)("node:module");
const optRoot = optionalModulesRoot();
if (!Module.globalPaths.includes(optRoot)) Module.globalPaths.unshift(optRoot);
const orig = Module._nodeModulePaths;
Module._nodeModulePaths = function (from) {
  const paths = orig.call(this, from);
  return paths.includes(optRoot) ? paths : [...paths, optRoot];
};
await ensureOptionalRuntimePackage("sherpa-onnx");
await import("./upstream-worker.js");
`);
    }
  }

  const sherpaStatic = resolve(runtime, 'node_modules/sherpa-onnx-node/addon-static-import.js');
  if (await maybeStat(sherpaStatic)) {
    const src = await readFile(sherpaStatic, 'utf8');
    const fallback = `\nif (!addon) {\n  const { createRequire } = require('node:module');\n  const { resolve } = require('node:path');\n  const optRoot = process.env.WORKA_OPTIONAL_MODULES_DIR || (process.env.WORKA_DESKTOP_DATA_DIR ? resolve(process.env.WORKA_DESKTOP_DATA_DIR, 'agents/optional-packages/node_modules') : process.env.DSH_HOME ? resolve(process.env.DSH_HOME, '../agents/optional-packages/node_modules') : '');\n  try { addon = (optRoot ? createRequire(resolve(optRoot, 'package.json')) : require)(\`sherpa-onnx-\${platform}-\${arch}/sherpa-onnx.node\`); } catch {}\n}\nmodule.exports = addon;`;
    if (!src.includes('sherpa-onnx-${platform}-${arch}/sherpa-onnx.node')) {
      if (!src.includes('module.exports = addon;')) {
        throw new Error('Optional-package seam mismatch in sherpa-onnx-node/addon-static-import.js');
      }
      await writeFile(sherpaStatic, src.replace('module.exports = addon;', fallback));
    }
  }

  if (platform !== 'win32') {
    for (const winPkg of ['@deepseek-ai/dsh-win32-process', '@deepseek-ai/dsh-sandbox-windows-acl']) {
      const target = resolve(runtime, 'node_modules', winPkg);
      if (await maybeStat(target)) {
        await removePath(target);
        removedPackages.push(`node_modules/${winPkg}`);
      }
    }
    for (const relFile of [
      'node_modules/@deepseek-ai/dsh-subprocess-local/lib/index.js',
      'node_modules/@deepseek-ai/dsh-subprocess-local/lib/runner.js',
      'node_modules/@deepseek-ai/dsh-sandbox-local/lib/index.js',
    ]) {
      const file = resolve(runtime, relFile);
      if (!await maybeStat(file)) continue;
      const source = await readFile(file, 'utf8');
      const rewritten = source
        .replace(/import\s*\{([^}]+)\}\s*from\s*["']@deepseek-ai\/dsh-win32-process["'];?/g, (_m, spec) =>
          `const ${spec.split(',').map(part => part.trim().split(/\s+as\s+/).pop().trim()).filter(Boolean).map(id => `${id} = undefined`).join(', ')};`)
        .replace(/import\s*\{([^}]+)\}\s*from\s*["']@deepseek-ai\/dsh-sandbox-windows-acl["'];?/g, (_m, spec) =>
          `const ${spec.split(',').map(part => part.trim().split(/\s+as\s+/).pop().trim()).filter(Boolean).map(id => `${id} = undefined`).join(', ')};`);
      if (rewritten !== source) await writeFile(file, rewritten);
    }
  }

  if (platform !== 'darwin' || arch !== 'arm64') {
    await removePath(resolve(runtime, WORKA_PACKAGE_PATH, 'dist/providers/wechat/runtime/wechat-runtime-darwin-arm64.tar.gz'));
  }

  // 2. Keep native sharp and drop @img/sharp-wasm32 fallback + sharp C++ build sources.
  async function pruneSharpInModules(modulesDir) {
    if (!await maybeStat(modulesDir)) return;
    const nativeSharp = resolve(modulesDir, `@img/sharp-${platform}-${arch}`);
    if (await maybeStat(nativeSharp)) {
      for (const wasmPkg of ['@img/sharp-wasm32', '@img/sharp-webcontainers-wasm32', '@img/sharp-freebsd-wasm32']) {
        const target = resolve(modulesDir, wasmPkg);
        if (await maybeStat(target)) {
          await removePath(target);
          removedPackages.push(local(runtime, target));
        }
      }
    }
    const sharpDir = resolve(modulesDir, 'sharp');
    if (await maybeStat(sharpDir)) {
      await removePath(resolve(sharpDir, 'src'));
      await removePath(resolve(sharpDir, 'install'));
    }
  }
  await pruneSharpInModules(resolve(runtime, 'node_modules'));
  await pruneSharpInModules(resolve(runtime, WORKA_PACKAGE_PATH, 'node_modules'));
  await pruneSharpInModules(resolve(runtime, 'node_modules/@deepseek-ai/dsh-attachment-local/node_modules'));

  // Preserve public UI-library paths, including Mermaid's ELK import and
  // MapLibre/Cytoscape's explicit dist exports. Only non-exported sources and
  // test tooling may be removed.
  const maplibre = resolve(runtime, 'node_modules/maplibre-gl');
  if (await maybeStat(maplibre)) await removePath(resolve(maplibre, 'build'));
  const cytoscape = resolve(runtime, 'node_modules/cytoscape');
  if (await maybeStat(cytoscape)) {
    for (const unused of ['src', '.github', 'playwright-page', 'playwright-tests', 'tests-examples']) await removePath(resolve(cytoscape, unused));
  }
  const dateFns = resolve(runtime, 'node_modules/date-fns');
  if (await maybeStat(dateFns)) {
    for (const unused of ['cdn.js', 'cdn.min.js']) await removePath(resolve(dateFns, unused));
  }
  const lucide = resolve(runtime, 'node_modules/lucide-react');
  if (await maybeStat(lucide)) {
    await walk(lucide, async (path, info) => {
      if (!info.isFile() || !/\.d\.[cm]?ts$/i.test(path)) return;
      const content = await readFile(path, 'utf8');
      if (!content.includes('data:image/svg+xml;base64,')) return;
      const stripped = content.replace(/\/\*\*[\s\S]*?\*\/\s*/g, '');
      if (stripped.length < content.length) {
        removedBytes += Buffer.byteLength(content) - Buffer.byteLength(stripped);
        await writeFile(path, stripped);
      }
    });
  }

  for (const [packagePath, targetName, minifiedName] of [
    ['node_modules/mermaid/dist', 'mermaid.js', 'mermaid.min.js'],
    ['node_modules/mermaid/dist', 'mermaid.esm.mjs', 'mermaid.esm.min.mjs'],
    ['node_modules/elkjs/lib', 'elk-worker.js', 'elk-worker.min.js'],
    ['node_modules/cytoscape/dist', 'cytoscape.cjs.js', 'cytoscape.min.js'],
    ['node_modules/cytoscape/dist', 'cytoscape.umd.js', 'cytoscape.min.js'],
    ['node_modules/cytoscape/dist', 'cytoscape.esm.mjs', 'cytoscape.esm.min.mjs'],
  ]) {
    const target = resolve(runtime, packagePath, targetName), minified = resolve(runtime, packagePath, minifiedName);
    const [targetInfo, minifiedInfo] = await Promise.all([maybeStat(target), maybeStat(minified)]);
    if (!targetInfo?.isFile() || !minifiedInfo?.isFile() || minifiedInfo.size >= targetInfo.size) continue;
    await copyFile(minified, target);
    removedBytes += targetInfo.size - minifiedInfo.size;
  }

  // 4. Walk packages in node_modules and npm to prune off-platform packages/prebuilds,
  // non-authoring declarations, .ts sources, .md files, test/docs/example dirs, and sourcemaps.
  const workaRoot = resolve(runtime, WORKA_PACKAGE_PATH);
  const workaModules = resolve(workaRoot, 'node_modules');

  async function prunePackageContents(pkgDir, pkgName, inLockedInventory) {
    if (!inLockedInventory) {
      const pjPath = resolve(pkgDir, 'package.json');
      if (await maybeStat(pjPath)) {
        try {
          const manifest = await json(pjPath);
          if (!matchesPlatformField(manifest.os, platform) || !matchesPlatformField(manifest.cpu, arch)) {
            await removePath(pkgDir);
            removedPackages.push(local(runtime, pkgDir));
            return;
          }
          if (manifest.workaPrebuilt !== undefined || manifest.bundleDependencies === true || manifest.bundledDependencies === true) {
            inLockedInventory = true;
          }
        } catch {}
      }
    }

    // Prune other-platform prebuilds/<platform>-<arch> and build/koffi/<platform>_<arch>
    const prebuilds = resolve(pkgDir, 'prebuilds');
    const prebuildsInfo = await maybeStat(prebuilds);
    if (prebuildsInfo?.isDirectory() && !prebuildsInfo.isSymbolicLink()) {
      const expectedPrebuild = `${platform}-${arch}`;
      for (const sub of await readdir(prebuilds)) {
        const subPath = resolve(prebuilds, sub);
        if (sub !== expectedPrebuild) await removePath(subPath);
        else {
          for (const file of await readdir(subPath)) {
            if (/\.pdb$/i.test(file)) await removePath(resolve(subPath, file));
          }
        }
      }
    }
    const koffiBuild = resolve(pkgDir, 'build/koffi');
    const koffiInfo = await maybeStat(koffiBuild);
    if (koffiInfo?.isDirectory() && !koffiInfo.isSymbolicLink()) {
      const expectedKoffi = `${platform}_${arch}`;
      for (const sub of await readdir(koffiBuild)) {
        if (sub !== expectedKoffi) await removePath(resolve(koffiBuild, sub));
      }
    }

    const conpty = resolve(pkgDir, 'third_party/conpty');
    const conptyInfo = await maybeStat(conpty);
    if (conptyInfo?.isDirectory() && !conptyInfo.isSymbolicLink()) {
      if (platform !== 'win32') await removePath(conpty);
      else {
        for (const sub of await readdir(conpty)) {
          if (sub !== `win10-${arch}`) await removePath(resolve(conpty, sub));
        }
      }
    }

    const keepDts = keepPackageDeclarations(pkgName);
    async function walkPkg(directory) {
      for (const name of (await readdir(directory)).sort()) {
        const path = resolve(directory, name), info = await lstat(path);
        if (info.isSymbolicLink()) continue;
        if (directory === pkgDir && name === 'node_modules' && info.isDirectory()) {
          await pruneModulesDirectory(path, inLockedInventory);
          continue;
        }
        if (info.isDirectory()) {
          if (/^(?:test|tests|__tests__|__mocks__|docs|example|examples|demo|demos|benchmark|benchmarks)$/i.test(name)) {
            await removePath(path);
            continue;
          }
          if (directory === pkgDir && /^(?:doc|\.yarn|\.github|\.vscode|\.circleci)$/i.test(name)) {
            await removePath(path);
            continue;
          }
          await walkPkg(path);
          continue;
        }
        if (!info.isFile()) continue;
        if (/\.map$/i.test(name)) {
          await removePath(path);
          continue;
        }
        if (/\.d\.[cm]?ts$/i.test(name)) {
          if (!keepDts || /\.(?:spec|test)\.d\.[cm]?ts$/i.test(name)) {
            await removePath(path);
          } else if (pkgName === 'zod') {
            const relZod = local(pkgDir, path);
            if (relZod.startsWith('v3/') || relZod.startsWith('v4/locales/')) await removePath(path);
          }
          continue;
        }
        if (/\.(?:tsx?|[mc]ts)$/i.test(name)) {
          await removePath(path);
          continue;
        }
        if (/\.(?:md|markdown)$/i.test(name) && !/^(?:LICENSE|COPYING|NOTICE)(?:[._-]|$)/i.test(name)) {
          if (pkgName === '@deepseek-ai/dsh-agent-preset' && local(pkgDir, path).startsWith('skills/')) continue;
          await removePath(path);
        }
      }
    }
    await walkPkg(pkgDir);
  }

  async function pruneModulesDirectory(modulesDir, inLockedInventory = false) {
    const info = await maybeStat(modulesDir);
    if (!info?.isDirectory() || info.isSymbolicLink()) return;
    for (const name of (await readdir(modulesDir)).sort()) {
      if (name.startsWith('.')) continue;
      const path = resolve(modulesDir, name), entry = await lstat(path);
      if (entry.isSymbolicLink()) continue;
      if (name.startsWith('@') && entry.isDirectory()) {
        for (const child of (await readdir(path)).sort()) {
          const scopedPath = resolve(path, child), scopedEntry = await lstat(scopedPath);
          if (scopedEntry.isSymbolicLink() || !scopedEntry.isDirectory()) continue;
          const pkgName = `${name}/${child}`;
          if (scopedPath === workaRoot) {
            if (await maybeStat(workaModules)) await pruneModulesDirectory(workaModules, inLockedInventory);
          } else {
            await prunePackageContents(scopedPath, pkgName, inLockedInventory);
          }
        }
        if (!(await readdir(path)).length) await rm(path, { recursive: true, force: true });
      } else if (entry.isDirectory()) {
        await prunePackageContents(path, name, inLockedInventory);
      }
    }
  }

  await pruneModulesDirectory(resolve(runtime, 'node_modules'));
  const npmRoot = resolve(runtime, 'npm');
  if (await maybeStat(npmRoot)) {
    await prunePackageContents(npmRoot, 'npm', true);
  }

  return { removedBytes, removedFiles, removedPackages };
}

/** Collect all symlink target ancestor paths and eligible package roots in one walk.
 * Never recurse into a package's bundleDependencies or a workaPrebuilt inventory. */
async function scanRuntimeForDeduplication(runtime) {
  const packages = [], linkedPaths = new Set();
  const lockPath = resolve(runtime, 'package-lock.json');
  const lockPackages = await maybeStat(lockPath) ? (await json(lockPath)).packages ?? {} : {};
  const recordLinkTarget = target => {
    for (let dir = target; inside(runtime, dir); dir = dirname(dir)) {
      linkedPaths.add(dir);
      if (dir === runtime) break;
    }
  };
  async function scanNonPackageTree(directory) {
    for (const name of (await readdir(directory)).sort()) {
      const path = resolve(directory, name), entry = await lstat(path);
      if (entry.isSymbolicLink()) recordLinkTarget(await realpath(path));
      else if (entry.isDirectory()) {
        // Tool distributions (notably npm) have private file-path contracts; only scan
        // runtime/node_modules (and staged worka/node_modules if called before relocation) for packages.
        if (directory === runtime && name === 'node_modules') await scanModulesDirectory(path, new Set());
        else if (directory === resolve(runtime, 'worka') && name === 'node_modules') await scanModulesDirectory(path, new Set());
        else await scanNonPackageTree(path);
      }
    }
  }
  async function scanPackageTree(packageRoot, name, modulesDirectory, skipDedupe) {
    let manifest;
    const manifestPath = resolve(packageRoot, 'package.json');
    if (await maybeStat(manifestPath)) {
      try { manifest = await json(manifestPath); } catch {}
    }
    const lockEntry = lockPackages[local(runtime, packageRoot)];
    const isBundled = skipDedupe || Boolean(lockEntry?.inBundle);
    if (!isBundled) packages.push({ path: packageRoot, name, modules: modulesDirectory, manifest });
    // A package with workaPrebuilt or bundleDependencies: true owns its entire nested node_modules.
    const bundledSpec = manifest?.bundleDependencies ?? manifest?.bundledDependencies;
    const lockAllNested = isBundled || manifest?.workaPrebuilt !== undefined || bundledSpec === true;
    const bundledChildren = Array.isArray(bundledSpec) ? new Set(bundledSpec) : new Set();
    async function walkPackageContents(directory) {
      for (const child of (await readdir(directory)).sort()) {
        const path = resolve(directory, child), entry = await lstat(path);
        if (entry.isSymbolicLink()) recordLinkTarget(await realpath(path));
        else if (entry.isDirectory()) {
          if (directory === packageRoot && child === 'node_modules') {
            await scanModulesDirectory(path, bundledChildren, lockAllNested);
          } else await walkPackageContents(path);
        }
      }
    }
    await walkPackageContents(packageRoot);
  }
  async function scanModulesDirectory(directory, bundledNames, lockAll = false) {
    for (const name of (await readdir(directory)).sort()) {
      const path = resolve(directory, name), entry = await lstat(path);
      if (name.startsWith('.')) {
        if (entry.isSymbolicLink()) recordLinkTarget(await realpath(path));
        else if (entry.isDirectory()) await scanNonPackageTree(path);
        continue;
      }
      if (name.startsWith('@') && entry.isDirectory()) {
        for (const child of (await readdir(path)).sort()) {
          const scopedPath = resolve(path, child), scopedEntry = await lstat(scopedPath);
          const pkgName = `${name}/${child}`;
          if (scopedEntry.isSymbolicLink()) {
            recordLinkTarget(await realpath(scopedPath));
            if (!lockAll && !bundledNames.has(pkgName)) packages.push({ path: scopedPath, name: pkgName, modules: directory });
          } else if (scopedEntry.isDirectory()) {
            await scanPackageTree(scopedPath, pkgName, directory, lockAll || bundledNames.has(pkgName));
          }
        }
      } else if (entry.isSymbolicLink()) {
        recordLinkTarget(await realpath(path));
        if (!lockAll && !bundledNames.has(name)) packages.push({ path, name, modules: directory });
      } else if (entry.isDirectory()) {
        await scanPackageTree(path, name, directory, lockAll || bundledNames.has(name));
      }
    }
  }
  await scanNonPackageTree(runtime);
  packages.sort((a, b) => b.path.length - a.path.length || a.path.localeCompare(b.path));
  return { packages, linkedPaths };
}

async function findPackage(runtime, start, name) {
  for (let directory = start; inside(runtime, directory); directory = dirname(directory)) {
    if (basename(directory) !== 'node_modules') {
      const candidate = resolve(directory, 'node_modules', name);
      if (await maybeStat(resolve(candidate, 'package.json'))) return realpath(candidate);
    }
    if (directory === runtime) break;
  }
}
async function signature(path) {
  // Do not flatten a package with private nested dependencies. Peer contexts are checked below.
  if (await maybeStat(resolve(path, 'node_modules'))) return undefined;
  const hash = createHash('sha256');
  let bytes = 0, portable = true;
  await walk(path, async (entry, info) => {
    const name = local(path, entry);
    if (info.isDirectory()) { hash.update(`d\0${name}\0`); return; }
    if (info.isSymbolicLink()) {
      const link = await readlink(entry);
      if (isAbsolute(link) || !inside(path, await realpath(entry))) { portable = false; return; }
      hash.update(`l\0${name}\0${link}\0`); return;
    }
    if (!info.isFile()) { portable = false; return; }
    bytes += info.size;
    hash.update(`f\0${name}\0${info.mode & 0o111}\0${info.size}\0`);
    hash.update(await hashFile(entry));
  });
  return portable ? { digest: hash.digest('hex'), bytes } : undefined;
}
async function sameDependencies(runtime, left, right, manifest) {
  const names = new Set([...Object.keys(manifest.dependencies ?? {}), ...Object.keys(manifest.optionalDependencies ?? {}), ...Object.keys(manifest.peerDependencies ?? {})]);
  for (const name of names) {
    if (isBuiltin(name)) continue;
    if (!/^(?:@[a-zA-Z0-9._-]+\/)?[a-zA-Z0-9._-]+$/.test(name)) return false;
    const a = await findPackage(runtime, left, name), b = await findPackage(runtime, right, name);
    if (a !== b || a && !inside(runtime, a)) return false;
    if (!a && !(name in (manifest.optionalDependencies ?? {})) && !manifest.peerDependenciesMeta?.[name]?.optional) return false;
  }
  return true;
}

/** Remove only byte-identical leaf packages already visible through normal ancestor
 * resolution, with identical dependency/peer bindings. No links, new resolver, or version changes. */
export async function deduplicateRuntimeDependencies(runtime) {
  runtime = await realpath(runtime);
  const removed = [], hashes = new Map();
  const { packages, linkedPaths } = await scanRuntimeForDeduplication(runtime);
  const fingerprint = async path => {
    if (!hashes.has(path)) hashes.set(path, await signature(path));
    return hashes.get(path);
  };
  for (const item of packages) {
    const info = await maybeStat(item.path);
    if (!info) continue;
    // Skip the current package's own node_modules; search the next ancestor.
    const candidate = await findPackage(runtime, dirname(dirname(item.modules)), item.name);
    if (!candidate) continue;
    const actual = await realpath(item.path);
    if (!inside(runtime, actual) || !inside(runtime, candidate)) throw new Error('Runtime package link escapes the packaged tree');
    // An alias occupies no duplicate file bytes and another alias may address
    // this exact pathname. Keep it; Windows materialization is handled above.
    if (info.isSymbolicLink()) continue;
    // .bin links and other aliases must never be left pointing at a removed tree.
    if (linkedPaths.has(actual)) continue;
    if (!await maybeStat(resolve(item.path, 'package.json'))) continue;
    const manifest = item.manifest ?? await json(resolve(item.path, 'package.json'));
    if (manifest.workaPrebuilt !== undefined) continue;
    const shared = await json(resolve(candidate, 'package.json'));
    if (!manifest.name || !manifest.version || manifest.name !== shared.name || manifest.version !== shared.version) continue;
    // Windows .cmd/.ps1 launchers contain paths rather than filesystem links.
    if (manifest.bin || shared.bin) continue;
    const a = await fingerprint(item.path), b = await fingerprint(candidate);
    if (!a || !b || a.digest !== b.digest || !await sameDependencies(runtime, item.path, candidate, manifest)) continue;
    await rm(item.path, { recursive: true });
    removed.push({ path: local(runtime, item.path), shared: local(runtime, candidate), bytes: a.bytes });
  }
  return removed;
}

/** Rewrite the copied lockfiles so the shipped lock matches the canonicalized, pruned tree. */
async function syncShippedRuntimeLock(runtime, { archives, dependencies, canonicalWorka, prunedPackages = [] }) {
  const lockPath = resolve(runtime, 'package-lock.json');
  if (!await maybeStat(lockPath)) return;
  const archiveLocations = new Map(archives.map(item => [item.installed, item.version]));
  const removedPaths = new Set([...dependencies.map(item => item.path), ...prunedPackages]);
  const rewritePackages = packages => {
    if (!packages || typeof packages !== 'object') return;
    if (canonicalWorka && packages.worka) {
      const workaEntry = { ...packages.worka };
      delete workaEntry.link;
      delete workaEntry.resolved;
      packages[WORKA_PACKAGE_PATH] = workaEntry;
      delete packages.worka;
      if (packages['']?.dependencies?.['@realiz3r/worka']?.startsWith('file:') && workaEntry.version) {
        packages[''].dependencies['@realiz3r/worka'] = workaEntry.version;
      }
    }
    for (const key of Object.keys(packages)) {
      if (!key.startsWith('worka/node_modules/')) continue;
      const mapped = `${WORKA_PACKAGE_PATH}/${key.slice('worka/'.length)}`;
      if (!removedPaths.has(mapped) && !removedPaths.has(key)) packages[mapped] = packages[key];
      delete packages[key];
    }
    for (const [installed, version] of archiveLocations) {
      const entry = packages[installed];
      if (entry && typeof entry.resolved === 'string' && entry.resolved.startsWith('file:')) {
        delete entry.resolved;
      }
      const depName = installed.replace(/^node_modules\//, '');
      if (packages['']?.dependencies?.[depName]?.startsWith('file:')) {
        packages[''].dependencies[depName] = version;
      }
    }
    for (const path of removedPaths) delete packages[path];
  };
  const lock = await json(lockPath);
  rewritePackages(lock.packages);
  const serializedLock = JSON.stringify(lock, null, 2) + '\n';
  await writeFile(lockPath, serializedLock);

  const hiddenLockPath = resolve(runtime, 'node_modules/.package-lock.json');
  if (await maybeStat(hiddenLockPath)) {
    const hiddenLock = await json(hiddenLockPath);
    rewritePackages(hiddenLock.packages);
    await writeFile(hiddenLockPath, JSON.stringify(hiddenLock, null, 2) + '\n');
  }

  const releasePath = resolve(runtime, 'release.json');
  if (await maybeStat(releasePath)) {
    const release = await json(releasePath);
    if (typeof release.dependencyLockSha256 === 'string') {
      release.dependencyLockSha256 = createHash('sha256').update(serializedLock).digest('hex');
      await writeFile(releasePath, JSON.stringify(release, null, 2));
    }
  }
}

/** Bundle the exact locked date-fns graph in the copied runtime. */
export async function bundleNoteDateFns(runtime) {
  const root = resolve(runtime, 'node_modules/date-fns');
  if (!await maybeStat(root)) return undefined;
  const binary = resolve(runtime, process.platform === 'win32' ? 'bin/bun.exe' : 'bin/bun');
  if (!await maybeStat(binary)) throw new Error('Bundling date-fns requires the prepared runtime Bun');
  const before = await measureTree(root);
  const { stdout } = await promisify(execFile)(binary, [resolve(import.meta.dirname, 'bundle-date-fns.ts'), root], { maxBuffer: 1024 * 1024 });
  const result = JSON.parse(stdout.trim());
  const after = await measureTree(root);
  return { ...result, before: { files: before.files, bytes: before.fileBytes }, after: { files: after.files, bytes: after.fileBytes } };
}

/** Consolidate the locked Spectrum ESM graph while keeping package boundaries. */
export async function bundleNoteSpectrum(runtime) {
  const root = resolve(runtime, 'node_modules/@adobe/react-spectrum');
  if (!await maybeStat(root)) return undefined;
  const binary = resolve(runtime, process.platform === 'win32' ? 'bin/bun.exe' : 'bin/bun');
  if (!await maybeStat(binary)) throw new Error('Bundling Spectrum requires the prepared runtime Bun');
  const before = await measureTree(root);
  const { stdout } = await promisify(execFile)(binary, [resolve(import.meta.dirname, 'bundle-spectrum.ts'), root], { maxBuffer: 1024 * 1024 });
  const result = JSON.parse(stdout.trim());
  const after = await measureTree(root);
  return { ...result, before: { files: before.files, bytes: before.fileBytes }, after: { files: after.files, bytes: after.fileBytes } };
}

/** Bundle the launcher and workers without merging plugin or native identities. */
export async function bundleRuntimeEntries(runtime) {
  const host = resolve(runtime, 'node_modules/@deepseek-ai/dsh/lib/bin.js');
  if (!await maybeStat(host)) return undefined;
  const binary = resolve(runtime, process.platform === 'win32' ? 'bin/bun.exe' : 'bin/bun');
  if (!await maybeStat(binary)) throw new Error('Bundling runtime entries requires the prepared runtime Bun');
  const { stdout } = await promisify(execFile)(binary, [resolve(import.meta.dirname, 'bundle-runtime-entries.ts'), runtime], { maxBuffer: 1024 * 1024 });
  return JSON.parse(stdout.trim());
}

/** Copy one fresh distribution tree. Source archives remain in the preparation cache
 * so repeated builds still use their original frozen lock and exact package inputs. */
export async function copyRuntimePayload(source, destination, { dereference = false } = {}) {
  source = await realpath(source);
  destination = resolve(destination);
  const previous = await maybeStat(destination);
  if (previous && (!previous.isDirectory() || previous.isSymbolicLink() || (await readdir(destination)).length)) throw new Error('Runtime payload destination must be empty');
  // Resolve existing ancestors (including macOS /var -> /private/var) before
  // checking overlap. The destination itself must still be new or empty.
  let ancestor = dirname(destination);
  while (!await maybeStat(ancestor)) ancestor = dirname(ancestor);
  destination = resolve(await realpath(ancestor), relative(ancestor, destination));
  if (inside(source, destination) || inside(destination, source)) throw new Error('Runtime source and destination must not overlap');
  const { links: sourceLinks } = await auditRuntimeLinks(source, { allowAbsoluteLinks: dereference });
  const workaPlan = await planCanonicalWorka(source);
  const archives = await installedArchiveInputs(source, sourceLinks);
  const omitted = new Set(archives.map(item => resolve(source, item.path)));
  if (dereference && workaPlan?.alias) omitted.add(workaPlan.alias);
  await mkdir(dirname(destination), { recursive: true });
  await cp(source, destination, { recursive: true, dereference, verbatimSymlinks: !dereference,
    filter: path => basename(path) !== '.DS_Store' && !omitted.has(resolve(path)) });
  const packages = resolve(destination, 'packages');
  if (await maybeStat(packages) && !(await readdir(packages)).length) await rm(packages, { recursive: true });
  const mappedLinks = dereference ? [] : sourceLinks.map(item => ({
    path: resolve(destination, relative(source, item.path)),
    link: item.link,
    target: resolve(destination, relative(source, item.target)),
  }));
  const canonicalWorka = workaPlan ? await canonicalizeWorkaCopy(destination, mappedLinks) : undefined;
  if (canonicalWorka) await assertCanonicalWorka(destination);
  // This counts the second package the old Windows copier would materialize,
  // before deduplication. Relative aliases on Mac do not count as file bytes.
  const measureWorkaBeforeDedupe = dereference && workaPlan?.alias
    ? (await measureTree(resolve(destination, canonicalWorka.path))).fileBytes : 0;
  const pruned = await pruneRuntimePayload(destination);
  const dependencies = await deduplicateRuntimeDependencies(destination);
  const dateFnsBundle = await bundleNoteDateFns(destination);
  const spectrumBundle = await bundleNoteSpectrum(destination);
  await reduceRuntimeStartupWork(destination);
  const runtimeEntryBundle = await bundleRuntimeEntries(destination);
  const optionalTunnel = await makeTunnelOptional(destination);
  await syncShippedRuntimeLock(destination, { archives, dependencies, canonicalWorka, prunedPackages: pruned.removedPackages });
  return { format: 1, archives, dependencies, pruned, dateFnsBundle, spectrumBundle, runtimeEntryBundle, optionalTunnel, canonicalWorka, avoidedWorkaFileBytes: measureWorkaBeforeDedupe,
    removedFileBytes: [...archives, ...dependencies].reduce((sum, item) => sum + item.bytes, 0) + pruned.removedBytes,
    runtime: await measureTree(destination) };
}
