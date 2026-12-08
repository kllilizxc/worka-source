import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { stripReleaseMaps, auditReleasePayload } from '../../../scripts/release-audit.mjs';
import { normalizeReleasePermissions } from '../../../scripts/release-payload.mjs';
import { verifyBundledRuntime } from '../../../providers/wechat/runtime/verify-release.mjs';

// Keep the Windows release scan in a fresh bundled Node process after preparation.
export async function finalizeRuntime(runtime, internalTemplates = false) {
  await stripReleaseMaps(runtime);
  console.log('Runtime source maps removed.');
  await normalizeReleasePermissions(runtime);
  console.log('Runtime permissions normalized.');
  const wechat = await verifyBundledRuntime(resolve(runtime, 'worka/dist/providers/wechat/runtime'));
  const summary = await auditReleasePayload(runtime, { allowDependencies: true, preparedWindowsRuntime: true, internalTemplates,
    trustedWechatRuntimeSha256: wechat.release.sha256 });
  console.log('RUNTIME_RELEASE_AUDIT_OK', summary);
  return summary;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  if (!process.argv[2] || process.argv.slice(3).some(arg => arg !== '--internal-templates')) throw new Error('Usage: node finalize-runtime.mjs <runtime> [--internal-templates]');
  await finalizeRuntime(resolve(process.argv[2]), process.argv.includes('--internal-templates'));
}
