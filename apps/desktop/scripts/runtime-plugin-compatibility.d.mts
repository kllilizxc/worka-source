export function assertRuntimePluginCompatibility(runtime: string): Promise<{
  runtimeVersion: string;
  plugins: { name: string; version: string }[];
}>;
export function assertAgentPluginCompatibility(runtime: string, agent: { package: string; version: string }, archive: string): Promise<void>;
