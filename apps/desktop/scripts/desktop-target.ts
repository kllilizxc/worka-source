export type DesktopPlatform = 'darwin' | 'win32';
export type DesktopTarget = { platform: DesktopPlatform; arch: 'arm64' | 'x64' };

export function desktopTarget(platform: string = process.env.WORKA_DESKTOP_PLATFORM ?? (process.platform === 'win32' ? 'win32' : 'darwin')): DesktopTarget {
  if (platform === 'darwin') return { platform, arch: 'arm64' };
  if (platform === 'win32') return { platform, arch: 'x64' };
  throw new Error('Desktop platform must be darwin (Apple Silicon) or win32 (Windows x64)');
}

export function assertNativeBuild(target: DesktopTarget, platform = process.platform, arch = process.arch) {
  if (platform !== target.platform || arch !== target.arch) throw new Error(
    `Build ${target.platform}/${target.arch} on a matching native host; WSL/Linux cannot prepare Windows native dependencies.`,
  );
}

export const goTarget = (target: DesktopTarget) => ({ GOOS: target.platform === 'win32' ? 'windows' : 'darwin', GOARCH: target.arch === 'x64' ? 'amd64' : 'arm64' });
export const connectionBinary = (target: DesktopTarget) => `bin/worka-tunnel${target.platform === 'win32' ? '.exe' : ''}`;
