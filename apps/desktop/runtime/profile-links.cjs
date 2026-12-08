const fs = require('node:fs/promises');
const path = require('node:path');
const missing = error => { if (error.code !== 'ENOENT') throw error; };
const normalized = value => process.platform === 'win32' ? path.normalize(value).toLowerCase() : path.normalize(value);

async function ensureRuntimeDirectoryLink(link, target, type, { fileSystem = fs, existing } = {}) {
  const entry = existing ?? await fileSystem.lstat(link).catch(missing);
  if (entry && !entry.isSymbolicLink()) throw new Error('Built-in component is not a directory link: ' + link);
  if (entry) {
    try {
      const [actual, expected] = await Promise.all([fileSystem.realpath(link), fileSystem.realpath(target)]);
      if (normalized(actual) === normalized(expected)) return false;
    } catch (error) { missing(error); }
  }
  await fileSystem.rm(link, { force: true });
  await fileSystem.symlink(target, link, type);
  return true;
}
module.exports = { ensureRuntimeDirectoryLink };
