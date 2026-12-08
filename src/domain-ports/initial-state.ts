import type { JsonValue } from '../core/types';
import { Subscribers } from '../lifecycle/registrations';

export type InitialStateProjector = (initial: JsonValue) => JsonValue | Promise<JsonValue>;
/** Pure, registration-ordered transforms; errors stop the pipeline before a state is persisted. */
export class InitialStatePort {
  private readonly projections = new Subscribers<InitialStateProjector>('note initial-state projections');
  get available() { return this.projections.available; }
  register(project: InitialStateProjector) { return this.projections.register(project); }
  resolve(initial: JsonValue): Promise<JsonValue> {
    return this.projections.reduce(structuredClone(initial), async (project, current) => structuredClone(await project(current)));
  }
}
