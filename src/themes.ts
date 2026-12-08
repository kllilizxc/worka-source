import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { watch, type FSWatcher } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import type { Theme, ThemeCatalog } from '@dsh-workbench/runtime/internal';

const required = ['background', 'foreground', 'card', 'card-foreground', 'popover', 'popover-foreground', 'primary', 'primary-foreground', 'secondary', 'secondary-foreground', 'muted', 'muted-foreground', 'accent', 'accent-foreground', 'destructive', 'destructive-foreground', 'border', 'input', 'ring', 'chart-1', 'chart-2', 'chart-3', 'chart-4', 'chart-5', 'success', 'success-foreground', 'warning', 'warning-foreground', 'font-family', 'radius', 'radius-sm'];
export function parseTheme(value: unknown): Theme {
  const t = value as Theme;
  if (!t || typeof t.id !== 'string' || !/^[a-z][a-z0-9-]*$/.test(t.id) || t.id === 'system' || typeof t.name !== 'string' || !t.name.trim() || !['light', 'dark'].includes(t.colorScheme) || !t.tokens || typeof t.tokens !== 'object' || Array.isArray(t.tokens)) throw new Error('主题需要有效的 id、name、colorScheme 和 tokens');
  for (const key of required) if (!t.tokens[key]) throw new Error(`主题 ${t.id} 缺少 token: ${key}`);
  for (const [key, value] of Object.entries(t.tokens)) {
    if (!/^[a-z][a-z0-9-]*$/.test(key) || typeof value !== 'string' || !value.trim() || /[;{}<>]|url\s*\(|@import/i.test(value)) throw new Error(`主题 ${t.id} 的 token ${key} 无效`);
  }
  return { id: t.id, name: t.name, colorScheme: t.colorScheme, tokens: t.tokens };
}

/** Existing design directories keep user edits but still need newly introduced palettes. */
async function addMissingBuiltinPalettes(directory: string, defaults: string) {
  for (const entry of await readdir(resolve(defaults, 'themes'), { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const path = resolve(directory, 'themes', entry.name, 'theme.json');
    let content: string;
    try { content = await readFile(path, 'utf8'); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    const value = JSON.parse(content);
    const theme = parseTheme(value);
    const builtin = parseTheme(JSON.parse(await readFile(resolve(defaults, 'themes', entry.name, 'theme.json'), 'utf8')));
    if (theme.id !== builtin.id || theme.colorScheme !== builtin.colorScheme) continue;
    const missing = Object.fromEntries(Object.entries(builtin.tokens).filter(([key]) => key.startsWith('palette-') && !(key in theme.tokens)));
    if (!Object.keys(missing).length) continue;
    const staging = await mkdtemp(resolve(dirname(path), '.worka-palette-'));
    try {
      const prepared = resolve(staging, 'theme.json');
      await writeFile(prepared, JSON.stringify({ ...value, tokens: { ...theme.tokens, ...missing } }, null, 2) + '\n');
      await rename(prepared, path);
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }
}
export class ThemeService {
  catalog!: ThemeCatalog;
  private watcher?: FSWatcher;
  private timer?: ReturnType<typeof setTimeout>;
  private queue = Promise.resolve();
  private generation: object | undefined = {};
  constructor(readonly directory: string, private changed: () => void) {}
  async start(defaults: string) {
    this.close();
    const generation = this.generation = {};
    let entries: string[];
    try { entries = await readdir(this.directory); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      entries = [];
    }
    if (this.generation !== generation) return;
    if (!entries.length) {
      const parent = dirname(this.directory);
      await mkdir(parent, { recursive: true });
      const staging = await mkdtemp(resolve(parent, '.worka-design-'));
      try {
        const prepared = resolve(staging, 'design');
        await cp(defaults, prepared, { recursive: true, force: false, errorOnExist: true });
        // Publish only a complete copy. Rename also recovers an empty directory
        // left by an interrupted/older initializer without overwriting user files.
        await rename(prepared, this.directory);
      } finally {
        await rm(staging, { recursive: true, force: true });
      }
    }
    if (this.generation !== generation) return;
    await addMissingBuiltinPalettes(this.directory, defaults);
    if (this.generation !== generation) return;
    await this.reload();
    if (this.generation !== generation) return;
    if (!this.catalog.themes.length) throw new Error(this.catalog.error ?? '没有可用主题');
    this.watcher = watch(this.directory, { recursive: true }, () => {
      if (this.generation !== generation) return;
      clearTimeout(this.timer);
      this.timer = setTimeout(() => {
        if (this.generation !== generation) return;
        this.timer = undefined;
        void this.reload();
      }, 100);
    });
  }
  reload(): Promise<void> {
    const generation = this.generation;
    this.queue = this.queue.then(async () => {
      if (!generation || this.generation !== generation) return;
      let catalog: ThemeCatalog;
      try {
        const themes: Theme[] = [];
        for (const entry of (await readdir(resolve(this.directory, 'themes'), { withFileTypes: true })).sort((a,b) => a.name.localeCompare(b.name))) {
          if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
          const theme = parseTheme(JSON.parse(await readFile(resolve(this.directory, 'themes', entry.name, 'theme.json'), 'utf8')));
          if (theme.id !== entry.name) throw new Error(`主题目录 ${entry.name} 必须与 id 一致`);
          themes.push(theme);
        }
        if (!themes.length) throw new Error('至少需要一个有效主题');
        const revision = createHash('sha256').update(JSON.stringify(themes)).digest('hex').slice(0,16);
        if (revision === this.catalog?.revision && !this.catalog.error) return;
        catalog = { revision, themes };
      } catch (error) {
        catalog = { revision: this.catalog?.revision ?? '', themes: this.catalog?.themes ?? [], error: String(error) };
      }
      // A close or explicit restart may retire this read while filesystem I/O is pending.
      if (this.generation !== generation) return;
      this.catalog = catalog;
      this.changed();
    });
    return this.queue;
  }
  close() {
    this.generation = undefined;
    this.watcher?.close(); this.watcher = undefined;
    clearTimeout(this.timer); this.timer = undefined;
  }
}
