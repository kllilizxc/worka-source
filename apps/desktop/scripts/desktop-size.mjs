/** Final artifact accounting. This never alters the application or its signatures. */
import { lstat, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { inside, measureTree } from './runtime-payload.mjs';

const artifactKind = name => name.endsWith('.dmg') ? 'dmg' : name.endsWith('.zip') ? 'zip' : name.endsWith('.exe') ? 'nsis' : undefined;
const size = value => Number.isSafeInteger(value) && value >= 0;

export const DESKTOP_SIZE_BUDGET = Object.freeze({
  maxAppFileBytes: 820_000_000,
  maxRuntimeFileBytes: 540_000_000,
  maxAppFiles: 51_000,
  maxTypicalUpdateBytes: 22_000_000,
});

export async function measureTypicalUpdate(runtimePath) {
  let fileBytes = 0, files = 0;
  for (const rel of ['release.json', 'node_modules/@realiz3r/worka/package.json']) {
    const info = await lstat(resolve(runtimePath, rel)).catch(error => { if (error.code !== 'ENOENT') throw error; return undefined; });
    if (info?.isFile()) { fileBytes += info.size; files += 1; }
  }
  const distPath = resolve(runtimePath, 'node_modules/@realiz3r/worka/dist');
  const distInfo = await lstat(distPath).catch(error => { if (error.code !== 'ENOENT') throw error; return undefined; });
  if (distInfo?.isDirectory()) {
    const { readdir } = await import('node:fs/promises');
    for (const name of await readdir(distPath)) {
      const full = resolve(distPath, name);
      const info = await lstat(full);
      if (info.isFile()) {
        fileBytes += info.size;
        files += 1;
      } else if (info.isDirectory() && name === 'web') {
        const webTree = await measureTree(full);
        fileBytes += webTree.fileBytes;
        files += webTree.files;
      }
    }
  }
  return { fileBytes, files };
}

/** Fail the build when the packaged App exceeds the release size budget. */
export function assertDesktopSizeBudget(report, budget = DESKTOP_SIZE_BUDGET) {
  if (!report?.app || !report?.runtime || !report?.typicalUpdate) {
    throw new Error('Desktop size budget check requires app, runtime and typicalUpdate measurements');
  }
  const violations = [];
  if (size(budget.maxAppFileBytes) && report.app.fileBytes > budget.maxAppFileBytes) {
    violations.push(`app.fileBytes ${report.app.fileBytes} > ${budget.maxAppFileBytes}`);
  }
  if (size(budget.maxRuntimeFileBytes) && report.runtime.fileBytes > budget.maxRuntimeFileBytes) {
    violations.push(`runtime.fileBytes ${report.runtime.fileBytes} > ${budget.maxRuntimeFileBytes}`);
  }
  if (size(budget.maxAppFiles) && report.app.files > budget.maxAppFiles) {
    violations.push(`app.files ${report.app.files} > ${budget.maxAppFiles}`);
  }
  if (size(budget.maxTypicalUpdateBytes) && report.typicalUpdate.fileBytes > budget.maxTypicalUpdateBytes) {
    violations.push(`typicalUpdate.fileBytes ${report.typicalUpdate.fileBytes} > ${budget.maxTypicalUpdateBytes}`);
  }
  if (violations.length) {
    throw new Error(`Desktop size budget exceeded: ${violations.join(', ')}`);
  }
  return true;
}

/** Reports can only be compared within the same platform, architecture, edition and format. */
export function compareDesktopSize(previous, current) {
  if (previous?.format !== 1 || current?.format !== 1) throw new Error('Unsupported desktop size report');
  for (const key of ['platform', 'arch', 'edition']) {
    if (!current[key] || previous[key] !== current[key]) throw new Error(`Desktop size baseline differs in ${key}`);
  }
  const change = (before, after) => {
    if (!size(before) || !size(after)) throw new Error('Invalid byte count in desktop size report');
    return { before, after, savedBytes: before - after, savedFraction: before ? (before - after) / before : null };
  };
  const indexed = values => {
    const result = new Map();
    if (!Array.isArray(values)) throw new Error('Missing downloads in desktop size report');
    for (const item of values) {
      if (!['dmg', 'zip', 'nsis'].includes(item.kind) || result.has(item.kind) || !size(item.bytes)) throw new Error('Ambiguous download format in desktop size report');
      result.set(item.kind, item);
    }
    return result;
  };
  const before = indexed(previous.downloads), after = indexed(current.downloads);
  const result = {
    baselineVersion: previous.version,
    appFileBytes: change(previous.app?.fileBytes, current.app?.fileBytes),
    runtimeFileBytes: change(previous.runtime?.fileBytes, current.runtime?.fileBytes),
    downloads: [...after].filter(([kind]) => before.has(kind)).map(([kind, item]) => ({ kind, ...change(before.get(kind).bytes, item.bytes) })),
  };
  if (size(previous.app?.files) && size(current.app?.files)) result.appFiles = change(previous.app.files, current.app.files);
  if (size(previous.runtime?.files) && size(current.runtime?.files)) result.runtimeFiles = change(previous.runtime.files, current.runtime.files);
  if (size(previous.typicalUpdate?.fileBytes) && size(current.typicalUpdate?.fileBytes)) {
    result.typicalUpdateBytes = change(previous.typicalUpdate.fileBytes, current.typicalUpdate.fileBytes);
  }
  return result;
}

export async function measureDesktopBudgetTarget(appPath) {
  const app = await realpath(appPath);
  const runtimePath = resolve(app, app.endsWith('.app') ? 'Contents/Resources/runtime' : 'resources/runtime');
  return {
    app: await measureTree(app),
    runtime: await measureTree(runtimePath),
    typicalUpdate: await measureTypicalUpdate(runtimePath),
  };
}

/** Call only after native package verification and signing have finished. */
export async function writeDesktopSizeReport({ appPath, artifacts, outputDirectory, baselinePath } = {}) {
  const app = await realpath(appPath);
  const runtimePath = resolve(app, app.endsWith('.app') ? 'Contents/Resources/runtime' : 'resources/runtime');
  const release = JSON.parse(await readFile(resolve(runtimePath, 'release.json'), 'utf8'));
  if (!['darwin', 'win32'].includes(release.platform) || !['arm64', 'x64'].includes(release.arch)
    || !['internal', 'external'].includes(release.edition) || typeof release.version !== 'string') throw new Error('Missing desktop release identity');
  // The packager already created output; never create directories inside a signed App.
  const output = await realpath(outputDirectory);
  if (inside(app, output)) throw new Error('Size reports must be outside the signed application');
  const downloads = [], kinds = new Set();
  for (const input of [...new Set(artifacts.map(path => resolve(path)))].sort()) {
    const kind = artifactKind(input);
    if (!kind) continue; // Not a second download: blockmaps, checksum files and metadata.
    const info = await lstat(input);
    const artifact = await realpath(input);
    if (!info.isFile() || info.isSymbolicLink() || !info.size || dirname(artifact) !== output) throw new Error('Download is not a final artifact in the output directory');
    if (kinds.has(kind)) throw new Error(`More than one ${kind} artifact from this build`);
    kinds.add(kind);
    downloads.push({ file: basename(input), kind, bytes: info.size });
  }
  if (!downloads.length) throw new Error('No final desktop downloads to measure');
  const report = { format: 1, version: release.version, edition: release.edition, platform: release.platform, arch: release.arch,
    definition: 'Regular-file bytes for installed trees; actual file lengths for each alternative download. Excludes user data, optional downloaded agents, filesystem allocation and peak update space.',
    app: await measureTree(app), runtime: await measureTree(runtimePath), typicalUpdate: await measureTypicalUpdate(runtimePath), downloads };
  if (baselinePath) report.comparison = compareDesktopSize(JSON.parse(await readFile(baselinePath, 'utf8')), report);
  const target = resolve(output, `desktop-size-${release.platform}-${release.arch}-${release.edition}.json`);
  const temporary = target + '.tmp';
  try {
    await writeFile(temporary, JSON.stringify(report, null, 2) + '\n');
    await rename(temporary, target);
  } finally { await rm(temporary, { force: true }); }
  return { path: target, report };
}

/** Non-fatal reporting wrapper for packaging: never fail an already signed build on report/baseline mismatches. */
export async function reportDesktopSize(options = {}, { warn = console.warn, log = console.log } = {}) {
  try {
    let result;
    try {
      result = await writeDesktopSizeReport(options);
    } catch (error) {
      if (!options.baselinePath) throw error;
      warn('DESKTOP_SIZE_REPORT_WARNING', error instanceof Error ? error.message : String(error));
      result = await writeDesktopSizeReport({ ...options, baselinePath: undefined });
    }
    const { path, report } = result;
    log('DESKTOP_SIZE_REPORT', path, JSON.stringify({
      appFileBytes: report.app.fileBytes,
      appFiles: report.app.files,
      runtimeFileBytes: report.runtime.fileBytes,
      runtimeFiles: report.runtime.files,
      typicalUpdateBytes: report.typicalUpdate.fileBytes,
      typicalUpdateFiles: report.typicalUpdate.files,
      downloads: report.downloads,
      comparison: report.comparison,
    }));
    return result;
  } catch (error) {
    warn('DESKTOP_SIZE_REPORT_WARNING', error instanceof Error ? error.message : String(error));
    return undefined;
  }
}
