import { z } from 'zod';
import type { NoteModel, NoteActionContext, NoteQueryContext } from './note';
import type { NoteOperation } from './capabilities';
import type { JsonValue } from './types';

type InputObject = z.ZodObject<z.ZodRawShape>;
type Literal = string | number | boolean;

/** One read the provider serves through an extension resource. */
export interface ProviderQuery<I extends InputObject = InputObject, O extends z.ZodType = z.ZodType> {
  /** What a note's caller passes, without the scope fields. */
  input: I;
  output: O;
  /** Defaults to `extension.<extension>.<name>`. */
  resource?: `extension.${string}`;
  /** Constant fields added to every call, e.g. `{ op: 'cards' }` for a shared resource. */
  fixed?: Record<string, Literal>;
  description?: string;
}
/** One write the provider serves through an extension method. */
export interface ProviderAction<I extends InputObject = InputObject, O extends z.ZodType = z.ZodType> {
  input: I;
  output: O;
  /** Defaults to the action's name. */
  method?: string;
  fixed?: Record<string, Literal>;
  description?: string;
  idempotent?: boolean;
  /** Query names whose unparameterized snapshots refresh after this action commits. */
  invalidates?: readonly string[];
}
export interface ProviderContract<
  Scope extends InputObject = InputObject,
  Q extends Record<string, ProviderQuery> = Record<string, ProviderQuery>,
  A extends Record<string, ProviderAction> = Record<string, ProviderAction>,
> {
  /** The extension that serves this contract. */
  extension: string;
  /** Fields every call needs that the mounting note supplies, e.g. `{ projectId }`. */
  scope: Scope;
  queries: Q;
  actions: A;
}
type AnyContract = ProviderContract<InputObject, Record<string, ProviderQuery>, Record<string, ProviderAction>>;
type BoundOperations<C extends AnyContract> = {
  queries: { [K in keyof C['queries']]: NoteOperation<C['queries'][K]['input'], C['queries'][K]['output'], 'query'> };
  actions: { [K in keyof C['actions']]: NoteOperation<C['actions'][K]['input'], C['actions'][K]['output'], 'action'> };
};
export type BoundProviderContract<C extends AnyContract> = Readonly<C> & {
  bind<N extends NoteModel>(note: N, scope: z.input<C['scope']>): BoundOperations<C>;
};

const NAME = /^[A-Za-z_$][\w$]*$/;
/**
 * The provider publishes this once (for example as `@example/provider-contract`) and
 * every note imports it. It only describes the wire shape; it grants nothing.
 */
export function defineProviderContract<const C extends AnyContract>(contract: C): BoundProviderContract<C> {
  if (typeof contract.extension !== 'string' || !contract.extension.trim()) throw new Error('A provider contract needs its extension name');
  const scopeKeys = Object.keys(contract.scope.shape);
  for (const [kind, entries] of [['query', contract.queries], ['action', contract.actions]] as const) {
    for (const [name, entry] of Object.entries(entries)) {
      if (!NAME.test(name)) throw new Error(`Provider ${kind} "${name}" needs an identifier name`);
      const clash = Object.keys(entry.input.shape).find(key => scopeKeys.includes(key));
      if (clash) throw new Error(`Provider ${kind} "${name}" must not take scope field "${clash}" as input; the mounting note supplies it`);
      if (kind === 'action') for (const target of (entry as ProviderAction).invalidates ?? []) {
        if (!Object.hasOwn(contract.queries, target)) throw new Error(`Provider action "${name}" invalidates unknown query "${target}"`);
      }
    }
  }
  const bind = (note: NoteModel, scope: unknown): BoundOperations<C> => {
    const mounted = contract.scope.parse(scope) as Record<string, Literal>;
    const queries = Object.fromEntries(Object.entries(contract.queries).map(([name, entry]) => [name, note.query({
      description: entry.description ?? name, input: entry.input, output: entry.output,
    }, async (ctx: NoteQueryContext<NoteModel>, input: object) => {
      const snapshot = await ctx.resources.read({ name: entry.resource ?? `extension.${contract.extension}.${name}`, input: { ...input, ...mounted, ...entry.fixed } as JsonValue });
      if (snapshot.error || snapshot.data === undefined) throw new Error(snapshot.error ?? `Provider query is not ready: ${name}`);
      return snapshot.data;
    })]));
    const actions = Object.fromEntries(Object.entries(contract.actions).map(([name, entry]) => [name, note.action({
      description: entry.description ?? name, input: entry.input, output: entry.output, ...(entry.idempotent ? { idempotent: true } : {}),
    }, async (ctx: NoteActionContext<NoteModel>, input: object) => {
      const output = await ctx.host.extensions.request(contract.extension, entry.method ?? name, { ...input, ...mounted, ...entry.fixed });
      await Promise.all((entry.invalidates ?? []).map(async target => {
        const query = contract.queries[target]!;
        await ctx.resources.revalidate({ name: query.resource ?? `extension.${contract.extension}.${target}`, input: { ...mounted, ...query.fixed } as JsonValue }).catch(() => undefined);
      }));
      return output;
    })]));
    return { queries, actions } as BoundOperations<C>;
  };
  return Object.freeze({ ...contract, bind });
}
