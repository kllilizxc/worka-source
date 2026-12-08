const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, mkdir, writeFile, readFile, readdir, rm } = require('node:fs/promises');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { removeElectronDemo } = require('../scripts/after-pack.cjs');

test('packaging removes Electron demo resources and preserves Worka and licenses', async () => {
  const root = await mkdtemp(join(tmpdir(), 'worka-electron-resources-'));
  try {
    await mkdir(join(root, 'default_app.asar.unpacked'));
    for (const [name, body] of [['app.asar', 'Worka'], ['LICENSE', 'Electron license'], ['default_app.asar', 'Electron demo'], ['default_app.asar.unpacked/demo.js', 'demo']]) await writeFile(join(root, name), body);
    await removeElectronDemo(root);
    assert.deepEqual((await readdir(root)).sort(), ['LICENSE', 'app.asar']);
    assert.equal(await readFile(join(root, 'app.asar'), 'utf8'), 'Worka');
    assert.equal(await readFile(join(root, 'LICENSE'), 'utf8'), 'Electron license');
  } finally { await rm(root, { recursive: true, force: true }); }
});
