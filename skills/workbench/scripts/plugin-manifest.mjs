export function pluginManifest(value) {
  if (value?.schemaVersion !== 1 || typeof value.id !== 'string' || !/^[a-z0-9][a-z0-9._-]*$/.test(value.id) || typeof value.title !== 'string' || !value.title.trim()) throw new Error('需要新版 worka.json：schemaVersion、id、title');
  if (!value.icon || !['emoji','svg'].includes(value.icon.type) || (value.icon.type === 'emoji' ? typeof value.icon.value !== 'string' : typeof value.icon.src !== 'string')) throw new Error('插件必须声明自己的 icon');
  if (value.backend !== undefined && (typeof value.backend.packageName !== 'string' || typeof value.backend.build !== 'boolean')) throw new Error('backend 需要 packageName 和 build');
  if (!value.backend && !value.files?.length) throw new Error('插件必须声明后台或便笺模板');
  return value;
}
export function installationReceipt(value) {
  if (value?.schemaVersion !== 1 || !/^[a-f0-9]{40,64}$/.test(value.commit ?? '') || !value.repository || !value.ref) throw new Error('缺少固定 Git 安装记录');
  pluginManifest(value.manifest);
  return value;
}
