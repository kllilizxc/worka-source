import { z } from 'zod';
import type { ExtensionHost } from './types';
import type { ResourcesClient, ResourceSnapshot } from './resources';

/** A consumer-owned contract for the existing extension request boundary. */
export interface ExtensionMethod<I extends z.ZodType<Record<string, unknown>> = z.ZodType<Record<string, unknown>>, O extends z.ZodType = z.ZodType> {
  readonly extension: string;
  readonly method: string;
  readonly input: I;
  readonly output: O;
}

/** A consumer-owned contract for an existing extension resource. */
export interface ExtensionResource<I extends z.ZodType = z.ZodType, O extends z.ZodType = z.ZodType> {
  readonly name: `extension.${string}`;
  readonly input: I;
  readonly output: O;
}

/** Captures schemas and routing only; does not register a provider or grant access. */
export function extensionMethod<const D extends ExtensionMethod>(definition: D): Readonly<D> {
  return Object.freeze({ ...definition });
}

/** Captures schemas and routing only; reads retain the host's resource ownership. */
export function extensionResource<const D extends ExtensionResource>(definition: D): Readonly<D> {
  return Object.freeze({ ...definition });
}

/** Validate before dispatch and after execution; never retries an extension call. */
export async function requestExtension<D extends ExtensionMethod>(
  extensions: Pick<ExtensionHost, 'request'>, definition: D, input: z.input<D['input']>,
): Promise<z.output<D['output']>> {
  const parsed = await definition.input.parseAsync(input);
  const result: unknown = await extensions.request(definition.extension, definition.method, parsed);
  try {
    return await parseOutput<D['output']>(definition.output, result);
  } catch (cause) {
    // The provider may already have changed external state. This is not a
    // pre-execution rejection, and must not authorize automatic replay.
    throw new Error(`Extension ${definition.extension}.${definition.method} returned invalid output after invocation; inspect effects before retrying`, { cause });
  }
}

/** Validate a resource read without inventing data for empty/error snapshots. */
export async function readExtension<D extends ExtensionResource>(
  resources: Pick<ResourcesClient, 'read'>, definition: D, input: z.input<D['input']>,
): Promise<ResourceSnapshot<z.output<D['output']>>> {
  const parsed = await definition.input.parseAsync(input);
  const snapshot = await resources.read<unknown>({ name: definition.name, input: z.json().parse(parsed) });
  if (snapshot.data === undefined) {
    const { data: _data, ...empty } = snapshot;
    return empty;
  }
  return { ...snapshot, data: await parseOutput<D['output']>(definition.output, snapshot.data) };
}

async function parseOutput<S extends z.ZodType>(schema: S, value: unknown): Promise<z.output<S>> {
  return schema.parseAsync(value);
}
