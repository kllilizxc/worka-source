export function runtimePluginIdentities(config: string): string[];
export function verifyConnectionWorker(options: {
  electron: string;
  runtime: string;
  home: string;
  env: NodeJS.ProcessEnv;
}): Promise<void>;
export function verifyRuntimeStartup(options: {
  appPath: string;
  projectDir: string;
  platform?: NodeJS.Platform;
  electron?: string;
}): Promise<void>;
