export function cacheNativeBuiltins(source) {
  const marker = '/* worka-native-builtin-cache-v1 */';
  if (source.includes(marker)) return source;
  const before = 'function requireBuiltin(moduleId) {\n    return api.requireBuiltin(moduleId);\n}';
  source = source.replaceAll('\r\n', '\n');
  if (source.split(before).length !== 2) throw new Error('Unsupported native builtin bridge');
  return source.replace(before, `${marker}
const builtinModules = new Map();
function requireBuiltin(moduleId) {
    if (builtinModules.has(moduleId)) return builtinModules.get(moduleId);
    const value = api.requireBuiltin(moduleId);
    if (value !== undefined) builtinModules.set(moduleId, value);
    return value;
}`);
}
