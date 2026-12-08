import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { SharedWork, type Caller, type Extension, type ProviderInitializer, type ResourceContext, type ResourceDefinition, type SynchronizerDefinition, type WorkaExtensionHost } from '@realiz3r/worka/host';
import { LocalWeChatSource, WeChatError, appDataAccessRequired, bootstrapBoundaryFailure, issue, type BootstrapDiagnostic, type Inspection, type Issue, type WeChatConfig, type WeChatSource } from './source.js';
import type { WeChatBootstrapProgress } from '@realiz3r/worka/host';
import { WeChatStore, mergeMessages, normalize, type AttachmentKind, type AttachmentSummary, type CachedAttachment, type CachedChat, type Chat, type Consumer, type Message } from './state.js';

export type { WeChatConfig } from './source.js';
const FILEHELPER: Chat = { id: 'filehelper', name: '文件传输助手', type: 'private' };
const ATTACHMENT_STORAGE = /^[a-f0-9]{64}(?:\.[a-z0-9]{1,12})?$/;
const INLINE_MEDIA_MIME = /^(image\/(png|jpeg|gif|webp|avif|bmp)|audio\/(wav|x-wav|mpeg|ogg|mp4|webm|flac|aac)|video\/(mp4|webm|ogg))$/;
const VALID_MIME = /^[a-zA-Z0-9][a-zA-Z0-9!#$&^_.+-]*\/[a-zA-Z0-9][a-zA-Z0-9!#$&^_.+-]*$/;
const ATTACHMENT_KINDS = new Set<AttachmentKind>(['image', 'file', 'video', 'voice', 'sticker']);
const KIND_LABELS: Record<string, string> = { image: '[图片]', file: '[文件]', video: '[视频]', voice: '[语音]', sticker: '[表情]' };
type PresentedAttachment = Omit<CachedAttachment, 'storageName'> & { path?: string; url?: string; downloadUrl?: string };
type SkippedAttachment = { name: string; size?: number; reason: string };
type AttachmentReadResult = {
  chatId: string; messageId: string; kind: string; available: boolean;
  attachments: PresentedAttachment[]; attachmentMeta: AttachmentSummary[];
  skipped: SkippedAttachment[]; truncated: boolean; hint?: string;
};
const object = (value: unknown): Record<string, any> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : {};
function chatId(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 512) throw new WeChatError('chat_invalid', '需要已选择的微信会话 ID。', 'input');
  return value;
}
function messageId(value: unknown): string {
  const normalized = typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? String(value) : typeof value === 'string' ? value.trim() : '';
  if (!/^[1-9]\d{0,15}$/.test(normalized) || !Number.isSafeInteger(Number(normalized))) {
    throw new WeChatError('message_invalid', '需要有效的微信消息 ID。', 'input');
  }
  return normalized;
}
function parseCachedAttachment(raw: unknown): CachedAttachment | undefined {
  const row = object(raw);
  if (typeof row.id !== 'string' || !/^[a-f0-9]{64}$/.test(row.id)) return undefined;
  if (typeof row.storageName !== 'string' || !ATTACHMENT_STORAGE.test(row.storageName)) return undefined;
  if (typeof row.name !== 'string' || !row.name.trim() || row.name.length > 255 || /[\u0000-\u001f\u007f\\/]/.test(row.name) || row.name === '.' || row.name === '..') return undefined;
  if (typeof row.mimeType !== 'string' || !VALID_MIME.test(row.mimeType)) return undefined;
  if (typeof row.size !== 'number' || !Number.isSafeInteger(row.size) || row.size < 0) return undefined;
  if (typeof row.kind !== 'string' || !ATTACHMENT_KINDS.has(row.kind as AttachmentKind)) return undefined;
  return { id: row.id, name: row.name, kind: row.kind as AttachmentKind, mimeType: row.mimeType, size: row.size, storageName: row.storageName };
}
function parseSkippedAttachment(raw: unknown): SkippedAttachment | undefined {
  const row = object(raw);
  if (typeof row.name !== 'string' || !row.name.trim() || typeof row.reason !== 'string' || !row.reason.trim()) return undefined;
  const size = typeof row.size === 'number' && Number.isSafeInteger(row.size) && row.size >= 0 ? row.size : undefined;
  return { name: row.name.slice(0, 200), ...(size !== undefined ? { size } : {}), reason: row.reason.slice(0, 64) };
}
function attentionSummary(message: Message): string {
  const text = message.text.trim();
  if (text) return text.slice(0, 200);
  const first = message.attachmentMeta?.[0];
  if (first?.name) return `[附件: ${first.name}]`;
  if (first?.kind && KIND_LABELS[first.kind]) return KIND_LABELS[first.kind]!;
  return KIND_LABELS[message.kind] ?? '';
}
function messages(data: Record<string, unknown>): Message[] {
  if (!Array.isArray(data.messages)) throw new WeChatError('messages_invalid', '微信读取结果缺少 messages 数组，尚未确认可读取。', 'timeline');
  return data.messages.map(normalize);
}
function waitFor<T>(task: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return task;
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    void task.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

/** Independently packaged connector. Notes retain presentation and business decisions. */
export class WeChatProvider implements Extension {
  readonly externalMethods = ['disconnect', 'select', 'bootstrapKeys'];
  readonly contextLines = [
    '微信 provider 共享本机账号、读取组件和消息缓存；当前便笺独立选择会话与暂停同步；新消息发布 items.changed。status 只读状态，check 验证真实读取，read 读取已选会话，readAttachments 按需读取指定消息的本机附件（文件、图片、视频、语音），返回私有缓存路径与受限显示/下载地址。initialize 准备共享连接并接入当前便笺，可重复调用；密钥首次无干扰准备缺失时会明确返回原因。',
    '目录授权失效时保留缓存并暂停同步。authorizeData 仅在用户明确恢复时打开系统目录选择器；后台不得自动调用或循环重试。',
    '连线决定消息含义与处理方式，便笺保存跟进反馈。原始微信密钥留在本机配置文件中，不属于便笺查询范围。provider 不发送微信消息、不下载网络附件、不退出或重开微信、不生成假密钥。',
  ] as const;
  readonly resources: Record<string, ResourceDefinition<any, any>>;
  readonly initializers: Record<string, ProviderInitializer>;
  readonly synchronizers: Record<string, SynchronizerDefinition>;
  private readonly activity: ReturnType<WorkaExtensionHost['app']['records']>;
  private readonly stopped = new AbortController();
  private readonly reads = new Map<string, Promise<CachedChat>>();
  private readonly attachmentReads = new Map<string, Promise<AttachmentReadResult>>();
  private releaseMedia?: () => void;
  /** Notes on the same local account and key configuration prepare it once. */
  private readonly preparations = new SharedWork();
  private prepareTask?: Promise<Inspection>;
  private prepareInput?: string;
  private bootstrapTask?: Promise<void>;
  private bootstrapInput?: string;
  private checkTask?: Promise<{ accountId: string; chat: Chat; messages: Message[]; fingerprint: string; checkedAt: number }>;
  private syncTask?: Promise<void>;
  private snapshotsStarted = false;
  private readonly snapshotLeases = new Map<string, Promise<() => void>>();
  private beginning?: Promise<void>;
  private closing?: Promise<void>;
  private verified?: { accountId: string; fingerprint: string; checkedAt: number };
  private lastIssue?: Issue;
  private readonly deliveryIssues = new Map<string, Issue>();
  private bootstrapProgress?: WeChatBootstrapProgress;

  constructor(private readonly host: WorkaExtensionHost, private readonly source: WeChatSource,
    private readonly store = new WeChatStore(join(host.dataRoot, 'providers/worka-wechat')), private readonly now = Date.now) {
    this.activity = host.app.records({ owner: 'worka-wechat', collection: 'activity', storagePrefix: 'worka-wechat:activity:' });
    this.initializers = { status: (input, caller, signal) => this.initialize(input, caller, signal) };

    const subscribe = (_input: unknown, invalidate: () => void) => store.subscribe(invalidate);
    const metadata = async (input: unknown, ctx: ResourceContext) => {
      const note = await ctx.note();
      return { ...await this.status(ctx.scope.noteId, this.connection(ctx.scope, input)), paused: note ? !note.runnable : false };
    };
    this.resources = {
      setup: { version: '1', access: 'owner', subscribe, load: metadata },
      connection: { version: '2', access: 'owner', subscribe, load: metadata },
      status: { version: '3', access: 'owner', subscribe, load: metadata },
      chats: { version: '2', access: 'owner', subscribe, load: async (input, ctx) => {
        const consumer = this.consumer(ctx.scope.noteId, this.connection(ctx.scope, input));
        const account = store.value.accounts[consumer.accountId];
        return { chats: consumer.chats.map(chat => {
          const latest = account?.chats[chat.id]?.messages.at(-1) ?? null;
          return { ...chat, count: account?.chats[chat.id]?.messages.length ?? 0,
            latest: latest ? this.presentMessage(consumer.accountId, chat.id, latest) : null };
        }) };
      } },
      messages: { version: '2', access: 'owner', subscribe,
        load: async (input, ctx) => this.cached(ctx.scope.noteId, chatId(object(input).chatId ?? object(input).id), this.connection(ctx.scope, input)),
        refresh: async (input, ctx) => {
          this.liveRead(ctx.scope.caller);
          const note = await ctx.note();
          if (!note?.runnable) return;
          const consumer = this.consumer(ctx.scope.noteId, this.connection(ctx.scope, input));
          const id = chatId(object(input).chatId ?? object(input).id);
          this.selected(consumer, id);
          await this.readChat(consumer.accountId, id, ctx.signal);
        } },
      sessions: { version: '2', access: 'owner', load: async (input, ctx) => {
        this.liveRead(ctx.scope.caller);
        return this.sessions(ctx.scope.noteId, object(input), ctx.signal, this.connection(ctx.scope, input));
      } },

    };
    this.resources.snapshots = { version: '1', access: 'owner', subscribe, load: async (input, ctx) => {
      const consumer = this.consumer(ctx.scope.noteId, this.connection(ctx.scope, input));
      await ctx.read({ name: 'extension.worka-wechat.chats', input: {} });
      for (const chat of consumer.chats) await ctx.read({ name: 'extension.worka-wechat.messages', input: { chatId: chat.id } });
      return { ready: true };
    } };
    this.synchronizers = { messages: { version: '3', intervalMs: 5_000, jitter: false,
      active: async () => {
        await this.activity.read('consumers');
        return !this.stopped.signal.aborted && !appDataAccessRequired(this.lastIssue) && (await this.activeConsumers()).length > 0;
      },
      run: signal => this.tick(signal),
    } };
  }

  async start() {
    await this.store.open();
    this.releaseMedia = this.host.media?.register('worka-wechat.attachment', async input => {
      const accountId = typeof input.accountId === 'string' ? input.accountId : '';
      const id = typeof input.chatId === 'string' ? input.chatId : '';
      const msgId = typeof input.messageId === 'string' ? input.messageId : '';
      const attachmentId = typeof input.attachmentId === 'string' ? input.attachmentId : '';
      const entry = this.findCachedAttachment(accountId, id, msgId, attachmentId);
      if (!entry) throw new WeChatError('attachment_not_found', '附件不在当前已选会话的缓存中，请重新读取。', 'read');
      const path = this.attachmentPath(entry);
      const forceDownload = input.download === true || !INLINE_MEDIA_MIME.test(entry.mimeType);
      return { path, mimeType: entry.mimeType, revision: entry.id, ...(forceDownload ? { download: entry.name } : {}) };
    });
    const accountId = this.store.value.activeAccount;
    const account = accountId ? this.store.value.accounts[accountId] : undefined;
    if (accountId && account?.fingerprint && account.verifiedAt) this.verified = { accountId, fingerprint: account.fingerprint, checkedAt: account.verifiedAt };
    if (accountId || Object.keys(this.store.value.consumers).length) await this.activityChanged();
  }
  /** Retain local query projections even when no note view is mounted. */
  async observeSnapshots() {
    this.snapshotsStarted = true;
    for (const [noteId, lease] of this.snapshotLeases) if (!this.store.value.consumers[noteId]) {
      this.snapshotLeases.delete(noteId);
      (await lease)();
    }
    for (const noteId of Object.keys(this.store.value.consumers)) {
      try {
        const note = await this.host.app.core.getNote(noteId);
        if (!note?.value.codeVersion || this.stopped.signal.aborted) continue;
        const access = { noteId, version: note.value.codeVersion, caller: { kind: 'system' as const } };
        let lease = this.snapshotLeases.get(noteId);
        if (!lease) {
          lease = this.host.runtime.resources!.hold!({ name: 'extension.worka-wechat.snapshots', input: {} }, { access });
          this.snapshotLeases.set(noteId, lease);
        }
        await Promise.resolve(lease).catch(error => { this.snapshotLeases.delete(noteId); throw error; });
        const snapshot = await this.host.runtime.resources!.read({ name: 'extension.worka-wechat.snapshots', input: {} }, { access, revalidate: true });
        if (snapshot.error || !snapshot.data) throw new Error(snapshot.error ?? '微信连线快照尚未就绪');
        if (!Object.keys(this.store.value.consumers[noteId]?.pending ?? {}).length) this.deliveryIssues.delete(noteId);
      } catch (error) {
        // One note's projection must not unload the shared connection or its other consumers.
        this.deliveryIssues.set(noteId, issue(error));
      }
    }
    this.store.touch();
  }
  private failed(error: unknown) {
    this.lastIssue = issue(error);
    if (['account_changed', 'configuration_changed'].includes(this.lastIssue.code)) this.verified = undefined;
  }
  private control(caller: Caller): string {
    if (!caller.noteId) throw new WeChatError('note_required', '需要便笺标识。', 'admission');
    this.liveRead(caller);
    return caller.noteId;
  }
  private liveRead(caller?: Pick<Caller, 'dryRun' | 'replay'>) {
    if (caller?.dryRun || caller?.replay) throw new WeChatError('live_read_disabled', '试跑环境不执行微信组件准备或本机账号读取。', 'admission');
  }
  private connection(caller?: Pick<Caller, 'providerConnection'>, input?: unknown): string | undefined {
    const connection = caller?.providerConnection;
    if (!connection) return;
    if (connection.provider !== 'worka-wechat') throw new WeChatError('connection_mismatch', '所选连接不属于微信 provider。', 'admission');
    for (const field of ['account', 'accountId', 'connectionId']) if (object(input)[field] !== undefined && object(input)[field] !== connection.connectionId)
      throw new WeChatError('connection_mismatch', '操作不能替换宿主已选择的微信账号。', 'admission');
    return connection.connectionId;
  }
  private assertAccount(expected: string | undefined, actual: string | undefined) {
    if (expected !== undefined && actual !== undefined && expected !== actual)
      throw new WeChatError('connection_mismatch', '所选微信连接与当前便笺或本机账号不一致，未切换账号。', 'admission');
  }
  private consumer(noteId: string | undefined, accountId?: string): Consumer {
    const consumer = noteId && this.store.value.consumers[noteId];
    if (!consumer) throw new WeChatError('connection_not_joined', '此便笺尚未接入本机微信。调用 initialize 或 check 可在验证真实读取后加入共享连接。', 'connection');
    this.assertAccount(accountId, consumer.accountId);
    return consumer;
  }
  private selected(consumer: Consumer, id: string): Chat {
    const selected = consumer.chats.find(chat => chat.id === id);
    if (!selected) throw new WeChatError('chat_not_selected', '该会话未被当前便笺选择，请先 select。', 'admission');
    return selected;
  }
  private async runnable(noteId: string): Promise<boolean> {
    const note = await this.host.app.core.getNote(noteId);
    return !!note && !note.value.archived && !note.value.followingPaused && await this.host.app.core.desktopRunnable(note.value.desktopId);
  }
  private async activeConsumers(accountId = this.store.value.activeAccount, id?: string): Promise<[string, Consumer][]> {
    const candidates = Object.entries(this.store.value.consumers).filter(([, consumer]) => consumer.enabled
      && consumer.accountId === accountId && consumer.chats.length > 0 && (!id || consumer.chats.some(chat => chat.id === id)));
    const active = await Promise.all(candidates.map(async row => await this.runnable(row[0]) ? row : undefined));
    return active.filter((row): row is [string, Consumer] => !!row);
  }
  private async activityChanged() {
    await this.activity.write('consumers', { activeAccount: this.store.value.activeAccount ?? null,
      consumers: Object.entries(this.store.value.consumers).map(([noteId, consumer]) => ({ noteId, accountId: consumer.accountId, enabled: consumer.enabled, chats: consumer.chats.map(chat => chat.id) })) });
    if (this.snapshotsStarted) await this.observeSnapshots();
  }

  async status(noteId?: string, accountId?: string) {
    const inspected = await this.source.inspect();
    const consumer = noteId ? this.store.value.consumers[noteId] : undefined;
    const verification = this.verified;
    this.assertAccount(accountId, consumer?.accountId ?? verification?.accountId);
    const accountChanged = !!consumer && !!verification && consumer.accountId !== verification.accountId;
    const bootstrapAttemptIssue = this.lastIssue?.phase === 'bootstrap' ? this.lastIssue : undefined;
    const problem = inspected.issue?.code === 'key_preparation_required' && bootstrapAttemptIssue ? bootstrapAttemptIssue
      : inspected.issue ?? (inspected.bootstrapVerificationPending ? { code: 'key_bootstrap_verification_required', phase: 'bootstrap', message: '首次准备后的本机真实读取尚未确认；请继续 initialize。' }
      : accountChanged ? { code: 'account_changed', phase: 'connection', message: '本机微信账号已变化。此便笺仍保留原账号订阅和缓存，需先断开此便笺再接入新账号。' } : this.lastIssue);
    // A transient read failure belongs in the note's normal error display; it
    // does not undo a real verification or force another onboarding session.
    const validated = !inspected.issue && !inspected.bootstrapVerificationPending && !accountChanged && !!verification && verification.fingerprint === inspected.fingerprint;
    const connected = validated && !problem;
    return {
      ready: validated && !!consumer, initialized: validated && !!consumer, connected, joined: !!consumer,
      preparing: !!this.prepareTask || !!this.bootstrapTask, checking: !!this.checkTask,
      runtimeInstalled: inspected.runtimeInstalled, configFile: inspected.configFile, keyConfig: inspected.keyConfig,
      accountId: consumer?.accountId ?? verification?.accountId ?? accountId ?? null,
      selected: consumer?.chats.length ?? 0, enabled: consumer?.enabled ?? false,
      verifiedAt: validated ? verification?.checkedAt ?? null : null,
      lastVerifiedAt: consumer ? this.store.value.accounts[consumer.accountId]?.verifiedAt ?? null : null,
      issue: problem ?? null, recoveryRequired: appDataAccessRequired(problem), label: '微信',
      pendingDeliveries: Object.keys(consumer?.pending ?? {}).length,
      deliveryIssue: noteId ? this.deliveryIssues.get(noteId) ?? null : null,
      bootstrap: this.bootstrapProgress ? { ...this.bootstrapProgress } : null,
    };
  }

  private prepare(input: Record<string, unknown>, signal?: AbortSignal): Promise<Inspection> {
    signal?.throwIfAborted();
    const keyConfig = input.keyConfig;
    if (keyConfig !== undefined && typeof keyConfig !== 'string') throw new WeChatError('key_config_invalid', 'keyConfig 需要本机已有配置的绝对路径。', 'input');
    const signature = keyConfig ?? '';
    if (this.prepareTask) {
      if (signature !== this.prepareInput) throw new WeChatError('preparation_in_progress', '同一个微信连接正在准备另一份配置，请等待当前准备结束后重试。', 'install');
      return this.prepareTask;
    }
    this.prepareInput = signature;
    const task = this.prepareTask = this.source.prepare(keyConfig ? { keyConfig } : {}, signal).then(result => {
      if (result.issue || !appDataAccessRequired(this.lastIssue)) this.lastIssue = result.issue;
      return result;
    }, error => { this.lastIssue = issue(error); throw error; }).finally(() => {
      if (this.prepareTask === task) { this.prepareTask = undefined; this.prepareInput = undefined; }
      this.store.touch();
    });
    this.store.touch();
    return task;
  }

  private async prepareKeys(input: Record<string, unknown>, signal?: AbortSignal): Promise<void> {
    const signature = typeof input.keyConfig === 'string' ? input.keyConfig : '';
    const capability = this.source.keyBootstrapReadiness();
    if (!capability.available) {
      const error = bootstrapBoundaryFailure(new WeChatError(capability.issue.code, capability.issue.message, capability.issue.phase), 'prepare');
      this.lastIssue = issue(error); this.store.touch();
      throw error;
    }

    const existing = this.bootstrapTask;
    if (existing) {
      if (signature !== this.bootstrapInput) throw new WeChatError('preparation_in_progress', '另一个 key_config 正在首次准备；等待完成后再重试。', 'bootstrap');
      await existing;
    } else {
      const operationId = randomUUID();
      this.bootstrapProgress = { operationId, stage: 'accepted' };
      this.store.touch();
      signal?.throwIfAborted();

      const setProgress = (progress: WeChatBootstrapProgress) => {
        if (progress.operationId !== operationId) return;
        this.bootstrapProgress = this.bootstrapProgress?.operationId === operationId
          ? { ...this.bootstrapProgress, ...progress } : { ...progress };
        this.store.touch();
      };
      setProgress({ operationId, stage: 'accepted' });
      const task = this.source.bootstrapKeys({ operationId, signal, onProgress: setProgress }).then(() => {
        setProgress({ operationId, stage: 'exited' });
      }).catch(error => {
        // The source has already reduced process failures to fixed, allow-listed
        // diagnostics. Preserve those safe facts in the provider status projection.
        if (error instanceof WeChatError && error.wechatCode === 'wxkey_bootstrap_failed' && error.diagnostic) {
          const diagnostic = { ...error.diagnostic, operationId };
          setProgress({ operationId, stage: 'failed', diagnostic });
          throw new WeChatError(error.wechatCode, error.message, error.phase, diagnostic);
        }
        if (error instanceof WeChatError && ['key_preparation_required', 'key_config_invalid', 'key_config_exists', 'provider_closed', 'key_bootstrap_cancelled', 'wxkey_bootstrap_recovery_required', 'key_bootstrap_process_ambiguous', 'key_bootstrap_shadow_running', 'key_bootstrap_shadow_unsafe'].includes(error.wechatCode)) {
          const safeMessages: Record<string, string> = {
            key_preparation_required: '首次密钥准备未生成有效 key_config；未开始读取。',
            key_config_invalid: '首次密钥准备生成的 key_config 无效；内容未返回。',
            key_config_exists: '检测到已有有效 key_config；为避免覆盖，未运行 wxkey。',
            provider_closed: '微信 provider 已停止；首次准备已取消。',
            key_bootstrap_cancelled: '首次密钥准备已取消；未确认读取结果。',
          };
          if (error.wechatCode === 'wxkey_bootstrap_recovery_required') throw error;
          if (!safeMessages[error.wechatCode]) throw error;
          throw new WeChatError(error.wechatCode, safeMessages[error.wechatCode]!, error.phase, error.diagnostic);
        }
        const diagnostic: BootstrapDiagnostic = error instanceof WeChatError && error.diagnostic
          ? { ...error.diagnostic, operationId }
          : { operationId, stage: 'executor', spawned: 'unknown', failureType: 'unknown', reasonCode: 'unknown' };
        setProgress({ operationId, stage: signal?.aborted ? 'cancelled' : 'failed', diagnostic });
        throw new WeChatError('wxkey_bootstrap_failed', 'wxkey bootstrap 失败；为保护本地密钥，工具输出和诊断文本已隐藏。修复组件后可重试。', 'bootstrap', diagnostic);
      }).finally(() => {
        if (this.bootstrapTask === task) { this.bootstrapTask = undefined; this.bootstrapInput = undefined; }
      });
      this.bootstrapInput = signature; this.bootstrapTask = task;
      try { await task; }
      catch (error) { this.lastIssue = issue(error); this.store.touch(); throw error; }
    }

    const inspected = await this.source.inspect();
    if (inspected.issue) {
      const error = new WeChatError(inspected.issue.code, inspected.issue.message, inspected.issue.phase);
      this.lastIssue = issue(error); this.store.touch();
      throw error;
    }
    if (!inspected.fingerprint) throw new WeChatError('key_bootstrap_incomplete', '首次准备后没有可验证的本地 key_config；未接入便笺。', 'bootstrap');
  }

  private async verify(initial: Chat, signal?: AbortSignal, reuseVerified = false) {
    signal?.throwIfAborted();
    await this.prepareTask;
    if (this.checkTask) return waitFor(this.checkTask, signal);
    const readSignal = signal ? AbortSignal.any([signal, this.stopped.signal]) : this.stopped.signal;
    const task = this.checkTask = (async () => {
      const inspected = await this.source.inspect();
      if (inspected.issue) throw new WeChatError(inspected.issue.code, inspected.issue.message, inspected.issue.phase);
      if (!inspected.fingerprint) throw new WeChatError('runtime_unverified', '微信读取配置尚未通过预检。', 'preflight');
      readSignal.throwIfAborted();
      const verified = this.verified;
      const cached = verified && this.store.value.accounts[verified.accountId]?.chats[initial.id];
      if (reuseVerified && !inspected.bootstrapVerificationPending && verified?.fingerprint === inspected.fingerprint
        && cached?.updatedAt === verified.checkedAt)
        return { ...verified, chat: cached.chat, messages: cached.messages };

      const status = await this.source.call('status', { include_debug: false }, readSignal);
      if (object(status.data.status).live_read_ok !== true) throw new WeChatError('account_not_readable', '微信读取组件已启动，但当前账号的数据库尚不可读。尚未确认接入；需要检查实际读取组件状态。', 'status');
      const sample = await this.source.call('timeline', { talker: initial.id, limit: 1 }, readSignal);
      if (sample.identity !== status.identity) throw new WeChatError('account_changed', '检查期间微信账号已变化，未把读取结果写入原账号。', 'timeline');
      const rows = messages(sample.data);
      const after = await this.source.inspect();
      if (after.issue || after.fingerprint !== inspected.fingerprint) throw new WeChatError('configuration_changed', '检查期间微信读取配置或密钥已变化，请重新 check。', 'preflight');
      readSignal.throwIfAborted();
      const result = { accountId: sample.identity, chat: initial, messages: rows, fingerprint: inspected.fingerprint, checkedAt: this.now() };
      await this.store.update(state => {
        state.activeAccount = result.accountId;
        const account = state.accounts[result.accountId] ??= { chats: {} };
        account.verifiedAt = result.checkedAt;
        account.fingerprint = result.fingerprint;
        const before = account.chats[initial.id];
        account.chats[initial.id] = { ...before, chat: before?.chat ?? initial, messages: mergeMessages(before?.messages ?? [], rows), updatedAt: result.checkedAt };
      });
      this.verified = result;
      this.lastIssue = undefined;
      return result;
    })().catch(error => { this.failed(error); throw error; }).finally(() => {
      if (this.checkTask === task) this.checkTask = undefined;
      this.store.touch();
    });
    this.store.touch();
    return task;
  }

  private async check(noteId: string, input: Record<string, unknown>, signal?: AbortSignal, reuseVerified = false, accountId?: string) {
    signal?.throwIfAborted();
    const readSignal = signal ? AbortSignal.any([signal, this.stopped.signal]) : this.stopped.signal;
    const prior = this.store.value.consumers[noteId];
    this.assertAccount(accountId, prior?.accountId);
    const initial = input.chatId === undefined ? prior?.chats[0] ?? FILEHELPER
      : prior?.chats.find(chat => chat.id === input.chatId) ?? { id: chatId(input.chatId), name: String(input.chatId), type: 'private' as const };
    const result = await this.verify(reuseVerified ? FILEHELPER : initial, readSignal, reuseVerified);
    this.assertAccount(accountId, result.accountId);
    let verifiedRead = { chatId: result.chat.id, count: result.messages.length };
    let checkedAt = result.checkedAt;
    if (result.chat.id !== initial.id) {
      // The account check is shared. Different consumers still verify their
      // actual first chat instead of treating another chat's read as success.
      try {
        const sample = await this.source.call('timeline', { talker: initial.id, limit: 1 }, readSignal);
        if (sample.identity !== result.accountId) throw new WeChatError('account_changed', '检查期间微信账号已变化，未接入此便笺。', 'timeline');
        const rows = messages(sample.data);
        const after = await this.source.inspect();
        if (after.issue || after.fingerprint !== result.fingerprint) throw new WeChatError('configuration_changed', '检查期间微信读取配置或密钥已变化，未接入此便笺。', 'preflight');
        readSignal.throwIfAborted();
        checkedAt = this.now();
        await this.store.update(state => {
          const account = state.accounts[result.accountId];
          const before = account.chats[initial.id];
          account.chats[initial.id] = { ...before, chat: before?.chat ?? initial, messages: mergeMessages(before?.messages ?? [], rows), updatedAt: checkedAt };
        });
        verifiedRead = { chatId: initial.id, count: rows.length };
      } catch (error) { this.failed(error); this.store.touch(); throw error; }
    }
    readSignal.throwIfAborted();
    await this.store.update(state => {
      const current = state.consumers[noteId];
      if (current && current.accountId !== result.accountId) throw new WeChatError('account_changed', '微信账号已变化。先 disconnect 当前便笺，再接入新账号；其他便笺及原账号缓存会保留。', 'connection');
      if (!current) state.consumers[noteId] = { accountId: result.accountId, enabled: true, chats: [initial], pending: {} };
    });
    await this.activityChanged();
    readSignal.throwIfAborted();
    return { ready: true, accountId: result.accountId, checkedAt, read: verifiedRead };
  }

  private attachmentRoot(): string {
    return join(this.host.dataRoot, 'providers/worka-wechat/attachments');
  }
  private attachmentPath(entry: CachedAttachment): string {
    if (!/^[a-f0-9]{64}$/.test(entry.id) || !ATTACHMENT_STORAGE.test(entry.storageName)) {
      throw new WeChatError('attachment_invalid', '微信附件缓存引用无效。', 'read');
    }
    return join(this.attachmentRoot(), entry.storageName);
  }
  private findCachedAttachment(accountId: string, id: string, msgId: string, attachmentId: string): CachedAttachment | undefined {
    const account = this.store.value.accounts[accountId];
    const fromAccount = account?.chats[id]?.messages.find(row => row.id === msgId)?.attachments?.find(item => item.id === attachmentId);
    if (fromAccount) return fromAccount;
    for (const consumer of Object.values(this.store.value.consumers)) {
      if (consumer.accountId !== accountId) continue;
      for (const notice of Object.values(consumer.pending)) {
        if (notice.chatId !== id) continue;
        const fromPending = notice.messages?.find(row => row.id === msgId)?.attachments?.find(item => item.id === attachmentId);
        if (fromPending) return fromPending;
      }
    }
    return undefined;
  }
  private presentAttachments(accountId: string, id: string, msgId: string, attachments: CachedAttachment[], includePath: boolean): PresentedAttachment[] {
    return attachments.map(entry => {
      const { storageName: _storageName, ...publicEntry } = entry;
      return {
        ...publicEntry,
        ...(includePath ? { path: this.attachmentPath(entry) } : {}),
        ...(this.host.media ? {
          url: this.host.media.issue('worka-wechat.attachment', { accountId, chatId: id, messageId: msgId, attachmentId: entry.id }, entry.id),
          downloadUrl: this.host.media.issue('worka-wechat.attachment', { accountId, chatId: id, messageId: msgId, attachmentId: entry.id, download: true }, entry.id),
        } : {}),
      };
    });
  }
  private presentMessage(accountId: string, id: string, message: Message): Message | (Omit<Message, 'attachments'> & { attachments: PresentedAttachment[] }) {
    if (!message.attachments?.length) return message;
    return { ...message, attachments: this.presentAttachments(accountId, id, message.id, message.attachments, false) };
  }

  private rawCached(noteId: string | undefined, id: string, accountId?: string) {
    const consumer = this.consumer(noteId, accountId);
    const chat = this.selected(consumer, id);
    const cached = this.store.value.accounts[consumer.accountId]?.chats[id];
    const pending = Object.values(consumer.pending).filter(notice => notice.chatId === id).flatMap(notice => notice.messages ?? []);
    return { consumer, chat, messages: mergeMessages(pending, cached?.messages ?? [], Infinity), updatedAt: cached?.updatedAt ?? null };
  }

  private cached(noteId: string | undefined, id: string, accountId?: string) {
    const { consumer, chat, messages: rows, updatedAt } = this.rawCached(noteId, id, accountId);
    return { chat, messages: rows.map(row => this.presentMessage(consumer.accountId, id, row)), updatedAt };
  }

  private async readAttachments(noteId: string, input: Record<string, unknown>, signal?: AbortSignal, accountId?: string): Promise<AttachmentReadResult> {
    const consumer = this.consumer(noteId, accountId);
    const id = chatId(input.chatId ?? input.id ?? consumer.chats[0]?.id);
    this.selected(consumer, id);
    const msgId = messageId(input.messageId);
    const { messages: rows } = this.rawCached(noteId, id, accountId ?? consumer.accountId);
    const existing = rows.find(row => row.id === msgId);
    if (!existing) throw new WeChatError('message_not_found', '该消息不在当前已选会话的缓存中，请先 read 或 refresh。', 'input');
    const cachedList = existing.attachments ?? [];
    if (cachedList.length > 0) {
      const present = await Promise.all(cachedList.map(entry => access(this.attachmentPath(entry)).then(() => true, () => false)));
      if (present.every(Boolean)) {
        return {
          chatId: id, messageId: msgId, kind: existing.kind, available: true,
          attachments: this.presentAttachments(consumer.accountId, id, msgId, cachedList, true),
          attachmentMeta: existing.attachmentMeta ?? [], skipped: [], truncated: false,
        };
      }
    }
    if (appDataAccessRequired(this.lastIssue)) throw new WeChatError(this.lastIssue!.code, this.lastIssue!.message, this.lastIssue!.phase);
    const key = JSON.stringify([consumer.accountId, id, msgId]);
    const pending = this.attachmentReads.get(key);
    if (pending) return waitFor(pending, signal);
    const task = (async (): Promise<AttachmentReadResult> => {
      await this.prepareTask;
      const inspected = await this.source.inspect();
      if (inspected.issue) throw new WeChatError(inspected.issue.code, inspected.issue.message, inspected.issue.phase);
      if (!inspected.fingerprint) throw new WeChatError('runtime_unverified', '微信读取配置尚未通过预检。', 'preflight');
      const result = await this.source.call('read_attachments', {
        talker: id, local_id: Number(msgId),
        ...(typeof input.allowDerivedWrite === 'boolean' ? { allow_derived_write: input.allowDerivedWrite } : {}),
      }, this.stopped.signal);
      if (result.identity !== consumer.accountId) throw new WeChatError('account_changed', '微信账号已变化，未读取其他账号附件。', 'read_attachments');
      this.stopped.signal.throwIfAborted();
      const after = await this.source.inspect();
      if (after.issue || after.fingerprint !== inspected.fingerprint) throw new WeChatError('configuration_changed', '读取附件期间微信配置或密钥已变化，请重新 check。', 'preflight');
      const rawAttachments = Array.isArray(result.data.attachments) ? result.data.attachments : [];
      const validated: CachedAttachment[] = [];
      for (const rawItem of rawAttachments) {
        const parsed = parseCachedAttachment(rawItem);
        if (!parsed) continue;
        try { await access(this.attachmentPath(parsed)); validated.push(parsed); } catch { /* Ignore missing staged file. */ }
      }
      const skipped = Array.isArray(result.data.skipped) ? result.data.skipped.map(parseSkippedAttachment).filter((item): item is SkippedAttachment => !!item) : [];
      const kind = typeof result.data.kind === 'string' && result.data.kind ? result.data.kind : existing.kind;
      if (validated.length > 0) {
        await this.store.update(state => {
          const chatState = state.accounts[consumer.accountId]?.chats[id];
          const target = chatState?.messages.find(row => row.id === msgId);
          if (target) target.attachments = validated;
          for (const item of Object.values(state.consumers)) {
            if (item.accountId !== consumer.accountId) continue;
            for (const notice of Object.values(item.pending)) {
              if (notice.chatId !== id) continue;
              const pendingTarget = notice.messages?.find(row => row.id === msgId);
              if (pendingTarget) pendingTarget.attachments = validated;
            }
          }
        });
      }
      this.lastIssue = undefined;
      return {
        chatId: id, messageId: msgId, kind, available: validated.length > 0,
        attachments: this.presentAttachments(consumer.accountId, id, msgId, validated, true),
        attachmentMeta: existing.attachmentMeta ?? [],
        skipped,
        truncated: result.data.truncated === true,
        ...(validated.length === 0 ? {
          hint: skipped.some(item => item.reason === 'too_large')
            ? '附件超过 20 MiB 大小限制，请在微信客户端中查看。'
            : '本机尚未找到该消息的附件文件；如果尚未下载，请先在 Mac 微信中打开/下载该附件后再重试。',
        } : {}),
      };
    })().catch(error => { this.failed(error); throw error; }).finally(() => {
      if (this.attachmentReads.get(key) === task) this.attachmentReads.delete(key);
      this.store.touch();
    });
    this.attachmentReads.set(key, task);
    return waitFor(task, signal);
  }

  private async sessions(noteId: string | undefined, input: Record<string, unknown>, signal?: AbortSignal, accountId?: string) {
    const consumer = this.consumer(noteId, accountId);
    const result = await this.source.call('sessions', { limit: 50, offset: Math.max(0, Math.trunc(Number(input.offset) || 0)), keyword: String(input.keyword ?? '').slice(0, 100) }, signal)
      .catch(error => { this.failed(error); this.store.touch(); throw error; });
    if (result.identity !== consumer.accountId) throw new WeChatError('account_changed', '本机微信账号已变化，未返回其他账号会话。', 'sessions');
    if (!Array.isArray(result.data.sessions)) throw new WeChatError('sessions_invalid', '微信读取组件没有返回有效的会话列表。', 'sessions');
    return { items: result.data.sessions.filter((row: any) => row.chat_type === 'private' || row.chat_type === 'group').map((row: any) => ({ id: row.username, name: row.display_name || row.username, type: row.chat_type })), hasMore: result.data.sessions.length === 50 };
  }

  private readChat(accountId: string, id: string, signal?: AbortSignal): Promise<CachedChat> {
    if (appDataAccessRequired(this.lastIssue)) return Promise.reject(new WeChatError(this.lastIssue!.code, this.lastIssue!.message, this.lastIssue!.phase));
    const key = JSON.stringify([accountId, id]);
    const pending = this.reads.get(key);
    if (pending) return waitFor(pending, signal);
    const task = (async () => {
      await this.prepareTask;
      const inspected = await this.source.inspect();
      if (inspected.issue) throw new WeChatError(inspected.issue.code, inspected.issue.message, inspected.issue.phase);
      if (!inspected.fingerprint) throw new WeChatError('runtime_unverified', '微信读取配置尚未通过预检。', 'preflight');
      const account = this.store.value.accounts[accountId];
      if (!account) throw new WeChatError('account_unknown', '微信账号缓存不存在，请先 check。', 'connection');
      const chosen = Object.values(this.store.value.consumers).find(consumer => consumer.accountId === accountId && consumer.chats.some(chat => chat.id === id))?.chats.find(chat => chat.id === id);
      if (!chosen) throw new WeChatError('chat_not_selected', '没有便笺订阅该微信会话。', 'admission');
      const before = structuredClone(account.chats[id] ?? { chat: chosen, messages: [] });
      let incoming: Message[] = [];
      if (!before.cursor) {
        const first = await this.source.call('timeline', { talker: id, limit: 50 }, this.stopped.signal);
        if (first.identity !== accountId) throw new WeChatError('account_changed', '微信账号已变化，未推进原账号同步位置。', 'timeline');
        incoming = messages(first.data);
      }
      const latest = mergeMessages(before.messages, incoming);
      const latestId = Math.max(0, ...latest.map(row => Number(row.id)).filter(id => Number.isSafeInteger(id) && id > 0));
      const cursorId = (value: string | undefined) => {
        const match = typeof value === 'string' ? value.match(/^(?:local_id|message):(\d+)$/) : null;
        return match ? Number(match[1]) : 0;
      };
      let result;
      let reanchorMessages: Message[] = [];
      let emptyReset = false;
      try {
        result = await this.source.call('read_events', { talker: id, limit: 100,
          ...(before.cursor ? { cursor: before.cursor } : latestId > 0 ? { since_local_id: latestId } : {}) }, this.stopped.signal);
      } catch (error) {
        if (!(error instanceof WeChatError) || error.wechatCode !== 'cursor_not_found') throw error;
        const freshResult = await this.source.call('timeline', { talker: id, limit: 50 }, this.stopped.signal);
        if (freshResult.identity !== accountId) throw new WeChatError('account_changed', '微信账号已变化，未推进原账号同步位置。', 'timeline');
        const fresh = messages(freshResult.data);
        if (!fresh.length) {
          emptyReset = true;
          result = { identity: accountId, data: { cursor: undefined, events: [], query: { has_more: false } } };
        } else {
          const cachedIds = new Set(latest.map(row => row.id));
          const prevCursorId = Math.max(cursorId(before.cursor), latestId);
          const prevLatestTime = Math.max(0, ...latest.map(row => row.time));
          const anchor = [...fresh].reverse().find(row => {
            const numeric = Number(row.id);
            return cachedIds.has(row.id) || (Number.isSafeInteger(numeric) && prevCursorId > 0 && numeric <= prevCursorId);
          });
          if (anchor) {
            result = await this.source.call('read_events', { talker: id, limit: 100, cursor: `local_id:${anchor.id}` }, this.stopped.signal);
          } else {
            reanchorMessages = fresh.filter(row => {
              const numeric = Number(row.id);
              return !cachedIds.has(row.id) && ((Number.isSafeInteger(numeric) && prevCursorId > 0 && numeric > prevCursorId) || row.time > prevLatestTime);
            });
            result = { identity: accountId, data: { cursor: `local_id:${fresh.at(-1)!.id}`, events: [], query: { has_more: false } } };
          }
        }
      }
      if (result.identity !== accountId) throw new WeChatError('account_changed', '微信账号已变化，未推进原账号同步位置。', 'read_events');
      const data = result.data;
      const cursor = typeof data.cursor === 'string' && data.cursor.length > 0 ? data.cursor : undefined;
      // An empty initial snapshot has no message from which the CLI can form a
      // cursor. Preserve that state until a real message establishes one.
      const emptyStart = emptyReset || (data.cursor === undefined && !before.cursor && latest.length === 0
        && Array.isArray(data.events) && data.events.length === 0 && object(data.query).has_more === false);
      if ((!cursor && !emptyStart) || !Array.isArray(data.events) || typeof object(data.query).has_more !== 'boolean') throw new WeChatError('events_invalid', '微信消息分页返回结构无效，已保留原同步位置。', 'read_events');
      if (object(data.query).has_more && (!data.events.length || before.cursor === data.cursor)) throw new WeChatError('cursor_not_advancing', '微信消息分页未推进，已保留原同步位置。', 'read_events');
      const eventMessages = [...reanchorMessages, ...(data.events.filter((event: any) => event.message).map((event: any) => normalize(event.message)) as Message[])];
      incoming.push(...eventMessages);
      this.stopped.signal.throwIfAborted();
      const after = await this.source.inspect();
      if (after.issue || after.fingerprint !== inspected.fingerprint) throw new WeChatError('configuration_changed', '读取期间微信配置或密钥已变化，已保留原同步位置。', 'preflight');
      const active = new Set((await this.activeConsumers(accountId, id)).map(([noteId]) => noteId));
      let saved!: CachedChat;
      await this.store.update(state => {
        const account = state.accounts[accountId];
        account.verifiedAt = this.now(); account.fingerprint = inspected.fingerprint;
        const current = account.chats[id] ?? before;
        const baseline = mergeMessages(current.messages, latest);
        const known = new Set(baseline.map(row => row.id));
        saved = state.accounts[accountId].chats[id] = { chat: current.chat, cursor, messages: mergeMessages(current.messages, incoming), updatedAt: this.now() };
        for (const [noteId, consumer] of Object.entries(state.consumers)) {
          if (consumer.accountId === accountId) for (const notice of Object.values(consumer.pending)) {
            // Existing undelivered notices retain their current data before shared-cache eviction.
            if (notice.chatId === id && !notice.messages) notice.messages = current.messages;
          }
          if (!active.has(noteId) || consumer.accountId !== accountId || !consumer.chats.some(chat => chat.id === id)) continue;
          // The initial timeline is a baseline, not a batch of new messages.
          // Outbound messages sent by the owner to others update context cache without waking connections;
          // filehelper self-notes remain actionable instructions.
          const added = mergeMessages([], eventMessages.filter(message => !known.has(message.id)));
          const outboundOnlyToOthers = id !== FILEHELPER.id && added.length > 0 && added.every(message => message.fromMe);
          const first = added[0], last = added.at(-1);
          if (first && last && !outboundOnlyToOthers) {
            const revision = `${last.time}:${last.id}`;
            consumer.pending[JSON.stringify([id, revision])] ??= { chatId: id, title: current.chat.name,
              fromMessageId: baseline.at(-1)?.id ?? null, messageId: last.id, revision, messages: added };
          }
        }
      });
      this.verified = { accountId, fingerprint: inspected.fingerprint, checkedAt: this.now() };
      this.lastIssue = undefined;
      return saved;
    })().catch(error => { this.failed(error); throw error; }).finally(async () => {
      try { await this.publishPending(accountId, id); }
      finally { this.store.touch(); if (this.reads.get(key) === task) this.reads.delete(key); }
    });
    this.reads.set(key, task);
    return waitFor(task, signal);
  }

  private async publishPending(accountId: string, id: string) {
    this.stopped.signal.throwIfAborted();
    const failures: unknown[] = [];
    for (const [noteId] of await this.activeConsumers(accountId, id)) {
      const consumer = this.store.value.consumers[noteId];
      for (const [key, batch] of Object.entries(consumer?.pending ?? {}).filter(([, notice]) => notice.chatId === id)) {
        this.stopped.signal.throwIfAborted();
        // A failed delivery retains this consumer's FIFO; it cannot block shared ingestion.
        try {
          const current = this.store.value.consumers[noteId];
          if (current?.accountId !== accountId || !current.enabled || !current.pending[key] || !await this.runnable(noteId)) break;
          const note = await this.host.app.core.getNote(noteId);
          if (!note?.value.codeVersion) break;
          const snapshot = await this.host.runtime.resources!.read({ name: 'extension.worka-wechat.snapshots', input: {} },
            { access: { noteId, version: note.value.codeVersion, caller: { kind: 'system' } }, revalidate: true });
          if (snapshot.error || !snapshot.data) throw new Error(snapshot.error ?? '微信连线快照尚未就绪');
          this.stopped.signal.throwIfAborted();
          const admitted = this.store.value.consumers[noteId];
          if (admitted?.accountId !== accountId || !admitted.enabled || !admitted.pending[key] || !await this.runnable(noteId)) break;
          const { messages: _messages, ...notice } = batch;
          await this.host.app.publishNodeEvent({ noteId, codeVersion: note.value.codeVersion, name: 'items.changed',
            payload: { itemId: id, ...notice }, key: `wechat:${JSON.stringify([accountId, noteId, id, notice.revision])}`,
            attention: (batch.messages ?? []).map(message => ({object:{connectionId:noteId,threadId:id},
              line:`${batch.title || id}: ${message.sender}: ${attentionSummary(message)}`.replace(/\s+/gu,' ').trim().slice(0,1000),
              at:message.time < 1e12 ? message.time * 1000 : message.time})),
            ...(id === FILEHELPER.id && batch.messages?.length && batch.messages.every(message => message.fromMe) ? {ownerAuthored:true} : {}) });
        } catch (error) { this.stopped.signal.throwIfAborted(); this.deliveryIssues.set(noteId, issue(error)); break; }
        try {
          await this.store.update(state => {
            const current = state.consumers[noteId];
            if (current?.accountId === accountId && current.pending[key]?.revision === batch.revision) delete current.pending[key];
          });
        } catch (error) {
          // Disk failures must remain failures, even after the host accepted this idempotent event.
          this.deliveryIssues.set(noteId, issue(error)); failures.push(error); break;
        }
      }
      if (!Object.keys(this.store.value.consumers[noteId]?.pending ?? {}).length) this.deliveryIssues.delete(noteId);
    }
    if (failures.length) { this.failed(failures[0]); throw failures.length === 1 ? failures[0] : new AggregateError(failures, '微信投递确认保存失败'); }
  }

  private tick(signal?: AbortSignal): Promise<void> {
    if (this.syncTask) return waitFor(this.syncTask, signal);
    const task = this.syncTask = (async () => {
      const accountId = this.store.value.activeAccount;
      if (!accountId || appDataAccessRequired(this.lastIssue)) return;
      const consumers = await this.activeConsumers(accountId);
      const ids = [...new Set(consumers.flatMap(([, consumer]) => consumer.chats.map(chat => chat.id)))];
      const failures: unknown[] = [];
      for (const id of ids) {
        this.stopped.signal.throwIfAborted();
        if (!(await this.activeConsumers(accountId, id)).length) continue;
        try { await this.readChat(accountId, id); }
        catch (error) { failures.push(error); if (appDataAccessRequired(this.lastIssue)) break; }
      }
      if (failures.length) { this.failed(failures[0]); this.store.touch(); throw failures.length === 1 ? failures[0] : new AggregateError(failures, '部分微信会话同步失败'); }
    })().finally(() => { if (this.syncTask === task) this.syncTask = undefined; });
    return waitFor(task, signal);
  }

  private async initializeConnection(input: Record<string, unknown>, caller: Caller, signal?: AbortSignal) {
    let prepared: Inspection;
    try {
      prepared = await this.prepare(input, signal);
      if (prepared.issue && prepared.issue.code !== 'key_preparation_required') {
        const stage = prepared.issue.code === 'key_config_invalid' ? 'key_check' : 'prepare';
        throw bootstrapBoundaryFailure(new WeChatError(prepared.issue.code, prepared.issue.message, prepared.issue.phase), stage);
      }
    } catch (error) {
      throw bootstrapBoundaryFailure(error, error instanceof WeChatError && error.diagnostic?.stage === 'key_check' ? 'key_check' : 'prepare');
    }
    const bootstrap = prepared.issue?.code === 'key_preparation_required';
    const verifyBootstrap = bootstrap || prepared.bootstrapVerificationPending === true;
    if (bootstrap) await this.host.app.dispatch('extension.invoke', {extension:'worka-wechat',method:'bootstrapKeys',input}, caller, signal);
    try {
      signal?.throwIfAborted();
      try { await this.verify(FILEHELPER, signal); }
      catch (error) {
        if (!appDataAccessRequired(issue(error)) || caller.kind !== 'user' || caller.replyOrigin === 'background') throw error;
        await this.authorizeData(caller, signal);
        await this.verify(FILEHELPER, signal);
      }
      if (verifyBootstrap) await this.source.completeBootstrapVerification(true);
      return;
    } catch (error) {
      // Missing directory consent does not invalidate successfully prepared keys.
      if (!verifyBootstrap || appDataAccessRequired(issue(error))) throw error;
      let preserved: string | undefined;
      let preservationFailure: unknown;
      try { preserved = await this.source.completeBootstrapVerification(false); } catch (failure) { preservationFailure = failure; }
      const suffix = preserved ? `未验证配置保留在 ${preserved}，再次 initialize 可重试。`
        : preservationFailure instanceof WeChatError && preservationFailure.wechatCode === 'key_bootstrap_unverified'
          ? preservationFailure.message : '未确认初始化；再次 initialize 可重试。';
      const code = error instanceof WeChatError ? error.wechatCode : 'read_failed';
      const failure = new WeChatError('key_bootstrap_unverified', `首次准备后的本机 status 或最多一条消息读取未通过（${code}）。${suffix}`, 'bootstrap');
      this.lastIssue = issue(failure); this.store.touch();
      throw failure;
    }
  }

  /** Prepare the shared local connection once, then join and verify this note's own first chat. */
  private async initialize(input: Record<string, unknown>, caller: Caller, signal?: AbortSignal) {
    const noteId = this.control(caller);
    const accountId = this.connection(caller, input);
    this.assertAccount(accountId, this.store.value.consumers[noteId]?.accountId);
    const assertNote = async () => {
      const note = await this.host.app.core.getNote(noteId);
      if (!note || note.value.archived) throw new WeChatError('note_authorization_required', '微信初始化需要实际可用的便笺。', 'admission');
    };
    await assertNote();
    const options = { ...input };
    if (options.keyConfig !== undefined && typeof options.keyConfig !== 'string')
      throw new WeChatError('key_config_invalid', 'keyConfig 需要本机已有配置的绝对路径。', 'input');
    const inspected = await this.source.inspect();
    const key = JSON.stringify([join(this.host.dataRoot, 'providers/worka-wechat'), options.keyConfig ?? inspected.keyConfig]);
    const callSignal = signal ? AbortSignal.any([signal, this.stopped.signal]) : this.stopped.signal;
    await this.preparations.run(key, preparation => this.initializeConnection(options, caller, preparation), callSignal);
    callSignal.throwIfAborted();
    await assertNote();
    return this.check(noteId, options, callSignal, true, accountId);
  }

  private async authorizeData(caller: Caller, signal?: AbortSignal) {
    this.control(caller);
    signal?.throwIfAborted();
    if (caller.kind !== 'user' || caller.replyOrigin === 'background') {
      const approve = caller.approveEffect ?? caller.approve;
      if (!approve || await approve('打开系统目录选择器，只读授权当前微信账号的数据目录；取消后保持暂停。', 'worka-wechat.authorizeData') !== true)
        throw new WeChatError('app_data_access_required', '同步已暂停。请在便笺中点击恢复，授权读取当前微信账号的数据目录。', 'authorization');
    }
    try {
      await this.source.call('authorize_data', {}, signal);
      this.lastIssue = undefined;
      this.store.touch();
      return { authorized: true };
    } catch (error) { this.failed(error); this.store.touch(); throw error; }
  }

  async invoke(method: string, input: Record<string, unknown>, caller: Caller, signal?: AbortSignal): Promise<unknown> {
    this.stopped.signal.throwIfAborted();
    const accountId = this.connection(caller, input);
    this.assertAccount(accountId, caller.noteId ? this.store.value.consumers[caller.noteId]?.accountId : undefined);
    if (method === 'status') return this.status(caller.noteId, accountId);
    if (method === 'initialize') return this.initialize(input, caller, signal);
    if (method === 'authorizeData') return this.authorizeData(caller, signal);
    if (method === 'bootstrapKeys') { await this.prepareKeys(input, signal); return {prepared:true}; }
    const noteId = this.control(caller);
    if (method === 'prepare') {
      const inspected = await this.prepare(input);
      return { installed: inspected.runtimeInstalled, ready: false, configFile: inspected.configFile, keyConfig: inspected.keyConfig,
        bootstrapVerificationPending: inspected.bootstrapVerificationPending === true, issue: inspected.issue ?? null };
    }
    if (method === 'check' || method === 'bind') return this.check(noteId, input, signal, false, accountId);
    const consumer = this.consumer(noteId, accountId);
    if (method === 'sessions') return this.sessions(noteId, input, signal, accountId);
    if (method === 'read') {
      const id = chatId(input.chatId ?? input.id ?? consumer.chats[0]?.id);
      this.selected(consumer, id);
      await this.readChat(consumer.accountId, id);
      return this.cached(noteId, id, accountId ?? consumer.accountId);
    }
    if (method === 'readAttachments') return this.readAttachments(noteId, input, signal, accountId);
    if (method === 'refresh') {
      const failures: unknown[] = [];
      for (const chat of consumer.chats) {
        try { await this.readChat(consumer.accountId, chat.id); } catch (error) { failures.push(error); }
      }
      if (failures.length) throw failures.length === 1 ? failures[0] : new AggregateError(failures, '部分微信会话刷新失败');
      return { refreshed: true, ...await this.status(noteId, accountId ?? consumer.accountId) };
    }
    if (method === 'disconnect') {
      await this.store.update(state => { delete state.consumers[noteId]; });
      this.deliveryIssues.delete(noteId);
      await this.activityChanged();
      return { disconnected: true };
    }
    if (method === 'enable') {
      if (typeof input.enabled !== 'boolean') throw new WeChatError('enabled_invalid', 'enabled 需要布尔值。', 'input');
      await this.store.update(state => { state.consumers[noteId].enabled = input.enabled as boolean; });
      await this.activityChanged();
      return { enabled: input.enabled };
    }
    if (method === 'select') {
      if (!Array.isArray(input.chats) || input.chats.length > 20) throw new WeChatError('chats_invalid', '每张便笺最多跟踪 20 个微信会话。', 'input');
      const chats: Chat[] = input.chats.map(raw => {
        const row = object(raw);
        if (typeof row.name !== 'string' || row.name.length > 512 || !['private', 'group'].includes(row.type)) throw new WeChatError('chats_invalid', '请选择有效的微信会话名称和类型。', 'input');
        return { id: chatId(row.id), name: row.name, type: row.type };
      });
      if (new Set(chats.map(row => row.id)).size !== chats.length) throw new WeChatError('chats_invalid', '微信会话不能重复。', 'input');
      await this.store.update(state => {
        state.consumers[noteId].chats = chats;
        for (const [key, notice] of Object.entries(state.consumers[noteId].pending)) if (!chats.some(chat => chat.id === notice.chatId)) delete state.consumers[noteId].pending[key];
      });
      if (!Object.keys(this.store.value.consumers[noteId].pending).length) this.deliveryIssues.delete(noteId);
      await this.activityChanged();
      return { selected: chats.length };
    }
    throw new WeChatError('method_unknown', `未知微信 provider 操作：${method}`, 'admission');
  }

  beginClose(): Promise<void> {
    if (this.beginning) return this.beginning;
    this.releaseMedia?.();
    this.releaseMedia = undefined;
    this.stopped.abort(new WeChatError('provider_closed', '微信 provider 已停止。', 'lifecycle'));
    this.preparations.close(this.stopped.signal.reason);
    const leases = [...this.snapshotLeases.values()];
    this.snapshotLeases.clear();
    this.beginning = Promise.all([this.source.close(), ...leases.map(async lease => (await lease)())]).then(() => {});
    return this.beginning;
  }
  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closing = (async () => {
      const tasks = await Promise.allSettled([this.beginClose(), this.prepareTask, this.checkTask, this.syncTask, ...this.reads.values(), ...this.attachmentReads.values()].filter((task): task is Promise<any> => !!task));
      const drain = await Promise.allSettled([this.store.drain()]);
      const errors = [tasks[0], ...drain].filter((result): result is PromiseRejectedResult => result?.status === 'rejected');
      if (errors.length) throw new AggregateError(errors.map(result => result.reason), '微信 provider 关闭失败');
    })();
    return this.closing;
  }
}

export async function registerWeChatProvider(host: WorkaExtensionHost, config: WeChatConfig = {}): Promise<() => Promise<void>> {
  const provider = new WeChatProvider(host, new LocalWeChatSource(host.runtime, host.dataRoot, config, undefined, undefined, undefined,
    host.wechatRuntime.install, host.wechatRuntime.inspectProcesses, host.wechatRuntime.bootstrapHome, host.wechatRuntime.bootstrap, true));
  try {
    await provider.start();
    const dispose = await host.register('worka-wechat', provider);
    try { await provider.observeSnapshots(); return dispose; }
    catch (error) { await dispose(); throw error; }
  }
  catch (error) { await provider.close(); throw error; }
}

export const name = 'worka-wechat';
export const inject = ['worka'];
/** Ordinary DSH entrypoint, including when installed separately from Worka. */
export async function apply(ctx: { worka: WorkaExtensionHost; effect(callback: () => (() => Promise<void>), label?: string): unknown }, config: WeChatConfig = {}) {
  const dispose = await registerWeChatProvider(ctx.worka, config);
  ctx.effect(() => dispose, 'WeChat provider');
}
