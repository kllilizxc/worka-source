export interface TunnelSpec { id: 'worka-tunnel'; name: string; version: string; asset: string; executable: string; sha256: string; bytes: number }
export function tunnelSpec(runtime: string): Promise<TunnelSpec>;
export function makeTunnelOptional(runtime: string): Promise<TunnelSpec | undefined>;
export function stageTunnelAsset(runtime: string, directory: string): Promise<TunnelSpec & {path: string}>;
