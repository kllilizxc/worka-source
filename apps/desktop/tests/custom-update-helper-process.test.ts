import { afterAll, expect, test as bunTest } from 'bun:test';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// The real helper runs in a separate Bun process. The two tiny test Apps are
// executable scripts, never an installed Worka or a personal profile.
const helper = resolve(import.meta.dir, '../src/app-update-helper.ts');
const recovery = resolve(import.meta.dir, '../src/custom-app-recovery.ts');
const test = process.platform === 'darwin' ? bunTest : bunTest.skip;
const compileDir = await mkdtemp(join(tmpdir(), 'worka-helper-swap-'));
const swapBinary = join(compileDir, 'app-update-swap');
if (process.platform === 'darwin') {
  const compile = Bun.spawnSync(['/usr/bin/cc', '-DWORKA_TESTING', '-DWORKA_TEST_GATE="/private"', '-DWORKA_TEST_LIFE="/private/var"', resolve(import.meta.dir, '../src/app-update-swap.c'), '-o', swapBinary]);
  if (compile.exitCode !== 0) throw new Error(`Cannot compile native swap fixture: ${compile.stderr.toString()}`);
}
afterAll(async () => { await rm(compileDir, { recursive: true, force: true }); });
async function fixture(edition: 'internal' | 'external', behavior: 'healthy' | 'failed' | 'missing' | 'hang' | 'started' | 'late-commit' | 'commit-exit') {
  const base = await mkdtemp(join(tmpdir(), 'worka-helper-process-'));
  const target = join(base, 'Worka.app'), staging = join(base, '.worka-update-fixture');
  const candidate = join(staging, 'Worka.app'), backup = candidate, swap = join(staging, 'app-update-swap');
  const root = join(base, 'data'), journal = join(root, 'worka-maintenance.json');
  const roundId = ['late-commit', 'commit-exit'].includes(behavior) ? '12345678-1234-1234-1234-123456789abc' : undefined;
  const file = join(staging, 'transaction.json');
  await Promise.all([mkdir(join(target, 'Contents/MacOS'), { recursive: true }), mkdir(join(candidate, 'Contents/MacOS'), { recursive: true }), mkdir(root, { recursive: true })]);
  await Promise.all([mkdir(join(target, 'Contents/Resources/runtime'), { recursive: true }), mkdir(join(candidate, 'Contents/Resources/runtime'), { recursive: true })]);
  await writeFile(join(target, 'Contents/Resources/runtime/release.json'), JSON.stringify({version:'1.0.0',edition}));
  await writeFile(join(candidate, 'Contents/Resources/runtime/release.json'), JSON.stringify({version:'1.2.0',edition}));
  await copyFile(swapBinary, swap);
  const old = join(target, 'Contents/MacOS/Worka'), next = join(candidate, 'Contents/MacOS/Worka');
  await writeFile(old, '#!/bin/sh\nif [ -n "$ELECTRON_RUN_AS_NODE$WORKA_UPDATE_CANDIDATE_TOKEN$WORKA_UPDATE_GATE_FD$WORKA_UPDATE_LIFE_FD" ]; then exit 1; fi\nprintf old > "$WORKA_DESKTOP_DATA_DIR/old-started"\n'); await chmod(old, 0o755);
  if (behavior !== 'missing') {
    const commit = `def commit_candidate(signum=None,frame=None):
 directory=os.path.join(root,'update-rounds');os.makedirs(directory,exist_ok=True)
 path=os.path.join(directory,${JSON.stringify(roundId ?? '')}+'.commit.json')
 f=open(path+'.tmp','w');json.dump({'format':1,'roundId':${JSON.stringify(roundId ?? '')},'version':'1.2.0','edition':edition,'at':int(time.time()*1000)},f);f.flush();os.fsync(f.fileno());f.close();os.replace(path+'.tmp',path)
 fd=os.open(directory,os.O_RDONLY);os.fsync(fd);os.close(fd)
 os._exit(0)
`;
    const action = behavior === 'late-commit' ? `${commit}signal.signal(signal.SIGTERM,commit_candidate)
time.sleep(30)` : behavior === 'commit-exit' ? `${commit}commit_candidate()` : behavior === 'healthy' ? `os.unlink(journal)
adopt.stdin.close();os.close(gate);os.close(life)
time.sleep(.3)
open(os.path.join(root,'candidate-exited'),'w').write('done')` : behavior === 'failed' ? `atomic(journal,{'failed':True})` : behavior === 'started' ? `atomic(journal,{'kind':'app','started':True,'plan':{'version':'1.2.0','edition':edition}})
open(os.path.join(root,'candidate-pid'),'w').write(str(os.getpid()))
time.sleep(30)` : 'time.sleep(30)';
    await writeFile(next, `#!/usr/bin/python3
import json,os,signal,subprocess,time
staging=${JSON.stringify(staging)}
root=${JSON.stringify(root)}
journal=${JSON.stringify(journal)}
swap=${JSON.stringify(swap)}
edition=${JSON.stringify(edition)}
pid=os.getpid()
token=os.environ['WORKA_UPDATE_CANDIDATE_TOKEN']
def atomic(path,value):
 tmp=path+'.tmp';open(tmp,'w').write(json.dumps(value));os.replace(tmp,path)
open(os.path.join(root,'candidate-started'),'w').write('candidate')
gate=int(os.environ['WORKA_UPDATE_GATE_FD'])
life=int(os.environ['WORKA_UPDATE_LIFE_FD'])
os.fstat(gate);os.fstat(life)
def remap():
 os.dup2(gate,3);os.dup2(life,4)
verify=subprocess.Popen([swap,'VERIFY'],stdin=subprocess.PIPE,stdout=subprocess.PIPE,pass_fds=(gate,life),preexec_fn=remap)
if verify.stdout.readline()!=b'READY\\n':raise SystemExit('verify lock failed')
verify.stdin.close();verify.wait()
adopt=subprocess.Popen([swap,'ADOPT'],stdin=subprocess.PIPE,stdout=subprocess.PIPE,pass_fds=(gate,life),preexec_fn=remap)
if adopt.stdout.readline()!=b'READY\\n':raise SystemExit('adopt lock failed')
coordinator=subprocess.Popen([swap,'CANDIDATE'],stdin=subprocess.PIPE,stdout=subprocess.PIPE)
if coordinator.stdout.readline()!=b'READY\\n':raise SystemExit('candidate shared lock failed')
atomic(os.path.join(staging,'candidate-shared.json'),{'candidatePid':pid,'candidateToken':token})
${action}
`); await chmod(next, 0o755);
  }
  await writeFile(journal, JSON.stringify({ kind: 'app', started: false, ...(roundId ? {roundId,commitFormat:1} : {}), plan: { version: '1.2.0', edition } }));
  const parent = Bun.spawn(['/bin/sleep', '30'], { stdout: 'ignore', stderr: 'ignore' });
  await writeFile(file, JSON.stringify({ target, candidate, backup, swap, journal, pid: parent.pid, version: '1.2.0', edition, root, ...(roundId ? {roundId} : {}) }));
  const stopParent = async () => { parent.kill(); await parent.exited; };
  const start = (failCleanup = false) => {
    const cleanup = failCleanup ? `,removeStaging:async path=>{await (await import('node:fs/promises')).rm(path+'/Worka.app/Contents/MacOS/Worka');throw Error('simulated cleanup failure')}` : '';
    const source = `import {runTransaction} from ${JSON.stringify(helper)}; await runTransaction(${JSON.stringify(file)}, {waitMs:500,healthMs:1200,pollMs:40${cleanup}});`;
    return Bun.spawn([process.execPath, '-e', source], { stdout: 'pipe', stderr: 'pipe', env: {...process.env,ELECTRON_RUN_AS_NODE:'1',WORKA_UPDATE_CANDIDATE_TOKEN:'stale',WORKA_UPDATE_GATE_FD:'stale',WORKA_UPDATE_LIFE_FD:'stale'} });
  };
  const run = async (failCleanup = false) => {
    const child = start(failCleanup);
    const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    return { code, stderr };
  };
  const recover = async () => {
    const source = `import {recoverCustomAppUpdate} from ${JSON.stringify(recovery)}; console.log(await recoverCustomAppUpdate(${JSON.stringify(target)}, ${JSON.stringify(root)}));`;
    const child = Bun.spawn([process.execPath, '-e', source], { stdout: 'pipe', stderr: 'pipe' });
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(stderr).toBe(''); expect(code).toBe(0); return stdout.trim();
  };
  const cleanupUpdates = async () => {
    const source = `import {cleanupCommittedCustomAppUpdates} from ${JSON.stringify(recovery)}; await cleanupCommittedCustomAppUpdates(${JSON.stringify(target)}, ${JSON.stringify(root)});`;
    const child = Bun.spawn([process.execPath, '-e', source], { stdout: 'pipe', stderr: 'pipe' });
    const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    expect(stderr).toBe(''); expect(code).toBe(0);
  };
  const clean = async () => { parent.kill(); await parent.exited; await rm(base, { recursive: true, force: true }); };
  return { base, target, staging, root, file, roundId, stopParent, start, run, recover, cleanupUpdates, clean };
}
async function waitFor(path: string) {
  for (let i = 0; i < 40; i++) { try { return await readFile(path, 'utf8'); } catch { await Bun.sleep(50); } }
  throw new Error(`Timed out waiting for ${path}`);
}
for (const edition of ['internal', 'external'] as const) {
  test(`${edition}: helper waits for old process and leaves the old App in place`, async () => {
    const f = await fixture(edition, 'healthy');
    try {
      const result = await f.run(); expect(result.code).toBe(0);
      expect(JSON.parse(await readFile(join(f.staging, 'state.json'), 'utf8')).state).toBe('parent-still-running');
      expect(await readFile(join(f.target, 'Contents/MacOS/Worka'), 'utf8')).toContain('old-started');
    } finally { await f.clean(); }
  });
  test(`${edition}: an independently launched helper replaces the App after health succeeds`, async () => {
    const f = await fixture(edition, 'healthy');
    try {
      await f.stopParent(); const result = await f.run(); expect(result.stderr).toBe(''); expect(result.code).toBe(0);
      expect(await waitFor(join(f.root, 'candidate-started'))).toBe('candidate');
      expect(await readFile(join(f.target, 'Contents/MacOS/Worka'), 'utf8')).toContain('candidate-started');
      expect(await Bun.file(join(f.staging, 'state.json')).exists()).toBe(false);
      await waitFor(join(f.root, 'candidate-exited'));
    } finally { await f.clean(); }
  });
  test(`${edition}: cleanup failure after health never restores a partially deleted backup`, async () => {
    const f = await fixture(edition, 'healthy');
    try {
      await f.stopParent(); const result = await f.run(true); expect(result.code).toBe(0); expect(result.stderr).toBe('');
      expect(await readFile(join(f.target, 'Contents/MacOS/Worka'), 'utf8')).toContain('candidate-started');
      expect(await Bun.file(join(f.staging, 'Worka.app/Contents/MacOS/Worka')).exists()).toBe(false);
      expect(JSON.parse(await readFile(join(f.staging, 'state.json'), 'utf8')).state).toBe('cleanup-pending');
      await waitFor(join(f.root, 'candidate-exited'));
      expect(await f.recover()).toBe('false');
      expect(await readFile(join(f.target, 'Contents/MacOS/Worka'), 'utf8')).toContain('candidate-started');
      expect(await Bun.file(join(f.staging, 'state.json')).exists()).toBe(true);
      await f.cleanupUpdates();
      expect(await Bun.file(join(f.staging, 'state.json')).exists()).toBe(false);
    } finally { await f.clean(); }
  });
  test(`${edition}: failed candidate is replaced with the previous App and restarted`, async () => {
    const f = await fixture(edition, 'failed');
    try {
      await f.stopParent(); const result = await f.run(); expect(result.stderr).toBe(''); expect(result.code).toBe(0);
      expect(await waitFor(join(f.root, 'old-started'))).toBe('old');
      expect(await readFile(join(f.target, 'Contents/MacOS/Worka'), 'utf8')).toContain('old-started');
      expect(JSON.parse(await readFile(join(f.staging, 'state.json'), 'utf8')).state).toBe('restored');
    } finally { await f.clean(); }
  });
  test(`${edition}: a candidate that never becomes healthy is stopped and rolled back`, async () => {
    const f = await fixture(edition, 'hang');
    try {
      await f.stopParent(); const result = await f.run(); expect(result.stderr).toBe(''); expect(result.code).toBe(0);
      expect(await waitFor(join(f.root, 'candidate-started'))).toBe('candidate');
      expect(await waitFor(join(f.root, 'old-started'))).toBe('old');
      expect(await readFile(join(f.target, 'Contents/MacOS/Worka'), 'utf8')).toContain('old-started');
    } finally { await f.clean(); }
  });
  test(`${edition}: failure to start the candidate restores and restarts the previous App`, async () => {
    const f = await fixture(edition, 'missing');
    try {
      await f.stopParent(); const result = await f.run(); expect(result.stderr).toBe(''); expect(result.code).toBe(0);
      expect(await waitFor(join(f.root, 'old-started'))).toBe('old');
      expect(await readFile(join(f.target, 'Contents/MacOS/Worka'), 'utf8')).toContain('old-started');
    } finally { await f.clean(); }
  });
  test(`${edition}: SIGKILL before swap keeps the old App and defers cleanup until profile recovery completes`, async () => {
    const f = await fixture(edition, 'healthy');
    try {
      const child = f.start(); await waitFor(join(f.staging, 'state.json')); child.kill(9); await child.exited;
      expect(await f.recover()).toBe('false');
      expect(await readFile(join(f.target, 'Contents/MacOS/Worka'), 'utf8')).toContain('old-started');
      expect(await Bun.file(f.file).exists()).toBe(true);
      await rm(join(f.root, 'worka-maintenance.json')); await f.cleanupUpdates();
      expect(await Bun.file(f.file).exists()).toBe(false);
    } finally { await f.clean(); }
  });
  test(`${edition}: SIGKILL after swap but before candidate start retains both versions`, async () => {
    const f = await fixture(edition, 'healthy'); let swapPid = 0;
    try {
      const swap = join(f.staging, 'app-update-swap'), actualSwap = join(f.staging, 'real-swap');
      await copyFile(swap, actualSwap);
      // Hold native coordinator after exchange, before forwarding its OK.
      await writeFile(swap, `#!/usr/bin/python3
import os,subprocess,sys,time
p=subprocess.Popen([${JSON.stringify(actualSwap)},*sys.argv[1:]],stdin=subprocess.PIPE,stdout=subprocess.PIPE)
open(${JSON.stringify(join(f.root,'swap-pid'))},'w').write(str(os.getpid()))
sys.stdout.buffer.write(p.stdout.readline());sys.stdout.buffer.flush()
while True:
 c=sys.stdin.buffer.readline()
 if not c: break
 p.stdin.write(c);p.stdin.flush()
 if c.startswith((b'A',b'D',b'S',b'L',b'P',b'T')):
  line=p.stdout.readline()
  if c.startswith(b'S'):open(${JSON.stringify(join(f.root,'swapped'))},'w').write('done');time.sleep(30)
  sys.stdout.buffer.write(line);sys.stdout.buffer.flush()
 if c.startswith(b'Q'): break
`); await chmod(swap, 0o755);
      await f.stopParent(); const child = f.start(); await waitFor(join(f.root, 'swapped'));
      swapPid = Number(await waitFor(join(f.root, 'swap-pid'))); expect(swapPid).toBeGreaterThan(1);
      child.kill(9); await child.exited; process.kill(swapPid, 'SIGKILL');
      let recovered='busy'; for(let attempt=0;attempt<30 && recovered==='busy';attempt++){await Bun.sleep(40);recovered=await f.recover();}
      expect(recovered).toBe('false');
      expect(await readFile(join(f.target, 'Contents/MacOS/Worka'), 'utf8')).toContain('candidate-started');
      expect(await readFile(join(f.staging, 'Worka.app/Contents/MacOS/Worka'), 'utf8')).toContain('old-started');
      expect(await Bun.file(join(f.root, 'worka-maintenance.json')).exists()).toBe(true);
    } finally { if (swapPid) { try { process.kill(swapPid, 'SIGKILL'); } catch {} } await f.clean(); }
  });
  test(`${edition}: SIGKILL after candidate starts restores the prior App at next startup`, async () => {
    const f = await fixture(edition, 'started'); let candidatePid = 0;
    try {
      await f.stopParent(); const child = f.start();
      candidatePid = Number(await waitFor(join(f.root, 'candidate-pid')));
      expect(candidatePid).toBeGreaterThan(1); child.kill(9); await child.exited;
      process.kill(candidatePid, 'SIGKILL');
      let recovered='busy'; for(let attempt=0;attempt<30 && recovered==='busy';attempt++){await Bun.sleep(40);recovered=await f.recover();}
      expect(recovered).toBe('true');
      expect(await readFile(join(f.target, 'Contents/MacOS/Worka'), 'utf8')).toContain('old-started');
      expect(await f.recover()).toBe('false');
    } finally { if (candidatePid) { try { process.kill(candidatePid, 'SIGKILL'); } catch {} } await f.clean(); }
  });
}

for (const behavior of ['late-commit', 'commit-exit'] as const) test(`durable ${behavior} never rolls back the candidate, even before business release`, async () => {
  const f = await fixture('external', behavior);
  try {
    await f.stopParent(); const result = await f.run();
    expect(result.stderr).toBe(''); expect(result.code).toBe(0);
    expect(JSON.parse(await readFile(join(f.root, 'update-rounds', f.roundId + '.commit.json'), 'utf8'))).toMatchObject({ version: '1.2.0', edition: 'external' });
    expect(await readFile(join(f.target, 'Contents/MacOS/Worka'), 'utf8')).toContain('candidate-started');
    expect(await Bun.file(join(f.root, 'old-started')).exists()).toBe(false);
    expect(JSON.parse(await readFile(join(f.staging, 'state.json'), 'utf8')).state).toBe('cleanup-pending');
    expect(await Bun.file(join(f.root, 'worka-maintenance.json')).exists()).toBe(true);
  } finally { await f.clean(); }
});

test('differential 0.3.33 on a 0.3.32 shell preserves runtimes/current -> 0.3.33 after a failed full-App 0.3.34 update rolls back', async () => {
  const { activateVersionedRuntime, computeElectronShellSha256, resolveActiveRuntime } = await import('../src/versioned-runtime');
  const { readlink } = await import('node:fs/promises');
  const f = await fixture('external', 'failed');
  try {
    // 1. Installed 0.3.32 shell running differentially installed runtime 0.3.33
    const bundledRuntime = join(f.target, 'Contents/Resources/runtime');
    await writeFile(join(bundledRuntime, 'release.json'), JSON.stringify({ version: '0.3.32', edition: 'external', shellSha256: 'a'.repeat(64) }));
    const rt33 = join(f.root, 'runtimes/0.3.33');
    await mkdir(rt33, { recursive: true });
    await writeFile(join(rt33, 'release.json'), JSON.stringify({ version: '0.3.33', edition: 'external' }));
    await writeFile(join(rt33, '.worka-shell-sha256'), await computeElectronShellSha256(f.target));
    await activateVersionedRuntime(f.root, '0.3.33', null);
    expect(await readlink(join(f.root, 'runtimes/current'))).toBe('0.3.33');
    expect((await resolveActiveRuntime(f.root, bundledRuntime)).version).toBe('0.3.33');

    // 2. Stage a full-App 0.3.34 candidate that fails health check
    await writeFile(join(f.staging, 'Worka.app/Contents/Resources/runtime/release.json'), JSON.stringify({ version: '0.3.34', edition: 'external', shellSha256: 'b'.repeat(64) }));
    await writeFile(join(f.root, 'worka-maintenance.json'), JSON.stringify({ kind: 'app', started: false, plan: { version: '0.3.34', edition: 'external' } }));
    const tx = JSON.parse(await readFile(f.file, 'utf8'));
    await writeFile(f.file, JSON.stringify({ ...tx, version: '0.3.34' }));

    await f.stopParent();
    const result = await f.run();
    expect(result.stderr).toBe('');
    expect(result.code).toBe(0);
    expect(await waitFor(join(f.root, 'old-started'))).toBe('old');
    expect(JSON.parse(await readFile(join(f.staging, 'state.json'), 'utf8')).state).toBe('restored');

    // 3. After full-App rollback, the 0.3.32 shell is back in place AND runtimes/current still points at 0.3.33
    expect(JSON.parse(await readFile(join(bundledRuntime, 'release.json'), 'utf8')).version).toBe('0.3.32');
    expect(await readlink(join(f.root, 'runtimes/current'))).toBe('0.3.33');
    expect((await resolveActiveRuntime(f.root, bundledRuntime)).version).toBe('0.3.33');
    expect((await resolveActiveRuntime(f.root, bundledRuntime)).runtime).toBe(rt33);
  } finally {
    await f.clean();
  }
});
