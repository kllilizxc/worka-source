/** Worka updates reuse the App-owned host libraries. */
export function assertDesktopUpdateDependencies(manifest: any) {
  if (Object.keys({ ...manifest.dependencies, ...manifest.optionalDependencies }).some(name =>
    name === '@deepseek-ai/cordis' || name === '@deepseek-ai/dsh' || name.startsWith('@deepseek-ai/dsh-'))) {
    throw new Error('Worka 更新包必须通过 peerDependencies 复用 App 的宿主组件，不能安装另一份 DSH 运行时');
  }
}
