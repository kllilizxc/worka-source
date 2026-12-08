/** Node provides the SQLite version used by Worka. */
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
const result = spawnSync('node', [resolve(import.meta.dir, 'snapshot-cli.mjs'), ...process.argv.slice(2)], { stdio: 'inherit', env: process.env });
process.exit(result.status ?? 1);
