export const APP_BACKUP_FORMAT: 2;
export const BUILD_SEAL: string;
export const BUILD_METADATA: string;
export interface BuildReference { path: string; sha256: string; files: number; bytes: number }
export interface AppBackupManifest { format: 2; complete: boolean; authors?: boolean; copied: string[]; references: BuildReference[] }
export function appBackupPath(path: string, references?: BuildReference[]): 'copy' | 'preserve' | 'discard';
export function durableJson(path: string, value: unknown): Promise<void>;
export function readBuildSeal(directory: string): Promise<{ format: 1; sha256: string; files: number; bytes: number } | undefined>;
export function sealNoteBuild(directory: string): Promise<void>;
export function collectBuildReferences(dataRoot: string, targetBackupFormat?: number): Promise<BuildReference[]>;
export function readAppBackupManifest(backup: string): Promise<AppBackupManifest | undefined>;
export function verifyBuildReferences(dataRoot: string, references: BuildReference[]): Promise<void>;
export function pinnedBuilds(dataRoot: string): Promise<Set<string>>;
export function removeUnpinnedNoteBuilds(dataRoot: string, noteId: string): Promise<void>;
