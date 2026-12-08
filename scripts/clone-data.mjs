/** Copy a live Worka data directory. See clone-data-lib.mjs for the shared implementation. */
import { resolve, basename } from 'node:path';
import { cloneData } from './clone-data-lib.mjs';

const args = process.argv.slice(2);
const patchFlag = args.indexOf('--patch');
const patch = patchFlag >= 0 ? resolve(args.splice(patchFlag, 2)[1] ?? '') : undefined;
const [from, to] = args.map(path => path && resolve(path));
if (!from || !to) { console.error('usage: node scripts/clone-data.mjs <data dir> <new data dir> [--patch <patch file>]'); process.exit(1); }
try {
  const { rows, files } = await cloneData(from, to, { patch });
  if (patch) console.log(`patch: ${to}.patch.yml`);
  console.log(`cloned ${from} -> ${to} (${rows} database rows and ${files} files now point at ${basename(to)})`);
} catch (error) { console.error(error.message); process.exit(1); }
