import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { stageReleasePayload } from '../../../scripts/release-payload.mjs';
import { copySource, validateTemplate } from '../../../src/desktop-template';
import { contained } from '../../../src/git-source';
import { copyPublication, readNotePublication } from '../../../src/note-publication';
import { copyDesktopExtension, readDesktopExtension } from '../../../src/desktop-extension-publication';
import { nodeRuntimeTarget } from '../../../scripts/node-runtime-target';

/** Apply only the reviewed desktop's declared files, never the source profile. */
export async function stageOfficialTemplates(source: string, destination: string) {
  const template = validateTemplate(JSON.parse(await readFile(resolve(source, 'official-desktop/desktop.json'), 'utf8')));
  const target = template.extensions?.length ? await nodeRuntimeTarget() : undefined;
  for (const note of template.notes) {
    if (!note.source || note.source.repository || !note.source.path.startsWith('installed-desktop/')) throw new Error('内版官方便笺必须使用 installed-desktop/ 随包源码');
    const directory = await contained(source, note.source.path);
    if (!(await readNotePublication(directory)).onboarding?.steps.length) throw new Error(`官方便笺 ${note.name} 缺少首次使用说明`);
  }
  for (const extension of template.extensions ?? []) {
    if (!extension.path.startsWith('installed-desktop/extensions/')) throw new Error('内版官方后台必须使用 installed-desktop/extensions/ 随包源码');
    await readDesktopExtension(await contained(source, extension.path), target);
  }
  await rm(resolve(destination, 'official-desktop'), {recursive: true, force: true});
  await rm(resolve(destination, 'installed-desktop'), {recursive: true, force: true});
  for (const note of template.notes) {
    const path = note.source!.path, directory = await contained(source, path);
    await copyPublication(directory, resolve(destination, path), await readNotePublication(directory));
  }
  for (const extension of template.extensions ?? []) {
    await copyDesktopExtension(await contained(source, extension.path), resolve(destination, extension.path), target);
  }
  for (const relation of template.relations ?? []) {
    if (!relation.source) continue;
    if (!relation.source.path.startsWith('official-desktop/relations/')) throw new Error('内版官方连线必须使用随包 Skill 源码');
    await copySource(await contained(source, relation.source.path), resolve(destination, relation.source.path));
  }
  await mkdir(resolve(destination, 'official-desktop'), {recursive: true});
  await writeFile(resolve(destination, 'official-desktop/desktop.json'), JSON.stringify(template, null, 2) + '\n');
}

/** Reuse the shared audited release boundary. */
export async function stageWorkaPayload(root: string, destination: string, _node = 'npm', _npm?: string) {
  await stageReleasePayload(root, destination);
}
