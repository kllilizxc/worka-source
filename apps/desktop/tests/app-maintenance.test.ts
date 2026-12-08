import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, writeFile, readFile, rm, readlink, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Maintenance } from '../src/maintenance';
import { DesktopUpdateStartup } from '../../../src/updates/desktop-startup';
import { APP_BACKUP_FORMAT, BUILD_METADATA, sealNoteBuild, removeUnpinnedNoteBuilds } from '../../../scripts/app-backup.mjs';
import { commitUpdateRound } from '../../../src/updates/app-round';

async function fixture() {
  const root = await mkdtemp(resolve(tmpdir(), 'worka-app-maintenance-'));
  const profile = resolve(root, 'dsh/profiles/web'), data = resolve(root, 'dsh/workbench');
  const oldRuntime = resolve(root, 'runtime-old'), nextRuntime = resolve(root, 'runtime-next');
  for (const path of [profile, data, oldRuntime, nextRuntime, resolve(profile, 'node_modules/@realiz3r/worka'), resolve(data, 'note/node_modules')]) await mkdir(path, { recursive: true });
  await writeFile(resolve(profile, 'package.json'), JSON.stringify({ dependencies: { '@realiz3r/worka': '1.0.1', 'extra-plugin': '1.0.0' }, dsh: { profile: { bundles: ['base'] } } }));
  await writeFile(resolve(profile, 'node_modules/@realiz3r/worka/package.json'), '{"version":"1.0.1","workaDesktop":{"backupFormat":2}}');
  await writeFile(resolve(data, 'state.sqlite'), Buffer.from([0, 1, 2, 255]));
  for (const suffix of ['', '-wal', '-shm', '-journal']) await writeFile(resolve(data, `session-refs.sqlite${suffix}`), 'disposable');
  await writeFile(resolve(data, 'note/view.ts'), 'custom source');
  await writeFile(resolve(data, 'note/node_modules/cache'), 'cached dependency');
  await writeFile(resolve(root, 'release.json'), '{"version":"1.0.0","dataVersion":1}');
  for (const [runtime, version] of [[oldRuntime, '1.0.0'], [nextRuntime, '1.2.0']]) await writeFile(resolve(runtime!, 'release.json'), JSON.stringify({ version, edition: 'internal' }));
  const old = new Maintenance(root, oldRuntime, () => ({}), () => {}), next = new Maintenance(root, nextRuntime, () => ({}), () => {}), roundId = randomUUID();
  return { root, profile, data, old, next, nextRuntime, roundId, cleanup: () => rm(root, { recursive: true, force: true }) };
}

test('App handoff preserves a real snapshot, removes only the old Worka override and gates first startup', async () => {
  const f = await fixture();
  const before = { WORKA_DESKTOP: process.env.WORKA_DESKTOP, DSH_HOME: process.env.DSH_HOME };
  try {
    await f.old.prepareApp(f.roundId, '1.2.0');
    const selected = JSON.parse(await readFile(resolve(f.profile, 'package.json'), 'utf8'));
    expect(selected.dependencies).toEqual({ 'extra-plugin': '1.0.0' });
    expect(selected.dsh.profile.bundles).toEqual(['base']);
    expect(await readlink(resolve(f.profile, 'node_modules/@realiz3r/worka'))).toEndWith('runtime-old/node_modules/@realiz3r/worka');
    const journal = JSON.parse(await readFile(f.old.journal, 'utf8'));
    expect(await readFile(resolve(journal.plan.backup, 'data/state.sqlite'))).toEqual(Buffer.from([0, 1, 2, 255]));
    for (const suffix of ['', '-wal', '-shm', '-journal']) expect(await Bun.file(resolve(journal.plan.backup, `data/session-refs.sqlite${suffix}`)).exists()).toBe(false);
    expect(await Bun.file(resolve(journal.plan.backup, 'data/note/node_modules/cache')).exists()).toBe(false);
    expect(await f.next.recover()).toBeUndefined();
    expect(await f.next.appCandidate()).toEqual({ roundId: f.roundId, version: '1.2.0' });
    Object.assign(process.env, { WORKA_DESKTOP: '1', DSH_HOME: resolve(f.root, 'dsh') });
    const packageRoot = resolve(f.root, 'candidate'); await mkdir(packageRoot);
    await writeFile(resolve(packageRoot, 'package.json'), '{"version":"1.2.0"}');
    const startup = await DesktopUpdateStartup.pending(packageRoot);
    expect(startup).toBeDefined();
    let released = false; const barrier = startup!.committed().then(() => { released = true; });
    await new Promise(done => setTimeout(done, 0)); expect(released).toBe(false);
    startup!.confirm(f.roundId); await commitUpdateRound(f.root, f.roundId, { version: '1.2.0', edition: 'internal' }); await f.next.complete(); await barrier;
    expect(released).toBe(true); expect(await f.next.appCandidate()).toBeUndefined();
  } finally { for (const [key, value] of Object.entries(before)) if (value === undefined) delete process.env[key]; else process.env[key] = value; await f.cleanup(); }
});

test('an interrupted candidate restores binary data, custom source and old profile without replaying business work', async () => {
  const f = await fixture();
  try {
    await f.old.prepareApp(f.roundId, '1.2.0'); await f.next.recover();
    await writeFile(resolve(f.data, 'state.sqlite'), 'candidate migration');
    await writeFile(resolve(f.data, 'note/view.ts'), 'candidate source');
    await writeFile(resolve(f.data, 'new.sqlite-wal'), 'candidate WAL');
    await writeFile(resolve(f.root, 'release.json'), '{"version":"1.2.0","dataVersion":1}');
    await expect(f.next.recover()).rejects.toThrow('重新安装上一版 App');
    expect(await readFile(resolve(f.data, 'state.sqlite'))).toEqual(Buffer.from([0, 1, 2, 255]));
    expect(await readFile(resolve(f.data, 'note/view.ts'), 'utf8')).toBe('custom source');
    expect(await readFile(resolve(f.data, 'note/node_modules/cache'), 'utf8')).toBe('cached dependency');
    expect(await Bun.file(resolve(f.data, 'new.sqlite-wal')).exists()).toBe(false);
    for (const suffix of ['', '-wal', '-shm', '-journal']) expect(await Bun.file(resolve(f.data, `session-refs.sqlite${suffix}`)).exists()).toBe(false);
    expect(JSON.parse(await readFile(resolve(f.root, 'release.json'), 'utf8')).version).toBe('1.0.0');
    expect(await f.old.recover()).toBe(f.roundId);
    expect(await f.old.appCandidate()).toBeUndefined();
    const receipt=JSON.parse(await readFile(resolve(f.data,'updates',f.roundId,'.app-recovery-retention.json'),'utf8'));
    expect(receipt).toMatchObject({format:1,roundId:f.roundId,backup:expect.stringMatching(/^app-backup-\d+$/)});
    expect(JSON.parse(await readFile(resolve(f.profile, 'package.json'), 'utf8')).dependencies['@realiz3r/worka']).toBe('1.0.1');
    await f.old.complete();
  } finally { await f.cleanup(); }
});

test('App recovery refuses a linked backup without modifying its target',async()=>{
  const f=await fixture();
  try {
    await f.old.prepareApp(f.roundId,'1.2.0');
    const state=JSON.parse(await readFile(f.old.journal,'utf8')),outside=resolve(f.root,'outside');
    await mkdir(resolve(outside,'profile'),{recursive:true});await writeFile(resolve(outside,'profile/package.json'),'outside');
    await rm(state.plan.backup,{recursive:true});await symlink(outside,state.plan.backup);
    await expect(f.old.recover()).rejects.toThrow('无效 App 更新备份');
    expect(await readFile(resolve(outside,'profile/package.json'),'utf8')).toBe('outside');
    expect(await Bun.file(f.old.journal).exists()).toBe(true);
  } finally {await f.cleanup();}
});

test('App preparation refuses a linked backup parent before changing the profile', async () => {
  const f = await fixture();
  try {
    const outside = resolve(f.root, 'outside'); await mkdir(outside);
    await symlink(outside, resolve(f.data, 'updates'));
    const previous = await readFile(resolve(f.profile, 'package.json'), 'utf8');
    await expect(f.old.prepareApp(f.roundId, '1.2.0')).rejects.toThrow('无效 App 更新备份目录');
    expect(await readFile(resolve(f.profile, 'package.json'), 'utf8')).toBe(previous);
    expect(await Bun.file(f.old.journal).exists()).toBe(false);
  } finally { await f.cleanup(); }
});

test('custom updater rollback after first candidate exit does not treat the restored old App as the candidate', async () => {
  const f = await fixture();
  try {
    await f.old.prepareApp(f.roundId, '1.2.0');
    expect(await f.next.recover()).toBeUndefined();
    expect(await f.next.appCandidate()).toEqual({ roundId: f.roundId, version: '1.2.0' });
    // Helper swaps back to f.old immediately after the first candidate process exits.
    expect(await f.old.appCandidate()).toBeUndefined();
    expect(await f.old.recover()).toBe(f.roundId);
    expect(await f.old.appCandidate()).toBeUndefined();
    await f.old.complete();
  } finally { await f.cleanup(); }
});

test('installation failure before replacement restores the old profile and leaves its data intact', async () => {
  const f = await fixture();
  const before = { WORKA_DESKTOP: process.env.WORKA_DESKTOP, DSH_HOME: process.env.DSH_HOME };
  let startup: DesktopUpdateStartup | undefined;
  try {
    await f.old.prepareApp(f.roundId, '1.2.0');
    expect(await f.old.recover()).toBe(f.roundId);
    expect(JSON.parse(await readFile(resolve(f.profile, 'package.json'), 'utf8')).dependencies['@realiz3r/worka']).toBe('1.0.1');
    expect(await readFile(resolve(f.data, 'state.sqlite'))).toEqual(Buffer.from([0, 1, 2, 255]));
    const packageRoot=resolve(f.root,'old-package');await mkdir(packageRoot);await writeFile(resolve(packageRoot,'package.json'),'{"version":"1.0.0"}');
    Object.assign(process.env,{WORKA_DESKTOP:'1',DSH_HOME:resolve(f.root,'dsh')});
    startup=await DesktopUpdateStartup.pending(packageRoot);expect(startup?.kind).toBe('recovery');
    let released=false;const barrier=startup!.committed().then(()=>{released=true;});
    startup!.confirm(f.roundId);await new Promise(done=>setTimeout(done,120));expect(released).toBe(false);
    await f.old.complete();await barrier;expect(released).toBe(true);
  } finally { startup?.close();for (const [key,value] of Object.entries(before)) if(value===undefined)delete process.env[key];else process.env[key]=value;await f.cleanup(); }
});

test('a mismatched installed edition is rejected before the candidate host starts', async () => {
  const f = await fixture();
  try {
    await f.old.prepareApp(f.roundId, '1.2.0');
    await writeFile(resolve(f.nextRuntime, 'release.json'), JSON.stringify({version: '1.2.0', edition: 'external'}));
    await expect(f.next.recover()).rejects.toThrow('重新安装上一版 App');
    expect(await f.next.appCandidate()).toBeUndefined();
    expect(JSON.parse(await readFile(resolve(f.profile, 'package.json'), 'utf8')).dependencies['@realiz3r/worka']).toBe('1.0.1');
  } finally { await f.cleanup(); }
});

test('restore preserves the live Bun cache but restores authored namesakes, drafts and matching SQLite WAL', async () => {
  const f = await fixture();
  try {
    for (const name of ['deps/.download-cache', 'note/deps/.download-cache']) await mkdir(resolve(f.data, name), { recursive: true });
    await writeFile(resolve(f.data, 'deps/.download-cache/entry'), 'old download');
    await writeFile(resolve(f.data, 'note/deps/.download-cache/entry'), 'authored');
    await writeFile(resolve(f.data, 'state.sqlite-wal'), 'old WAL');
    const stages: string[] = [];
    await f.old.prepareApp(f.roundId, '1.2.0', { onStage: stage => { stages.push(stage); } });
    const state = JSON.parse(await readFile(f.old.journal, 'utf8'));
    expect(stages).toEqual(['space-checked', 'snapshot-ready']);
    expect(await Bun.file(resolve(state.plan.backup, 'data/deps/.download-cache/entry')).exists()).toBe(false);
    expect(JSON.parse(await readFile(resolve(state.plan.backup, 'backup.json'), 'utf8'))).toMatchObject({ format: 2, complete: true, references: [] });
    // Legacy readers have no manifest; new recovery still accepts that layout.
    await rm(resolve(state.plan.backup, 'backup.json'));
    await f.next.recover();
    await writeFile(resolve(f.data, 'deps/.download-cache/entry'), 'new download');
    await writeFile(resolve(f.data, 'note/deps/.download-cache/entry'), 'candidate source');
    await writeFile(resolve(f.data, 'state.sqlite-wal'), 'candidate WAL');
    await expect(f.next.recover()).rejects.toThrow('重新安装上一版 App');
    expect(await readFile(resolve(f.data, 'deps/.download-cache/entry'), 'utf8')).toBe('new download');
    expect(await readFile(resolve(f.data, 'note/deps/.download-cache/entry'), 'utf8')).toBe('authored');
    expect(await readFile(resolve(f.data, 'state.sqlite-wal'), 'utf8')).toBe('old WAL');
  } finally { await f.cleanup(); }
});

test('rollback keeps a candidate-created cache even when its parent was absent from the snapshot', async () => {
  const f = await fixture();
  try {
    await f.old.prepareApp(f.roundId, '1.2.0'); await f.next.recover();
    await mkdir(resolve(f.data, 'deps/.download-cache'), { recursive: true });
    await writeFile(resolve(f.data, 'deps/.download-cache/entry'), 'new download');
    await writeFile(resolve(f.data, 'deps/candidate-only'), 'remove');
    await expect(f.next.recover()).rejects.toThrow('重新安装上一版 App');
    expect(await readFile(resolve(f.data, 'deps/.download-cache/entry'), 'utf8')).toBe('new download');
    expect(await Bun.file(resolve(f.data, 'deps/candidate-only')).exists()).toBe(false);
  } finally { await f.cleanup(); }
});

test('capable targets reference sealed author/output while snapshotting mutable candidate receipts', async () => {
  const f = await fixture();
  try {
    const directory = resolve(f.data, 'builds/note/v1'), unsealed = resolve(f.data, 'builds/note/v2');
    for (const build of [directory, unsealed]) {
      await mkdir(resolve(build, '.build/author'), { recursive: true }); await mkdir(resolve(build, 'output'));
      await writeFile(resolve(build, '.build/author/view.tsx'), 'sealed author');
      await writeFile(resolve(build, 'output/index.html'), 'sealed output');
      await writeFile(resolve(build, BUILD_METADATA), 'old receipt');
    }
    await sealNoteBuild(directory);
    await f.old.prepareApp(f.roundId, '1.2.0', { targetBackupFormat: APP_BACKUP_FORMAT });
    const state = JSON.parse(await readFile(f.old.journal, 'utf8'));
    expect(await Bun.file(resolve(state.plan.backup, 'data/builds/note/v1/.build/author/view.tsx')).exists()).toBe(false);
    expect(await readFile(resolve(state.plan.backup, 'data/builds/note/v1', BUILD_METADATA), 'utf8')).toBe('old receipt');
    expect(await readFile(resolve(state.plan.backup, 'data/builds/note/v2/.build/author/view.tsx'), 'utf8')).toBe('sealed author');
    await f.next.recover();
    await writeFile(resolve(directory, BUILD_METADATA), 'new receipt');
    await removeUnpinnedNoteBuilds(f.data, 'note');
    expect(await Bun.file(resolve(directory, '.build/author/view.tsx')).exists()).toBe(true);
    await expect(f.next.recover()).rejects.toThrow('重新安装上一版 App');
    expect(await readFile(resolve(directory, BUILD_METADATA), 'utf8')).toBe('old receipt');
    expect(await readFile(resolve(directory, '.build/author/view.tsx'), 'utf8')).toBe('sealed author');
    expect(await readFile(resolve(unsealed, '.build/author/view.tsx'), 'utf8')).toBe('sealed author');
    expect(await f.old.recover()).toBe(f.roundId);
    expect(await f.old.recover()).toBe(f.roundId);
    expect(await readFile(resolve(directory, BUILD_METADATA), 'utf8')).toBe('old receipt');
    expect(await readFile(resolve(directory, '.build/author/view.tsx'), 'utf8')).toBe('sealed author');
  } finally { await f.cleanup(); }
});

test('missing referenced bytes block recovery before changing the current profile', async () => {
  const f = await fixture();
  try {
    const directory = resolve(f.data, 'builds/note/v1');
    await mkdir(resolve(directory, '.build/author'), { recursive: true });
    await writeFile(resolve(directory, '.build/author/view.tsx'), 'original');
    await sealNoteBuild(directory);
    await f.old.prepareApp(f.roundId, '1.2.0', { targetBackupFormat: APP_BACKUP_FORMAT }); await f.next.recover();
    const selected = await readFile(resolve(f.profile, 'package.json'), 'utf8');
    await rm(directory, { recursive: true });
    await expect(f.next.recover()).rejects.toThrow();
    expect(await readFile(resolve(f.profile, 'package.json'), 'utf8')).toBe(selected);
    expect(await Bun.file(f.old.journal).exists()).toBe(true);
  } finally { await f.cleanup(); }
});

test('build references require compatible source and target readers, including a restored profile override', async () => {
  for (const [sourceFormat, targetFormat, copied] of [[undefined, 2, true], [1, 2, true], [2, undefined, true], [2, 1, true], [2, 2, false]] as const) {
    const f = await fixture();
    try {
      await writeFile(resolve(f.profile, 'node_modules/@realiz3r/worka/package.json'), JSON.stringify({ version: '1.0.1', workaDesktop: { backupFormat: sourceFormat } }));
      const directory = resolve(f.data, 'builds/note/v1');
      await mkdir(resolve(directory, '.build/author'), { recursive: true });
      await writeFile(resolve(directory, '.build/author/view.tsx'), 'source'); await sealNoteBuild(directory);
      await f.old.prepareApp(f.roundId, '1.2.0', { targetBackupFormat: targetFormat });
      const state = JSON.parse(await readFile(f.old.journal, 'utf8'));
      expect(state.commitFormat).toBe(targetFormat === 2 ? 1 : undefined);
      expect(await Bun.file(resolve(state.plan.backup, 'data/builds/note/v1/.build/author/view.tsx')).exists()).toBe(copied);
    } finally { await f.cleanup(); }
  }
});

test('new snapshots restore unpublished author drafts under updates without copying transaction trees', async () => {
  const f = await fixture();
  try {
    const authors = resolve(f.data, 'updates/authors/note/v1');
    await mkdir(authors, { recursive: true });
    await writeFile(resolve(authors, 'view.tsx'), 'unpublished draft');
    await mkdir(resolve(f.data, 'updates/another-round'), { recursive: true });
    await writeFile(resolve(f.data, 'updates/another-round/keep'), 'recovery evidence');
    await f.old.prepareApp(f.roundId, '1.2.0');
    const state = JSON.parse(await readFile(f.old.journal, 'utf8'));
    expect(await readFile(resolve(state.plan.backup, 'authors/note/v1/view.tsx'), 'utf8')).toBe('unpublished draft');
    expect(await Bun.file(resolve(state.plan.backup, 'data/updates/another-round/keep')).exists()).toBe(false);
    await f.next.recover();
    await writeFile(resolve(authors, 'view.tsx'), 'candidate draft');
    await mkdir(resolve(f.data, 'updates/authors/note/v2')); await writeFile(resolve(f.data, 'updates/authors/note/v2/view.tsx'), 'candidate new draft');
    await expect(f.next.recover()).rejects.toThrow('重新安装上一版 App');
    expect(await readFile(resolve(authors, 'view.tsx'), 'utf8')).toBe('unpublished draft');
    expect(await Bun.file(resolve(f.data, 'updates/authors/note/v2/view.tsx')).exists()).toBe(false);
    expect(await readFile(resolve(f.data, 'updates/another-round/keep'), 'utf8')).toBe('recovery evidence');
  } finally { await f.cleanup(); }
});

test('old backups preserve previously omitted update authors while new snapshots record their absence', async () => {
  for (const legacy of [false, true]) {
    const f = await fixture();
    try {
      await f.old.prepareApp(f.roundId, '1.2.0');
      const state = JSON.parse(await readFile(f.old.journal, 'utf8'));
      if (legacy) await rm(resolve(state.plan.backup, 'backup.json'));
      await f.next.recover();
      const author = resolve(f.data, 'updates/authors/new/view.tsx');
      await mkdir(resolve(author, '..'), { recursive: true }); await writeFile(author, 'new draft');
      await expect(f.next.recover()).rejects.toThrow('重新安装上一版 App');
      expect(await Bun.file(author).exists()).toBe(legacy);
    } finally { await f.cleanup(); }
  }
});

test('a durable commit wins over an interrupted maintenance cleanup and mismatches never restore old data', async () => {
  const f = await fixture();
  try {
    await f.old.prepareApp(f.roundId, '1.2.0'); await f.next.recover();
    await writeFile(resolve(f.data, 'state.sqlite'), 'committed data');
    await commitUpdateRound(f.root, f.roundId, { version: '1.2.0', edition: 'internal' });
    await expect(f.old.recover()).rejects.toThrow('已提交');
    expect(await readFile(resolve(f.data, 'state.sqlite'), 'utf8')).toBe('committed data');
    await f.next.recover();
    expect(await Bun.file(f.old.journal).exists()).toBe(false);
    expect(await readFile(resolve(f.data, 'state.sqlite'), 'utf8')).toBe('committed data');
    await f.next.recover();
    expect(await readFile(resolve(f.data, 'state.sqlite'), 'utf8')).toBe('committed data');
  } finally { await f.cleanup(); }
});
