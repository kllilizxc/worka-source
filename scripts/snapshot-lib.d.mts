export interface CopyTreeOptions {
  sessionDirectory?: string;
  exclude?: (path: string) => boolean;
}
export function projectKey(cwd: string): string;
export function copyTree(from: string, to: string, fromRoot: string, toRoot: string, options?: CopyTreeOptions): Promise<void>;
