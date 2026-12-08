import { assertJson, freezeJson } from './json-value';
import { OperationRejectedError } from './operation-error';
import type { JsonObject, JsonValue } from './types';

const bindingSymbol = Symbol.for('worka.note-binding.v1');
const bindingIdentifier = /^[A-Za-z][A-Za-z\d_-]*$/;
const serviceNamePattern = /^[a-z][a-z0-9-]*$/;
const statusResourcePattern = /^extension\.([a-z][a-z0-9-]*)(?:\.[a-zA-Z][a-zA-Z0-9_-]*)*\.status$/;

export interface PathBindingOptions<Optional extends boolean = false, Multiple extends boolean = false> {
  readonly kind?: 'file' | 'dir';
  readonly landmarks?: readonly string[];
  readonly optional?: Optional;
  readonly multiple?: Multiple;
  readonly description?: string;
}

export interface NoteRefBindingOptions<Optional extends boolean = false, Multiple extends boolean = false> {
  readonly interface?: string;
  readonly optional?: Optional;
  readonly multiple?: Multiple;
  readonly description?: string;
}

export interface SecretBindingOptions<Optional extends boolean = false> {
  readonly optional?: Optional;
  readonly description?: string;
}

export interface ServiceBindingOptions<Optional extends boolean = false> {
  readonly statusResource?: string;
  readonly connection?: string;
  readonly optional?: Optional;
  readonly description?: string;
}

export type BindingContract =
  | {
      readonly kind: 'path';
      readonly targetKind: 'file' | 'dir';
      readonly landmarks?: readonly string[];
      readonly optional?: boolean;
      readonly multiple?: boolean;
      readonly description?: string;
    }
  | {
      readonly kind: 'note';
      readonly interface?: string;
      readonly optional?: boolean;
      readonly multiple?: boolean;
      readonly description?: string;
    }
  | {
      readonly kind: 'secret';
      readonly credentialRef: string;
      readonly optional?: boolean;
      readonly description?: string;
    }
  | {
      readonly kind: 'service';
      readonly service: string;
      readonly statusResource?: string;
      readonly connection?: string;
      readonly optional?: boolean;
      readonly description?: string;
    };

export interface BindingDeclaration<Kind extends BindingContract['kind'] = BindingContract['kind'], Value = unknown, Optional extends boolean = boolean> {
  readonly [bindingSymbol]: true;
  readonly kind: Kind;
  readonly contract: Extract<BindingContract, { kind: Kind }>;
  readonly __valueType?: Value;
  readonly __optional?: Optional;
}

export type BindingsDeclarations = Readonly<Record<string, BindingDeclaration<any, any, any>>>;

export type BindingResolvedValue<B> = B extends BindingDeclaration<any, infer V, any> ? V : never;
export type BindingIsOptional<B> = B extends BindingDeclaration<any, any, infer O> ? O : false;
export type WritableBindingKeys<B extends BindingsDeclarations> = {
  [K in Extract<keyof B, string>]: B[K]['kind'] extends 'path' | 'note' ? K : never;
}[Extract<keyof B, string>];

export type NoteBindingsSnapshot<B extends BindingsDeclarations> = {
  readonly [K in Extract<keyof B, string>]?: BindingResolvedValue<B[K]>;
};

export interface BindingsReader<B extends BindingsDeclarations> {
  get<K extends Extract<keyof B, string>>(name: K): Promise<BindingResolvedValue<B[K]> | undefined>;
  require<K extends Extract<keyof B, string>>(name: K): Promise<BindingResolvedValue<B[K]>>;
  readAll(): Promise<Readonly<NoteBindingsSnapshot<B>>>;
}

export interface BindingsWriter<B extends BindingsDeclarations> extends BindingsReader<B> {
  set<K extends WritableBindingKeys<B>>(name: K, value: BindingResolvedValue<B[K]> | null | undefined): Promise<void>;
  patch(values: { readonly [K in WritableBindingKeys<B>]?: BindingResolvedValue<B[K]> | null | undefined }): Promise<void>;
}

function cleanDescription(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed.slice(0, 300) : undefined;
}

function makeDeclaration<K extends BindingContract['kind'], V, O extends boolean>(
  contract: Extract<BindingContract, { kind: K }>,
): BindingDeclaration<K, V, O> {
  return Object.freeze({
    [bindingSymbol]: true as const,
    kind: contract.kind,
    contract: freezeJson(contract) as Extract<BindingContract, { kind: K }>,
  });
}

/**
 * Unified declaration primitive for all external host dependencies of a note:
 * - `binding.path(...)` — local file or folder path (never blocks read-only views)
 * - `binding.note(...)` — sibling note reference (auto-rewritten across desktop export/import)
 * - `binding.secret(...)` — host-managed credential reference
 * - `binding.service(...)` — host provider / extension capability
 */
export const binding = Object.freeze({
  path<O extends boolean = false, M extends boolean = false>(
    options: PathBindingOptions<O, M> = {},
  ): BindingDeclaration<'path', M extends true ? readonly string[] : string, O> {
    const targetKind = options.kind ?? 'dir';
    if (targetKind !== 'file' && targetKind !== 'dir') {
      throw new Error(`Invalid path binding kind: ${String(targetKind)}`);
    }
    const landmarks = options.landmarks?.map(item => item.trim()).filter(Boolean);
    if (landmarks && landmarks.length > 16) {
      throw new Error('A path binding may declare at most 16 landmarks');
    }
    const description = cleanDescription(options.description);
    return makeDeclaration({
      kind: 'path',
      targetKind,
      ...(landmarks?.length ? { landmarks } : {}),
      ...(options.optional === true ? { optional: true } : {}),
      ...(options.multiple === true ? { multiple: true } : {}),
      ...(description ? { description } : {}),
    });
  },

  note<O extends boolean = false, M extends boolean = false>(
    options: NoteRefBindingOptions<O, M> = {},
  ): BindingDeclaration<'note', M extends true ? readonly string[] : string, O> {
    const iface = options.interface?.trim();
    const description = cleanDescription(options.description);
    return makeDeclaration({
      kind: 'note',
      ...(iface ? { interface: iface } : {}),
      ...(options.optional === true ? { optional: true } : {}),
      ...(options.multiple === true ? { multiple: true } : {}),
      ...(description ? { description } : {}),
    });
  },

  secret<O extends boolean = false>(
    credentialRef: string,
    options: SecretBindingOptions<O> = {},
  ): BindingDeclaration<'secret', string, O> {
    const ref = credentialRef?.trim();
    if (!ref || ref.length > 200 || /\0/.test(ref)) {
      throw new Error(`Invalid secret binding credentialRef: ${String(credentialRef)}`);
    }
    const description = cleanDescription(options.description);
    return makeDeclaration({
      kind: 'secret',
      credentialRef: ref,
      ...(options.optional === true ? { optional: true } : {}),
      ...(description ? { description } : {}),
    });
  },

  service<O extends boolean = false>(
    service: string,
    options: ServiceBindingOptions<O> = {},
  ): BindingDeclaration<'service', string, O> {
    const name = service?.trim();
    if (!name || !serviceNamePattern.test(name)) {
      throw new Error(`Invalid service binding name: ${String(service)}`);
    }
    const statusResource = options.statusResource?.trim();
    if (statusResource !== undefined && !statusResourcePattern.test(statusResource)) {
      throw new Error(`Service statusResource must match extension.<provider>[.<service>].status: ${statusResource}`);
    }
    const connection = options.connection?.trim();
    if (connection !== undefined && (!connection || connection.length > 200)) {
      throw new Error(`Invalid service binding connection name: ${String(options.connection)}`);
    }
    const description = cleanDescription(options.description);
    return makeDeclaration({
      kind: 'service',
      service: name,
      ...(statusResource ? { statusResource } : {}),
      ...(connection ? { connection } : {}),
      ...(options.optional === true ? { optional: true } : {}),
      ...(description ? { description } : {}),
    });
  },
});

export function isBindingDeclaration(value: unknown): value is BindingDeclaration {
  return Boolean(value && typeof value === 'object' && (value as { [bindingSymbol]?: unknown })[bindingSymbol] === true);
}

export function normalizeBindingsDeclarations(declarations: BindingsDeclarations | undefined): Record<string, BindingContract> | undefined {
  if (declarations === undefined) return undefined;
  if (!declarations || typeof declarations !== 'object' || Array.isArray(declarations)) {
    throw new Error('Invalid bindings declaration');
  }
  const entries = Object.entries(declarations);
  if (entries.length > 32) throw new Error('A note may declare at most 32 bindings');
  const contracts: Record<string, BindingContract> = {};
  for (const [name, decl] of entries) {
    if (!bindingIdentifier.test(name) || name === 'connections') {
      throw new Error(`Invalid binding name: ${name}`);
    }
    if (!isBindingDeclaration(decl)) {
      throw new Error(`Binding ${name} must be created with binding.path / binding.note / binding.secret / binding.service`);
    }
    assertJson(decl.contract);
    contracts[name] = decl.contract;
  }
  return Object.keys(contracts).length ? freezeJson(contracts) : undefined;
}

export function extractBindingValue(contract: BindingContract, rawConfig: Record<string, unknown>, key: string): unknown {
  if (contract.kind === 'service') return contract.service;
  if (contract.kind === 'secret') return contract.credentialRef;
  const raw = rawConfig[key];
  if (contract.multiple) {
    if (!Array.isArray(raw)) return undefined;
    const cleaned = raw.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map(item => item.trim());
    return cleaned.length ? freezeJson(cleaned) : undefined;
  }
  if (typeof raw === 'string' && raw.trim().length > 0) return raw.trim();
  return undefined;
}

export function missingBindingNames(
  contracts: Readonly<Record<string, BindingContract>> | undefined,
  rawConfig: Record<string, unknown> | undefined,
  onlyKeys?: readonly string[],
): string[] {
  if (!contracts) return [];
  const cfg = rawConfig ?? {};
  const keys = onlyKeys ?? Object.keys(contracts);
  const missing: string[] = [];
  for (const key of keys) {
    const contract = contracts[key];
    if (!contract) continue;
    if (onlyKeys === undefined && contract.optional) continue;
    if (contract.kind === 'path' || contract.kind === 'note') {
      if (extractBindingValue(contract, cfg, key) === undefined) missing.push(key);
    }
  }
  return missing;
}

export function createBindingsAccess(
  contracts: Readonly<Record<string, BindingContract>> | undefined,
  readConfig: () => Promise<Record<string, unknown>>,
  patchConfig?: (patch: JsonObject) => Promise<void>,
): object {
  const map = contracts ?? {};
  const getContract = (name: string): BindingContract => {
    if (!Object.hasOwn(map, name)) throw new Error(`Unknown binding: ${name}`);
    return map[name]!;
  };
  const get = async (name: string) => {
    const contract = getContract(name);
    if (contract.kind === 'service' || contract.kind === 'secret') {
      return extractBindingValue(contract, {}, name);
    }
    const cfg = await readConfig();
    return extractBindingValue(contract, cfg, name);
  };
  const requireBinding = async (name: string) => {
    const contract = getContract(name);
    const val = await get(name);
    if (val === undefined) {
      const detail = contract.description ? `（${contract.description}）` : '';
      throw new OperationRejectedError(`Missing required note binding "${name}"${detail}`);
    }
    return val;
  };
  const readAll = async () => {
    const cfg = await readConfig();
    const out: Record<string, unknown> = {};
    for (const [name, contract] of Object.entries(map)) {
      const val = extractBindingValue(contract, cfg, name);
      if (val !== undefined) out[name] = val;
    }
    return freezeJson(out);
  };
  if (!patchConfig) {
    return Object.freeze({ get, require: requireBinding, readAll });
  }
  const normalizeWrite = (name: string, value: unknown): JsonValue => {
    const contract = getContract(name);
    if (contract.kind !== 'path' && contract.kind !== 'note') {
      throw new Error(`Binding "${name}" (${contract.kind}) is managed by the host and cannot be written via ctx.bindings`);
    }
    if (value === null || value === undefined) return '';
    if (contract.multiple) {
      if (!Array.isArray(value) || !value.every(item => typeof item === 'string')) {
        throw new Error(`Binding "${name}" expects an array of strings`);
      }
      return value.map(item => item.trim()).filter(Boolean);
    }
    if (typeof value !== 'string') throw new Error(`Binding "${name}" expects a string`);
    return value.trim();
  };
  return Object.freeze({
    get,
    require: requireBinding,
    readAll,
    set: async (name: string, value: unknown) => {
      const normalized = normalizeWrite(name, value);
      await patchConfig({ [name]: normalized });
    },
    patch: async (values: Record<string, unknown>) => {
      if (!values || typeof values !== 'object' || Array.isArray(values)) {
        throw new Error('Bindings patch must be an object');
      }
      const next: JsonObject = {};
      for (const [name, val] of Object.entries(values)) {
        next[name] = normalizeWrite(name, val);
      }
      if (Object.keys(next).length > 0) await patchConfig(next);
    },
  });
}
