import type { CoreStore } from './core/store';
import type { DesktopRecord, NoteRecord } from './core/types';
import { activeExecutableContract } from './note-capabilities';
import type { NoteContracts } from './note-contract';
import type { SkillConnectionLifecycle } from './skill-connection-lifecycle';
import type { SkillConnectionRecord, SkillConnectionEventSelection } from './skill-connection-model';
import type { SkillNodeEvent } from './skill-events';
import { HOME_SETTINGS_KEY, readHomeSettings } from './home-settings';
import { SerialLanes } from './execution/serial-lanes';
import { createHash } from 'node:crypto';
import type { CloudProducer } from './cloud-quiescence';

const safeWakeAt = (ts: number) => Math.max(0, Math.min(Math.trunc(ts), Number.MAX_SAFE_INTEGER - 1));

export const defaultFollowUpId = (desktopId: string) => `default-follow-up-${createHash('sha256').update(desktopId).digest('hex')}`;

function explicitCovers(relations: readonly { value: SkillConnectionRecord }[], noteId: string, event: string): boolean {
  return relations.some(row => row.value.subscriptions.some(sub =>
    sub.noteId === noteId && sub.events.includes(event)
    && (sub.boundEvents?.includes(event) || !sub.filters?.some(filter => filter.event === event))));
}

export const DEFAULT_FOLLOW_UP_GOAL = [
  '跟进本桌面明确归用户负责的工作，业务便笺保存事项，连线协调，Home 向用户交代。',
  '先读原始引用和当前事项。明确指派给用户、用户本人承诺交付，或直接请求且已有项目/角色记录证明在其职责内，才接手并保存依据；普通抄送、别人负责的工作、同名活动和群内讨论不能凭相关性接手。',
  '新资料能用原线程、记录号或可核对引用关联到已有事项时只补原事项，由原主责连线续办；有歧义在已授权资料中核对，仍不明确则留在来源中等待证据。资料先于指派到达时，认领后按稳定引用回查。',
  '已有业务记录优先。杂事通过公开能力寻找并复用 Todo；仅第一件已确定要接手的杂事且桌面缺少 Todo 时，用 skill.instantiate 创建 template:todo-note，requestId 为 default-follow-up:todo:<desktopId>，locale 用界面语言。不要为每件工作新建便笺。',
  '事项保存接手依据和来源、约定交付及证据、主责连线、当前执行会话，以及下一步由谁在什么条件下继续。按稳定来源认领，重复版本只记录一次；写前读最新版本，暂停优先。',
  '每次材料、执行回执或到期信号都回原事项核对交付。还有可做的步骤就交给原负责人/原会话继续，不要把“继续查”交回用户。等资料时写明来源和条件，有约定时间时通过事项的公开跟进接口安排一次复查。完成只认实际交付和读回证据，回合结束不等于结案。',
  '默认可读已授权资料、更新本桌面事项、准备本地草稿和权限内验证；结果未知的写操作先查原回执与实际状态。',
  '先把下一步和唤醒条件写回事项，再交 Home 呈现。只有用户才能作的决定或现在介入仍能挽回交付时才请求用户，给出已经完成的工作、具体选择和建议；同一决定沿用原入口，只问一次。',
].join('\n');

export interface DefaultWorkFollowUpPorts {
  core: Pick<CoreStore, 'readRecord' | 'getNote' | 'listNotes' | 'listRecords' | 'subscribe'>;
  contracts: Pick<NoteContracts, 'describe'>;
  lifecycle: Pick<SkillConnectionLifecycle, 'create' | 'update'>;
  /** Runtime mode gate, independent of the user's durable Home/connection choices. */
  automaticAllowed?(): boolean;
  resumed?(): Promise<void>;
  onError?: (error: unknown) => void;
}

/** The ordinary connection owns subscriptions and pause/exclusion choices. No second task store. */
export class DefaultWorkFollowUp {
  private readonly lanes = new SerialLanes();
  private readonly stops: Array<() => void> = [];
  private refresh: Promise<void> = Promise.resolve();
  private paused = false;
  private closed = false;
  private refreshInFlight = 0;
  private activeLanes = 0;
  private readonly dirtyDesktops = new Set<string>();
  private needsReconcile = false;
  private pendingResumed = false;
  readonly quiescence: CloudProducer = {
    pause: () => this.pause(),
    inspect: () => this.parkSnapshot(),
    resume: () => this.resume(),
  };
  constructor(private readonly host: DefaultWorkFollowUpPorts) {}

  private enqueueRefresh(resumed = false): Promise<void> {
    this.refreshInFlight++;
    const next = this.refresh.then(async () => {
      await this.reconcile();
      if (resumed) await this.host.resumed?.();
    }).catch(error => this.host.onError?.(error)).finally(() => {
      this.refreshInFlight--;
    });
    this.refresh = next;
    return next;
  }

  pause(): void {
    this.paused = true;
  }

  async parkSnapshot(): Promise<{ idle: boolean; nextWakeAt: number | null }> {
    const hasDeferred = this.dirtyDesktops.size > 0 || this.needsReconcile;
    const idle = this.refreshInFlight === 0 && this.activeLanes === 0 && !hasDeferred;
    return { idle, nextWakeAt: !idle && hasDeferred ? safeWakeAt(Date.now()) : null };
  }

  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    if (this.closed || this.host.automaticAllowed?.() === false) {
      this.dirtyDesktops.clear();
      this.needsReconcile = false;
      this.pendingResumed = false;
      return;
    }
    const reconcile = this.needsReconcile;
    const resumed = this.pendingResumed;
    this.needsReconcile = false;
    this.pendingResumed = false;
    const desktops = [...this.dirtyDesktops];
    this.dirtyDesktops.clear();
    if (reconcile) {
      void this.enqueueRefresh(resumed);
    } else {
      for (const desktopId of desktops) {
        void this.ensureDesktop(desktopId).catch(error => this.host.onError?.(error));
      }
    }
  }

  async start() {
    if (this.host.automaticAllowed?.() === false) return;
    if (this.stops.length) return;
    this.closed = false;
    const queue = (desktopId: string | undefined) => {
      if (!desktopId || this.closed) return;
      if (this.paused) {
        this.dirtyDesktops.add(desktopId);
        return;
      }
      void this.ensureDesktop(desktopId).catch(error => this.host.onError?.(error));
    };
    this.stops.push(this.host.core.subscribe('notes', event => {
      for (const change of event.changes) {
        const note = change.current?.value as NoteRecord | undefined;
        const before = change.previous?.value as NoteRecord | undefined;
        if (note && before && note.desktopId === before.desktopId && note.codeVersion === before.codeVersion
          && note.archived === before.archived && note.followingPaused === before.followingPaused) continue;
        queue(note?.desktopId);
        if (before?.desktopId !== note?.desktopId) queue(before?.desktopId);
      }
    }));
    this.stops.push(this.host.core.subscribe('desktops', event => {
      for (const change of event.changes) {
        const current = change.current?.value as DesktopRecord | undefined;
        const previous = change.previous?.value as DesktopRecord | undefined;
        if (current && (!previous || current.archived !== previous.archived || current.installing !== previous.installing)) queue(change.key);
      }
    }));
    this.stops.push(this.host.core.subscribe('connections', event => {
      for (const change of event.changes) {
        const current = change.current?.value as SkillConnectionRecord | undefined;
        const previous = change.previous?.value as SkillConnectionRecord | undefined;
        if (current?.defaultFollowUp || previous?.defaultFollowUp) continue;
        queue(current?.desktopId);
        if (previous?.desktopId !== current?.desktopId) queue(previous?.desktopId);
      }
    }));
    this.stops.push(this.host.core.subscribe('states', event => {
      const change = event.changes.find(change => change.key === HOME_SETTINGS_KEY);
      if (!change || this.closed) return;
      const resumed = (change.previous?.value as {enabled?:boolean} | undefined)?.enabled === false
        && (change.current?.value as {enabled?:boolean} | undefined)?.enabled !== false;
      if (this.paused) {
        this.needsReconcile = true;
        if (resumed) this.pendingResumed = true;
        return;
      }
      void this.enqueueRefresh(resumed);
    }));
    this.refreshInFlight++;
    this.refresh = this.reconcile().finally(() => { this.refreshInFlight--; });
    await this.refresh;
  }

  async close() {
    this.closed = true;
    this.dirtyDesktops.clear();
    this.needsReconcile = false;
    this.pendingResumed = false;
    for (const stop of this.stops.splice(0)) stop();
    await this.refresh;
    await this.lanes.drain();
  }

  async reconcile() {
    if (this.host.automaticAllowed?.() === false) return;
    for (const row of await this.host.core.listRecords<DesktopRecord>('desktops'))
      await this.ensureDesktop(row.key);
  }

  private explicitRelations(desktopId: string) {
    return this.host.core.listRecords<SkillConnectionRecord>('connections', {
      where: row => row.schemaVersion === 2 && !row.archived && row.desktopId === desktopId && !row.defaultFollowUp,
    });
  }

  async ensureForEvent(event: { noteId: string; name?: string }) {
    if (this.host.automaticAllowed?.() === false) return;
    const note = (await this.host.core.getNote(event.noteId))?.value;
    if (!note?.desktopId || note.archived || note.followingPaused || !note.codeVersion
      || activeExecutableContract(note)?.records?.some(source => source.followUp)) return;
    const current = (await this.host.core.readRecord<SkillConnectionRecord>('connections', defaultFollowUpId(note.desktopId)))?.value;
    if (current && (!current.defaultFollowUp || !current.enabled || current.archived
      || current.nodeIds.includes(note.id) || current.excludedSourceIds?.includes(note.id))) return;
    if (event.name && explicitCovers(await this.explicitRelations(note.desktopId), note.id, event.name)) return;
    await this.ensureDesktop(note.desktopId);
  }

  ensureDesktop(desktopId: string): Promise<void> {
    this.activeLanes++;
    return this.lanes.run(desktopId, () => this.synchronize(desktopId)).finally(() => {
      this.activeLanes--;
    });
  }

  private async synchronize(desktopId: string) {
    if (this.host.automaticAllowed?.() === false) return;
    if (!(await readHomeSettings(this.host.core)).enabled) return;
    const desktop = (await this.host.core.readRecord<DesktopRecord>('desktops', desktopId))?.value;
    if (!desktop || desktop.archived || desktop.installing) return;
    const id = defaultFollowUpId(desktopId);
    const current = await this.host.core.readRecord<SkillConnectionRecord>('connections', id);
    // A user's pause/removal is durable, including across restarts and new sources.
    if (current && (!current.value.defaultFollowUp || !current.value.enabled || current.value.archived)) return;
    const others = await this.explicitRelations(desktopId);
    const excluded = new Set(current?.value.excludedSourceIds ?? []);
    const linked = new Set((current?.value.links ?? []).flatMap(link => [link.source.noteId, link.target.noteId]));
    const selections: SkillConnectionEventSelection[] = [];
    const nodeIds: string[] = [];
    for (const row of await this.host.core.listNotes({desktopId})) {
      const note = row.value;
      const wasMember = Boolean(current?.value.nodeIds.includes(row.key));
      // Keep a paused member's selections intact; the live admission gate blocks
      // it until resume. A new paused source never joins default intake.
      if (note.archived || note.followingPaused && !wasMember || !note.codeVersion || excluded.has(row.key)) continue;
      try {
        const description = await this.host.contracts.describe(row.key);
        if (description.codeVersion !== note.codeVersion) continue;
        const capabilities = description.capabilities;
        if (!capabilities) continue;
        const ownsFollowUp = Boolean(activeExecutableContract(note)?.records?.some(source => source.followUp));
        const uncovered = ownsFollowUp ? [] : capabilities.events
          .filter(cap => cap.visibility !== 'private' && !explicitCovers(others, row.key, cap.name))
          .map(cap => cap.name);
        const previous = current?.value.subscriptions.find(sub => sub.noteId === row.key);
        // Preserve an existing member's selected events and filters while dropping
        // events now owned by an explicit connection; newly eligible sources inherit uncovered events.
        const events = previous ? previous.events.filter(name => uncovered.includes(name)) : uncovered;
        if (!events.length && !(wasMember && linked.has(row.key))) continue;
        nodeIds.push(row.key);
        selections.push({noteId: row.key, events,
          ...(previous?.filters?.length ? {filters: previous.filters.filter(filter => events.includes(filter.event))} : {}),
          ...(previous?.boundEvents?.length ? {boundEvents: previous.boundEvents.filter(name => events.includes(name))} : {})});
      } catch (error) { this.host.onError?.(error); }
    }
    const useful = selections.filter(sub => sub.events.length);
    if (!current) {
      if (!nodeIds.length || !useful.length) return;
      await this.host.lifecycle.create({id, nodeIds, name: '日常跟进', goal: DEFAULT_FOLLOW_UP_GOAL,
        constraints: ['用户关闭、暂停和排除优先。'], subscriptions: useful}, {defaultFollowUp: true});
      return;
    }
    const before = current.value;
    const sameSelection = (left: SkillConnectionEventSelection[], right: SkillConnectionEventSelection[]) =>
      JSON.stringify(left.map(({noteId, events, filters, boundEvents}) => ({noteId, events, filters: filters ?? [], boundEvents: boundEvents ?? []})))
      === JSON.stringify(right.map(({noteId, events, filters, boundEvents}) => ({noteId, events, filters: filters ?? [], boundEvents: boundEvents ?? []})));
    if (JSON.stringify(nodeIds) === JSON.stringify(before.nodeIds) && sameSelection(useful, before.subscriptions)) return;
    await this.host.lifecycle.update(id, current.revision, {
      addNodeIds: nodeIds.filter(noteId => !before.nodeIds.includes(noteId)),
      removeNodeIds: before.nodeIds.filter(noteId => !nodeIds.includes(noteId)),
      subscriptions: selections,
      ...(before.links ? {links: before.links.filter(link => nodeIds.includes(link.source.noteId) && nodeIds.includes(link.target.noteId))} : {}),
    }, {defaultFollowUpSync: true});
  }

  /** Rechecked at routing and native admission, independent of panel visibility. */
  async accepts(event: SkillNodeEvent, connectionId: string): Promise<boolean> {
    const relation = (await this.host.core.readRecord<SkillConnectionRecord>('connections', connectionId))?.value;
    if (!relation?.defaultFollowUp) return true;
    if (event.origin === 'user' && event.connectionId === connectionId && event.name === 'user.message') return true;
    if (this.host.automaticAllowed?.() === false) return false;
    if (!relation.enabled || relation.archived || !(await readHomeSettings(this.host.core)).enabled) return false;
    const desktop = relation.desktopId && (await this.host.core.readRecord<DesktopRecord>('desktops', relation.desktopId))?.value;
    if (!desktop || desktop.archived || desktop.installing) return false;
    if (event.sessionSource?.connectionId === connectionId) return true;
    const note = (await this.host.core.getNote(event.noteId))?.value;
    if (!note || note.desktopId !== relation.desktopId || note.archived || note.followingPaused
      || (event.sourceFollowingRevision ?? 0) !== (note.followingRevision ?? 0)
      || relation.excludedSourceIds?.includes(note.id)) return false;
    const ownedFollowUp = Boolean(activeExecutableContract(note)?.records?.some(source => source.followUp))
      && !!event.objectId && !!event.payload && typeof event.payload === 'object' && !Array.isArray(event.payload)
      && (event.payload as Record<string, unknown>).ownerConnectionId === connectionId;
    return ownedFollowUp || relation.subscriptions.some(sub => sub.noteId === note.id && sub.events.includes(event.name));
  }
}
