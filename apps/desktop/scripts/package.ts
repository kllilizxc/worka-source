import { resolve } from 'node:path';
import { runtimeNodeExecutable, runtimeEnvironment } from '../src/platform';

const desktop = resolve(import.meta.dir, '..');
const runtime = resolve(desktop, '.runtime');
const child = Bun.spawn([runtimeNodeExecutable(runtime), resolve(desktop, 'scripts/package.mjs')], {
  cwd: desktop, env: { ...runtimeEnvironment(runtime), ELECTRON_RUN_AS_NODE: '1' }, stdout: 'inherit', stderr: 'inherit',
});
process.exitCode = await child.exited;
