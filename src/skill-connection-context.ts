import { agentGrantDescription, connectionAgentGrant } from './agent-grants';
import type { SkillConnectionView } from './skill-connection-model';
import { memberNoteId } from './worka-objects';
import type { SkillConnectionSources } from './skill-connection-source';
import { CONNECTION_COORDINATION_GUIDANCE, connectionEvolutionGuidance } from './skill-connection-guidance';

const MAX_INLINE_GOAL_CHARS = 2_200;
const MAX_INLINE_CAPABILITIES_PER_KIND = 10;
const MAX_CAPABILITY_DESC_CHARS = 50;

function clipText(text: string | undefined, max: number): string | undefined {
  if (!text) return text;
  const clean = text.replace(/\s+/g, ' ').trim();
  const points = [...clean];
  return points.length <= max ? clean : `${points.slice(0, max - 1).join('')}…`;
}

function boundedGoal(goal: string, id: string): string {
  const points = [...goal];
  if (points.length <= MAX_INLINE_GOAL_CHARS) return goal;
  return `${points.slice(0, MAX_INLINE_GOAL_CHARS).join('')}…（完整约定用 connection.get({id:${JSON.stringify(id)}}) 读取）`;
}

/** Current facts, shared by manual conversation and event delivery. No executable method is injected. */
export function skillConnectionContext(relation: SkillConnectionView, sources: SkillConnectionSources) {
  const nodes = relation.nodes.map(node => {
    const truncatedKinds: string[] = [];
    const capabilities = Object.fromEntries((['queries', 'actions', 'events'] as const).map(kind => {
      const all = node.available[kind];
      const publicFirst = all.filter(cap => cap.visibility !== 'private');
      const capLimit = relation.defaultFollowUp ? 6 : MAX_INLINE_CAPABILITIES_PER_KIND;
      const selected = (publicFirst.length ? publicFirst : all).slice(0, capLimit);
      if (selected.length < all.length) truncatedKinds.push(`${kind}:${selected.length}/${all.length}`);
      return [kind, relation.defaultFollowUp
        ? selected.map(({ name }) => name)
        : selected.map(({ name, description }) => ({
            name,
            ...(description?.trim() ? { description: clipText(description, MAX_CAPABILITY_DESC_CHARS) } : {}),
          }))];
    }));
    return {
      noteId: node.noteId,
      name: node.name,
      ...(node.unavailable ? { unavailable: node.unavailable } : {}),
      capabilities,
      ...(truncatedKinds.length ? { moreViaNoteDescribe: truncatedKinds.join(',') } : {}),
    };
  });
  return [
    relation.defaultFollowUp
      ? '你在宿主内置的日常跟进连线中；默认约定仅定义办理范围。'
      : '你在 Worka 连线的原生会话中。',
    agentGrantDescription(connectionAgentGrant(relation.defaultFollowUp)),
    '用 note.find({}) 查找当前桌面便笺；note.describe({noteId}) 查看能力目录，再按目标项 read 调用 note.interface({noteId,kind,name}) 读取精确 schema，包括非成员便笺。调用接口使用 workbench 工具的 method: "call"（input 为 {noteId,kind,name,input}）或 note.query / action.invoke；call 是 workbench 的方法，不是另一个工具。同桌接口均可调用，visibility 用于说明常用接口；写操作回执和业务对象状态可查询；结果不明不代表未执行。',
    `connection.event({eventId,path?}) 读取已投递事件，path 为 JSON Pointer；connection.history 是运行记录；对象引用在成员型便笺 ${memberNoteId(relation.id)} 的 bindings 查询中，用 bindingLink 保存。`,
    CONNECTION_COORDINATION_GUIDANCE,
    connectionEvolutionGuidance(sources.workspaceDirectory(relation.id)),
    `成员与当前接口：${JSON.stringify(nodes)}`,
    `约定：${JSON.stringify({ id: relation.id, name: relation.name, goal: boundedGoal(relation.goal, relation.id), constraints: relation.constraints, automatic: relation.enabled, archived: relation.archived })}`,
  ].join('\n');
}
