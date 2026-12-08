const { readFile, writeFile, rm } = require('node:fs/promises');
const { resolve } = require('node:path');
const { pathToFileURL } = require('node:url');
const { execFileSync } = require('node:child_process');
const { dump } = require('js-yaml');
// The dir -> prepackaged workflow skips electron-builder's updater-config hook.
// Write it before resource sealing; electron-updater also needs its cache name.
async function configureAppUpdater(source, resources, updaterCacheDirName) {
  const value = await readFile(resolve(source, 'app-updates.json'), 'utf8').then(JSON.parse, error => { if (error.code !== 'ENOENT') throw error; });
  if (value && value.mode !== 'custom') {
    const {requiresAuth: _requiresAuth, windowsDeltaPublicKey: _windowsDeltaPublicKey, ...feed} = value;
    await writeFile(resolve(resources, 'app-update.yml'), dump({ ...feed, updaterCacheDirName }));
  }
}
async function removeElectronDemo(resources) {
  await rm(resolve(resources, 'default_app.asar'), { force: true });
  await rm(resolve(resources, 'default_app.asar.unpacked'), { recursive: true, force: true });
}
module.exports = async function ({ appOutDir, packager, electronPlatformName }) {
  const source = resolve(packager.projectDir, '.runtime');
  const windows = electronPlatformName === 'win32';
  const resources = resolve(appOutDir, windows ? 'resources' : 'Worka.app/Contents/Resources');
  await removeElectronDemo(resources);
  const { assertCanonicalWorka } = await import(pathToFileURL(resolve(__dirname, 'canonical-worka.mjs')).href);
  const { copyRuntimePayload } = await import(pathToFileURL(resolve(__dirname, 'runtime-payload.mjs')).href);
  const { auditReleasePayload } = await import(pathToFileURL(resolve(packager.projectDir, '../../scripts/release-audit.mjs')).href);
  const { verifyBundledRuntime } = await import(pathToFileURL(resolve(packager.projectDir, '../../providers/wechat/runtime/verify-release.mjs')).href);
  const workaSource = resolve(source, (await readFile(resolve(source, 'worka/package.json'), 'utf8').then(() => 'worka', error => { if (error.code !== 'ENOENT') throw error; return 'node_modules/@realiz3r/worka'; })));
  const wechatRuntime = await verifyBundledRuntime(resolve(workaSource, 'dist/providers/wechat/runtime'));
  const auditOptions = { allowDependencies: true, internalTemplates: process.env.WORKA_INTERNAL_DESKTOP_TEMPLATES === '1',
    trustedWechatRuntimeSha256: wechatRuntime.release.sha256 };
  let payload;
  if (windows) {
    // Validate junctions before materializing the portable tree. Optimize only
    // that copy; the preparation cache and user profiles are never modified.
    const { edition } = JSON.parse(await readFile(resolve(source, 'release.json'), 'utf8'));
    if (process.env.WORKA_APP_EDITION && process.env.WORKA_APP_EDITION !== edition) throw new Error('Windows runtime edition differs from the requested build.');
    await rm(resolve(resources, 'runtime'), { recursive: true, force: true });
    const { copyWindowsRuntime } = await import(pathToFileURL(resolve(__dirname, 'windows-runtime-links.ts')).href);
    payload = await copyWindowsRuntime(source, resolve(resources, 'runtime'));
    // Run the desktop policy before the NSIS and ZIP targets archive these files.
    execFileSync(process.execPath, [resolve(__dirname, 'audit-release.mjs'), resolve(resources, 'runtime'),
      ...(edition === 'internal' ? ['--internal'] : [])], { stdio: 'inherit' });
  } else {
    await auditReleasePayload(source, auditOptions);
    console.log('Desktop runtime input audit passed; copying runtime.');
    await rm(resolve(resources, 'runtime'), { recursive: true, force: true });
    payload = await copyRuntimePayload(source, resolve(resources, 'runtime'));

  }
  await assertCanonicalWorka(resolve(resources, 'runtime'));
  await configureAppUpdater(source, resources, packager.appInfo.updaterCacheDirName);
  if (windows) {
    const { installWindowsLauncher } = await import(pathToFileURL(resolve(__dirname, 'windows-launcher.mjs')).href);
    await installWindowsLauncher(appOutDir, packager.projectDir);
  }
  // Audit the actual optimized runtime plus Electron's app.asar before signing.
  console.log('Desktop runtime copied; auditing packaged resources.');
  console.log('PACKAGED_RESOURCES_AUDIT_OK', await auditReleasePayload(resources, auditOptions));
  console.error('RUNTIME_PAYLOAD_OPTIMIZED', JSON.stringify(payload));
};
module.exports.configureAppUpdater = configureAppUpdater;

module.exports.removeElectronDemo = removeElectronDemo;
