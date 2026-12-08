import type { SkillConnectionEventSelection, SkillConnectionView } from './skill-connection-model';
import { AdmissionOwner } from './lifecycle/admission-owner';

/** Relation-bound authoring only; the host validates and persists event subscriptions. */
export interface SkillConnectionRecipeContext {
  readonly relation: SkillConnectionView;
  createDraft(): Promise<string>;
  subscribe(subscriptions: SkillConnectionEventSelection[]): Promise<SkillConnectionView>;
}
export type SkillConnectionRecipe = (context: SkillConnectionRecipeContext) => Promise<string>;
type Entry = {seed: SkillConnectionRecipe; owner: AdmissionOwner};

export function isSkillConnectionRecipeName(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/.test(value);
}

/** Generic registration protocol. Installed extensions own recipe names and semantics. */
export class SkillConnectionRecipeRegistry {
  private readonly entries = new Map<string, Entry>();

  register(name: string, seed: SkillConnectionRecipe): () => Promise<void> {
    if (!isSkillConnectionRecipeName(name)) throw new Error(`Invalid connection recipe name: ${name}`);
    if (this.entries.has(name)) throw new Error(`Connection recipe already registered: ${name}`);
    const entry: Entry = {seed, owner: new AdmissionOwner('Connection recipe', () => new Error(`Connection recipe was unloaded: ${name}`))};
    this.entries.set(name, entry);
    return () => {
      if (this.entries.get(name) === entry) this.entries.delete(name);
      return entry.owner.close();
    };
  }

  has(name: string) {return this.entries.has(name);}

  async seed(name: string, relation: SkillConnectionView, createDraft: () => Promise<string>,
    subscribe?: (subscriptions: SkillConnectionEventSelection[]) => Promise<SkillConnectionView>): Promise<string> {
    const entry = this.entries.get(name);
    if (!entry) throw new Error(`Connection recipe unavailable: ${name}. Install or enable its extension.`);
    let active = true;
    const selections: Promise<SkillConnectionView>[] = [];
    const task = entry.owner.run(async () => {
      try {
        const draft = await entry.seed(Object.freeze({relation: structuredClone(relation), createDraft: () => {
          if (!active) return Promise.reject(new Error(`Connection recipe has finished: ${name}`));
          return createDraft();
        }, subscribe: (subscriptions: SkillConnectionEventSelection[]) => {
          if (!active) return Promise.reject(new Error(`Connection recipe has finished: ${name}`));
          if (!subscribe) return Promise.reject(new Error(`Connection recipe event subscriptions unavailable: ${name}`));
          const selection = subscribe(structuredClone(subscriptions)).then(selected => structuredClone(selected));
          selections.push(selection);
          void selection.catch(() => {});
          return selection;
        }}));
        active = false;
        // A recipe cannot let a started host update escape its admission lifetime.
        await Promise.all(selections);
        return draft;
      } finally {active = false; await Promise.allSettled(selections);}
    });
    try {return await task;} finally {active = false;}
  }
}
