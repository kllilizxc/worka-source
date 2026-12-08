import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { RuntimeTarget } from '../src/runtime/prebuilt-dependencies';

/** Validate native publications against the actual backend Node, never Bun's ABI. */
export async function nodeRuntimeTarget(command = process.env.WORKA_VALIDATION_NODE ?? 'node'): Promise<RuntimeTarget> {
  const { stdout } = await promisify(execFile)(command, ['-e', `
    if (process.versions.bun || !process.versions.modules) throw Error('Native publication validation requires Node');
    const libc = process.platform === 'linux' ? (process.report.getReport().header.glibcVersionRuntime ? 'glibc' : 'musl') : undefined;
    console.log(JSON.stringify({platform:process.platform,arch:process.arch,nodeAbi:process.versions.modules,...(libc ? {libc} : {})}));
  `]);
  return JSON.parse(stdout);
}
