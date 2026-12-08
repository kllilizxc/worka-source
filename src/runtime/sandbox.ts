import { NOTE_FILE_MAX_BYTES, NOTE_FILE_MAX_WIRE_BYTES } from '../../sdk/runtime/src/note-file-reference';
import { AsyncLocalStorage } from 'node:async_hooks';
import { RpcError } from './rpc';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import * as vm from 'node:vm';
import type { ExecutionKind, JsonValue, NoteExecutableContract } from '@dsh-workbench/runtime/internal';

/** Heap/stack caps supplement the parent deadline. Total RSS requires a host/OS limit. */
export const NOTE_WORKER_NODE_ARGS = ['--experimental-vm-modules', '--max-old-space-size=128', '--stack-size=512', '--no-addons', '--disallow-code-generation-from-strings'] as const;
export function normalizeNodeWorkerLaunch(command: string, args: readonly string[] = []) {
  const exe = basename(command.replaceAll('\\', '/'));
  if (!/^(?:node|worka|worka-runtime|electron)(?:\.exe)?$/i.test(exe)) throw new Error('ABI 4 note workers require the managed Node runtime');
  const controlled = /^(?:--(?:max[-_]old[-_]space[-_]size(?:[-_]percentage)?|stack[-_]size|require|import|loader|experimental-loader|eval|inspect(?:-brk|-wait)?|allow-addons)|-[eri])(?:=|$)/;
  if (args.some(arg => controlled.test(arg))) throw new Error('Note worker launch cannot override platform isolation or budgets');
  return { command, args: [...args, ...NOTE_WORKER_NODE_ARGS], env: { NODE_OPTIONS: '' } };
}

export interface SandboxInvocationOptions { /** Fixed by the host transaction, including retries. */ now?: number }
export interface SandboxedNoteModule {
  describe(): Promise<NoteExecutableContract>;
  execute(name: string, input: unknown, context: unknown, options?: SandboxInvocationOptions): Promise<JsonValue>;
  validateEvent(name: string, payload: JsonValue): Promise<JsonValue>;
  model(method: 'validate' | 'check' | 'afterImport', context: unknown, name?: string, options?: SandboxInvocationOptions): Promise<JsonValue>;
}

type Scope = { kind: ExecutionKind | 'metadata'; now?: number };
type BridgeValue = [0, unknown] | [1] | [2, number] | [3, BridgeValue[]] | [4, Array<[string, BridgeValue]>] | [5, number] | [6, string];
const MAX_FILE_BYTES = NOTE_FILE_MAX_BYTES;
const MAX_WIRE_BYTES = NOTE_FILE_MAX_WIRE_BYTES;
const MAX_PENDING_WIRE_BYTES = 2 * MAX_WIRE_BYTES;
const encodeJson = (value: unknown): string => {
  const wire = JSON.stringify(value);
  if (wire === undefined || Buffer.byteLength(wire) > MAX_WIRE_BYTES) throw new Error('Sandbox value exceeds the platform wire budget');
  return wire;
};
const errorValue = (error: unknown) => {
  const value = error as {name?: unknown; message?: unknown; code?: unknown; data?: unknown};
  return { name: typeof value?.name === 'string' ? value.name : 'Error', message: typeof value?.message === 'string' ? value.message : String(error),
    ...(typeof value?.code === 'string' ? {code: value.code} : {}),
    ...(value?.code === 'external-confirmation-required' && value.data && typeof value.data === 'object' ? {data: value.data} : {}) };
};

// This factory is itself compiled in the empty realm. Host callables are kept
// solely in lexical closures; authors receive realm functions/Promises/objects.
const realmBootstrap = `((send, sync, subscribe) => {
  'use strict';
  const parse = JSON.parse, stringify = JSON.stringify, PromiseValue = Promise;
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  function byteString(bytes) {
    const chunks = [];
    for (let i = 0; i < bytes.length; i += 8192) chunks.push(String.fromCharCode(...bytes.subarray(i, i + 8192)));
    return chunks.join('');
  }
  function encodeBytes(bytes) {
    const output = new Uint8Array(Math.ceil(bytes.length / 3) * 4);
    let position = 0;
    for (let i = 0; i < bytes.length; i += 3) {
      const a = bytes[i], b = bytes[i + 1], c = bytes[i + 2];
      output[position++] = alphabet.charCodeAt(a >> 2);
      output[position++] = alphabet.charCodeAt(((a & 3) << 4) | ((b ?? 0) >> 4));
      output[position++] = b === undefined ? 61 : alphabet.charCodeAt(((b & 15) << 2) | ((c ?? 0) >> 6));
      output[position++] = c === undefined ? 61 : alphabet.charCodeAt(c & 63);
    }
    return byteString(output);
  }
  function decodeBytes(value) {
    if (typeof value !== 'string' || value.length % 4 || value.length > Math.ceil((${MAX_FILE_BYTES}) / 3) * 4) throw new Error('Invalid host binary value');
    const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
    const output = new Uint8Array(value.length / 4 * 3 - padding);
    if (output.length > ${MAX_FILE_BYTES}) throw new Error('Host binary value exceeds the file budget');
    let position = 0;
    for (let i = 0; i < value.length; i += 4) {
      const a = alphabet.indexOf(value[i]), b = alphabet.indexOf(value[i + 1]);
      const c = value[i + 2] === '=' ? -1 : alphabet.indexOf(value[i + 2]);
      const d = value[i + 3] === '=' ? -1 : alphabet.indexOf(value[i + 3]);
      const last = i + 4 === value.length;
      if (a < 0 || b < 0 || (c < 0 && (value[i + 2] !== '=' || !last || d !== -1 || (b & 15)))
        || (d < 0 && (value[i + 3] !== '=' || !last || (c >= 0 && (c & 3))))) throw new Error('Invalid host binary value');
      output[position++] = (a << 2) | (b >> 4);
      if (c >= 0) output[position++] = ((b & 15) << 4) | (c >> 2);
      if (d >= 0) output[position++] = ((c & 3) << 6) | d;
    }
    return output;
  }
  const makeError = value => Object.assign(new Error(value.message), value);
  const syncValue = (method, id) => { const answer = parse(sync(method, id)); if (answer.error) throw makeError(answer.error); return answer.value; };
  function bufferBytes(value) {
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    throw new TypeError('Expected an ArrayBuffer or ArrayBufferView');
  }
  globalThis.TextEncoder = class TextEncoder {
    get encoding() { return 'utf-8'; }
    encode(input = '') {
      const text = String(input), bytes = new Uint8Array(text.length * 3);
      let index = 0;
      for (const character of text) {
        let point = character.codePointAt(0);
        if (point >= 0xd800 && point <= 0xdfff) point = 0xfffd;
        if (point < 0x80) bytes[index++] = point;
        else if (point < 0x800) {
          bytes[index++] = 0xc0 | (point >> 6); bytes[index++] = 0x80 | (point & 63);
        } else if (point < 0x10000) {
          bytes[index++] = 0xe0 | (point >> 12); bytes[index++] = 0x80 | ((point >> 6) & 63); bytes[index++] = 0x80 | (point & 63);
        } else {
          bytes[index++] = 0xf0 | (point >> 18); bytes[index++] = 0x80 | ((point >> 12) & 63);
          bytes[index++] = 0x80 | ((point >> 6) & 63); bytes[index++] = 0x80 | (point & 63);
        }
      }
      return bytes.slice(0, index);
    }
  };
  globalThis.TextDecoder = class TextDecoder {
    constructor(label = 'utf-8') {
      if (!['utf-8', 'utf8'].includes(String(label).trim().toLowerCase())) throw new RangeError('Only UTF-8 decoding is supported');
    }
    get encoding() { return 'utf-8'; }
    decode(input = new Uint8Array()) {
      const bytes = bufferBytes(input), output = [];
      let index = 0;
      while (index < bytes.length) {
        const first = bytes[index++];
        let point = first, needed = 0, lower = 0x80, upper = 0xbf;
        if (first >= 0xc2 && first <= 0xdf) { point = first & 31; needed = 1; }
        else if (first >= 0xe0 && first <= 0xef) {
          point = first & 15; needed = 2;
          if (first === 0xe0) lower = 0xa0; if (first === 0xed) upper = 0x9f;
        } else if (first >= 0xf0 && first <= 0xf4) {
          point = first & 7; needed = 3;
          if (first === 0xf0) lower = 0x90; if (first === 0xf4) upper = 0x8f;
        } else if (first >= 0x80) point = 0xfffd;
        for (let part = 0; part < needed; part++) {
          const next = bytes[index];
          // Leave an invalid continuation for the next character; a truncated
          // valid prefix produces one replacement character.
          if (next === undefined || next < lower || next > upper) { point = 0xfffd; break; }
          point = (point << 6) | (next & 63); index++; lower = 0x80; upper = 0xbf;
        }
        output.push(String.fromCodePoint(point));
      }
      if (output[0] === '\uFEFF') output.shift();
      return output.join('');
    }
  };
  const invalidCharacter = () => Object.assign(new Error('Invalid Latin-1 or base64 string'), {name: 'InvalidCharacterError'});
  globalThis.btoa = input => {
    const text = String(input), bytes = new Uint8Array(text.length);
    for (let index = 0; index < text.length; index++) {
      const code = text.charCodeAt(index);
      if (code > 255) throw invalidCharacter();
      bytes[index] = code;
    }
    return encodeBytes(bytes);
  };
  globalThis.atob = input => {
    const text = String(input).replace(/[\\t\\n\\f\\r ]/g, '');
    if (text.length % 4 === 1 || text.includes('=') && text.length % 4) throw invalidCharacter();
    // Reuse the bridge's bounded decoder, including its canonical padding-bit check.
    try { return byteString(decodeBytes(text.padEnd(Math.ceil(text.length / 4) * 4, '='))); }
    catch { throw invalidCharacter(); }
  };
  // URL parsing stays in Node's WHATWG implementation; only JSON strings cross
  // the bridge, so neither host constructors nor host objects enter the realm.
  const urlRequest = request => syncValue('url', stringify(request));
  class RealmURLSearchParams {
    #url;
    constructor(url) { this.#url = url; }
    #call(method, args = []) { return urlRequest({op:'params', href:this.#url.href, method, args:args.map(String)}); }
    get(name) { return this.#call('get', [name]).value; }
    getAll(name) { return this.#call('getAll', [name]).value; }
    has(name, value) { return this.#call('has', arguments.length > 1 ? [name,value] : [name]).value; }
    append(name, value) { this.#change('append', [name,value]); }
    set(name, value) { this.#change('set', [name,value]); }
    delete(name, value) { this.#change('delete', arguments.length > 1 ? [name,value] : [name]); }
    sort() { this.#change('sort'); }
    #change(method, args = []) { this.#url.href = this.#call(method,args).href; }
    toString() { return this.#call('toString').value; }
    get size() { return this.#call('size').value; }
    *entries() { yield* this.#call('entries').value; }
    *keys() { for (const [key] of this.entries()) yield key; }
    *values() { for (const [,value] of this.entries()) yield value; }
    [Symbol.iterator]() { return this.entries(); }
    forEach(callback, thisArg) { for (const [key,value] of this.entries()) callback.call(thisArg,value,key,this); }
  }
  globalThis.URL = class URL {
    #href;
    #params;
    constructor(input, base) {
      this.#href = urlRequest({op:'parse', input:String(input), ...(base === undefined ? {} : {base:String(base)})}).href;
      this.#params = new RealmURLSearchParams(this);
    }
    static canParse(input, base) { try { new URL(input,base); return true; } catch { return false; } }
    static parse(input, base) { try { return new URL(input,base); } catch { return null; } }
    #get(property) { return urlRequest({op:'get', href:this.#href, property}).value; }
    #set(property, value) { this.#href = urlRequest({op:'set', href:this.#href, property, value:String(value)}).href; }
    get href() { return this.#href; } set href(value) { this.#set('href',value); }
    get origin() { return this.#get('origin'); }
    get protocol() { return this.#get('protocol'); } set protocol(value) { this.#set('protocol',value); }
    get username() { return this.#get('username'); } set username(value) { this.#set('username',value); }
    get password() { return this.#get('password'); } set password(value) { this.#set('password',value); }
    get host() { return this.#get('host'); } set host(value) { this.#set('host',value); }
    get hostname() { return this.#get('hostname'); } set hostname(value) { this.#set('hostname',value); }
    get port() { return this.#get('port'); } set port(value) { this.#set('port',value); }
    get pathname() { return this.#get('pathname'); } set pathname(value) { this.#set('pathname',value); }
    get search() { return this.#get('search'); } set search(value) { this.#set('search',value); }
    get hash() { return this.#get('hash'); } set hash(value) { this.#set('hash',value); }
    get searchParams() { return this.#params; }
    toString() { return this.#href; }
    toJSON() { return this.#href; }
  };
  const RealDate = Date;
  function ClockDate(...args) {
    if (!new.target) return new RealDate(syncValue('time')).toString();
    return Reflect.construct(RealDate, args.length ? args : [syncValue('time')], new.target);
  }
  ClockDate.prototype = RealDate.prototype;
  Object.defineProperty(ClockDate.prototype, 'constructor', {value: ClockDate});
  ClockDate.now = () => syncValue('time'); ClockDate.parse = RealDate.parse; ClockDate.UTC = RealDate.UTC;
  globalThis.Date = ClockDate;
  globalThis.structuredClone = value => {
    const seen = new Map();
    const clone = value => {
      if (value === null || typeof value !== 'object') {
        if (typeof value === 'function' || typeof value === 'symbol') throw new Error('Value cannot be cloned');
        return value;
      }
      if (seen.has(value)) return seen.get(value);
      if (value instanceof RealDate) return new ClockDate(value.getTime());
      if (value instanceof RegExp) return new RegExp(value.source, value.flags);
      if (value instanceof ArrayBuffer) return value.slice(0);
      if (ArrayBuffer.isView(value)) return value instanceof DataView ? new DataView(clone(value.buffer),value.byteOffset,value.byteLength) : new value.constructor(value);
      const result = Array.isArray(value) ? [] : value instanceof Map ? new Map() : value instanceof Set ? new Set() : {};
      seen.set(value,result);
      if (value instanceof Map) for (const [key,item] of value) result.set(clone(key),clone(item));
      else if (value instanceof Set) for (const item of value) result.add(clone(item));
      else for (const [key,item] of Object.entries(value)) Object.defineProperty(result,key,{value:clone(item),writable:true,enumerable:true,configurable:true});
      return result;
    };
    return clone(value);
  };
  Math.random = () => syncValue('random');
  globalThis.crypto = Object.freeze({randomUUID: () => syncValue('uuid'), subtle: Object.freeze({
    digest(algorithm, data) {
      const name = String(typeof algorithm === 'string' ? algorithm : algorithm?.name).toUpperCase();
      if (!['SHA-1', 'SHA-256', 'SHA-384', 'SHA-512'].includes(name)) throw Object.assign(new Error('Unsupported digest algorithm'), {name: 'NotSupportedError'});
      const bytes = bufferBytes(data);
      if (bytes.byteLength > ${MAX_FILE_BYTES}) throw new Error('Digest input exceeds the file budget');
      return PromiseValue.resolve(decodeBytes(syncValue('digest', stringify([name, encodeBytes(bytes)]))).buffer);
    },
  })});
  const RealIntl = Intl;
  function ClockDateTimeFormat(...args) {
    const formatter = new RealIntl.DateTimeFormat(...args);
    const format = formatter.format, formatToParts = formatter.formatToParts.bind(formatter);
    Object.defineProperties(formatter, {
      format: {value: function(value) { return format(arguments.length ? value : new RealDate(syncValue('time'))); }, writable:true, configurable:true},
      formatToParts: {value: function(value) { return formatToParts(arguments.length ? value : new RealDate(syncValue('time'))); }, writable:true, configurable:true},
    });
    return formatter;
  }
  ClockDateTimeFormat.prototype = RealIntl.DateTimeFormat.prototype;
  Object.defineProperty(ClockDateTimeFormat.prototype, 'constructor', {value:ClockDateTimeFormat});
  ClockDateTimeFormat.supportedLocalesOf = RealIntl.DateTimeFormat.supportedLocalesOf;
  globalThis.Intl = Object.create(RealIntl, {DateTimeFormat:{value:ClockDateTimeFormat,writable:true,configurable:true}});
  // There is no ambient process, network, timers, import loader or shared memory in this realm.
  for (const key of ['console','SharedArrayBuffer','Atomics']) globalThis[key] = undefined;
  // Validate before JSON.stringify can invoke toJSON/getters or coerce invalid
  // values. Optional object fields may be undefined, as in the SDK JSON guard.
  function validateJson(value) {
    const seen = new Set();
    const invalid = () => { throw new Error('Note data must be finite, plain JSON'); };
    const visit = part => {
      if (part === null || typeof part === 'string' || typeof part === 'boolean' || typeof part === 'number' && Number.isFinite(part)) return;
      if (!part || typeof part !== 'object') return invalid();
      const array = Array.isArray(part), prototype = Object.getPrototypeOf(part);
      if (prototype !== (array ? Array.prototype : Object.prototype) && prototype !== null || Object.getOwnPropertySymbols(part).length) return invalid();
      if (seen.has(part)) throw new Error('Note data cannot contain cycles');
      const properties = Object.getOwnPropertyDescriptors(part);
      const toJSON = Object.hasOwn(properties, 'toJSON') ? properties.toJSON : prototype && Object.getOwnPropertyDescriptor(prototype, 'toJSON');
      if (toJSON && (!Object.hasOwn(toJSON, 'value') || typeof toJSON.value === 'function')) return invalid();
      seen.add(part);
      if (array) for (let index = 0; index < part.length; index++) {
        const property = Object.hasOwn(properties, String(index)) ? properties[String(index)] : undefined;
        if (!property || !Object.hasOwn(property, 'value')) return invalid();
        visit(property.value);
      }
      for (const [key, property] of Object.entries(properties)) {
        if (array) {
          if (key === 'length') continue;
          if (!/^(0|[1-9]\\d*)$/.test(key) || Number(key) >= part.length) return invalid();
        } else {
          if (!property.enumerable || !Object.hasOwn(property, 'value')) return invalid();
          if (property.value !== undefined) visit(property.value);
        }
      }
      seen.delete(part);
    };
    visit(value);
  }
  function encodeArgs(args) {
    return args.map(value => {
      if (value === undefined) return [1];
      // Files use byte arrays; preserve them without treating arbitrary objects
      // as binary or invoking user-defined conversion hooks.
      if (value instanceof Uint8Array && Object.getPrototypeOf(value) === Uint8Array.prototype) {
        if (value.byteLength > ${MAX_FILE_BYTES} || Object.getOwnPropertySymbols(value).length || Object.hasOwn(value, 'toJSON')) throw new Error('Invalid or oversized note file bytes');
        return [6, encodeBytes(value)];
      }
      validateJson(value); return [0, value];
    });
  }
  function decode(value, invocation) {
    if (value[0] === 0) return value[1];
    if (value[0] === 1) return undefined;
    if (value[0] === 2) return (...args) => new PromiseValue((resolve, reject) => {
      send(invocation, value[1], stringify(encodeArgs(args)), wire => {
        const answer = parse(wire);
        if (answer.error) reject(makeError(answer.error)); else resolve(decode(answer.value, invocation));
      });
    });
    if (value[0] === 3) return value[1].map(item => decode(item, invocation));
    if (value[0] === 4) return Object.fromEntries(value[1].map(([key, item]) => [key, decode(item, invocation)]));
    if (value[0] === 6) return decodeBytes(value[1]);
    if (value[0] === 5) {
      const id = value[1], listeners = new Map();
      const signal = {
        get aborted() { return syncValue('signal-aborted', invocation + ':' + id); },
        get reason() { const reason = syncValue('signal-reason', invocation + ':' + id); return reason ? makeError(reason) : undefined; },
        throwIfAborted() { if (signal.aborted) throw signal.reason ?? new Error('Operation aborted'); },
        addEventListener(type, listener, options) { if (type === 'abort') listeners.set(listener, options?.once === true); },
        removeEventListener(type, listener) { if (type === 'abort') listeners.delete(listener); },
      };
      subscribe(invocation, id, () => { for (const [listener, once] of listeners) { if (once) listeners.delete(listener); const event = {type:'abort', target:signal}; if (typeof listener === 'function') listener(event); else listener.handleEvent(event); } });
      return Object.freeze(signal);
    }
    throw new Error('Invalid host value');
  }
  return {
    run: async (module, request, context, invocation) => {
      try { return stringify({value: await module.dispatch(parse(request), decode(parse(context), invocation))}); }
      catch (error) { return stringify({error: {name: String(error?.name ?? 'Error'), message: String(error?.message ?? error), ...(typeof error?.code === 'string' ? {code:error.code} : {}), ...(error?.code === 'external-confirmation-required' && error?.data && typeof error.data === 'object' ? {data:error.data} : {})}}); }
    },
  };
})`;

/**
 * Capability confinement for cooperative author code, not a hostile-code security
 * sandbox. Always run in the separate managed worker: a parent deadline must kill
 * synchronous loops and the OS/container must enforce a total process memory cap.
 */
export async function loadSandboxedModule(path: string): Promise<SandboxedNoteModule> {
  const {SourceTextModule} = vm;
  if (typeof SourceTextModule !== 'function') throw new Error('Note worker requires Node --experimental-vm-modules');
  const scope = new AsyncLocalStorage<Scope>();
  type Invocation = { active: boolean; handles: Map<number, (...args: unknown[]) => unknown>; signals: Map<number, AbortSignal>; cleanups: Array<() => void>; pending: number };
  const invocations = new Map<number, Invocation>();
  let nextInvocation = 0;
  let pendingWireBytes = 0;
  const encode = (value: unknown, invocation: Invocation, receiver?: object, ancestors = new Set<object>()): BridgeValue => {
    if (value === undefined) return [1];
    if (typeof value === 'function') {
      if (invocation.handles.size >= 256) throw new Error('Host method handle budget exceeded');
      const id = invocation.handles.size; invocation.handles.set(id, value.bind(receiver) as (...args: unknown[]) => unknown); return [2, id];
    }
    if (value === null || typeof value !== 'object') {
      if (typeof value === 'number' && !Number.isFinite(value) || typeof value === 'symbol' || typeof value === 'bigint') throw new Error('Host value must be finite JSON');
      return [0, value];
    }
    if (value instanceof AbortSignal) { const id = invocation.signals.size; invocation.signals.set(id, value); return [5, id]; }
    if (value instanceof Uint8Array) {
      if (value.byteLength > MAX_FILE_BYTES) throw new Error('Host binary value exceeds the file budget');
      return [6, Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64')];
    }
    if (ancestors.has(value)) throw new Error('Cyclic host context is unsupported');
    ancestors.add(value);
    try {
      const proto = Object.getPrototypeOf(value);
      let allPlain = (proto === (Array.isArray(value) ? Array.prototype : Object.prototype) || proto === null)
        && Object.getOwnPropertySymbols(value).length === 0;
      if (Array.isArray(value)) {
        const items: BridgeValue[] = [];
        for (let i = 0; i < value.length; i++) {
          const item = encode(value[i], invocation, undefined, ancestors);
          if (item[0] !== 0) allPlain = false;
          items.push(item);
        }
        return allPlain ? [0, value] : [3, items];
      }
      const entries: Array<[string, BridgeValue]> = [];
      for (const [key, raw] of Object.entries(value)) {
        const item = encode(raw, invocation, value, ancestors);
        if (item[0] !== 0) allPlain = false;
        entries.push([key, item]);
      }
      return allPlain ? [0, value] : [4, entries];
    } finally { ancestors.delete(value); }
  };
  const send = (invocationId: number, id: number, wire: string, settle: (wire: string) => void): void => {
    const invocation = invocations.get(invocationId);
    // All completions contain a primitive string; no host error/Promise leaks.
    const reject = (error: unknown) => settle(encodeJson({error: errorValue(error)}));
    if (!invocation?.active) { reject(new Error('Operation context has expired')); return; }
    const wireBytes = typeof wire === 'string' ? Buffer.byteLength(wire) : Infinity;
    if (wireBytes > MAX_WIRE_BYTES || pendingWireBytes + wireBytes > MAX_PENDING_WIRE_BYTES || invocation.pending >= 64) { reject(new Error('Host call budget exceeded')); return; }
    const method = invocation.handles.get(id);
    if (!method) { reject(new Error('Unknown host method')); return; }
    invocation.pending++; pendingWireBytes += wireBytes;
    void Promise.resolve().then(() => {
      const parsed = JSON.parse(wire) as Array<[number, unknown]>;
      wire = '';
      if (!Array.isArray(parsed)) throw new Error('Invalid host arguments');
      return method(...parsed.map(arg => {
        if (!Array.isArray(arg)) throw new Error('Invalid host argument');
        if (arg[0] === 1) return undefined;
        if (arg[0] === 6 && typeof arg[1] === 'string' && arg[1].length <= Math.ceil(MAX_FILE_BYTES / 3) * 4) {
          const bytes = Buffer.from(arg[1], 'base64');
          if (bytes.byteLength > MAX_FILE_BYTES || bytes.toString('base64') !== arg[1]) throw new Error('Invalid host binary value');
          return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        }
        if (arg[0] === 0) return arg[1];
        throw new Error('Invalid host argument');
      }));
    }).then(value => {
      if (!invocation.active) throw new Error('Operation context has expired');
      return encodeJson({value: encode(value, invocation)});
    }).then(wire => { invocation.pending--; pendingWireBytes -= wireBytes; settle(wire); }, error => { invocation.pending--; pendingWireBytes -= wireBytes; reject(error); });
  };
  const sync = (method: string, key?: string): string => {
    try {
      const current = scope.getStore(); let value: unknown;
      if (method === 'url') {
        if (typeof key !== 'string' || key.length > MAX_WIRE_BYTES) throw new Error('Invalid or oversized URL input');
        const request = JSON.parse(key) as Record<string, any>;
        const properties = ['href','origin','protocol','username','password','host','hostname','port','pathname','search','hash'];
        if (request.op === 'parse' && typeof request.input === 'string' && (request.base === undefined || typeof request.base === 'string')) {
          value = {href: new URL(request.input, request.base).href};
        } else if (typeof request.href === 'string') {
          const url = new URL(request.href);
          if (request.op === 'get' && properties.includes(request.property)) value = {value: url[request.property as keyof URL]};
          else if (request.op === 'set' && request.property !== 'origin' && properties.includes(request.property) && typeof request.value === 'string') {
            (url as unknown as Record<string, string>)[request.property] = request.value;
            value = {href: url.href};
          } else if (request.op === 'params' && Array.isArray(request.args) && request.args.every((arg: unknown) => typeof arg === 'string')) {
            const params = url.searchParams, args = request.args as string[];
            switch (request.method) {
              case 'get': value = {value:params.get(args[0]!)}; break;
              case 'getAll': value = {value:params.getAll(args[0]!)}; break;
              case 'has': value = {value:args.length > 1 ? params.has(args[0]!,args[1]) : params.has(args[0]!)}; break;
              case 'append': params.append(args[0]!,args[1]!); value = {href:url.href}; break;
              case 'set': params.set(args[0]!,args[1]!); value = {href:url.href}; break;
              case 'delete': if(args.length > 1) params.delete(args[0]!,args[1]); else params.delete(args[0]!); value = {href:url.href}; break;
              case 'sort': params.sort(); value = {href:url.href}; break;
              case 'toString': value = {value:params.toString()}; break;
              case 'size': value = {value:params.size}; break;
              case 'entries': value = {value:[...params.entries()]}; break;
              default: throw new Error('Unknown URL operation');
            }
          } else throw new Error('Unknown URL operation');
        } else throw new Error('Invalid URL input');
      } else if (method === 'digest') {
        if (typeof key !== 'string' || key.length > MAX_WIRE_BYTES) throw new Error('Invalid or oversized digest input');
        const input: unknown = JSON.parse(key);
        if (!Array.isArray(input) || input.length !== 2) throw new Error('Invalid digest input');
        const [algorithm, encoded] = input;
        if (!['SHA-1', 'SHA-256', 'SHA-384', 'SHA-512'].includes(algorithm)) throw Object.assign(new Error('Unsupported digest algorithm'), {name: 'NotSupportedError'});
        if (typeof encoded !== 'string' || encoded.length > Math.ceil(MAX_FILE_BYTES / 3) * 4) throw new Error('Invalid or oversized digest bytes');
        const bytes = Buffer.from(encoded, 'base64');
        if (bytes.byteLength > MAX_FILE_BYTES || bytes.toString('base64') !== encoded) throw new Error('Invalid or oversized digest bytes');
        value = createHash(algorithm.toLowerCase().replace('-', '')).update(bytes).digest('base64');
      } else if (method.startsWith('signal-')) {
        const [invocationId, signalId] = String(key).split(':').map(Number);
        const signal = invocations.get(invocationId!)?.signals.get(signalId!);
        value = method === 'signal-aborted' ? signal?.aborted ?? true : signal?.aborted ? errorValue(signal.reason) : null;
      } else if (method === 'time') {
        if (current?.kind === 'action') value = Date.now();
        else if (current?.kind === 'mutation' && Number.isSafeInteger(current.now)) value = current.now;
        else throw new Error('Current time is unavailable in queries/module initialization; mutations require a host invocation clock');
      } else {
        if (current?.kind !== 'action') throw new Error('Randomness is only available in actions. For a new document in a mutation, use the ID from ctx.db.insert(collection, value) or accept a stable ID from the caller.');
        if (method === 'uuid') value = randomUUID(); else if (method === 'random') value = Math.random(); else throw new Error('Unknown realm intrinsic');
      }
      return encodeJson({value});
    } catch (error) { return encodeJson({error: errorValue(error)}); }
  };
  const subscribe = (invocationId: number, signalId: number, listener: () => void): void => {
    const invocation = invocations.get(invocationId); const signal = invocation?.signals.get(signalId);
    if (!invocation || !signal) return;
    signal.addEventListener('abort', listener, {once:true});
    invocation.cleanups.push(() => signal.removeEventListener('abort', listener));
  };
  const context = vm.createContext(Object.create(null), {name: 'worka-note', codeGeneration: {strings:false, wasm:false}});
  const factory = vm.runInContext(realmBootstrap, context) as (send: unknown, sync: unknown, subscribe: unknown) => {run(module: unknown, request: string, context: string, id: number): Promise<string>};
  const realm = factory(send, sync, subscribe);
  const source = await readFile(path, 'utf8');
  // Reading the artifact and creating the host realm are not source-code failures.
  // Only evaluating the module and its contract supplies repair evidence.
  const invalidModule = (error: unknown) => new RpcError(error instanceof Error ? error.message : String(error), 'invalid-note-module');
  let namespace: {workaSandboxABI?: number; dispatch?: unknown};
  try {
    // No importModuleDynamically callback: computed imports cannot obtain host modules.
    const module = new SourceTextModule(source, {context, identifier:'worka:note'});
    await module.link(specifier => { throw new Error(`Runtime imports are unavailable in notes: ${specifier}`); });
    await module.evaluate({timeout:1000});
    namespace = module.namespace as unknown as typeof namespace;
    if (namespace.workaSandboxABI !== 3 || typeof namespace.dispatch !== 'function') throw new Error('Rebuild this note for the current isolated runtime');
  } catch (error) { throw invalidModule(error); }
  const run = async (request: object, raw: unknown, current: Scope): Promise<JsonValue> => {
    const id = ++nextInvocation;
    const invocation: Invocation = {active:true, handles:new Map(), signals:new Map(), cleanups:[], pending:0};
    invocations.set(id, invocation);
    try {
      const wire = await scope.run(current, () => realm.run(namespace, encodeJson(request), encodeJson(encode(raw, invocation)), id));
      if (Buffer.byteLength(wire) > MAX_WIRE_BYTES) throw new Error('Sandbox output exceeds platform wire budget');
      const answer = JSON.parse(wire) as {value:JsonValue; error?: ReturnType<typeof errorValue>};
      if (answer.error) throw Object.assign(new Error(answer.error.message), answer.error);
      if (invocation.pending) throw Object.assign(new Error('Operation returned before its host calls completed; await every effect'), {code:'operation-incomplete'});
      return answer.value;
    } finally {
      invocation.active = false; invocations.delete(id);
      for (const cleanup of invocation.cleanups) cleanup();
    }
  };
  let contract: Promise<NoteExecutableContract> | undefined;
  const describe = () => contract ??= run({method:'describe'}, {}, {kind:'metadata'}).catch(error => { throw invalidModule(error); }) as unknown as Promise<NoteExecutableContract>;
  return {
    describe,
    async execute(name, input, raw, options) {
      const description = await describe();
      const kind = [...description.actions, ...description.queries].find(item => item.name === name)?.executionKind;
      if (!kind) throw new Error(`Unknown note operation: ${name}`);
      return run({method:'execute', name, input: input === undefined ? {} : input}, {...raw as object, executionKind:kind}, {kind, now:options?.now});
    },
    validateEvent: (name, input) => run({method:'event', name, input}, {}, {kind:'metadata'}),
    model: (method, raw, name, options) => run({method, name}, raw, {kind: method === 'afterImport' ? 'mutation' : 'query', now:options?.now}),
  };
}
