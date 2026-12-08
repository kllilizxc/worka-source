import { lstat, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

// A publication fingerprints bytes, including CRLF in authored files and built
// contracts. Git must not rewrite them on add, checkout or archive. Keep the
// author's other attributes and override only byte-changing transport settings.
const footer = Buffer.from('\n# Worka publication: preserve the bytes verified by worka-prebuilt/manifest.json.\n* -text -filter -ident -working-tree-encoding -export-subst -export-ignore\n');
const ignoreFooter = Buffer.from('\n# Worka publication: keep all verified artifacts in Git.\n!*\n!*/\n!/**\n.DS_Store\n');
export const isGitAttributes = (file: string) => file.split('/').at(-1) === '.gitattributes';
export const isGitIgnore = (file: string) => file.split('/').at(-1) === '.gitignore';
export function publicationGitAttributes(bytes: Buffer = Buffer.alloc(0)): Buffer {
  return bytes.subarray(-footer.length).equals(footer) ? bytes : Buffer.concat([bytes, footer]);
}
export function publicationGitIgnore(bytes: Buffer = Buffer.alloc(0)): Buffer {
  return bytes.subarray(-ignoreFooter.length).equals(ignoreFooter) ? bytes : Buffer.concat([bytes, ignoreFooter]);
}

/** Keep frozen artifacts and runtime dependencies un-ignored when committed inside an author repository. */
export async function protectPublicationIgnore(directory: string, files: readonly string[]): Promise<string[]> {
  const path = resolve(directory, '.gitignore');
  const stat = await lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error; return undefined; });
  if (stat?.isSymbolicLink() || stat && !stat.isFile())
    throw new Error('发布传输文件不能包含符号链接或特殊文件：.gitignore');
  const original = files.includes('.gitignore') ? await readFile(path) : undefined;
  await writeFile(path, publicationGitIgnore(original));
  return [...new Set([...files, '.gitignore'])];
}

/** Finalize transport metadata before fingerprinting, including nested overrides. */
export async function protectPublicationTransport(directory: string, files: readonly string[]): Promise<string[]> {
  for (const file of new Set(['.gitattributes', ...files.filter(isGitAttributes)])) {
    let path = directory;
    for (const part of file.split('/')) {
      path = resolve(path, part);
      const stat = await lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error; return undefined; });
      if (stat?.isSymbolicLink() || stat && !(path === resolve(directory, file) ? stat.isFile() : stat.isDirectory()))
        throw new Error(`发布传输文件不能包含符号链接或特殊文件：${file}`);
    }
    const original = files.includes(file) ? await readFile(resolve(directory, file)) : undefined;
    await writeFile(resolve(directory, file), publicationGitAttributes(original));
  }
  return [...new Set([...files, '.gitattributes'])];
}
