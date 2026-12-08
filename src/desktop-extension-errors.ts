/** Public package/version facts only; never include checkout paths or loader diagnostics. */
export class DesktopExtensionCompatibilityError extends Error {
  readonly code = 'desktop-extension-incompatible';
  readonly details: {packageName: string; version: string; dependency: string; actualVersion: string; required: string[]};
  constructor(packageName: string, version: string, dependency: string, actualVersion: string, required: readonly string[]) {
    super('桌面后台与当前 Worka 不兼容，请更新桌面后重试。');
    this.name = 'DesktopExtensionCompatibilityError';
    this.details = {packageName, version, dependency, actualVersion, required: [...new Set(required)]};
  }
}
