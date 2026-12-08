import { test, expect } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { packageSharedShell } from './build-shared-shell';

test('iOS package includes the exact PWA graph and rejects incomplete updates without replacing its previous shell', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'worka-ios-shell-'));
  try {
    const web = join(directory, 'web'), destination = join(directory, 'SharedWorkbench');
    await mkdir(web);
    const html = '<div id="root"></div><script type="module" src="./shared.js"></script>';
    const files = { 'offline-shell.html': html, 'shared.js': 'export const shared = true;' };
    for (const [name, body] of Object.entries(files)) await writeFile(join(web, name), body);
    await writeFile(join(web, 'private-owner-config.json'), '{"mustNotShip":true}');
    await writeFile(join(web, 'pwa-assets.json'), JSON.stringify({ schema: 1, version: 'shared-version', shell: '/workbench/offline-shell.html',
      assets: Object.entries(files).map(([name, body]) => ({ url: `/workbench/${name}`, sha256: createHash('sha256').update(body).digest('hex') })) }));
    await packageSharedShell(web, destination);
    expect((await readdir(destination)).sort()).toEqual(['offline-shell.html', 'pwa-assets.json', 'shared.js']);
    await writeFile(join(web, 'shared.js'), 'incomplete update');
    await expect(packageSharedShell(web, destination)).rejects.toThrow('Shared Web asset changed');
    expect(await readFile(join(destination, 'shared.js'), 'utf8')).toBe(files['shared.js']);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
