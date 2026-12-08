import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { stageOfficialTemplates, stageWorkaPayload } from '../scripts/worka-payload';
import { prepareDesktopExtension, readDesktopExtension } from '../../../src/desktop-extension-publication';
import { AUTHORING_DOCS, AUTHORING_TOOLS, ROOT_RELEASE_FILES } from '../../../scripts/release-payload.mjs';

test('desktop payload ships compiled SDKs and excludes source and local verification records', async () => {
  const home = await mkdtemp(resolve(tmpdir(), 'worka-payload-'));
  try {
    const source = resolve(home, 'source'), destination = resolve(home, 'payload');
    const put = async (name: string, value: string) => {
      await mkdir(dirname(resolve(source, name)), { recursive: true });
      await writeFile(resolve(source, name), value);
    };
    for (const name of ROOT_RELEASE_FILES) {
      if (/\.[a-z]+$/i.test(name) || name.endsWith('/LICENSE') || name === 'LICENSE') await put(name, '# fixture');
      else await mkdir(resolve(source, name), { recursive: true });
    }
    await put('package.json', JSON.stringify({ name: 'worka-payload-fixture', version: '1.0.0', files: ROOT_RELEASE_FILES, scripts: { prepack: 'exit 1' }, devDependencies: { unused: '1.0.0' } }));
    await put('dist/plugin.js', 'export {};');
    for (const name of AUTHORING_TOOLS) await put(`dist/authoring-tools/${name}`, 'export {};');
    await put('dist/feature-tracker/assets/index.html', '<html>fixture</html>');
    await put('docs/file-memory.md', 'memory authoring guidance');
    await put('docs/authoring-reference.md', 'maintainer documentation');
    await put('docs/verification/private.md', 'local verification record');
    for (const sdk of ['runtime', 'react', 'ui']) {
      await put(`dist/sdk/${sdk}/package.json`, JSON.stringify({ name: `@realiz3r/worka-${sdk}`, version: '1.0.0', exports: { '.': { types: './types/index.d.ts', import: './dist/index.mjs' } } }));
      await put(`dist/sdk/${sdk}/dist/index.mjs`, 'export {};');
      await put(`dist/sdk/${sdk}/types/index.d.ts`, 'export {};');
      await put(`sdk/${sdk}/src/index.ts`, 'export const privateImplementation = true;');
    }
    await writeFile(resolve(source, 'personal.json'), 'local state');
    await stageWorkaPayload(source, destination);
    expect(await readFile(resolve(destination, 'docs/file-memory.md'), 'utf8')).toBe('memory authoring guidance');
    expect(await Bun.file(resolve(destination, 'AUTHORING.md')).exists()).toBe(true);
    for (const name of AUTHORING_DOCS) expect(await Bun.file(resolve(destination, name)).exists()).toBe(true);
    expect(await Bun.file(resolve(destination, 'docs/authoring-reference.md')).exists()).toBe(false);
    for (const sdk of ['runtime', 'react', 'ui']) {
      expect(await Bun.file(resolve(destination, `sdk/${sdk}/dist/index.mjs`)).exists()).toBe(true);
      expect(await Bun.file(resolve(destination, `sdk/${sdk}/types/index.d.ts`)).exists()).toBe(true);
      expect(await Bun.file(resolve(destination, `sdk/${sdk}/src/index.ts`)).exists()).toBe(false);
    }
    expect(await Bun.file(resolve(destination, 'docs/verification/private.md')).exists()).toBe(false);
    expect(await Bun.file(resolve(destination, 'personal.json')).exists()).toBe(false);
    expect((await Bun.file(resolve(destination, 'package.json')).json()).devDependencies).toBeUndefined();
    expect(await readFile(resolve(source, 'docs/verification/private.md'), 'utf8')).toBe('local verification record');
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('internal v6 templates retain verified backend packages and reject broken inputs before replacing output', async () => {
  const home = await mkdtemp(resolve(tmpdir(), 'worka-v6-payload-'));
  try {
    const source = resolve(home, 'source'), destination = resolve(home, 'payload'), author = resolve(home, 'author');
    await mkdir(resolve(author, 'dist'), { recursive: true });
    await writeFile(resolve(author, 'package.json'), JSON.stringify({ name: 'fixture-backend', version: '1.0.0', main: 'dist/index.js', files: ['dist'] }));
    await writeFile(resolve(author, 'dist/index.js'), 'module.exports = { ready: true };');
    const path = 'installed-desktop/extensions/backend';
    await prepareDesktopExtension(author, resolve(source, path), { entry: 'dist/index.js', capabilities: ['fixture'] });
    await mkdir(resolve(source, 'official-desktop'), { recursive: true });
    const template = { schemaVersion: 6, name: 'Fixture', notes: [], extensions: [{ path }] };
    await writeFile(resolve(source, 'official-desktop/desktop.json'), JSON.stringify(template));
    await stageOfficialTemplates(source, destination);
    expect(await readDesktopExtension(resolve(destination, path))).toEqual(await readDesktopExtension(resolve(source, path)));
    expect(JSON.parse(await readFile(resolve(destination, 'official-desktop/desktop.json'), 'utf8'))).toEqual(template);
    await writeFile(resolve(destination, 'installed-desktop/preserved'), 'previous output');
    await writeFile(resolve(source, path, 'dist/index.js'), 'tampered');
    await expect(stageOfficialTemplates(source, destination)).rejects.toThrow();
    expect(await readFile(resolve(destination, 'installed-desktop/preserved'), 'utf8')).toBe('previous output');
    template.extensions = [{ path: 'other/backend' }];
    await writeFile(resolve(source, 'official-desktop/desktop.json'), JSON.stringify(template));
    await expect(stageOfficialTemplates(source, destination)).rejects.toThrow('installed-desktop/extensions/');
  } finally { await rm(home, { recursive: true, force: true }); }
});
