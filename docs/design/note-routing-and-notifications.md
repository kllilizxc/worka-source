# 便笺 Router、通用 Session 子路由与简单通知

状态：框架与官方业务模板已接入；设备投递和具体便笺迁移按各自环境验收。日期：2026-10-25。

实现范围包括成熟 Router 的源码路由、宿主统一 URL/history、保留父页面的通用 Session 子路由，以及便笺 JS 和 Agent 共用的简单通知接口。官方 Todo、执行台、候选预览和 Feature Tracker 提供业务路由示例；既有便笺沿用原数据契约增量迁移。系统通知、跨来源恢复和实际便笺交互需要独立验收，不能由构建或隔离回归代替。

## 已确认的要求

| 要求 | 验收结果应当是什么 |
| --- | --- |
| 通知 SDK 只有一个触发接口 | 便笺 JS 与 Agent 都只提供内容和跳转地址；不要求填写通知分类、优先级或事件生命周期字段 |
| 提醒策略由便笺和 Agent 决定 | 时间、条件、频率、业务去重沿用 JS、现有调度与 Agent 能力；本次不扩展提醒规则系统 |
| Agent 指南只解释能力与用户所得 | 说明通知如何显示、点击去哪，可以给参考；不规定必须或只能何时通知 |
| 每张便笺有稳定地址，子页面可定位 | 列表、详情、业务标签、具体消息可直接打开、复制地址、刷新恢复 |
| 使用成熟 Router 的源码路由 | 嵌套路由、布局、动态参数、相对链接和导航沿用库本身，作者定义页面时同步定义路由 |
| 任意页面可附加 Session 子路由 | 一个 URL 同时表达父页面和会话；关闭会话回到父页面，复制或刷新后也能恢复二者 |
| 引导作者优先使用路由 | 导航状态用 URL 表达；不要求把输入草稿、菜单和所有临时 UI 状态都放入 URL |
| 弹窗、搜索与筛选默认可寻址 | Todo 的详情/编辑弹窗由路由决定，搜索、分类和归档由 query 决定；直接打开、通知点击和 Agent 导航得到同一界面 |
| 沿用已有能力 | 保留对象 ID、跨便笺记录关联、分页详情读取、保存保护、compact/expanded 生命周期及桌面切换 |

## 当前实现与剩余验收

原有记录定位入口继续保留，新页面地址已接入同一宿主导航流程。代码交付不代表已经通过所有来源和设备的真实验收。

| 位置 | 本次代码交付 | 验证边界 |
| --- | --- | --- |
| [SDK 导航契约](../../sdk/runtime/src/note-links.ts)、[纯地址函数](../../sdk/runtime/src/note-routing.ts) | `navigation.open({href})`、`noteHref`、`withSession`、统一解析与显式 ID 映射函数；保留原 record 目标 | 纯函数回归覆盖地址、保留后缀及未映射 Session 的拒绝；桌面导出不包含通知、会话或框架 href 字段 |
| [React Router bridge](../../sdk/react/src/note-router.tsx) | `RuntimeProvider` 提供受控 Router 与 `/notes/:noteId/*` 挂载；标准 Router API 从 `react-router` 导入 | 隔离回归覆盖嵌套、相对导航、查询与稳定父布局；上游原文 `%2F` 参数问题见文末 |
| [宿主导航](../../src/web/use-workbench-routing.ts)、[页面存储](../../src/web/note-route-store.ts)、[历史所有者](../../src/web/workbench-history.ts) | 统一解析、准入、桌面定位、页面/会话展示与 hash history；会话后缀不交给业务路由 | history、保存保护、快速导航与组合地址有相关回归；实际编辑器的草稿、保存和滚动保持仍需界面验收 |
| [通知导航](../../src/web/notification-navigation.ts)、[通知服务](../../src/author-notifications.ts) | `ctx.notify` 与 `notification.send` 共用服务、保存 href；点击优先走同一页面导航 | 宿主服务、隔离 worker 与点击分发有最小回归；系统实际送达单独验收 |
| [便笺视图](../../sdk/react/src/note-view.tsx) | 原 compact/expanded 加载与生命周期保持；页面由源码路由树匹配 | Router 接入不另建 iframe 或独立页面历史 |
| [Todo 路由](../../templates/todo-note/routes.tsx)、[预览路由](../../templates/candidate-preview/routes.tsx)、[功能进展路由](../../templates/feature-progress/routes.tsx) | 详情、编辑、历史和业务标签按各自契约接入；已有便笺迁移保留数据接口与定制代码 | 官方模板提供隔离 DOM 回归；具体便笺仍须核对源码、启用版本、数据与操作 |
| [返回处理](../../src/web/escape-navigation.ts)、[路由对话框](../../sdk/react/src/note-surface.tsx) | 旧临时层保护项交统一 history 协调；`NoteDialog routeOwned` 区分业务页面与临时层 | 浏览器历史和临时层有回归；手机系统返回与触控需在设备上验收 |
| [链接处理](../../src/runtime-layout.ts)、[来源恢复](../../src/web/ConnectedWorka.tsx)、[Electron 主人目录](../../apps/desktop/src/owner-directory.ts) | 内部正式地址接统一导航；来源、登录恢复及系统通知点击携带原页面地址 | 正式链接与来源隔离有回归；跨来源、Electron 系统点击和 WebView 需端到端验收 |

静态资源、iframe bundle 和预览服务的 URL 是加载地址，不作为便笺业务页面的地址。记录关联中的 `noteId/recordId` 仍用于对象身份与接口绑定，不能用 URL 字符串替换这些业务关系。

现有 [App 会话入口](../../src/web/App.tsx) 已支持在页面上打开原生会话；`openExistingSession` 读取真实 session 以及原生 parent/child 身份。[SurfaceNavigationCoordinator](../../src/web/surface-navigation.ts) 已区分页面离开和不卸载业务编辑器的会话打开。新的地址复用这些能力。

## Router 选择

已采用 **React Router 7.18.4 的 Declarative 模式**，使用标准 `RouteObject`/`useRoutes`、`Outlet`、`Link`、`useNavigate`、`useParams`、`useSearchParams` 和 `useLocation`。路径匹配、嵌套、index、通配页面及相对路径由成熟库处理，Worka 提供隔离 iframe 与宿主 URL/history 的连接，以及统一的 Session 展示层。

这是针对现有 React 视图及 query/mutation/action 数据层的工程选择：页面使用标准 Router，业务数据继续使用已有 SDK。首版不需要同时迁移到另一套数据 loader/action 框架。仓库与 SDK 已固定 `react-router@7.18.4`，统一模块实例，并接入便笺构建和发布依赖元数据。

2026-10-25 核对的官方参考：

- [React Router 路由](https://reactrouter.com/start/declarative/routing)：嵌套、布局、index 和动态路径，子页面通过父组件的 Outlet 渲染；index 路由本身不能拥有 children。
- [useRoutes](https://reactrouter.com/api/hooks/useRoutes)：使用源码中的标准路由对象树。
- [Router](https://reactrouter.com/api/declarative-routers/Router)：受控 location 和自定义 navigator，适合 Worka 接入宿主导航。
- [URL Values](https://reactrouter.com/start/declarative/url-values)、[Navigating](https://reactrouter.com/start/declarative/navigating)：标准参数、查询参数、链接和编程导航。
- [TanStack Route Masking](https://tanstack.com/router/latest/docs/guide/route-masking)：masking 信息可保存在 history state，复制 URL 到别处会失去该信息。因此本设计把父页面与 session 身份明确编码进 URL，让冷启动恢复不依赖原窗口历史。

## 地址设计

首版保持宿主入口 `/workbench/`，用 hash 承载页面路由：

```text
<宿主入口>/workbench/?desktop=<desktopId>#/notes/<noteId>/
<宿主入口>/workbench/?desktop=<desktopId>#/notes/<noteId>/tasks/<taskId>
<宿主入口>/workbench/?desktop=<desktopId>#/notes/<noteId>/tasks/<taskId>/history
```

这保留了 Electron preload、原生 WebView 和远程入口目前依赖的 `/workbench/` 路径；刷新子页面仍请求同一个宿主入口，不需要新增服务端页面重写规则。

应用级路由是 `/notes/<noteId>/tasks/<taskId>/history`；浏览器用上述 hash 形式承载。便笺路由树挂载在 `/notes/<noteId>/*` 下，作者使用标准相对路径。需要定位消息时使用路径参数或查询参数。

- `noteId` 使用现有稳定 ID，不使用可改名的标题。业务参数使用真实记录 ID；按单个路径段编码一次，解析时解码一次。
- `desktop` 是宿主入口提示；便笺 ID 是定位依据。便笺移动桌面后，核对所属桌面并更新入口提示，旧链接仍能定位同一对象。
- 普通宿主背景区域沿用 `?desktop=...`；执行详情、连线等使用 `/executions/<id>`、`/connections/<id>`。Session 使用下文的通用子路由，通知 SDK 统一使用 href。
- 同一宿主内部保存 `/notes/...` 这样的应用级地址，通知记录所属来源提供解析上下文。地址不得被拿到另一个实例后按相同 noteId 猜测解析。
- “复制链接”由宿主用当前可访问的正式入口补成完整 http(s) URL，不带 bridge token、静态资源票据或临时构建路径。localhost 地址只承诺当前电脑可用；远程可访问地址沿用已配置的来源与连接。
- 新标签、登录恢复和来源切换需要保留路由片段。只有已配置来源才能恢复；URL 本身不创建配对、不增加访问权限。首版不引入自定义操作系统协议。

便笺内路径约定与迁移目标如下；是否已在某张实际便笺启用，以其源码和激活核验为准。消息、日历等业务页面沿用各自真实数据契约，不因宿主支持地址而自动获得业务能力。

| 便笺内容 | 路径示例 |
| --- | --- |
| 便笺首页 | `/` |
| Todo 详情 / 历史 | `/tasks/:taskId`、`/tasks/:taskId/history` |
| Todo 搜索 / 筛选 | `/?q=报告&category=工作&archived=1` |
| 执行台某项委托 | `/tasks/:delegationId` |
| 预览的某个候选 / 日志 | `/candidates/:candidateId`、`/candidates/:candidateId?tab=logs` |
| Feature Tracker 某项功能 | `/features/:featureId` |
| Slack 讨论串 / 某条消息 | `/threads/:threadId`、`/threads/:threadId?message=:messageId` |
| 微信会话 / 某条消息 | `/chats/:chatId`、`/chats/:chatId?message=:messageId` |
| 日历某个事件 | `/events/:eventId` |

## 源码中的正式路由树

以下为已接入 SDK 的标准路由接口；官方 Todo 的实际源码见 [routes.tsx](../../templates/todo-note/routes.tsx)。

便笺 Agent 创建页面时，维护普通的 `routes.tsx`。以下省略页面组件的 import：

```tsx
import type { RouteObject } from 'react-router';

export const routes = [{
  element: <TodoLayout />,
  children: [
    { index: true, element: null }, // 首页只显示父布局中的列表。
    {
      path: 'tasks/:taskId',
      element: <TaskLayout />,
      children: [
        { index: true, element: <TaskDetails /> },
        { path: 'edit', element: <TaskEditor /> },
        { path: 'history', element: <TaskHistory /> },
      ],
    },
    { path: '*', element: <NotFound /> },
  ],
}] satisfies RouteObject[];
```

`TodoLayout` 渲染列表和 `<Outlet />`，根地址只显示列表；`TaskLayout` 在 `NoteDialog routeOwned` 中渲染 `<Outlet />`，承载详情、编辑和历史。列表属于稳定父布局，打开详情时不卸载。`expanded.tsx` 使用标准 `useRoutes(routes)`；现有 `defineNoteView({compact, expanded})` 继续负责视图加载和模式生命周期，不新增另一种简化路由表。

SDK 在便笺外层提供与宿主相连的 Router，并在 `/notes/<noteId>/*` 挂载便笺子树。作者直接使用成熟 Router 的 API：

```tsx
import { Link, useLocation, useNavigate, useParams } from 'react-router';

// 位于 tasks/:taskId 对应的 TaskLayout。
const { taskId } = useParams();
const { search } = useLocation();
const navigate = useNavigate();

<Link to={{ pathname: 'history', search }}>查看历史</Link>
// navigate({ pathname: 'history', search }) 使用同样的相对路径语义。
```

相对路径以当前匹配路由为基准；绝对路径是 Worka 应用级路径，例如 `/notes/n2/features/f8`。`useLocation`、`useParams`、`useSearchParams` 均从 `react-router` 导入并保留原有语义，不把 `/` 偷换成本便笺根路径。旧 SDK 的 recordId `useLocation` 留在兼容入口，不作为新页面范例。

`Link`/`NavLink`/`useNavigate` 使用同一宿主 navigator；`createHref` 生成正式宿主完整地址，支持复制、修饰键、中键和新标签。普通导航经认证 bridge 交给宿主，不导航 iframe 静态资源。完整 http(s) 内部链接也要接入同一识别流程，外链沿用宿主现有入口。

`note.describe` 提供根 href 和路由源码位置。Agent 可读源码中的路由树并查询真实记录 ID；常用业务查询可以直接返回详情 href。不另建强制静态 AST 提取规则或重复维护的 JSON 页面目录。

前后台共用纯地址函数 `noteHref(noteId, path)`，例如 `noteHref('n1', '/tasks/t42/history')` 返回 `/notes/n1/tasks/t42/history`。函数不启动视图、网络或模型；动态 ID 进行逐段编码。

## Todo：弹窗和搜索也由地址表达

官方 [Todo expanded](../../templates/todo-note/expanded.tsx) 已通过 `useRoutes(routes)` 渲染路由；[稳定列表布局](../../templates/todo-note/todo-layout.tsx) 从 URL 读取搜索、分类与归档，[任务布局](../../templates/todo-note/task-dialog.tsx) 按真实 ID 查询详情、编辑与历史。旧 record 定位转为同一正式页面，不再清空筛选或把分页外对象塞入列表。真实便笺按其已有能力迁移，不直接覆盖为模板或补造不存在的历史数据。

| 用户可访问的状态 | 便笺内地址 | 状态来源 |
| --- | --- | --- |
| 看板列表 | `/` | 默认 query 值 |
| 搜索、分类、归档范围 | `/?q=报告&category=工作&archived=1` | 查询参数 |
| 搜索结果上的详情弹窗 | `/tasks/t42?q=报告&category=工作` | taskId + 原列表查询参数 |
| 同一任务的编辑界面 | `/tasks/t42/edit?q=报告&category=工作` | taskId + 子路由；正文草稿仍由 SDK 保存 |
| 任务历史 | `/tasks/t42/history?q=报告&category=工作` | taskId + 子路由 |
| 详情上打开会话 | `/tasks/t42/~/session/s9?q=报告&category=工作` | 父页面地址 + 通用 session 后缀 |

表内中文 query 便于阅读，实际地址由 `URLSearchParams` 编码。详情页与弹窗使用同一对象地址；桌面可以显示为弹窗，窄屏可以显示为全屏详情，URL 含义不随布局改变。

- **路由是访问状态的来源。** 选中任务从 `useParams` 读取，弹窗是否打开由路由匹配决定；搜索框、分类、归档开关和数据查询读取同一组 `useSearchParams`。不再用另一个 `selectedItem/isOpen/search` 状态与 URL 双向同步。`TaskLayout` 按真实 taskId 查询详情，不能依赖先点列表才有的行对象。
- **列表条件随详情保留。** 从列表打开详情时保留 search；关闭详情回到相同 query 的列表，沿用已挂载列表的滚动和加载状态。目标不在当前页或不符合过滤条件，也独立读取并显示详情，不清空搜索、不把额外对象塞进过滤结果。无历史的直达链接也能由 URL 重建背景列表；关闭时显式到父列表，不盲目 back。
- **搜索使用正常导航语义。** 实时输入默认 replace，避免每个字符产生一条历史；需要可返回的已提交搜索可以 push。中文输入法和防抖可保留短暂输入缓冲，实际生效的搜索以 URL 为准；复制链接或离开搜索进入详情前提交缓冲，前进/后退或外部导航时取消旧的延迟提交，避免覆盖新地址。更新 q 保留其他有效参数，清空搜索删除 q，关联分页参数按业务规则重置。
- **数据查询复用现有契约。** 将 q 映射到 `itemPage`/`summary` 的 search，将 category、archived 映射到现有参数；支持的筛选值、默认值和解析逻辑在便笺源码中集中维护。地址中有 q 不代表增加了全文搜索能力，结果范围仍以真实 query 为准；不能改成只过滤当前页并声称搜索全部。
- **沿用编辑与对话框保护。** `NoteDialog routeOwned` 继续处理焦点、键盘、关闭和 SDK 草稿协议，页面返回交宿主协调，普通临时对话框保持原行为；路由负责打开哪个对象与视图。打开 `/edit` 只进入编辑状态，不执行保存；关闭或切换对象沿用现有 dirty/saving 准入。会话后缀仍可附在编辑路由后，保持父编辑器。

分类下拉中的临时搜索 `categorySearch`、菜单展开、拖拽位置、上传进度和未提交正文不需要进入 URL。区分依据是它是否值得用户直接打开、分享或恢复，而不是它是否恰好使用了 `useState`。

### 通知和 Agent 共用目标地址

Agent 直接导航使用 `navigation.open({href})` 工具入口，宿主与通知点击、界面 `Link/useNavigate` 共用同一解析和导航准入。沿用既有 record 目标的兼容入口；新接口也只描述去哪里，不扩展成操作序列。

例如 Agent 读取待办后，可以打开 `/notes/n1/?q=报告&archived=1` 展示搜索结果，也可以打开 `/notes/n1/tasks/t42?q=报告&archived=1` 展示同一背景上的详情。若通过通知交付，直接把同一个 href 传给通知接口。不需要另写“先展开便笺、输入搜索、再点任务”的 UI 操作脚本。

便笺可在公开列表/搜索/详情结果中附带 `href`，方便 Agent 直接使用。地址构造复用源码中的纯链接函数与查询参数解析，不为 Agent 再维护一份页面注册表，也不要求所有 query 都增加 href 字段。路由只能恢复访问状态，不能替代业务 query 或把页面打开当成业务操作成功。

## 任意页面的 Session 子路由

规定一个宿主保留后缀：`<父页面 pathname>/~/session/<sessionId><父页面 search>`。它是 Worka 的展示约定，不是 React Router 自带的特殊功能。

| 应用级 URL | 显示结果 |
| --- | --- |
| `/notes/n1/tasks/t42` | 任务详情 |
| `/notes/n1/tasks/t42/~/session/s9` | 保留任务详情，在宿主会话区域打开 s9 |
| `/notes/n1/tasks/t42/history/~/session/s9` | 保留任务历史页并打开 s9 |
| `/notes/n1/~/session/s9?q=报告` | 保留待办列表及搜索条件并打开 s9 |
| `/connections/c1/~/session/s9` | 保留连线页面并打开 s9 |
| `/~/session/s9` | 有所属便笺时在该便笺内打开 s9；独立会话仍在工作台根页面打开 |

后缀插入 pathname，查询串仍放在最后。宿主将完整地址拆成 `pageLocation + sessionId`，便笺 Router 只接收去掉后缀但保留查询串的父页面位置；原生会话由 Worka 的统一区域显示。

没有显式父页面的 Session 链接（包括 `/sessions/:id` 等历史写法）先读取真实会话归属，再复用该便笺当前保留的页面与筛选；未打开过的便笺进入首页。只切换到链接指定的 Session，不替换为便笺主对话，不按标签名称或连线端点猜测归属。已有的便笺、任务、执行记录或连线父路径保持原样。解析归属与页面切换共用导航序列和保存保护，过期查询不能覆盖后来的操作；冷启动和浏览器历史恢复在原历史位置规范化地址，关闭 Session 回到实际父页。

这样任意已匹配页面都支持会话，包括 index、嵌套详情、通配页和宿主页面。作者无需逐页声明 session children，也无需为宿主会话在每页放 Outlet。不能机械地给 index route 加 children，或让业务 `*` 吃掉 session 后缀；框架先解析保留后缀，业务路径匹配仍全部由 React Router 处理。业务静态路由不使用保留段，参数编码与后缀解析覆盖歧义回归。

页面与会话的组合遵循以下语义：

1. **同页打开只改变会话层。** 父页面组件、iframe、滚动、筛选、草稿与在途保存保持。父页面 location key 和定位请求身份也保持，避免因后缀变化重新执行初始化和聚焦。
2. **刷新和复制可以恢复二者。** 仅凭 URL 就能重建父页面和 session，不依赖 `backgroundLocation`、原窗口 history state 或先前打开顺序。父页和会话可分别加载，不必等父页所有数据返回。
3. **URL 父路由不是原生父会话。** `parentSessionId/childId`、会话 owner、工作目录和权限从真实 session 读取，不从页面前缀推断。同一 session 可以挂在不同父页面上，不因此改变归属或自动把页面正文发送给 Agent。
4. **未知会话不替换。** session 不存在或不可访问时，保留父页面并显示错误/重试，不新建空会话、不换最近会话。父路由本身无效也要明确显示，不能用打开会话掩盖。
5. **一次组合一个 session。** 切换会话替换后缀 ID，不递归叠加 session 后缀。跳转其他页面默认到链接指定的状态，要同时带会话就显式组合地址。
6. **关闭回准确父页。** 保留父查询串；上一条受管历史确实是父页时 back，否则 replace 到父页，不盲目返回其他站点。浏览器前进后退按真实历史恢复；外部直达没有父历史时，关闭控件和手机会话层返回仍能回父页。
7. **保存保护区分展示与离开。** 同父页开关 session 沿用 `admitConversation`，不要求先丢弃父页面草稿；真正切换父页才走完整离开保护。Esc 先关闭更上层临时交互，再关闭会话，下一次才处理父页面返回。
8. **仅改变展示。** 关闭会话不停止后台任务、不删除会话。新建继续走显式创建操作，取得真实 ID 后生成地址，不让刷新 `/new` 链接反复创建会话。

## 通知仍是一个简单接口

```ts
const href = noteHref(taskNoteId, '/tasks/task-42/history');
await ctx.notify({
  content: '任务已完成，可以查看结果并继续讨论',
  href: withSession(href, sessionId),
});
```

`withSession(href, sessionId)` 是纯地址组合函数，在 pathname 后添加保留后缀，保留 query；已有后缀则替换 ID。不需要会话时直接用原 href。它不读取 DOM，不创建会话，也不新增业务目标参数。

Agent 的 `notification.send({content, href})` 与后台 `ctx.notify` 调用同一个宿主服务。后台使用应用级地址或完整 http(s) 地址，不接受无法定位到便笺的局部页面路径。

宿主自动记录真实来源，并沿用通知保存、已读、展示和已启用系统通道的投递。每次显式调用都是作者要求提醒用户的意图；不按跳转目标自动改成静默。业务去重由调用者决定；同一受管调用的传输重试沿用已有请求身份，不成为另一次业务发送。

新入口不要求 `kind`、`attention`、`key`、`occurrenceId`，不增加提醒调度或强制通知策略。已有内部通知生产方和历史记录继续使用现有存储；旧目标结构在统一导航入口适配，不批量重写历史。

通知保存成功不等于系统通道已送达。声明可点击通知 IPC 能力的 Electron App 已接入原生通知与点击回到主人窗口的地址传递；普通 Web 与未声明该能力的旧 App 保留 macOS AppleScript 显示兜底，不承诺精确点击定位。Electron 系统实际送达、点击后恢复正确来源和页面仍待真实验收，不能由应用内通知或适配器回归代替。

## 宿主行为

### 一个导航状态所有者

扩展既有记录导航和 `SurfaceNavigationCoordinator`，将解析、准入、桌面定位、展开、路由交付和 history 提交放在同一流程。iframe 内的成熟 Router 经受控 location 和自定义 navigator 连接宿主，不另启 BrowserRouter，也不维护独立增长的 MemoryRouter 历史。成功提交后才向 iframe 发布新位置。

1. 解析目标并核对来源，先检查当前未保存内容和顶层交互。
2. 查找真实便笺并定位所属桌面；不按标题寻找替代对象。
3. 在既有稳定 iframe 内交付父页面路由，初次初始化与后续 bridge 更新使用同一位置契约。compact 点击内部路径时展开便笺，不新开 iframe。Session 后缀由宿主的会话层消费。
4. 路由匹配与页面加载状态随目标显示；刷新直接恢复该地址。目标记录不在列表当前页时按 ID 查询，不能先把列表全部加载出来寻找。
5. 提交地址和可见目标时重新核对导航序号及保存保护。晚到的旧请求不得覆盖用户后来选择的页面。

路由状态保留在宿主，以 `(sourceId, noteId)` 区分；它属于界面导航，不写进便笺业务集合。收起保留已访问页面的当前位置；iframe 重建从宿主当前地址恢复。页面切换不另建无限页面缓存；未保存草稿和在途保存沿用现有所有者，在卸载页面前走同样的离开保护。

会话入口需明确拆开展示父页面和真实会话身份。当前页面的 desktopId/noteId 不得覆盖 session 的真实归属、原生 parent/child 或上下文；复用既有读取与会话组件，不另外创建一套聊天实现。

从当前会话的回复点击指回自身的无父页会话链接时，如果解析结果与当前地址相同且会话归属便笺，则收起会话，显示原便笺页面并保留页面查询参数。

### 历史、返回和临时层

- 进入一个业务页面用 push；筛选输入、排序等高频修改默认 replace。业务标签可以是嵌套路由或 search，沿用 Router 的导航选项。父页打开 session 用 push，同一会话槽切换 session 默认 replace。
- 浏览器前进后退恢复真实访问过的目标；首次通过外部深链进入时，不伪造已经访问过的列表历史。
- 便笺返回控件沿已访问的页面和来源逐层返回。Esc 先关闭当前顶层临时交互；没有临时层时直接退出 expanded 并回到桌面，不调用浏览器后退离开 Worka。
- 手机系统返回和浏览器后退由同一个 history 所有者协调。临时层最多使用原有受控保护项，页面地址是实际历史项；移除旧 `LayerBackGuard` 强制恢复过时 URL 的独立逻辑。浮层打开时，触屏或窄屏条件变化会同步保护项。恢复宽屏鼠标模式后，浏览器后退继续遍历页面历史。
- 通过地址栏、popstate 或通知发生的导航同样受未保存保护。被拒绝时恢复已提交 URL 和历史位置，保留当前页面，不延迟自动重放该跳转；再次点击是新的用户意图。
- 未知页面、删除记录、归档对象、缺权限与离线分别显示可理解的状态。错误页保留原地址，并提供返回/重试；不默默显示首页并宣称跳转成功。
- 业务详情可以显示成弹层，但若需要链接则由路由决定其打开对象；关闭同步恢复父页面地址。草稿正文、菜单显隐、鼠标悬停、画布拖拽等继续使用临时状态。

具体 history 协调修改时同步更新设计规范的返回章节；不能让旧移动端返回规则与新路由规则同时生效。

## 作者和 Agent 指南

引导采用“短约定 + 可运行默认示例 + 结果验收”，将可寻址页面作为自然起手式。下列作者入口已随 Router 实现更新；真实便笺的构建、激活与交互验收继续单独记录。

| 现有入口 | 已加入的内容 |
| --- | --- |
| [AUTHORING.md](../../AUTHORING.md) 的最小可运行路径 | 增加最小的列表、带 query 的搜索、详情子路由示例；单页便笺保持简短，复杂例子链接到同一份 Todo 源码 |
| [便笺界面](../../skills/workbench/references/note-ui.md) | 在开始设计处给出下面的短约定；说明弹窗只是展示方式，同样可以有地址 |
| [Worka skill](../../skills/workbench/SKILL.md) 的“写代码便笺”入口 | 用一句话引导阅读作者指南中的页面路由示例，不复制一套 API 文档 |
| [Todo 模板](../../templates/todo-note/expanded.tsx) 与待迁移的实际便笺 | 使用上述稳定父布局、路由弹窗和 URL 搜索；让 Agent 复制到的示例本身就具备这些能力 |
| [作者验收建议](../playbooks/authoring.md) | 抽查一个详情和一个搜索结果的链接：直接打开、刷新、返回是否重建正确状态 |

[系统引导](../../src/agent-policy.ts) 已指向作者契约和 UI 指南；优先改善这些现有入口，不另加长系统提示、强制路由注册流程或禁止局部状态的静态检查。

作者引导保持简短，正文为：

> 设计便笺时，优先让用户可能直接打开、分享、恢复，或由通知和 Agent 定位的状态拥有 URL。详情、编辑入口和业务弹窗使用页面路由，搜索、筛选与排序使用查询参数；界面从地址读取这些状态，并通过标准 Router 导航更新。输入草稿、菜单和悬停继续使用局部状态。这样用户、通知和 Agent 都能直达同一个界面。

API 参考另用一句话说明标准 React Router 的路由树、Outlet、Link/useNavigate 与 useSearchParams；Session 后缀的组合说明复用本文，不要求每张便笺重复声明。

Agent 能力说明保持简短：

> 可以发送包含内容和链接的通知，也可以通过导航入口直接打开目标地址。用户能直达对应的搜索结果、详情或编辑界面；通知由用户点击后打开，地址带 session 子路由时同时打开指定会话。启用系统通知时也会尝试通过系统通道提醒。便笺源码中的路由、查询返回的 href 或真实对象 ID 可用于生成地址。结果交付、事项提醒和重要变化是参考用途，由你根据用户需求决定是否使用。

指南不规定通知时机，不要求先注册规则、填写分类或描述生命周期。页面导航只表达访问位置，不把 URL 参数自动解释成批准、发送或其他业务写操作。

## 迁移与实施顺序

按以下阶段分别记录代码交付和验收，不把构建成功等同于真实用户流程通过。

| 阶段 | 实现内容 | 验证范围 |
| --- | --- | --- |
| **R1：成熟 Router 接入** | 固定依赖、构建/发布元数据、宿主 URL/history、受控 Router bridge、相对挂载、正式链接与离开保护；旧单页便笺保留根 URL | 纯地址、Router bridge 与 history 回归覆盖基本契约；跨桌面与移动端返回需实测；原文 `%2F` 参数保留上游已知 todo |
| **R2：Todo 路由与 Session 组合** | 列表、详情/edit/history 路由，query 搜索/分类/归档，稳定父布局，路由对话框与 Session 组合；附件、关联、委派、分页和草稿契约沿用；作者指南和示例同步 | Todo 隔离 DOM 回归覆盖分页/筛选外详情、查询保留、返回、编辑不写入、缺失目标及委派等待状态；实际编辑器与原生会话的滚动、dirty 草稿及在途保存组合需实测 |
| **R3：接入简单通知** | `ctx.notify` 与 Agent 工具共用服务、持久 href，活动/通知卡/会话内部链接接统一导航；不扩展定时 API | 宿主服务、Node 隔离 worker、旧目标适配与系统适配器有回归；实际界面重复点击、故障重试及系统送达/点击需单独验收 |
| **R4：迁移跨便笺入口** | 官方执行台、预览、Feature Tracker 使用源码路由及跨便笺入口；其他便笺按原业务契约和定制源码增量迁移 | 模板回归不能替代实际便笺的构建、激活和业务验收；消息会话、消息与日历定位按各自真实查询接入 |
| **R5：多来源与设备投递** | 来源/登录恢复保留页面地址，Electron 原生通知点击回主人窗口并传递目标；保留当前来源与访问边界 | 来源与系统适配器回归不等于真实系统投递；Electron、手机 WebView、已连接远程与云端分别进行端到端验收 |

实际便笺必须通过正常构建/激活流程核对启用版本，并保留用户定制源码；只更新官方模板或构建副本不算完成实际迁移。

原 `host.openNote(noteId,itemId)`、`navigation.open({noteId,recordId})` 和历史 note target 保留薄适配，交给当前记录定位流程。已有对象 ID 与权限关系不改变，也不从任意 recordId 猜测子路由。迁移后的业务入口用真实页面地址；旧 focus 入口继续到达原来的记录，不吞掉现有功能。

当前桌面导出格式包含便笺源码、配置、初始数据及框架记录关联，不包含通知、原生会话或独立的框架 href 字段；既有便笺 ID 映射不等于已实现跨实例通知或会话地址的自动迁移。

纯函数 `remapWorkbenchHref(href, { noteIds, sessionIds })` 供明确拥有地址字段的迁移流程调用：应用级地址按显式映射重写 noteId，完整 http(s) URL 保持不变，任意业务文本不做全局替换。业务集合如果保存地址，应在自身已有迁移入口按真实目标身份调用它，不能承诺框架自动修复任意字符串。旧地址兼容删除按仓库现有退役标准处理。

应用级 Session 地址只有在会话确实被迁移且存在 `sessionIds` 映射时才重写；缺少映射时 `remapWorkbenchHref` 抛出 `RangeError`。调用者应明确显示该会话不可用，不能保留旧 ID 后在目标实例猜测同名会话，也不能伪造替代会话。

## 验证清单

按改动运行受影响的最小测试集合。下列是完整验收要求；隔离回归入口见文末，真实流程不因单元回归或构建成功而自动通过。

- [ ] 地址格式化/解析往返一致；中文、空格、斜杠编码、query 与无效地址覆盖；不把 iframe 文件路径当页面地址。
- [ ] 根地址和详情地址都能冷启动、刷新、复制、新标签打开；便笺移到另一桌面后旧链接仍定位同一对象。
- [ ] 嵌套布局、index、动态参数、search、通配页和相对导航遵循所选 Router 的语义；源码路由可读，旧便笺根地址正常。
- [ ] Todo 的搜索、分类、归档、详情弹窗与编辑路由能从 URL 恢复；手动操作更新 URL，前进/后退同步输入与结果，延迟搜索不覆盖外部导航。
- [ ] 从搜索结果打开详情后关闭，列表条件、滚动和加载状态保持；直达筛选外或分页外记录独立读取详情，不清空筛选或伪造列表结果。
- [ ] 同一搜索/详情 href 经链接、通知和 Agent 导航得到相同可见目标；路由打开本身不触发保存、创建或其他业务写操作。
- [ ] 任意父页面（含 index、通配页与宿主页）可组合 session；query 不被污染，已带后缀的地址不递归叠加。
- [ ] 同页开关/切换 session 不重挂父页面，不丢草稿或滚动；复制、刷新与冷启动仅凭 URL 恢复父页和会话。
- [ ] 同一 session 可在不同父页面展示；展示前缀不改变会话 owner/上下文，不混淆原生 parentSessionId；会话缺失不新建替代。
- [ ] 分页外、筛选外、已归档记录可以按既有权限定位；不存在或不可读的记录明确显示状态，不显示另一条记录。
- [ ] 快速连续跳转、重复打开同一地址、返回/前进与晚到响应不串目标；地址和可见页面保持一致。
- [ ] dirty/saving、内部对话框、页面加载失败、断线和 iframe 恢复仍使用既有生命周期；导航不会发起额外业务写操作或丢弃草稿。
- [ ] 便笺 JS 与 Agent 通知显示同样的内容和 href；各入口点开同一页面；导航失败保持可重试，技术重试不重复发送。
- [ ] 跨便笺关联、Todo 委派、预览和功能进展跳转保留；旧 itemId/focus 请求重复点击仍可定位。
- [ ] 本地、已连接远程与云端各自在自己的来源中解析；登录/连接恢复保留目标，不能打开另一个实例同 ID 对象。
- [ ] 实际界面验证深浅主题、桌面和窄屏：返回、键盘聚焦、复制链接、滚动位置及移动端手势。
- [ ] 系统投递与系统通知点击单独记录实际结果；应用内通知成功不作为系统送达通过的依据。

回归入口继续复用 `tests/web/note-navigation.test.ts`、`tests/react/record-navigation.test.tsx`、`tests/web/notification-navigation.test.ts`、`tests/web/escape-navigation.test.ts`、`tests/web/surface-navigation.test.tsx` 和 `tests/web/draft-navigation-integration.test.tsx`，新增 Router bridge 与 Session 地址组合的必要回归测试。宿主 CSS 若有变化再运行 `bun run check:design`；类型检查/构建不能替代实际导航验收。

## 公共回归入口与验证边界

- 地址解析/格式化、Session 后缀组合、显式 ID 映射及未映射会话的拒绝见 [note-routing 回归](../../tests/runtime/note-routing.test.ts)；标准嵌套、相对链接、query、父布局身份、正式链接和来源隔离见 [Router bridge 回归](../../tests/react/note-router.test.tsx)。
- 真实历史项、拒绝后的地址恢复与数字多步导航见 [history 回归](../../tests/web/workbench-history.test.ts) 和 [宿主路由集成回归](../../tests/web/workbench-routing-integration.test.tsx)；宿主执行详情和连线页的 Session 展示见 [宿主页会话回归](../../tests/web/host-page-sessions.test.tsx)。
- Todo 新路由与委派等待状态见 [Todo 路由回归](../../tests/react/todo-routes.test.tsx)，旧 record 入口与关联资源释放见 [记录导航回归](../../tests/react/record-navigation.test.tsx)；执行台、预览和功能进展见 [业务路由回归](../../tests/react/business-note-routes.test.tsx)。连续搜索输入见 [Todo 输入回归](../../tests/react/todo-search-input.test.tsx) 和 [业务输入回归](../../tests/react/business-search-input.test.tsx)。
- 简单通知服务、Node 隔离 worker 与导航分发分别见 [宿主通知回归](../../tests/core/author-notifications.test.ts)、[worker 回归](../../tests/runtime/author-notifications-worker.test.ts)、[通知导航回归](../../tests/web/notification-navigation.test.ts) 和 [系统通知适配器回归](../../tests/core/desktop-notifications.test.ts)。

这些回归验证纯函数、隔离 DOM、worker 和适配器契约，不证明某个实际桌面已经完成迁移或通过全部交互。具体便笺仍须核对正常保存、构建与激活后的源码身份、业务数据及操作，检查深浅主题、compact/expanded、窄屏、键盘和触控；Session 与实际编辑器的 dirty 草稿、滚动及在途保存组合也需实测。

Electron 系统通知的实际送达与点击恢复，以及远程、手机 WebView 和云端的来源隔离、登录恢复分别验收。应用内通知成功不能替代系统送达；仅有地址映射函数也不能代替未来跨实例通知或会话迁移的完整流程验收。

已知上游限制：React Router 7.18.4 的参数匹配会再次解码原文包含 `%2F` 的业务 ID。例如业务 ID 本身是字面量 `%2F`，路径段编码为 `%252F` 后，匹配参数仍不能保持原文；对应 [Router 回归](../../tests/react/note-router.test.tsx) 明确保留 `test.todo`，不计为通过。纯地址解析器的单次解码、常规 UUID/不透明 ID、中文/空格、百分号及业务 ID 中真实斜杠的已测样例不等于这个上游问题已解决。
