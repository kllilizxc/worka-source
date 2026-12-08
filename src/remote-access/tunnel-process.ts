import type { SubprocessHandle, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess';
import { isAbsolute } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { Readable } from 'node:stream';
import { remoteErrorFacts, reportRemoteFailure, reportCarrierFraming, type RemoteErrorFacts } from './diagnostics';

export type RemoteSurface = 'owner' | 'share' | 'preview';
export class TunnelProcessError extends Error {
  constructor(readonly code: 'unavailable' | 'rejected' | 'rate-limited' | 'invalid-protocol') {
    super(code === 'rejected' ? '连接凭证已失效' : code === 'rate-limited' ? '连接服务暂时限流' : '远程连接暂不可用');
  }
}
export interface TunnelProcessOptions {
  binary: string;
  directory: string;
  relayOrigin: string;
  credential: string;
  surface: RemoteSurface;
  upstream: string;
  transport: 'udp' | 'https';
  signal: AbortSignal;
}

/** DSH owns the subprocess range and termination escalation. This adapter only
 * interprets a bounded protocol and never exposes child stderr or secrets. */
export async function startTunnelProcess(
  spawn: (spec: SubprocessSpawnSpec) => Promise<SubprocessHandle>, options: TunnelProcessOptions,
) {
  const relay = new URL(options.relayOrigin);
  const upstream = new URL(options.upstream);
  if (relay.protocol !== 'https:' || relay.origin !== options.relayOrigin || relay.port || relay.username || relay.password
    || upstream.protocol !== 'http:' || upstream.hostname !== '127.0.0.1' || !upstream.port
    || upstream.pathname !== '/' || upstream.search || upstream.hash || upstream.username || upstream.password
    || !isAbsolute(options.binary) || !isAbsolute(options.directory)
    || !['owner','share','preview'].includes(options.surface)) throw new TunnelProcessError('invalid-protocol');
  options.signal.throwIfAborted();
  const cancellation = new AbortController();
  const signal = AbortSignal.any([options.signal, cancellation.signal]);
  let process: SubprocessHandle;
  try { process = await spawn({argv:[options.binary,`--surface=${options.surface}`,`--upstream=${options.upstream}`],
    cwd:options.directory, graceMs:3000, signal, stdio:{stdin:'pipe',stdout:'pipe',stderr:'pipe'},
    env:{TUNWG_API:relay.hostname,TUNWG_PATH:options.directory,TUNWG_AUTH:options.credential,
      TUNWG_RELAY:options.transport === 'https' ? 'true' : undefined,
      TUNWG_TEST_LOCALHOST:undefined,TUNWG_RUN_SERVER:undefined,TUNWG_AUTH_SECRET:undefined,
      TUNWG_IP:undefined,TUNWG_PORT:undefined,TUNWG_KEY:undefined},
  }); } catch (error) { reportRemoteFailure('spawn', error, { transport: options.transport }); throw error; }
  process.stdin?.on('error', () => {});
  let childEvent: string | undefined, childStatus: number | undefined, childError: RemoteErrorFacts | undefined;
  let carrierFraming:'length-v1'|undefined;const observedFramings=new Set<string>();
  const diagnostic = (stage: string, error?: unknown, extra = {}) => reportRemoteFailure(stage, error, {
    transport: options.transport, registered: ready, stdout: !!process.stdout, stderr: !!process.stderr, childEvent, childStatus, childError, framing:carrierFraming, ...extra,
  });
  const registered = Promise.withResolvers<string>();
  let failure: TunnelProcessError | undefined;
  let ready = false;
  const fail = (error: TunnelProcessError, stage: string, extra = {}) => {
    if (!failure && !options.signal.aborted) diagnostic(stage, error, extra);
    failure ??= error;
    registered.reject(failure);
    cancellation.abort();
    process.stdin?.end();
    process.terminate();
  };
  // Observe rejections before attaching streams: a provider may already be done.
  void registered.promise.catch(() => {});
  const timer = setTimeout(() => fail(new TunnelProcessError('unavailable'), 'registration-timeout'),30_000);
  const onAbort = () => fail(new TunnelProcessError('unavailable'), 'caller-abort');
  options.signal.addEventListener('abort',onAbort,{once:true});
  if (options.signal.aborted) onAbort();
  const detach: Array<() => void> = [];
  const done = process.done.then(outcome => {
    if (!failure && !signal.aborted) diagnostic(ready ? 'process-exit' : 'exited-before-registration', undefined, outcome);
    if (!ready) registered.reject(failure ?? new TunnelProcessError('unavailable'));
    return {outcome,error:failure};
  }, error => {
    if (!failure && !signal.aborted) diagnostic('process-rejected', error);
    failure ??= new TunnelProcessError('unavailable'); registered.reject(failure);
    return {outcome:{exitCode:null,signal:null},error:failure};
  }).finally(() => { clearTimeout(timer); options.signal.removeEventListener('abort',onAbort); process.stdin?.end(); detach.forEach(fn=>fn()); });
  detach.push(lines(process.stdout, line => {
    try {
      const event = JSON.parse(line);
      const origin = new URL(event.origin);
      const label = origin.hostname.slice(0,-relay.hostname.length-1);
      if (ready || event.event !== 'registered' || event.protocol !== 1 || event.surface !== options.surface
        || origin.origin !== event.origin || origin.protocol !== 'https:' || origin.port || origin.username || origin.password
        || !origin.hostname.endsWith('.'+relay.hostname) || !/^[a-z0-9-]+$/.test(label)) throw new Error('invalid registration');
      ready = true; clearTimeout(timer); registered.resolve(origin.origin);
    } catch { fail(new TunnelProcessError('invalid-protocol'), 'invalid-registration'); }
  }, reason => fail(new TunnelProcessError('invalid-protocol'), 'stdout-stream', {streamReason: reason})));
  detach.push(lines(process.stderr, line => {
    try {
      const event = JSON.parse(line);
      if(options.transport==='https' && event?.event==='relay_carrier'
        && event.framing==='length-v1') {
        carrierFraming=event.framing;
        if(!observedFramings.has(event.framing)){observedFramings.add(event.framing);reportCarrierFraming(event.framing);}
      }
      // Retain only fixed categories, never the raw stderr event or its fields.
      if (event && typeof event === 'object' && (event.err !== undefined || event.reason !== undefined || event.event === 'peer_registration_rejected')) {
        childEvent = event.event === 'peer_registration_rejected' ? 'registration-rejected' : event.msg === 'tunnel stopped' ? 'tunnel-stopped' : event.msg === 'client relay error' ? 'relay-error' : 'stderr-error';
        childStatus = Number.isInteger(event.status) && event.status >= 100 && event.status <= 599 ? event.status : undefined;
        const facts = remoteErrorFacts(event.err ?? event.reason);
        // A generic final "tunnel stopped" must not erase an earlier DNS/TLS cause.
        if (!childError || !['none','other'].includes(facts.errorClass) || ['none','other'].includes(childError.errorClass)) childError = facts;
      }
      if (event.event === 'peer_registration_rejected') {
        fail(new TunnelProcessError(event.status === 403 ? 'rejected' : event.status === 429 ? 'rate-limited' : 'unavailable'), 'registration-rejected');
      }
    } catch { /* Non-JSON stderr remains discarded, never retained. */ }
  }, reason => fail(new TunnelProcessError('invalid-protocol'), 'stderr-stream', {streamReason: reason})));
  let stopped: Promise<void> | undefined;
  const stop = () => stopped ??= (async () => {
    cancellation.abort(); process.stdin?.end(); process.terminate();
    await done;
    try { if (!await process.waitForExit()) throw new TunnelProcessError('unavailable'); }
    catch (error) { diagnostic('wait-for-exit', error); throw error; }
  })();
  try { return {origin:await registered.promise, done, stop}; }
  catch (error) { await stop(); throw error; }
}

function lines(stream: Readable | undefined, receive: (line:string) => void, invalid: (reason: 'missing' | 'read-error' | 'line-too-large') => void): () => void {
  if (!stream) { invalid('missing'); return () => {}; }
  const decoder = new StringDecoder('utf8');
  let pending = '';
  const data = (chunk: Buffer) => {
    const text = decoder.write(chunk);
    // Scan chunks before concatenating so a malicious line cannot grow memory.
    for (const part of text.split(/(?<=\n)/)) {
      if (pending.length + part.length > 8192) { pending=''; invalid('line-too-large'); return; }
      pending += part;
      if (pending.endsWith('\n')) { const line=pending.trim();pending='';if(line)receive(line); }
    }
  };
  const error = () => invalid('read-error');
  stream.on('data',data);stream.on('error',error);
  return () => {stream.off('data',data);stream.off('error',error);};
}
