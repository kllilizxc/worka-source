import { createRequire } from 'node:module';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NOTE_RUNTIME_MODULES } from '../src/note-runtime-contract';
import { NOTE_ABI } from '../sdk/runtime/src/contracts';

export interface SdkSurface {
  abi: number;
  modules: Record<string, string[]>;
  majors: Record<string, number>;
}

const require = createRequire(import.meta.url);
const packageNames = ['react', 'react-router', 'radix-ui', 'recharts', 'lucide-react', 'zod'] as const;
const snapshotPath = fileURLToPath(new URL('../sdk/surface.json', import.meta.url));

/** Probe the same SDK module entry points exposed by the shared note runtime. */
export async function currentSdkSurface(): Promise<SdkSurface> {
  const modules: Record<string, string[]> = {};
  // Shared runtime facades use `export *`, which omits default exports.
  const names = Object.keys(NOTE_RUNTIME_MODULES).filter(name => name.startsWith('@dsh-workbench/') || name.startsWith('@realiz3r/worka-runtime') || name.startsWith('@realiz3r/worka-react') || name.startsWith('@realiz3r/worka-ui')).sort();
  for (const name of names) {
    const entry = await import(name);
    modules[name] = Object.keys(entry).filter(key => key !== 'default' && key !== '__esModule').sort();
  }
  const majors: Record<string, number> = {};
  for (const name of packageNames) {
    const { version } = require(`${name}/package.json`) as { version: string };
    const match = /^(\d+)\./.exec(version);
    if (!match) throw new Error(`Cannot read major version for ${name}: ${version}`);
    majors[name] = Number(match[1]);
  }
  return { abi: NOTE_ABI, modules, majors };
}

/** Additions are safe; a missing entry/export or changed dependency major is not. */
export function sdkSurfaceErrors(expected: SdkSurface, current: SdkSurface): string[] {
  const errors: string[] = [];
  if (expected.abi !== current.abi) errors.push(`SDK surface ABI ${expected.abi} does not match current ABI ${current.abi}; review the breaking changes and rebuild the catalog before updating the snapshot`);
  for (const [name, exports] of Object.entries(expected.modules)) {
    const found = current.modules[name];
    if (!found) { errors.push(`Shared runtime module removed: ${name}`); continue; }
    const present = new Set(found);
    for (const item of exports) if (!present.has(item)) errors.push(`Shared runtime export removed: ${name} ${item}`);
  }
  for (const [name, major] of Object.entries(expected.majors)) {
    if (current.majors[name] !== major) errors.push(`Shared runtime major changed: ${name} ${major} -> ${current.majors[name] ?? 'missing'}`);
  }
  return errors;
}

export async function readSdkSurface(): Promise<SdkSurface> {
  return JSON.parse(await readFile(snapshotPath, 'utf8')) as SdkSurface;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const ordinary = args.length === 0 || args.length === 1 && ['--write', '--show-breaking'].includes(args[0]!);
  const finalize = args.length === 5 && args[0] === '--write' && args[1] === '--finalize-abi';
  if (!ordinary && !finalize) throw new Error('Usage: bun scripts/sdk-surface.ts [--write | --show-breaking | --write --finalize-abi <review.json> <manifest.json> <catalog.jsonl>]');
  const current = await currentSdkSurface();
  if (args[0] === '--show-breaking') {
    const { breakingSurfaceReview } = await import('./sdk-surface-finalize');
    console.log(JSON.stringify(breakingSurfaceReview(await readSdkSurface(), current), null, 2));
  } else if (args.includes('--write')) {
    // Recording additions must never silently bless a removed export or major bump.
    const previous = await readSdkSurface();
    if (finalize) {
      const { verifyFinalization } = await import('./sdk-surface-finalize');
      await verifyFinalization(previous, current, args[2]!, args[3]!, args[4]!);
    } else {
      if (previous.abi !== current.abi) throw new Error('Keep the previous ABI snapshot until the catalog is rebuilt and breaking changes are finalized');
      const errors = sdkSurfaceErrors(previous, current);
      if (errors.length) throw new Error(errors.join('\n'));
    }
    await writeFile(snapshotPath, JSON.stringify(current, null, 2) + '\n');
    console.log(`Wrote ${resolve(snapshotPath)}`);
  } else {
    const errors = sdkSurfaceErrors(await readSdkSurface(), current);
    if (errors.length) { console.error(errors.join('\n')); process.exitCode = 1; }
    else console.log(`SDK surface matches ABI ${current.abi}`);
  }
}
