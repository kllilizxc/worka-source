import { rename, rm, writeFile } from 'node:fs/promises';

export async function writeFileAtomic(path: string, content: string | Uint8Array, options?: { mode?: number }) {
  const temporary = path + '.tmp';
  try {
    await writeFile(temporary, content, options);
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true }).catch(error => {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code !== 'EISDIR' && code !== 'ERR_FS_EISDIR') throw error;
    });
  }
}
