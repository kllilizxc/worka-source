import { execFile } from 'node:child_process';
import { mkdtemp, rmdir } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

/** Verify a private read-only mount; packaging may also check its prepared inputs. */
export async function verifyDmgSignature(image, bundleName = 'Worka.app', {
  platform = process.platform, run = promisify(execFile), verifyInputs = async () => {},
} = {}) {
  if (platform !== 'darwin') throw new Error('DMG signature verification requires macOS');
  if (!bundleName || basename(bundleName) !== bundleName || ['.', '..'].includes(bundleName)) throw new Error('Expected a bundle filename');
  const mount = await mkdtemp(join(tmpdir(), 'worka-dmg-'));
  const errors = [];
  try {
    await run('/usr/bin/hdiutil', ['attach', '-readonly', '-nobrowse', '-mountpoint', mount, resolve(image)]);
    const app = join(mount, bundleName);
    await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', '--verbose=2', app]);
    await verifyInputs(app);
  } catch (error) { errors.push(error); }
  finally {
    // Attach may have partially succeeded. Never recursively delete a mountpoint.
    try { await run('/usr/bin/hdiutil', ['detach', mount]); } catch (error) { errors.push(error); }
    try { await rmdir(mount); } catch (error) { errors.push(error); }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, `DMG verification or unmount failed: ${image}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  if (process.argv.length !== 3) throw new Error('Usage: node apps/desktop/scripts/verify-dmg-signature.mjs <image.dmg>');
  await verifyDmgSignature(process.argv[2]);
  console.log('DMG_APP_STRICT_SIGNATURE_VERIFIED');
}
