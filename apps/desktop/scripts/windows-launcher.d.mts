export function normalizeLauncherBytes(input: Uint8Array): Buffer;
export function buildWindowsLauncher(options: { output: string; icon?: string; source?: string; run?: (...args: any[]) => Promise<any> }): Promise<string>;
export function windowsLauncherIcon(pngPath: string, output: string): Promise<string>;
export function installWindowsLauncher(appOutDir: string, projectDir: string): Promise<void>;
