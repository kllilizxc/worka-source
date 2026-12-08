import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';

/** Parse a note guide; connection workspaces are ordinary files and do not use this parser. */
export function parseSkillGuide(source: string) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/.exec(source);
  if (!match) throw new Error('SKILL.md requires YAML name and description');
  const meta = parseYaml(match[1]!) as Record<string, unknown>;
  if (!meta || typeof meta.name !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(meta.name) || meta.name.length > 64 || typeof meta.description !== 'string' || !meta.description.trim() || !match[2]!.trim()) throw new Error('Invalid SKILL.md name, description or body');
  return { name: meta.name, description: meta.description.trim(), content: match[2]!.trim() };
}

/** Snapshot the guide and its linked Markdown into an immutable artifact. */
export async function snapshotSkillGuide(directory: string, target: string) {
  const root = await realpath(directory);
  const sourcePath = resolve(root, 'SKILL.md');
  const pathInside = async (path: string) => {
    const actual = await realpath(path);
    const suffix = relative(root, actual);
    if (suffix === '..' || suffix.startsWith('../') || isAbsolute(suffix)) throw new Error(`Skill resource escapes instance: ${path}`);
    return actual;
  };
  const source = await readFile(await pathInside(sourcePath), 'utf8');
  const guide = parseSkillGuide(source);
  await mkdir(target, { recursive: true });
  await writeFile(resolve(target, 'SKILL.md'), source);
  const visited = new Set<string>(['SKILL.md']);
  const copyLinks = async (body: string, from: string) => {
    for (const match of body.matchAll(/\]\(([^\s)#]+)(?:#[^)]*)?\)/g)) {
      const link = match[1]!;
      if (/^[a-z][a-z\d+.-]*:/i.test(link) || link.startsWith('#')) continue;
      const path = relative(root, resolve(root, dirname(from), link)).replaceAll('\\', '/');
      // These are generated from code by the note contract builder.
      if (path === 'references/api.d.ts' || path.startsWith('references/types/')) continue;
      if (path === '..' || path.startsWith('../') || isAbsolute(path) || !path.endsWith('.md')) throw new Error(`Unsupported skill resource: ${link}`);
      if (visited.has(path)) continue;
      visited.add(path);
      const linked = await readFile(await pathInside(resolve(root, path)), 'utf8');
      await mkdir(dirname(resolve(target, path)), { recursive: true });
      await writeFile(resolve(target, path), linked);
      await copyLinks(linked, path);
    }
  };
  await copyLinks(guide.content, 'SKILL.md');
  return guide;
}
