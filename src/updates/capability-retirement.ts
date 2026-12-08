/** One activation's explicit removals, bound to the reviewed live publication. */
export interface CapabilityRetirement {
  codeVersion: string;
  actions?: string[];
  queries?: string[];
}

export interface ConnectedRelationRequirement {
  name: string;
  events: string[];
}

export class ConnectionCompatibilityError extends Error {
  readonly connections: string[];
  constructor(message: string, connections: string[]) {
    super(message);
    this.name = 'ConnectionCompatibilityError';
    this.connections = connections;
  }
}

export function validateCapabilityChanges(
  required: { actions: string[]; queries: string[]; events?: string[]; connections?: ConnectedRelationRequirement[] },
  candidate: { actions: string[]; queries: string[]; events?: string[] },
  retire?: CapabilityRetirement,
): void {
  if (retire && !retire.actions?.length && !retire.queries?.length) throw new Error('退役名单不能为空');
  const candidateEvents = new Set(candidate.events ?? []);
  const connections = required.connections ?? [];
  if (required.events?.length) {
    const missingEvents = required.events.filter(name => !candidateEvents.has(name));
    if (missingEvents.length) {
      const affected = connections
        .filter(conn => conn.events.some(event => missingEvents.includes(event)))
        .map(conn => conn.name);
      const connectionList = affected.length ? affected : connections.map(conn => conn.name);
      throw new ConnectionCompatibilityError(
        `候选移除了既有连线订阅的事件（${missingEvents.join(', ')}）${connectionList.length ? `，受影响的连线：${connectionList.join('、')}` : ''}。请保留兼容事件或先处理上述连线。`,
        connectionList,
      );
    }
  }
  const missing: string[] = [];
  for (const kind of ['actions', 'queries'] as const) {
    const retired = new Set(retire?.[kind]);
    for (const name of retired) {
      if (!required[kind].includes(name)) throw new Error(`退役能力不在当前 ${kind} 中：${name}`);
      if (candidate[kind].includes(name)) throw new Error(`退役能力仍由候选导出：${name}`);
    }
    const omitted = required[kind].filter(name => !retired.has(name) && !candidate[kind].includes(name));
    if (omitted.length) missing.push(`${kind}: ${omitted.join(', ')}`);
  }
  if (missing.length) {
    const affectedNames = [...new Set(connections.map(conn => conn.name))];
    if (affectedNames.length) {
      throw new ConnectionCompatibilityError(
        `候选遗漏既有能力（${missing.join('；')}），可能破坏受影响的连线：${affectedNames.join('、')}。已保留当前可用版本，请兼容原有动作/查询或先处理具体连线。`,
        affectedNames,
      );
    }
    throw new Error(`候选遗漏新版或本地能力：${missing.join('；')}。请保留这些接口。如确需退役，核对 code.get 后调用 code.activate，指定 code.save 返回的 candidateVersion 作为 version、sourceVersion 作为源码基线、activeVersion 作为 retire.codeVersion，并在 retire 中列出退役接口。`);
  }
}
