import type { NoteRecord } from './core/types';

export function workbenchContext(note: NoteRecord | undefined, workspaceRoot: string, taskContext = false): string {
  const lines = [`工作区：${workspaceRoot}`, '找桌面上还没有的便笺时用 workbench.discover({query})：它同时搜索便笺库模板和市场，结果 library 每项带 add 添加方法。'];
  if (note) lines.push(
    `绑定便笺 ${JSON.stringify(note.name)}（noteId ${JSON.stringify(note.id)}，stateRef ${JSON.stringify(note.stateRef)}）。${taskContext
      ? '这是任务会话：便笺是任务的承载或来源，改什么以任务目标为准。'
      : '这是从便笺打开的对话：你负责这张便笺及其专用 provider 的实现与验证。用户同时提到其他便笺或连线时，自己的部分自己处理，其余部分交给对应会话，不把整个需求转交连线代改。'}`,
    '需要其他便笺时用 note.find({}) 按需查找当前桌面对象；初始上下文只聚焦本便笺和相关业务。',
    '先用 note.describe({noteId}) 查看能力目录，再按目标项 read 调用 note.interface({noteId,kind,name}) 读取精确 schema，不猜能力名或参数；业务数据用 note.query，note.read 对模型便笺返回元信息与查询目录，对无模型便笺返回持久 state。已知对象 ID 可直接读详情，未知时可用列表或搜索查询定位；没有事件或处理记录不代表对象未接入。',
  );
  return lines.join('\n');
}
