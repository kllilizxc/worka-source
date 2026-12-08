import { renameSync } from 'node:fs';
import { lstat, mkdir, readdir, realpath, rm } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';

const sourceDirectories = new Set(['src', 'sdk', 'scripts', 'plugins', 'templates', 'skills', 'vendor', 'apps', 'docs', 'design', 'tests', 'node_modules', '.git', '.agents', '.codex']);
const within = (parent: string, child: string) => {
  const path = relative(parent, child);
  return !path || (!isAbsolute(path) && path.split(/[\\/]/)[0] !== '..');
};

async function validateCoreBuildOutput(root: string, output: string): Promise<void> {
  if (within(output, root)) throw new Error('Build output cannot be the repository or its ancestor');
  const first = relative(root, output).split(/[\\/]/)[0]!;
  if (within(root, output) && sourceDirectories.has(first)) throw new Error('Build output cannot replace a source directory');
  // Reject aliases into source or unrelated user data, including symlinked parents.
  for (let current = output; ; current = dirname(current)) {
    try {
      const stat = await lstat(current);
      if (stat.isSymbolicLink()) throw new Error('Build output cannot use a symlink');
      if (!stat.isDirectory()) throw new Error('Build output must be a directory');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (current === root || dirname(current) === current) break;
  }
}

/** Only the dedicated default dist is replaceable. Alternate output must be new or empty. */
export async function prepareCoreBuildOutput(root: string, output: string): Promise<void> {
  root = await realpath(root);
  output = resolve(output);
  await validateCoreBuildOutput(root, output);
  if (output === resolve(root, 'dist')) {
    await rm(output, { recursive: true, force: true });
  } else {
    try {
      if ((await readdir(output)).length) throw new Error('Alternate build output must be new or empty');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  await mkdir(output, {recursive:true});
}

/** Keep the complete published development runtime available during compilation. */
export async function publishDevelopmentBuild(root: string, build: (staging: string, retainedWeb: string) => Promise<void>): Promise<void> {
  root = await realpath(root);
  const output = resolve(root, 'dist');
  await validateCoreBuildOutput(root, output);
  const staging = resolve(root, '.tmp', `build-${crypto.randomUUID()}`);
  const previous = staging + '-previous';
  await prepareCoreBuildOutput(root, staging);
  try {
    await build(staging, resolve(output, 'web'));

    // Keep both renames in the same synchronous turn and restore the previous
    // runtime if the candidate cannot be moved into place.
    let hadOutput = true;
    try { renameSync(output, previous); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      hadOutput = false;
    }
    try { renameSync(staging, output); }
    catch (error) {
      if (hadOutput) renameSync(previous, output);
      throw error;
    }
    if (hadOutput) await rm(previous, { recursive: true, force: true });
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
