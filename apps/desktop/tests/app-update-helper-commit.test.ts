import { expect, test as bunTest } from 'bun:test';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const helper = resolve(import.meta.dir, '../src/app-update-helper.ts');
const roundId = '12345678-1234-1234-1234-123456789abc';
const test = process.platform === 'win32' ? bunTest.skip : bunTest;

// Real helper and candidate processes, with a test-only coordinator protocol.
// This checks the commit race on Linux too; native locking/exchange acceptance
// remains in custom-update-helper-process.test.ts on macOS.
for (const behavior of ['exit-after-commit', 'commit-during-stop'] as const) test(`helper preserves a durable decision: ${behavior}`, async () => {
  const base = await mkdtemp(join(tmpdir(), 'worka-helper-commit-'));
  const target = join(base, 'Worka.app'), staging = join(base, '.worka-update-fixture');
  const candidate = join(staging, 'Worka.app'), root = join(base, 'data');
  const swap = join(staging, 'app-update-swap'), journal = join(root, 'worka-maintenance.json');
  try {
    for (const app of [target, candidate]) {
      await mkdir(join(app, 'Contents/MacOS'), { recursive: true });
      await mkdir(join(app, 'Contents/Resources/runtime'), { recursive: true });
    }
    await mkdir(root);
    await writeFile(join(target, 'Contents/Resources/runtime/release.json'), JSON.stringify({ version: '1.0.0', edition: 'external' }));
    await writeFile(join(candidate, 'Contents/Resources/runtime/release.json'), JSON.stringify({ version: '1.1.0', edition: 'external' }));
    await writeFile(join(target, 'Contents/MacOS/Worka'), '#!/bin/sh\nexit 7\n');
    await chmod(join(target, 'Contents/MacOS/Worka'), 0o755);
    await writeFile(join(candidate, 'Contents/MacOS/Worka'), `#!/usr/bin/python3
import json,os,signal,sys,time
root=${JSON.stringify(root)}
staging=${JSON.stringify(staging)}
def commit(signum=None,frame=None):
 directory=os.path.join(root,'update-rounds');os.makedirs(directory,exist_ok=True)
 path=os.path.join(directory,${JSON.stringify(roundId)}+'.commit.json')
 f=open(path+'.tmp','w');json.dump({'format':1,'roundId':${JSON.stringify(roundId)},'version':'1.1.0','edition':'external','at':int(time.time()*1000)},f);f.flush();os.fsync(f.fileno());f.close();os.replace(path+'.tmp',path)
 fd=os.open(directory,os.O_RDONLY);os.fsync(fd);os.close(fd)
 os._exit(0)
signal.signal(signal.SIGTERM,commit)
path=os.path.join(staging,'candidate-shared.json')
f=open(path+'.tmp','w');json.dump({'candidatePid':os.getpid(),'candidateToken':sys.argv[1]},f);f.close();os.replace(path+'.tmp',path)
${behavior === 'exit-after-commit' ? 'commit()' : 'time.sleep(30)'}
`);
    await chmod(join(candidate, 'Contents/MacOS/Worka'), 0o755);
    await writeFile(swap, `#!/usr/bin/python3
import os,subprocess,sys
target=${JSON.stringify(target)}
candidate=${JSON.stringify(candidate)}
child=None
print('READY',flush=True)
for command in sys.stdin:
 command=command.strip()
 if command in ('A','D'):print('OK',flush=True)
 elif command=='S':
  os.rename(target,target+'.swap');os.rename(candidate,target);os.rename(target+'.swap',candidate)
  print('OK',flush=True)
 elif command.startswith('L '):
  child=subprocess.Popen([os.path.join(target,'Contents/MacOS/Worka'),command[2:]],stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
  print('PID '+str(child.pid),flush=True)
 elif command=='P':print('ALIVE' if child and child.poll() is None else 'EXIT',flush=True)
 elif command=='T':
  if child and child.poll() is None:child.terminate();child.wait(timeout=5)
  print('EXIT',flush=True)
 elif command=='Q':break
`);
    await chmod(swap, 0o755);
    const parent = Bun.spawn(['/bin/true']); await parent.exited;
    await writeFile(journal, JSON.stringify({ kind: 'app', roundId, commitFormat: 1, started: false, plan: { version: '1.1.0', edition: 'external' } }));
    const transaction = join(staging, 'transaction.json');
    await writeFile(transaction, JSON.stringify({ target, candidate, backup: candidate, swap, journal, pid: parent.pid,
      version: '1.1.0', edition: 'external', root, roundId }));
    const source = `import {runTransaction} from ${JSON.stringify(helper)}; await runTransaction(${JSON.stringify(transaction)},{waitMs:1000,healthMs:500,pollMs:20});`;
    const child = Bun.spawn([process.execPath, '-e', source], { stdout: 'pipe', stderr: 'pipe' });
    const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    expect(stderr).toBe(''); expect(code).toBe(0);
    expect(JSON.parse(await readFile(join(root, 'update-rounds', roundId + '.commit.json'), 'utf8'))).toMatchObject({ version: '1.1.0' });
    expect(JSON.parse(await readFile(join(target, 'Contents/Resources/runtime/release.json'), 'utf8'))).toMatchObject({ version: '1.1.0' });
    expect(JSON.parse(await readFile(join(staging, 'state.json'), 'utf8')).state).toBe('cleanup-pending');
    expect(await Bun.file(journal).exists()).toBe(true);
    expect(JSON.parse(await readFile(join(candidate, 'Contents/Resources/runtime/release.json'), 'utf8'))).toMatchObject({ version: '1.0.0' });
  } finally { await rm(base, { recursive: true, force: true }); }
});
