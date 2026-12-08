The shared model catalog revalidates on demand after the configurable catalogCacheMs duration (30 seconds by default). In-flight reads are shared, failures retain prior data, and durable session selection is unchanged. Host configuration follows the normal page injection contract.

ModelDirectoryResolver resolves `sessions`, `remote.session`, and optional `productAnalytics` through its owning plugin context rather than the caller proxy context so external slot consumers that inject only `modelDirectories` do not fail with missing `remote.session` injection.

ModelSelect paints `--dsw-menu-surface-fill` and both prefixed and unprefixed `--dsw-menu-backdrop-filter` directly on `.menu` (hiding MenuSurface's `z-index: -1` child layer) so mobile WebKit does not trap backdrop blur inside an isolated `overflow: hidden` parent.
