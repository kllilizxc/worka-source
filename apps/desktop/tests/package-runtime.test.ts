import { expect, test } from 'bun:test';
import { copyFile, cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';

test('the package script uses prepared Node even when PATH shadows node with Bun', async () => {
  const manifest = JSON.parse(await readFile(resolve(import.meta.dir, '../package.json'), 'utf8'));
  const node = Bun.which('node');
  if (!node) throw new Error('Node.js is required for macOS packaging checks');
  const root = await mkdtemp(join(tmpdir(), 'worka-package-runtime-'));
  try {
    await Promise.all(['.runtime/bin', 'scripts', 'src', 'bin'].map(path => mkdir(join(root, path), { recursive: true })));
    await cp(resolve(import.meta.dir, '../scripts/package.ts'), join(root, 'scripts/package.ts'));
    await cp(resolve(import.meta.dir, '../src/platform.ts'), join(root, 'src/platform.ts'));
    if (process.platform === 'win32') {
      await copyFile(node, join(root, '.runtime/bin/node.exe'));
      await copyFile(process.execPath, join(root, 'bin/node.exe'));
    } else {
      await symlink(node, join(root, '.runtime/bin/node'));
      await symlink(process.execPath, join(root, 'bin/node'));
    }
    await writeFile(join(root, 'package.json'), JSON.stringify({ scripts: {
      build: "bun -e 'console.log(\"BUILD_COMPLETED\")'",
      package: manifest.scripts.package,
    } }));
    // The builder starts its icon converter using process.execPath. Probe that
    // same nested execution without invoking any native packaging or downloads.
    await writeFile(join(root, 'scripts/package.mjs'), `
      import { execFileSync } from 'node:child_process';
      console.log('PACKAGING_RUNTIME=' + JSON.stringify({ bun: process.versions.bun ?? null,
        childBun: execFileSync(process.execPath, ['-p', 'process.versions.bun ?? "native-node"'], { encoding: 'utf8' }).trim() }));
    `);
    const child = Bun.spawn([process.execPath, 'run', '--cwd', root, 'package'], {
      env: { ...process.env, PATH: [join(root, 'bin'), dirname(process.execPath), process.env.PATH].join(delimiter) },
      stdout: 'pipe', stderr: 'pipe',
    });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect({ code, stderr: code ? stderr : '' }).toEqual({ code: 0, stderr: '' });
    expect(stdout.indexOf('BUILD_COMPLETED')).toBeLessThan(stdout.indexOf('PACKAGING_RUNTIME='));
    expect(stdout).toContain('PACKAGING_RUNTIME={"bun":null,"childBun":"native-node"}');
  } finally {
    for (let attempt = 0; ; attempt++) {
      try { await rm(root, { recursive: true, force: true }); break; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EBUSY' || attempt === 20) throw error; await new Promise(done => setTimeout(done, 200)); }
    }
  }
});
