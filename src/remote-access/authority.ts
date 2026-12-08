import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { ExecutionAdmission } from '../execution/serial-lanes';
import * as s from '../rpc/schema';
import { RemoteAccessError, permitsRemoteRequest, type NoteShare, type NoteShareScope,
  type OwnerDevice, type RemoteAccessRequest, type RemotePrincipal } from '../../sdk/remote-access/src';

// Resource identities are opaque Worka IDs, including namespaced note/session IDs.
const id = s.refine(s.text, value => value.length <= 512, '对象标识过长');
const digest = s.refine(s.string, value => /^[a-f0-9]{64}$/.test(value), '需要凭证摘要');
const label = s.refine(s.text, value => value.length <= 80, '名称过长');
const name = s.refine(s.text, value => value.length <= 160, '能力名称过长');
const names = s.refine(s.array(name), value => value.length <= 64 && new Set(value).size === value.length, '能力名称重复或过多');
const scopeSchema = s.object({ noteId: id, queries: names, actions: names, previews: s.boolean,
  contextSessionId: s.optional(id), noteVersion:s.optional(digest) });
const pairSchema = s.object({ id, digest, expiresAt: s.integer });
// A cloud device is admitted by the cloud account service instead of a QR
// approval. `cloud` is the digest of its account access session; its
// expiresAt is a short window the account service renews.
const deviceSchema = s.object({ id, label, digest, createdAt: s.integer,
  approved: s.boolean, expiresAt: s.integer, cloud: s.optional(digest) });
const shareSchema = s.object({ id, digest, scope: scopeSchema, createdAt: s.integer,
  revision: s.positiveInteger, enabled: s.boolean });
const stateSchema = s.object({ version: s.literal(1), workspaceId: id,
  pairs: s.array(pairSchema), devices: s.array(deviceSchema), shares: s.array(shareSchema) });
// Parsers produce owned copies. Mutate only this private draft inside a durable update.
type Mutable<T> = { -readonly [K in keyof T]: Mutable<T[K]> };
type State = Mutable<s.Infer<typeof stateSchema>>;

/** Implementations serialize the entire update and publish only after durable success.
 * Use one authority per repository; no multi-process writer support is implied. */
export interface AccessRepository {
  read(): Promise<unknown | undefined>;
  update(change: (current: unknown | undefined) => unknown): Promise<void>;
}

export interface AccessLease {
  readonly principal: RemotePrincipal;
  /** Aborts on revoke, rotation, scope change or shutdown. Subscribe before streaming. */
  readonly signal: AbortSignal;
  release(): void;
}

const PAIR_TTL = 5 * 60_000;
/** An unrenewed cloud device is removed this long after its window closes. */
const CLOUD_RETENTION = 8 * 3600_000;
const PENDING_APPROVAL_TTL = 5 * 60_000;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
function credential(kind: 'pair' | 'device' | 'share', tokenId: string = randomUUID()) {
  const token = `wa_${kind}.${tokenId}.${randomBytes(32).toString('base64url')}`;
  return { id: tokenId, token, digest: hash(token) };
}
function pairingDevice(invitationDigest: string, attempt: string) {
  const secret = Buffer.from(attempt, 'base64url');
  if (secret.length !== 32 || secret.toString('base64url') !== attempt) throw denied();
  const derive = (purpose: string) => createHmac('sha256', secret).update(purpose).update('\0').update(invitationDigest).digest();
  const bytes = derive('worka pairing device id').subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  const token = `wa_device.${id}.${derive('worka pairing device token').toString('base64url')}`;
  return { id, token, digest: hash(token) };
}
function parseCredential(token: unknown, kind: 'pair' | 'device' | 'share') {
  if (typeof token !== 'string') throw denied();
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== `wa_${kind}` || !/^[a-f0-9-]{36}$/.test(parts[1]!)
    || !/^[A-Za-z0-9_-]{43}$/.test(parts[2]!)) throw denied();
  return { id: parts[1]!, digest: hash(token) };
}
const denied = () => new RemoteAccessError('unauthorized', '远程访问凭证无效或已失效');
function match(a: string, b: string): boolean {
  return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}
function checkedState(value: unknown): State {
  // Invalid/newer durable data is an error, never a fresh authority/reset.
  const state = stateSchema.parse(value);
  for (const entries of [state.pairs, state.devices, state.shares]) {
    if (new Set(entries.map(entry => entry.id)).size !== entries.length) throw Error('远程授权记录存在重复身份');
  }
  return state;
}
function copyScope(scope: NoteShareScope): State['shares'][number]['scope'] {
  return scopeSchema.parse(scope);
}
function publicShare(share: State['shares'][number]): NoteShare {
  return { id: share.id, scope: copyScope(share.scope), revision: share.revision,
    createdAt: share.createdAt, enabled: share.enabled };
}
function setShareScope(share: State['shares'][number], scope: NoteShareScope) {
  const checked = copyScope(scope);
  if (share.scope.noteId !== checked.noteId) throw new RemoteAccessError('forbidden', '分享链接不能转交其他便笺');
  share.scope = checked;
}

/** Local resource authority. Management methods are trusted-owner APIs; transports
 * must separately authenticate the administrator. Never expose them to a share. */
export class RemoteAccessAuthority {
  private readonly admission = new ExecutionAdmission<string>('远程授权服务已关闭');
  private readonly leases = new Map<string, Set<AbortController>>();
  private closing = false;
  private initialization?: Promise<void>;

  constructor(private readonly repository: AccessRepository, private readonly now = Date.now) {}

  get ready(): Promise<void> {
    if (this.closing) return Promise.reject(new RemoteAccessError('closed', '远程授权服务已关闭'));
    return this.initialization ??= this.repository.update(current => current === undefined
      ? { version: 1, workspaceId: randomUUID(), pairs: [], devices: [], shares: [] } satisfies State
      : checkedState(current));
  }

  private queued = 0;
  private run<T>(operation: () => Promise<T>): Promise<T> {
    this.queued++;
    const result = this.admission.enqueue('authority', async () => { await this.ready; return operation(); });
    void result.finally(() => { this.queued--; }).catch(() => {});
    return result;
  }
  /** This authority is the only writer of its record, so the last state it read
   * or wrote is current. Every request checks this copy instead of queueing a
   * durable read behind all other requests. */
  private cached?: State;
  private async read(): Promise<State> { return this.cached ??= checkedState(await this.repository.read()); }
  private async change(operation: (state: State) => void): Promise<void> {
    let next: State | undefined;
    try {
      await this.repository.update(current => {
        const state = checkedState(current);
        operation(state);
        next = state;
        return state;
      });
    } catch (error) { this.cached = undefined; throw error; }
    this.cached = next;
  }
  async status() {
    return this.run(async () => {
      const state = await this.read();
      return { workspaceId: state.workspaceId,
        devices: state.devices.filter(item => item.approved || item.expiresAt > this.now())
          .map(({ id, label, createdAt, approved }) => ({ id, label, createdAt, approved })),
        shares: state.shares.map(publicShare) };
    });
  }
  beginPairing(): Promise<{ token: string; expiresAt: number }> {
    return this.run(async () => {
      const pair = credential('pair');
      const expiresAt = this.now() + PAIR_TTL;
      await this.change(state => {
        state.pairs = state.pairs.filter(item => item.expiresAt > this.now());
        state.devices = state.devices.filter(item => item.approved || item.expiresAt > this.now());
        if (state.pairs.length >= 16) throw new RemoteAccessError('capacity', '未完成配对过多');
        state.pairs.push({ id: pair.id, digest: pair.digest, expiresAt });
      });
      return { token: pair.token, expiresAt };
    });
  }
  /** Unauthenticated pairing endpoint. Possessing the QR only requests approval. */
  claimPairing(token: unknown, deviceLabel: unknown, attempt?: string): Promise<{ token: string; device: OwnerDevice }> {
    return this.run(async () => {
      const presented = parseCredential(token, 'pair');
      const device = attempt === undefined ? credential('device') : pairingDevice(presented.digest, attempt);
      const name = label.parse(deviceLabel);
      const createdAt = this.now();
      // The claimed device is the receipt. Only the original attempt can derive
      // its bearer; expiration and removal cannot make the invitation usable again.
      if (attempt !== undefined) {
        const existing = (await this.read()).devices.find(item => item.id === device.id);
        if (existing && !existing.cloud && match(existing.digest, device.digest) && (existing.approved || existing.expiresAt > createdAt)) {
          return { token: device.token, device: { id: existing.id, label: existing.label, createdAt: existing.createdAt } };
        }
      }
      await this.change(state => {
        const pair = state.pairs.find(item => item.id === presented.id);
        if (!pair || !match(pair.digest, presented.digest) || pair.expiresAt <= this.now()) throw denied();
        state.devices = state.devices.filter(item => item.approved || item.expiresAt > this.now());
        if (state.devices.length >= 128) throw new RemoteAccessError('capacity', '已配对设备过多');
        state.pairs = state.pairs.filter(item => item.id !== pair.id);
        // Consuming a still-valid invitation starts a separate bounded approval
        // window. A late scan must not disappear before its owner can review it.
        state.devices.push({ id: device.id, label: name, digest: device.digest,
          createdAt, approved: false, expiresAt: createdAt + PENDING_APPROVAL_TTL });
      });
      return { token: device.token, device: { id: device.id, label: name, createdAt } };
    });
  }
  approveDevice(deviceId: string): Promise<void> {
    return this.run(() => this.change(state => {
      const device = state.devices.find(item => item.id === deviceId);
      if (!device) throw new RemoteAccessError('not-found', '找不到待配对设备');
      if (!device.approved && device.expiresAt <= this.now()) throw new RemoteAccessError('expired', '配对已过期');
      device.approved = true;
    }));
  }
  /** Only the pending device's own bearer can inspect its approval, not its ID. */
  deviceStatus(token: unknown): Promise<
    | { approved: false; device: OwnerDevice }
    | { approved: true; device: OwnerDevice; instanceId: string }
  > {
    return this.run(async () => {
      const presented = parseCredential(token, 'device');
      const state = await this.read();
      const device = state.devices.find(item => item.id === presented.id);
      if (!device || !match(device.digest, presented.digest)
        || (!device.approved || device.cloud) && device.expiresAt <= this.now()) throw denied();
      const identity = { id: device.id, label: device.label, createdAt: device.createdAt };
      // Pin a host only after its owner approved this exact device credential.
      // This is the same durable identity used by owner leases and desktop ports.
      return device.approved ? { approved: true, device: identity, instanceId: state.workspaceId }
        : { approved: false, device: identity };
    });
  }
  revokeDevice(deviceId: string): Promise<void> {
    return this.run(async () => {
      await this.change(state => { state.devices = state.devices.filter(item => item.id !== deviceId); });
      this.abort(`device:${deviceId}`);
    });
  }
  /** Trusted native admission. Hold the same lane as revoke until the provider's
   * durable mutation has committed. Do not call back into this authority from
   * the operation: it already owns the authority lane. */
  withOwner<T>(token: unknown, operation: (owner: Extract<RemotePrincipal, {kind:'owner-device'}>) => T | Promise<T>): Promise<T> {
    return this.run(async () => {
      const state = await this.read(), presented = parseCredential(token, 'device');
      const device = state.devices.find(item => item.id === presented.id);
      if (!device?.approved || !match(device.digest, presented.digest) || device.cloud && device.expiresAt <= this.now()) throw denied();
      return operation({kind:'owner-device', workspaceId:state.workspaceId, deviceId:device.id});
    });
  }
  /** An independent mobile bearer resolves to this identity inside its trusted
   * provider. No caller-controlled device header reaches this method. */
  withOwnerIdentity<T>(identity: {workspaceId:string;ownerDeviceId:string}, operation: () => T | Promise<T>): Promise<T> {
    return this.run(async () => {
      const state = await this.read();
      if (identity.workspaceId !== state.workspaceId || !state.devices.some(device => device.id === identity.ownerDeviceId && device.approved
        && !(device.cloud && device.expiresAt <= this.now()))) throw denied();
      return operation();
    });
  }
  /** A browser the cloud account service admitted. Each account access session
   * gets its own device, so the account service can renew or end it alone. */
  enrollCloudDevice(access: string, expiresAt: number, deviceLabel = '云端浏览器'): Promise<{ token: string; device: OwnerDevice }> {
    return this.run(async () => {
      const cloud = digest.parse(access), name = label.parse(deviceLabel), createdAt = this.now();
      if (!Number.isSafeInteger(expiresAt) || expiresAt <= createdAt) throw denied();
      const device = credential('device');
      const replaced: string[] = [];
      await this.change(state => {
        state.devices = state.devices.filter(item => {
          const keep = !item.cloud || item.cloud !== cloud && item.expiresAt + CLOUD_RETENTION > createdAt;
          if (!keep) replaced.push(item.id);
          return keep && (item.approved || item.expiresAt > createdAt);
        });
        if (state.devices.length >= 128) throw new RemoteAccessError('capacity', '已配对设备过多');
        state.devices.push({ id: device.id, label: name, digest: device.digest, createdAt, approved: true, expiresAt, cloud });
      });
      for (const id of replaced) this.abort(`device:${id}`);
      return { token: device.token, device: { id: device.id, label: name, createdAt } };
    });
  }
  /** Account access sessions whose cloud devices still need renewal. */
  cloudSessions(): Promise<string[]> {
    return this.run(async () => [...new Set((await this.read()).devices.flatMap(item => item.cloud ? [item.cloud] : []))]);
  }
  /** Apply the account service's answer: a new window, or null when it ended
   * the session. Sessions missing from the answer keep their current window. */
  renewCloudDevices(windows: ReadonlyMap<string, number | null>): Promise<void> {
    return this.run(async () => {
      const now = this.now(), ended: string[] = [];
      const changed = (await this.read()).devices.some(item => item.cloud && (windows.has(item.cloud) || item.expiresAt + CLOUD_RETENTION <= now));
      if (changed) await this.change(state => {
        state.devices = state.devices.filter(item => {
          if (!item.cloud) return true;
          const window = windows.get(item.cloud);
          if (window === null || window === undefined && item.expiresAt + CLOUD_RETENTION <= now) { ended.push(item.id); return false; }
          if (window !== undefined) item.expiresAt = window;
          return true;
        });
      });
      // A lapsed window also ends open streams; a later renewal can admit the device again.
      for (const item of (await this.read()).devices) if (item.cloud && item.expiresAt <= now) ended.push(item.id);
      for (const id of ended) this.abort(`device:${id}`);
    });
  }
  createShare(scope: NoteShareScope): Promise<{ token: string; share: NoteShare }> {
    return this.run(async () => {
      const key = credential('share');
      const share = { id: key.id, digest: key.digest, scope: copyScope(scope),
        createdAt: this.now(), revision: 1, enabled: true };
      await this.change(state => {
        if (state.shares.length >= 1024) throw new RemoteAccessError('capacity', '分享数量已达上限');
        state.shares.push(share);
      });
      return { token: key.token, share: publicShare(share) };
    });
  }
  /** Changing capabilities invalidates active leases; the link stays stable. */
  updateShare(shareId: string, scope: NoteShareScope): Promise<NoteShare> {
    return this.run(async () => {
      let result!: NoteShare;
      await this.change(state => {
        const share = state.shares.find(item => item.id === shareId);
        if (!share) throw new RemoteAccessError('not-found', '找不到分享');
        setShareScope(share, scope);
        share.revision++;
        result = publicShare(share);
      });
      // The bearer stays valid. A reader can retry under the new scope.
      this.abort(`share:${shareId}`, new RemoteAccessError('conflict', '共享设置已变化，请重新读取'));
      return result;
    });
  }
  disableShare(shareId: string): Promise<void> {
    return this.run(async () => {
      await this.change(state => {
        const share = state.shares.find(item => item.id === shareId);
        if (share) { share.enabled = false; share.revision++; }
      });
      this.abort(`share:${shareId}`);
    });
  }
  /** Re-enabling requires rotation: a disabled link can never silently regain access. */
  rotateShare(shareId: string, replacement?: { scope: NoteShareScope; expectedRevision: number }): Promise<{ token: string; share: NoteShare }> {
    return this.run(async () => {
      const key = credential('share', shareId);
      let result!: NoteShare;
      await this.change(state => {
        const share = state.shares.find(item => item.id === shareId);
        if (!share) throw new RemoteAccessError('not-found', '找不到分享');
        if (replacement) {
          if (share.revision !== replacement.expectedRevision) throw new RemoteAccessError('conflict', '共享设置已变化，请刷新后重试');
          setShareScope(share, replacement.scope);
        }
        share.digest = key.digest; share.enabled = true; share.revision++;
        result = publicShare(share);
      });
      this.abort(`share:${shareId}`);
      return { token: key.token, share: result };
    });
  }
  revokeNote(noteId: string): Promise<void> {
    return this.run(async () => {
      const revoked: string[] = [];
      await this.change(state => {
        for (const share of state.shares) if (share.scope.noteId === noteId) {
          share.enabled = false; share.revision++; revoked.push(share.id);
        }
      });
      for (const shareId of revoked) this.abort(`share:${shareId}`);
    });
  }
  /** Acquire and revoke are serialized together so a stale stream cannot attach
   * between the durable revoke and its live-connection cancellation. */
  acquire(token: unknown, request: RemoteAccessRequest): Promise<AccessLease> {
    // The cached state is replaced before any revocation aborts its leases, so a
    // lease admitted here either sees the revocation or is aborted by it.
    // Any queued management operation keeps strict ordering through the lane.
    if (this.cached && !this.closing && !this.queued) {
      try { return Promise.resolve(this.admit(this.cached, token, request)); }
      catch (error) { return Promise.reject(error); }
    }
    return this.run(async () => this.admit(await this.read(), token, request));
  }
  private admit(state: State, token: unknown, request: RemoteAccessRequest): AccessLease {
      let principal: RemotePrincipal;
      let key: string;
      if (typeof token === 'string' && token.startsWith('wa_device.')) {
        const presented = parseCredential(token, 'device');
        const device = state.devices.find(item => item.id === presented.id);
        if (!device || !device.approved || !match(device.digest, presented.digest)
          || device.cloud && device.expiresAt <= this.now()) throw denied();
        principal = { kind: 'owner-device', workspaceId: state.workspaceId, deviceId: device.id };
        key = `device:${device.id}`;
      } else {
        const presented = parseCredential(token, 'share');
        const share = state.shares.find(item => item.id === presented.id);
        if (!share || !share.enabled || !match(share.digest, presented.digest)) throw denied();
        principal = { kind: 'share', workspaceId: state.workspaceId, shareId: share.id,
          revision: share.revision, scope: copyScope(share.scope) };
        key = `share:${share.id}`;
      }
      if (!permitsRemoteRequest(principal, request)) throw new RemoteAccessError('forbidden', '分享范围不允许此操作');
      if (this.closing) throw new RemoteAccessError('closed', '远程授权服务已关闭');
      const controller = new AbortController();
      const group = this.leases.get(key) ?? new Set<AbortController>();
      group.add(controller); this.leases.set(key, group);
      return { principal, signal: controller.signal, release: () => {
        group.delete(controller);
        if (!group.size && this.leases.get(key) === group) this.leases.delete(key);
      } };
  }
  private abort(key: string, reason = denied()) {
    const group = this.leases.get(key);
    this.leases.delete(key);
    for (const controller of group ?? []) controller.abort(reason);
  }
  async close(): Promise<void> {
    this.closing = true; this.admission.close();
    // Initialization also owns a durable write, even when no operation was queued.
    await Promise.allSettled([this.initialization, this.admission.drain()]);
    for (const key of this.leases.keys()) this.abort(key);
  }
}
