import { expect, test } from 'bun:test';
import { mkdtemp, mkdir, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { withDetachedRuntimeLinks } from '../src/profile-package-operation';
import { directoryLinkType } from '../src/platform';

for (const fails of [false, true]) test(`plugin operation protects bundled links and restores them after ${fails ? 'failure' : 'success'}`, async () => {
  const root = await mkdtemp(join(tmpdir(), 'worka-profile-operation-'));
  try {
    const profile = join(root, 'profile'), runtime = join(root, 'runtime');
    await mkdir(join(profile, 'node_modules/@host'), { recursive: true });
    await mkdir(join(runtime, 'host'), { recursive: true });
    await mkdir(join(root, 'runtime-other/plugin'), { recursive: true });
    const bundled = join(profile, 'node_modules/@host/core');
    const user = join(profile, 'node_modules/user');
    await symlink(join(runtime, 'host'), bundled, directoryLinkType);
    await symlink(join(root, 'runtime-other/plugin'), user, directoryLinkType);
    const operation = withDetachedRuntimeLinks(profile, runtime, async () => {
      expect(existsSync(bundled)).toBe(false);
      expect(existsSync(user)).toBe(true);
      await writeFile(join(profile, 'installed.txt'), 'plugin');
      if (fails) throw new Error('installation failed');
      return 'installed';
    });
    if (fails) await expect(operation).rejects.toThrow('installation failed');
    else expect(await operation).toBe('installed');
    expect(await readlink(bundled)).toBe(join(runtime, 'host'));
    expect(await readlink(user)).toBe(join(root, 'runtime-other/plugin'));
    expect(existsSync(join(profile, 'installed.txt'))).toBe(true);
  } finally { await rm(root, { recursive: true, force: true }); }
});
