import { resolve } from 'node:path';
import type { WorkaExtensionHost } from '../../src/host';
import { seedDeskPreviewSkill, seedFeaturePreviewArchiveSkill, seedSlackTodoDeskSkill, seedTodoDeskSkill,
  selectDeskPreviewSubscriptions, selectFeaturePreviewArchiveSubscriptions, selectSlackTodoDeskSubscriptions, selectTodoDeskSubscriptions } from './recipes';

/** Distribution-owned recipes retain the published desktop template identifiers. */
export async function registerSkillConnectionRecipes(host: Pick<WorkaExtensionHost, 'skillRecipes' | 'register'>, packageRoot: string) {
  const templateRoot = resolve(packageRoot, 'templates/skill-connections');
  const releases: Array<() => Promise<void>> = [];
  let closing: Promise<void> | undefined;
  const close = () => closing ??= Promise.allSettled(releases.map(release => release())).then(results => {
    const errors = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (errors.length) throw new AggregateError(errors.map(result => result.reason), 'Connection recipe cleanup failed');
  });
  try {
    for (const [name, {seed, select}] of Object.entries({
      'todo-desk': {seed: seedTodoDeskSkill, select: selectTodoDeskSubscriptions},
      'feature-preview-archive': {seed: seedFeaturePreviewArchiveSkill, select: selectFeaturePreviewArchiveSubscriptions},
      'desk-preview': {seed: seedDeskPreviewSkill, select: selectDeskPreviewSubscriptions},
      'slack-todo-desk': {seed: seedSlackTodoDeskSkill, select: selectSlackTodoDeskSubscriptions},
    })) releases.push(host.skillRecipes.register(name, async ({relation, createDraft, subscribe}) => {
      const selected = await subscribe(select(relation));
      return seed(selected, {createDraft}, templateRoot);
    }));
    return await host.register('skill-connection-recipes', {
      invoke: async () => {throw new Error('Use the registered connection recipes');},
      quiescence: { pause() {}, inspect: async () => ({ idle: true, nextWakeAt: null }), resume() {} },
      beginClose: close,
      close,
    });
  } catch (cause) {
    try {await close();} catch (cleanup) {throw new AggregateError([cause, cleanup], 'Connection recipe registration failed');}
    throw cause;
  }
}
