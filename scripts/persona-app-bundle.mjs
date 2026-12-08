import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// The shell, host and persistence worker bytes define the app used by a run.
// A changed source bundle must not silently be used to restore its snapshots.
export function personaAppFingerprint(app) {
  const files = [
    'Contents/Info.plist', 'Contents/Resources/app.asar', 'Contents/Resources/runtime/release.json',
    'Contents/Resources/runtime/node_modules/@realiz3r/worka/dist/plugin.js',
    'Contents/Resources/runtime/node_modules/@realiz3r/worka/dist/record-worker-runtime.js',
    'Contents/Resources/runtime/node_modules/@realiz3r/worka/dist/execution-worker-runtime.js',
    'Contents/Resources/runtime/node_modules/relay-dsh-plugin-codex/package.json',
    'Contents/Resources/runtime/node_modules/relay-dsh-plugin-codex/lib/host-plugin.js',
  ];
  const hash = createHash('sha256');
  for (const file of files) hash.update(file).update('\0').update(readFileSync(join(app,file)));
  return hash.digest('hex');
}
