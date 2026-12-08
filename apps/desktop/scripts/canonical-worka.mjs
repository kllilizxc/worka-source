/** One physical Worka package in a distribution. Preparation inputs stay unchanged. */
import { lstat, mkdir, readFile, readdir, readlink, realpath, rename, rm, symlink } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';

export const WORKA_PACKAGE_PATH = 'node_modules/@realiz3r/worka';
export const inside = (root, path) => {
  const child = relative(root, path);
  return child === '' || child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child);
};
export async function maybeStat(path) {
  try { return await lstat(path); }
  catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
}
async function packageManifest(path) {
  const value = JSON.parse(await readFile(resolve(path, 'package.json'), 'utf8'));
  if (value.name !== '@realiz3r/worka') throw new Error('The bundled Worka package has the wrong identity');
  return value;
}

/** A copied npm link must not expand Worka into a second physical package on Windows.
 * Only an exact internal alias is suppressed; conflicting directories fail before copying. */
export async function planCanonicalWorka(runtime) {
  runtime = await realpath(runtime);
  const staged = resolve(runtime, 'worka'), canonical = resolve(runtime, WORKA_PACKAGE_PATH);
  const stagedInfo = await maybeStat(staged), canonicalInfo = await maybeStat(canonical);
  if (!stagedInfo && !canonicalInfo) return undefined;
  // Check parent directories too; an alias in the package scope could otherwise
  // redirect either the copy destination or the canonical package itself.
  for (const directory of [resolve(runtime, 'node_modules'), dirname(canonical)]) {
    const entry = await maybeStat(directory);
    if (entry && (!entry.isDirectory() || entry.isSymbolicLink())) throw new Error('Canonical Worka parents must be real directories');
  }
  // Moving into a scoped package adds this ancestor to Node's lookup path.
  // It must not introduce a different dependency binding than staging had.
  if (await maybeStat(resolve(runtime, 'node_modules/@realiz3r/node_modules'))) {
    throw new Error('Canonical Worka scope contains a shadow dependency tree');
  }
  if (!stagedInfo) {
    if (!canonicalInfo.isDirectory() || canonicalInfo.isSymbolicLink()) throw new Error('Canonical Worka must be a real package directory');
    await packageManifest(canonical);
    return undefined;
  }
  if (!stagedInfo.isDirectory() || stagedInfo.isSymbolicLink()) throw new Error('Staged Worka must be a real package directory');
  await packageManifest(staged);
  if (canonicalInfo && (!canonicalInfo.isSymbolicLink() || await realpath(canonical) !== staged)) {
    throw new Error('Prepared Worka has conflicting physical packages');
  }
  return { alias: canonicalInfo ? canonical : undefined };
}

/** Relocate a freshly copied staging directory, then retarget internal relative links.
 * Called before dependency deduplication, resource audits and application signing. */
export async function canonicalizeWorkaCopy(runtime, precollectedLinks) {
  runtime = await realpath(runtime);
  const staged = resolve(runtime, 'worka'), canonical = resolve(runtime, WORKA_PACKAGE_PATH);
  const stagedInfo = await maybeStat(staged);
  if (!stagedInfo) return undefined;
  if (!stagedInfo.isDirectory() || stagedInfo.isSymbolicLink()) throw new Error('Copied Worka staging directory is not a real directory');
  await packageManifest(staged);
  const canonicalInfo = await maybeStat(canonical);
  if (canonicalInfo && (!canonicalInfo.isSymbolicLink() || await realpath(canonical) !== staged)) {
    throw new Error('Canonical Worka destination must be absent or the exact staging alias');
  }
  const map = path => inside(staged, path) ? resolve(canonical, relative(staged, path)) : path;
  const links = [];
  const considerLink = async (path, value, resolvedTarget) => {
    if (path === canonical) return;
    const target = resolve(dirname(path), value);
    const actual = resolvedTarget ?? await realpath(path);
    if (isAbsolute(value) || !inside(runtime, target) || !inside(runtime, actual)) {
      throw new Error('Copied runtime contains an external or absolute link');
    }
    // Keep lexical link targets rather than collapsing aliases. Intermediate
    // aliases are retargeted in the same pass, preserving their own identity.
    const destination = map(path), next = relative(dirname(destination), map(target)) || '.';
    if (next !== value) links.push({ path: destination, value: next });
  };
  if (precollectedLinks) {
    for (const item of precollectedLinks) await considerLink(item.path, item.link, item.target);
  } else {
    async function inspect(directory) {
      for (const name of await readdir(directory)) {
        const path = resolve(directory, name), entry = await lstat(path);
        if (entry.isDirectory()) await inspect(path);
        else if (entry.isSymbolicLink()) await considerLink(path, await readlink(path));
      }
    }
    await inspect(runtime);
  }
  for (const directory of [resolve(runtime, 'node_modules'), dirname(canonical)]) {
    const entry = await maybeStat(directory);
    if (entry && (!entry.isDirectory() || entry.isSymbolicLink())) throw new Error('Canonical Worka parents must be real directories');
  }
  await mkdir(dirname(canonical), { recursive: true });
  if (canonicalInfo) await rm(canonical);
  await rename(staged, canonical);
  for (const link of links) {
    await rm(link.path);
    await symlink(link.value, link.path);
  }
  return { path: WORKA_PACKAGE_PATH, rewrittenLinks: links.length };
}

/** Final distribution assertion, deliberately separate from preparation-tree checks. */
export async function assertCanonicalWorka(runtime) {
  runtime = await realpath(runtime);
  if (await maybeStat(resolve(runtime, 'worka'))) throw new Error('A second Worka staging path must not ship');
  for (const part of ['node_modules', 'node_modules/@realiz3r', WORKA_PACKAGE_PATH]) {
    const entry = await maybeStat(resolve(runtime, part));
    if (!entry?.isDirectory() || entry.isSymbolicLink()) throw new Error('The distribution requires one real canonical Worka package');
  }
  if (await maybeStat(resolve(runtime, 'node_modules/@realiz3r/node_modules'))) throw new Error('Canonical Worka scope contains a shadow dependency tree');
  return packageManifest(resolve(runtime, WORKA_PACKAGE_PATH));
}
