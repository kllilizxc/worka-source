import { dirname } from 'node:path';

// electron-builder creates the embedded payload with this same pinned 7za.
// Resolve it only for the actual NSIS build (including prepackaged fixtures).
export function windowsInstallerOptions() {
  return { effectiveOptionComputed: async ([defines]) => {
    const { getPath7za } = await import('app-builder-lib/out/toolsets/7zip.js');
    defines.WORKA_7ZA = await getPath7za();
    defines.WORKA_7ZA_LICENSES = dirname(dirname(defines.WORKA_7ZA));
    const edition = process.env.WORKA_APP_EDITION ?? 'external';
    if (!['internal', 'external'].includes(edition)) throw new Error('Invalid Windows installer edition');
    defines.WORKA_EDITION = edition;
    return false; // Continue the normal signed-uninstaller and installer build.
  } };
}
