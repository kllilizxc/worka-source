import { getEnvironmentData, setEnvironmentData } from 'node:worker_threads';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import type { Context } from '@deepseek-ai/cordis';

export const NATIVE_WORKER_BOOTSTRAP = 'worka-native-persistence:worker-bootstrap';
function hostBootstrap() {
  const require = createRequire(import.meta.url);
  const host = createRequire(require.resolve('@deepseek-ai/dsh/package.json'));
  return pathToFileURL(host.resolve('@deepseek-ai/dsh-app-boot/worker/profile-resolution-bootstrap')).href;
}

/** Harness owns the resolution table; workers load its public bootstrap before any external host import. */
export function registerNativeWorkerResolution(ctx: Pick<Context, 'effect'>,
  bootstrap = hostBootstrap()) {
  ctx.effect(() => {
    const previous = getEnvironmentData(NATIVE_WORKER_BOOTSTRAP);
    setEnvironmentData(NATIVE_WORKER_BOOTSTRAP, bootstrap);
    return () => setEnvironmentData(NATIVE_WORKER_BOOTSTRAP, previous);
  }, 'worka-native-persistence: worker resolution');
}

/** Delay the CJS body's requires until the inherited Harness resolver is installed. */
export function nativeWorkerEntry(body: string) {
  return `const bootstrap = require('node:worker_threads').getEnvironmentData(${JSON.stringify(NATIVE_WORKER_BOOTSTRAP)});\n(async () => { if (bootstrap) await import(bootstrap); require(${JSON.stringify(body)}); })().catch(error => { setImmediate(() => { throw error; }); });\n`;
}
