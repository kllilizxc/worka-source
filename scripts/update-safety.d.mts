export interface BackupSource { path: string; exclude?: string[]; excludeRoot?: string[]; filter?: (path: string) => boolean | Promise<boolean> }
export function cloneFile(source: string, target: string): Promise<void>;
export function cloneTree(source: string, target: string, options?: { filter?: (source: string, destination: string) => boolean | Promise<boolean>; errorOnExist?: boolean; force?: boolean }): Promise<void>;
export function backupSize(path: string, exclude?: string[], excludeRoot?: string[], filter?: (path: string) => boolean | Promise<boolean>): Promise<number>;
export function assertBackupSpace(destination: string, sources: BackupSource[], filesystem?: (...args: any[]) => Promise<any>): Promise<number>;
export function restoreDirectory(source: string, target: string): Promise<void>;
