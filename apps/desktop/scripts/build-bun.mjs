import { prepareVerifiedArchive } from './go-toolchain.mjs';

// Official v1.4.4 SHASUMS256.txt: https://github.com/oven-sh/bun/releases/tag/bun-v1.4.4
const archives = {
  'darwin/arm64': ['bun-darwin-aarch64', 'c240d7f0ccb90c263a849fcdb09b7ee62630d921348ed6aafda86b9d577bc510'],
  'win32/x64': ['bun-windows-x64-baseline', '0f20ce6674d4f2dbcc8c5d59fdf99f7ba45f8c3b367e0f5781cbfa30a1c78d99'],
};

export function usableBun(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!match) return false;
  const [major, minor, patch] = match.slice(1).map(Number);
  return major > 1 || (major === 1 && (minor > 4 || (minor === 4 && patch >= 4)));
}

export function prepareBuildBun({ cache, platform, arch }) {
  const entry = archives[`${platform}/${arch}`];
  if (!entry) throw new Error(`No managed build Bun for ${platform}/${arch}`);
  const [directory, expected] = entry, name = `${directory}-1.4.4.zip`;
  return prepareVerifiedArchive({ cache, name, expected, directory, label: 'Bun 1.4.4',
    url: `https://github.com/oven-sh/bun/releases/download/bun-v1.4.4/${directory}.zip`, executable: platform === 'win32' ? 'bun.exe' : 'bun' });
}
