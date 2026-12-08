/** Configuration for installed providers comes from the local extension config. */
export function providerConfiguration(packageName: string, config?: Record<string, unknown>): unknown {
  const providers = config?.providers;
  if (providers && typeof providers === 'object' && !Array.isArray(providers) && Object.hasOwn(providers, packageName))
    return (providers as Record<string, unknown>)[packageName];
  // Preserve the existing bundled WeChat configuration entry.
  return packageName === '@realiz3r/worka-provider-wechat' ? config?.wechat : undefined;
}
