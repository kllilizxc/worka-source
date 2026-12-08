export function prepareGoToolchain(options: { cache: string; platform?: string; arch?: string; explicit?: string }): Promise<{
  binary: string; root?: string; cleanup: () => Promise<void>;
}>;
