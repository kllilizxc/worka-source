/** Optional launchd helper for an explicitly selected, preview-only Colima profile. */
import {spawnSync} from 'node:child_process';
import {mkdirSync, readFileSync, writeFileSync, existsSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

function command(args: string[], timeout: number) {
  const result = spawnSync('colima', args, {encoding: 'utf8', timeout});
  return {ok: result.status === 0, detail: [result.stdout, result.stderr, result.error?.message].filter(Boolean).join('\n')};
}

export function checkPreviewEngine({profile, stateDir, run = command, now = Date.now(), log = console.error}: {profile: string; stateDir: string; run?: typeof command; now?: number; log?: (message: string) => void}) {
  if (!profile || profile === 'default' || !stateDir) throw Error('An explicit preview-only profile and state directory are required');
  const probe = run(['ssh', '--profile', profile, '--', 'sh', '-c', 'iptables --version >/dev/null'], 20_000);
  if (probe.ok) return 'healthy';
  // Do not reboot on permission, configuration, connectivity or arbitrary timeouts.
  // The guest itself must report a failed filesystem read/exec.
  if (/input\/output error/i.test(probe.detail)) {
    mkdirSync(stateDir, {recursive: true});
    const receipt = join(stateDir, 'last-recovery');
    const last = existsSync(receipt) ? Number(readFileSync(receipt, 'utf8')) : 0;
    if (last && now - last < 15 * 60_000) {log('Preview engine I/O failure persists; recovery is cooling down'); return 'cooldown';}
    writeFileSync(receipt, String(now), {mode: 0o600});
    log('Preview engine guest I/O failure; restarting the dedicated profile');
    const stopped = run(['stop', '--profile', profile], 90_000);
    if (!stopped.ok) throw Error(`Preview engine stop failed: ${stopped.detail}`);
  } else {
    const status = run(['status', '--profile', profile], 20_000);
    if (status.ok) throw Error(`Preview engine guest probe failed: ${probe.detail}`);
  }
  const started = run(['start', '--profile', profile, '--activate=false', '--save-config=false'], 240_000);
  if (!started.ok) throw Error(`Preview engine start failed: ${started.detail}`);
  const verified = run(['ssh', '--profile', profile, '--', 'sh', '-c', 'iptables --version >/dev/null'], 20_000);
  if (!verified.ok) throw Error(`Preview engine remains unhealthy: ${verified.detail}`);
  return 'recovered';
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {checkPreviewEngine({profile: process.argv[2] ?? '', stateDir: process.argv[3] ?? ''});}
  catch (error) {console.error(String(error)); process.exitCode = 1;}
}
