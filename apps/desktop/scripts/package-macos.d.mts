export function verifyUpdateArtifacts(directory: string, version: string, artifacts: string[], edition?: 'internal' | 'external'): Promise<string[]>;
export function releaseInputs(runtime: string, workaRoot?: string): Promise<Map<string, Buffer | undefined>>;
export function packageMacos(options?: Record<string, unknown>): Promise<{appPath: string; dmgPath: string}>;
