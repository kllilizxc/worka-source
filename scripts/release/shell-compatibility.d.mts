/** Returns the exact installed shell hash only if its code and resources are compatible. */
export function compatibleInstalledShell(baseApp: string, candidateApp: string): Promise<string | undefined>;
