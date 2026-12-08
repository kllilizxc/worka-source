import { registerSkillConnectionRecipes } from './skill-connections/registration';
import { registerExecutionNote } from './execution-list/registration';
import { registerCandidatePreview } from './candidate-preview/registration';
import { registerReferenceFiles } from './reference-files/registration';
import { registerWeather } from './weather/registration';
import type { Context } from '@deepseek-ai/cordis';
import type { WorkaExtensionHost } from '../src/host';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerOfficialTracker } from './feature-tracker/src/registration';
import { registerTaskArchive } from './task-archive/registration';
import type { WeChatConfig } from '../providers/wechat/index.ts';

/** Distribution composition runs as a separate DSH plugin; the Worka kernel does not import this module. */
export const name = 'worka-bundled-extensions';
export const inject = ['worka', 'skills'];
export interface Config { bunPath?: string; featureTracker?: boolean; taskArchive?: boolean; previewDesk?:import('./candidate-preview/shared').SharedPreviewConfig; providers?: Record<string, unknown>; wechat?: WeChatConfig | false }
export async function installBundledExtensions(host: WorkaExtensionHost, packageRoot: string, config: Config = {}, onError: (error: unknown) => void = () => {}) {
  const disposers: Array<() => void | Promise<void>> = [];
  let closing: Promise<void> | undefined;
  const close = () => closing ??= (async () => {
    const failures: unknown[] = [];
    for (const dispose of [...disposers].reverse()) try { await dispose(); } catch (error) { failures.push(error); }
    if (failures.length) throw new AggregateError(failures, 'Bundled extension shutdown failed');
  })();
  try {
    disposers.push(await registerExecutionNote(host));
    disposers.push(await registerCandidatePreview(host,config.previewDesk));
    disposers.push(await registerReferenceFiles(host, packageRoot));
    disposers.push(await registerWeather(host));
    disposers.push(await registerSkillConnectionRecipes(host, packageRoot));
    if (config.featureTracker !== false) disposers.push(await registerOfficialTracker({dataRoot:host.dataRoot,note:host.app.note,resources:host.runtime.resources,extensions:{register:host.register}}, packageRoot, config.bunPath ?? 'bun'));
    if (config.taskArchive !== false) disposers.push(await registerTaskArchive(host, onError, process.env.WORKA_REPLAY === '1'));
    return close;
  } catch (cause) {
    try { await close(); } catch (cleanup) { throw new AggregateError([cause, cleanup], 'Bundled extension activation failed'); }
    throw cause;
  }
}
export async function apply(ctx: Context, config: Config = {}) {
  const host = (ctx as Context & {worka: WorkaExtensionHost}).worka;
  const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const dispose = await installBundledExtensions(host, packageRoot, config, error => ctx.logger.error(String(error)));
  ctx.effect(() => dispose, 'worka bundled extensions');
  if (config.featureTracker !== false) {
    const root = resolve(packageRoot, 'plugins/feature-tracker/runtime');
    const path = resolve(root, 'SKILL.md');
    try {
      const content = await readFile(path, 'utf8');
      const skill = ctx.skills.register({name:'official-feature-tracker',description:'功能台账、仓库识别与 CI/CD 跟踪',source:'bundled',path,resourceBase:{kind:'directory',path:root},content:`${content}\n本指南属于 official-feature-tracker。通过连线交付时先确认目标便笺实际使用的插件；目标为其他 Tracker 时沿用其指南。官方版目录取目标便笺扩展 state 返回的 home，不按调用方或执行台 ID 拼目录。CLI 使用该 home 与目标便笺扩展 state 返回的 context.cli 绝对路径。`});
      ctx.effect(() => skill, 'feature tracker skill');
    } catch (error) { await dispose(); throw error; }
  }
}
