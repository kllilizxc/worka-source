export const RESOLUTION_CACHE_MARKER='/* worka-resolution-component-cache-v1 */';
export function optimizeResolution(source) {
  if(source.includes(RESOLUTION_CACHE_MARKER))return source;
  const marker='function compileResolution(resolution) {';
  if(source.split(marker).length!==2)throw new Error('Unsupported DSH runtime resolution implementation');
  return source.replace(marker,marker+`
    ${RESOLUTION_CACHE_MARKER}
    const componentCache = new Map();
    const cacheKey = createRequire(import.meta.url)('node-addon-require-builtin').requireBuiltin('internal/fs/utils').realpathCacheKey;
    function canonicalPath(path) {
      try { return realpathSync(path, {[cacheKey]: componentCache}); }
      catch { return resolve(path); }
    }
    function prefixes(path) {
      const configured = resolve(path) + sep;
      const canonical = canonicalPath(path) + sep;
      return canonical === configured ? [configured] : [configured, canonical];
    }
  `);
}
