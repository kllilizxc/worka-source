import { readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { withFeature } from './register';

export async function setArchived(home: string, id: string, archived: boolean) {
  return withFeature(home, id, async file => {
    const source = readFileSync(file, 'utf8');
    const match = /^---\r?\n([\s\S]*?)\r?\n---((?:\r?\n|$)[\s\S]*)$/.exec(source);
    if (!match) throw new Error('缺少 YAML frontmatter');
    const meta = Bun.YAML.parse(match[1]!) as Record<string, unknown>;
    if (meta.id !== id) throw new Error('功能记录 ID 与文件冲突');
    meta.archived = archived;
    const text = `---\n${Bun.YAML.stringify(meta).trimEnd()}\n---${match[2]}`;
    const temp = `${file}.${crypto.randomUUID()}.tmp`;
    try {
      writeFileSync(temp, text);
      renameSync(temp, file);
    } finally { rmSync(temp, { force: true }); }
    return { id, archived, title: typeof meta.title === 'string' ? meta.title : id,
      revision: createHash('sha256').update(text).digest('hex') };
  });
}
