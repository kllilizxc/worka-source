import { rpcMethods, type RpcCallerKind, type RpcMethod } from './rpc-methods';
import { describeSchema } from './rpc/schema';
import { agentMethodDenial, type AgentGrant } from './agent-grants';
import { SESSION_SEND_SIGNATURE } from './session-send-guidance';
/** Semantic descriptions only. Parameters are generated from the executable RPC schemas. */
const METHOD_DESCRIPTIONS: Readonly<Record<string, string>> = {
  'navigation.open': '请求当前来源已打开的界面导航到 href；沿用保存保护，未打开界面不会在下次启动自动导航',
  'notification.send': '发送包含 content 和 href 的通知；点击直达页面，已启用系统通道时尝试系统提醒；时机和频率由调用者决定',
  'call': '调用本桌便笺查询或动作；kind=action保留稳定requestId与回执，对外操作按来源或确认执行',
  'updates.get': '当前更新任务：固定目标、各项状态与候选路径',
  'updates.activate': '构建本次合并的候选目录，用当前数据隔离验证后发布；失败返回诊断，旧版保留',
  'updates.validate': '构建本次更新的候选目录并用当前数据副本验证，不切换；返回检查项或诊断',
  'updates.candidate.read': '{itemId, path} → 读取本轮非私密候选文本、三方版本与 SHA-256',
  'updates.candidate.write': '{itemId, path, sha256, content} → 按读取摘要修改本轮非私密候选文本，不切换运行版本',
  'updates.removePlugin': '卸载 Agent 安装的后台插件，之后启动不再恢复',
  'updates.rollbackPlugin': '把独立更新过的后台插件切回上一代',
  'updates.reloadPlugin': '安装或更新已构建的后台插件，保存到用户数据目录并立即加载，失败撤销；无需重启。本地 Git 构建可传 origin:{repository,ref,commit} 记录经批准的固定历史来源，用于后续发现，不代表当前工作树',
  'updates.pause': '暂停更新',
  'code.rollback': '回到 code.get.versions 中保留的版本（代码与作者源码一起恢复）；先用当前数据隔离验证，不兼容时拒绝并保留现版本',

  'mascot.packs.list': '已安装的形象包清单（不含代码）',
  'mascot.packs.install': '{manifest, source} → 校验并安装形象包，同 id 覆盖旧版本。设计身体、眼睛、气泡或发送按钮先打开形象工坊（template:mascot-studio，用 workbench.discover 查找、skill.instantiate 添加）：按它的 SKILL.md 写包、savePack 保存并用 note.preview 预览，满意后再安装。用户在「形象」设置里选择后生效',
  'mascot.packs.fork': '{id, newId?, name?} → 基于已安装形象包衍生独立个人版副本并记录 forkedFrom 来源，与原形象共存',
  'mascot.packs.preview': '{source, path?} → 取回市场里的形象包供详情页预览（不安装），返回 {manifest, hash}',
  'mascot.packs.installFromMarket': '{source, path?} → 从市场安装形象包（同一仓库的当前发布版本），校验后同 id 覆盖旧版本',
  'mascot.packs.remove': '卸载已安装的形象包；正在使用它的人会回到默认形象',
  'workbench.discover': '找便笺、连线和资料；带 query 时首页还返回 library：便笺库模板和市场里还没加到桌面上的便笺，每项 add 是添加方法',
  'note.find': 'Agent 默认返回25项便笺索引；按 nextOffset 续读，note.read 提供元信息和数据读取入口，note.get 提供编辑信息',
  'note.read': '有模型的便笺返回元信息与查询名称、说明，数据用 note.query；无模型时返回状态，path 为 JSON Pointer，字符串按 Unicode 码点用 nextOffset/stateRevision 续读',
  'note.get': '编辑元信息：尺寸、代码目录与文件索引；用 note.read 发现数据读取入口，源码按目录读取',
  'note.preview': '按桌面和手机尺寸渲染 compact 与 expanded，返回问题清单与截图路径（可直接打开）',
  'note.describe': '便笺地址、页面路由源码入口和接口目录；通过每项 read 获取详情',
  'note.interface': '单项接口的精确输入输出 schema',
  'note.runtime': '本便笺运行时；db.read/list/write/delete 管理私有记录，写入和删除带最近 baseRevision，新建为 null',
  'note.contract.read': '便笺的指南或类型文件；nextOffset 非空时用作 offset 续读',
  'note.query': '便笺的只读查询；读取事项或功能进展时按需组合多来源，链接原记录并合并跨来源重复项',
  'note.query.revalidate': '重新读取外部最新结果',
  'note.create': '用户要求留存、定时提醒或接受建议时创建便笺；复用合适的已有便笺。按周期保存时在同一便笺中追加每期记录，计划调用该便笺的 mutation，不要每期新建便笺或重写代码',
  'note.linkPublication': '将已有便笺与仓库的最新稳定版本或指定发行标签 ref 比较，匹配后跟随发行更新，有差异时保留原来源',
  'note.importPreview': '读取 GitHub 便笺链接，返回 previewId（id）、固定提交 origin 和说明；不安装或启动便笺',
  'note.import': '与界面共用发布便笺安装；加载固定预构建，自动运行暂停；重试复用原 ID',
  'note.importStatus': '已受理安装的状态、noteId、缺项和错误；结果不明先查原 requestId，不重复创建',
  'note.update': '改名称、用途、配色或业务目录；模型便笺的数据通过 action.invoke 调用 mutation 更新，无模型便笺的 value/patch 更新须提供 stateRef 和最近读到的 baseRevision',
  'note.updateLayout': '固定尺寸，CSS px',
  'note.extractTemplate': '提取为模板，返回目录与脱敏提醒',
  'code.get': '代码目录与文件索引、源码、候选版本和已发布 activeVersion；指定 path 返回 file.content，按 nextOffset 与 sourceVersion 续读',
  'code.save': '保存源码并构建预览候选，不改变当前激活版本',
  'code.activate': '启用指定候选 version，宿主确认后返回 version；结果不明先用 code.get 核对 activeVersion，不重复切换。随后验证页面或业务查询',
  'code.cancel': '取消进行中的构建',
  'action.invoke': '对外动作被拒时按 proposal 的 label、target、request 创建 Todo unblockAction 并结束；无 Todo 时回传来源或用户。调用便笺动作；重试同一次操作复用 requestId',
  'extension.invoke': '调用已登记插件的方法',
  'schedule.upsert': '创建或更新未来计划。固定文本提醒使用 reminder:{content,href}，宿主到时直接发送，不启动模型；不得与 prompt/action/query/connectionId/input 混用。只有需要届时读取资料或判断的任务才用 prompt；复用便笺动作则用 noteId/action/input。使用用户时区和明确日期，保留原始约束；创建计划不提前执行，不自动修改旧计划类型。只有用户要求立即运行时才调用 schedule.run。',
  'schedule.run': '立即真实执行一次，可能写入数据或发送通知；只在用户明确要求立即运行时使用。验证未来计划请读取 schedule.list 和下次时间，不要擅自试跑',
  'schedule.retry': '用于失败的计划，或核对原执行后仍结果不明的计划',
  'connection.create': '创建连线，自动运行默认关闭；subscriptions 只选择要监听的事件',
  'connection.open': '打开连线持久原生会话',
  'connection.get': '连线约定、成员、当前公开接口与工作环境',
  'connection.sessionReset': '用户显式重建空闲连线的协调会话，保留 TODO、绑定、问题与回执',
  'connection.candidates': '本桌面可加入这条连线的便笺及其公开能力',
  'connection.update': '更新约定与自动运行开关 enabled；subscriptions 只替换所列成员的事件',
  'connection.events': '当前原生状态、近期记录与待投递事件',
  'connection.event': '读取当前连线收到的事件；path 为 JSON Pointer',
  'connection.history': '原生会话、调用及旧历史',
  'connection.archive': '停止连线，保留便笺与数据',
  'connection.restore': '恢复已移除的连线',
  'connection.bindingList': '读取连线中保留的对象关联',
  'connection.bindingLink': '保存跨便笺的对象关联',
  'run.failures': '未处理的失败，同类合并并带次数',
  'run.timeline': '当前运行与事件页；Agent 默认 25 条，hasMore 时用 nextAfterSeq 续读',
  'run.list': '运行列表',
  'run.detail': '运行完整输出的分页；nextOffset 非空时用作 offset 续读',
  'run.retry': '重试可安全重排的计划或动作',
  'run.archiveFailure': '归档这类失败，再次失败前不提示',
  'run.unarchiveFailure': '放回待处理',
  'notification.unarchive': '将归档通知放回待处理',
  'skills.list': '模板、插件和便笺能力；结果过大时用 query 缩小或 offset/limit 分页枚举，连线详情用 connection.get {id}；同时找模板和市场便笺用 workbench.discover({query})',
  'skill.instantiate': '从技能创建并启用便笺；locale 必须为原用户请求所用语言的 BCP 47 标签（用户指定语言优先，语言不明才用界面语言），控制便笺界面语言；initialDocuments 可一次写入初始记录，重试使用原 requestId 与原输入',
  'profile.get': '用户时区与语言',
  'profile.update': '用户说明所在时区时更正',
  'memory.read': '只读查看本地记忆；省略 path 列出 core.md 与 topics/*.md 文件名，指定 path（如 topics/preferences.md 或 topics/<name>.md）读取正文',
  'memory.write': '立即写入本地记忆（传 content 写完整内容、传 edits:[{old,new}] 对已有文件做唯一片段替换，或对已存在的非必需主题设 delete:true）；传 {path,content?,edits?,delete?,sessionId?,messageId?} 或原子批写 {writes:[...]}。修改 topics/preferences.md 必须基于当前回合用户原话或提供有效的用户消息 {sessionId,messageId} 引用',
  'session.list': '列出本桌可访问会话，按最近更新排序；query 不区分大小写匹配标题、便笺名和已保存的最后回复摘要。查旧会话用 session.list({query,includeArchived:true})，再 session.get；不读取全文。references 与 query 择一，按 PR、issue 或其他 URL 查找最多 5 条历史候选；匹配不会接续会话。session.list({record:{noteId,recordId}}) 按当前记录关联查拥有者会话并返回关联路径',
  'session.get': 'view=conversation 读取最近对话（默认且最多20条、完整JSON最多16KiB），只含真人输入、可见答复和已关联工作回信；Home工具入口默认此视图。按 messagePage.nextCursor 续读并保持方向和原消息范围；truncated 标记预览，可用 view=raw 和该消息的 fromMessageId/toMessageId 读取原文。RPC未指定view或view=raw保留完整原生状态及默认正向分页；查已知运行的进度用run.get，回合结束不代表业务完成',
  'session.getBatch': '批量读取会话：items 为 1–10 个 session.get 参数，每项必须给 limit（最多 20）；最多返回 16 KiB 数据，逐项返回结果和分页游标，权限与 session.get 相同',
  'session.prepare': '按 noteId 打开便笺或 connection:<编码ID> 的主会话，或按 sessionId 打开已有会话；新建成员任务会话用 newSession:true 与 creationRequestId',
  'session.send': `${SESSION_SEND_SIGNATURE} 向同桌会话发消息，返回 sessionId。record 沿用原事项地址，接收会话据此读取进展。仅传 noteId 投递到主会话；Agent 同传 newSession:true 和 noteId，为该便笺新建独立任务会话。Home 向既有工作会话发新方向默认 steer（先中断正在运行的轮次并连同待处理输入一起唤醒），不打断当前步的补充与后续工作用 queue（在下一 step 边界一次性聚合处理）；其他消息默认 queue。新建时可用 title 指定简短标题；modelSelection 可在新建会话时指定初始模型，或将已有会话切换到目标模型接续（跨后端默认 contextMode:"direct" 直接接续，不支持图片或超长时可改传 "summary" 或 "empty"），可用模型与思考强度由 schedule.models 提供，省略保留原/默认模型；回信用 replyToRequestId。连线省略 requestId 时，宿主按来源请求和消息固定身份；同一来源请求的相同交办复用回执，其他 Agent 需稳定 requestId。成员便笺自动监听轮次结束；受理、轮次结束和业务完成不同，须核对实际结果。结果未知时保留原身份及模型选择，不以新 ID 重发；无独立工作就结束本轮，不轮询等待`,
  'session.stop': '停止本桌目标会话当前运行与排队输入，返回实际停止的当前 sessionId（已空闲时幂等返回 stopped:false）',
  'session.record': '记录同桌会话上下文，不唤醒模型；指定 sessionId、稳定 requestId 和 content，同 ID 异文拒绝；用于端测结果等资料',
  'session.watch': '显式监听尚未交办的成员会话（如 items.sessionLinked）；session.send 已自动监听成员便笺，原生轮次结束事实不代表业务完成',
  'session.unwatch': '停止当前连线对该会话的监听',
  'run.get': '读取原 requestId 对应的运行回执',
  'run.reconcile': '核对原运行的原生结果，不重新发送',
  'run.stop': '停止原运行',
  'schedule.models': '读取原生可用模型目录、provider/model 标识与支持的思考强度，可用于计划、新建会话或已有会话切换模型',
  'proposal.apply': '合入已验证提案；对外操作按用户来源、自动运行或原生确认执行',
} satisfies Partial<Record<RpcMethod, string>>;

/** The executable RPC catalog owns discoverability; help keeps no second method whitelist. */
export function methodUsageForCaller(caller: RpcCallerKind, grants: readonly AgentGrant[] = [], connectionId?: string): Readonly<Record<string, string>> {
  let noteIds: string[] | undefined;
  for (const grant of grants) {
    if (grant.noteIds === undefined) continue;
    const permitted = new Set(grant.noteIds);
    noteIds = noteIds === undefined ? [...permitted] : noteIds.filter(id => permitted.has(id));
  }
  const admitted = (method: string, noteId = noteIds?.[0]) => grants.every(grant =>
    !agentMethodDenial(grant, method, { noteId }));
  const canCall = () => {
    // `call` delegates to a domain method. An allowed outer adapter is useful
    // only when the same target passes every ancestor's underlying grant.
    const targets = noteIds ?? [undefined];
    return targets.some(noteId => {
      if (noteId?.startsWith('connection:')) {
        if (connectionId && noteId !== `connection:${encodeURIComponent(connectionId)}`) return false;
        return ['connection.get', 'connection.update'].some(method => admitted(method, noteId));
      }
      const methods = ['note.query', 'action.invoke'];
      return methods.some(method => admitted(method, noteId));
    }) || (noteIds === undefined && ['connection.get', 'connection.update'].some(method => admitted(method)));
  };
  return Object.fromEntries(Object.entries(rpcMethods).filter(([name, definition]) =>
    !definition.hidden && !(connectionId && ['note.query', 'action.invoke'].includes(name)) && (definition.callers as readonly string[]).includes(caller)
    && (caller !== 'agent' || (name === 'call' ? canCall() : admitted(name))),
  ).map(([name, definition]) => [
    name, `${describeSchema(definition.input)}${METHOD_DESCRIPTIONS[name] ? ` → ${METHOD_DESCRIPTIONS[name]}` : ''}`,
  ]));
}

export const METHOD_USAGE = methodUsageForCaller('agent');
