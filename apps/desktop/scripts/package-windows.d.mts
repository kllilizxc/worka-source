export interface WindowsUpdateMetadata {
  version: string;
  files: { url: string; sha512: string; size: number }[];
  path: string;
  sha512: string;
  workaEdition: 'external' | 'internal';
  stagingPercentage: number;
}
export function windowsUpdateMetadata(version: string, edition: 'external' | 'internal', installerName: string, sha512: string, size: number): WindowsUpdateMetadata;
export function packageWindows(options?: { projectDir?: string; platform?: string; nativeUpdates?: boolean; build?: (...args: any[]) => Promise<string[]> }): Promise<{ appPath: string; files: string[] }>;
