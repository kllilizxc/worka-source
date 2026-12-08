# Worka 设计语言

本文件定义宿主界面的统一视觉与交互语言：顶部工具栏、工具栏面板、对话框、弹出菜单、提示、画布对象、展开便笺外框及管理页，以及宿主与便笺共用的 Worka 组件（`@realiz3r/worka-react` 的 `NoteSurface`、`Section`、`HeroStat`、`List`/`ListRow`、`StatusBadge`、`EmptyState`，以及 `NoteDialog`）。新增或修改这些界面时只使用这里的角色、尺度和模式；需要新档位时先改本文件和 `sdk/runtime/src/design-tokens.css`（宿主专用尺度在 `src/web/styles/tokens.css`），不在局部发明介于两档之间的值。

便笺默认使用同一套 tokens 和组件，业务内容遵循 [基础设计](foundations.md)；用户明确要求独特风格时，便笺在根节点覆盖 tokens 或写自己的 CSS，见 [便笺界面](../skills/workbench/references/note-ui.md)。

## 原则

1. **内容优先，框架安静。** 框架文字和图标默认 muted-foreground；primary 只表示四件事：当前/选中、主操作、链接、运行中。一个表面最多一个实心主按钮。
2. **一套层级。** 每个元素只属于一个表面层级和一个文字角色。同类元素在任何面板中尺寸、圆角、间距一致。
3. **留白分组。** 距离（留白）> 两端细、中间粗的收尖分割线 > 底色 / 阴影。深浅主题结构相同，主题只改变值。允许 Card 使用低对比 border token，但不靠重复边框划分每一行。
4. **同一事实同一表达。** 状态的颜色、文案、图标在所有入口一致；颜色从不单独承载含义，总有文字或图标。
5. **始终可操作。** 键盘焦点可见，触控目标 ≥ 44px，不依赖 hover 才能完成操作，减少动态效果时关闭非必要动画。

## 两层 tokens

| 层 | 前缀 | 来源 | 内容 |
| --- | --- | --- | --- |
| 主题值 | 无旧前缀的 shadcn 语义名 | `themes/<id>/theme.json` | 颜色、阴影、字体、基础圆角 |
| 共享尺度 | `--ui-*` | `sdk/runtime/src/design-tokens.css` | 文字角色、圆角档位、间距、控件与图标块尺寸、状态叠层、基础动效；宿主和每张便笺都加载 |
| 宿主尺度 | `--ui-*` | `src/web/styles/tokens.css` | 只有宿主绘制的部分：输入区、对话、画布卡片、材质、遮罩、对话动效 |

`--ui-*` 只保留共享间距、文字、尺寸、动效等尺度；颜色直接引用语义 token。尺度尽量由主题值推导：圆角档位来自 `radius` / `radius-sm`，材质和状态叠层来自 background、foreground、accent。主题改变圆角或配色时宿主和便笺整体跟随。共享尺度与组件样式（`sdk/runtime/src/design-kit.css`）都在 `worka-kit` CSS 层：便笺在 `NoteSurface`（或带 `ui-palette` 类的自有根元素）上重新声明 token，或写普通 CSS 即可覆盖，不需要 `!important`。控件直接引用语义 tokens；不再提供旧颜色别名。

## 文字角色

| 角色 | Token | 尺寸 | 字重 | 用途 |
| --- | --- | --- | --- | --- |
| display | `--ui-text-display` | 30–48px 自适应 | 550 | 展开的空对话欢迎语；首次使用的画布空态继续用 heading |
| heading | `--ui-text-heading` | 20px | 650 | 页面级标题：展开便笺标题、画布空态、市场详情 |
| stat | `--ui-text-stat` | 26px | 650 | 便笺 compact 的关键数字（`HeroStat`），tabular-nums |
| title | `--ui-text-title` | 16px | 650 | 表面标题：面板、对话框、底部弹层、编辑器、管理分页标题 |
| lead | `--ui-text-lead` | 14px | 600 | 卡片标题、空态标题、页内小节标题；输入框文字 |
| body | `--ui-text-body` | 13px | 400 / 行标题 600 | 正文、列表行、菜单项、按钮 |
| small | `--ui-text-small` | 12px | 400 | 副标题、说明、次要正文 |
| caption | `--ui-text-caption` | 11px | 500 / 600 | 元信息、时间、计数、徽标、组内分组标签 |

- 字重只用 400、500、600、650（`--ui-weight-*`）。display 的 550 是唯一例外。
- 颜色层次：标题与行标题 foreground；正文 foreground；说明 muted；元信息 muted 或 muted-foreground。不用 accent 文字表示普通信息。
- 不用全大写、加字距的英文小标题或"眉标"。分组标签用 caption 600 muted（面板内）或 small 600 foreground（页面内）。
- 数字列和计数使用 `font-variant-numeric: tabular-nums`。代码使用 `--ui-font-mono`，12px，行高 1.7。

## 圆角

| Token | 默认值 | 用于 |
| --- | --- | --- |
| `--ui-radius-xs` | 4px（sm 的一半） | 行内代码、快捷键提示 |
| `--ui-radius-sm` | 8px（主题 `radius-sm`） | 便笺内部小块、骨架线、缩略图 |
| `--ui-radius-md` | 12px（sm 与 lg 之间） | 列表行、菜单项、导航项、页内分组、编辑器、提示块 |
| `--ui-radius-lg` | 16px（主题 `radius`） | 便笺卡、弹出菜单、提示条、批注浮窗、多行输入、陈列卡 |
| `--ui-radius-xl` | 20px（lg + 4） | 面板、对话框、市场详情 |
| `--ui-radius-bubble` | 24px（lg + sm） | Agent 回复气泡；单行接近胶囊，多行保留圆润四角 |
| `--ui-radius-pill` | 999px | 按钮、筛选标签、分段控件、徽标、计数、工具栏浮岛 |
| `--ui-radius-field` | 共享字段圆角 | 单行输入、搜索、下拉 |

图标块圆角为边长的 30%，由 `.ui-tile` 计算。按钮的形状来自共享组件和 radius token，不手写平行按钮。圆点和头像用 50%。

## 间距与尺寸

- 间距以 4px 为单位，常用 4 / 6 / 8 / 12 / 16 / 20 / 24 / 32。行内元素间距 4–8，行与行 2–8，分组之间 16–24，页面小节之间 28–32。
- 表面留白：浮层 `--ui-gutter`（20px），页面 `--ui-gutter-page`（32px），窄屏统一 `--ui-gutter-compact`（16px）。同一表面的标题、筛选、列表、底部操作共享同一左右留白。
- 控件高度：`--ui-control-sm` 28px（行内工具）、`--ui-control` 32px（默认按钮与图标按钮）、`--ui-control-lg` 40px（主要表单按钮）；触控和窄屏 `--ui-touch` 44px。
- 图标块：28（状态）、32（列表行）、36（表面标题）、44（大列表与空态）、48（陈列卡）、64（精选与详情主图）。
- 便笺状态胶囊：高22px，caption短状态词搭配语义文字色与对应pale底色，不带图标；窄屏或触控设备使用28px的 `--ui-control-sm`，不可见命中区达到44px。中心线贴卡片底边，内外各一半。
- 图标统一使用 lucide：行内说明 14px，控件 16px，图标块内约为边长一半。

## 表面

| 层级 | 用于 | 材质 | 圆角 | 阴影 |
| --- | --- | --- | --- | --- |
| 画布 | 桌面背景 | surface | — | — |
| 卡片 | 便笺卡、会话气泡、范围 | background | lg | `--shadow-card`，悬停 `--shadow-card-hover` |
| 浮岛 | 顶部工具栏、画布控件、展开便笺工具栏 | `--ui-material-float`（60% background + 40px 模糊、1.5 倍饱和度，透出背景色块，与 Todo 条一致） | 工具栏 pill；输入区 composer | `--shadow-md`；输入区用分层柔和的 `--ui-shadow-composer` 与同色系 `--ui-shadow-composer-tint`，聚焦 `--ui-shadow-composer-focus` 与 `--ui-shadow-composer-tint-focus` |
| 浮层 | 面板、搜索、更新、确认、设置、关联、弹出菜单、提示条、批注 | 同一 `--ui-material-float` 与 `--ui-material-blur` | 面板与对话框 xl；菜单、提示、批注 lg | `--shadow-popover` |
| 工作面 | 展开便笺、管理页、市场 | background，不透明 | 浮窗与嵌入时 xl；全屏为 0 | 浮窗 `--shadow-popover` |
| 遮罩 | 模态对话框、搜索、展开便笺 | `--ui-scrim` | — | — |

- 浮层与卡片可用低对比 border token，避免重描边，阴影负责层次。工作面需要长时间阅读和编辑，使用不透明 background。
- 浮层内部分组使用 `--card`（在 background 上为 surface 色调），圆角 md，仅在必要时使用低对比 border token；分组内再嵌套时用 background。
- 聊天一段采用带静态柔边渐变的局部玻璃，二段连续交接到阅读背景。Home 二段默认开启“展开渐变模糊”，在“个人与设置 → 外观 → 对话背景”中关闭后使用实色阅读背景。开启时，背景自下而上由深到浅，深色主题使用近黑遮罩，浅色主题沿用浅色底；模糊自上而下增强，由 4px、12px、20px 三个固定半径的同级图层及静态遮罩过渡，较强两层仅覆盖底部 70% 与 38%。背景与消息滚动分层，透明度共用原展开时钟；仅在展开及开合期间启用，收起、关闭、分栏、窗口或批注态停用这些模糊层。系统减少透明效果、不支持背景模糊或遮罩时使用实色背景。其他会话保留实色阅读背景。不动画模糊半径、渐变停靠点或输入框圆角。输入区与引用卡片沿用各自材质。
- 浮层材质声明在 `primitives.css` 的共享选择器中；新增浮层加入该选择器，不在局部重写底色与模糊。弹层的祖先不能直接使用 `backdrop-filter`。
- 层级 z-index 只用 `layers.css` 的变量；组件内部的局部层级不超过 20。工具栏面板、Chats 会话列表与便笺连线详情统一位于消息及其阅读背景之上，宽窄屏共用 `--z-panel`，Esc 也先关闭面板，再收起下方消息。

## 分隔

- 固定区段边界（表面标题下、底部操作上、侧栏与正文）首选留白和底色差。确需画线时使用收尖分割线：在 `primitives.css` 的分隔选择器中登记，或给元素加 `ui-separated-top` / `ui-separated-bottom`。
- 不给每一行加线，不用整圈描边包裹分组，不用零模糊 spread 或 inset 阴影模拟边框。
- 承担操作或信息含义的线条保留：键盘焦点、选中环、拖放目标、调整尺寸把手、画布连线、草稿虚线、表格网格、加载进度。

## 交互状态

| 状态 | 表达 |
| --- | --- |
| 悬停 | 叠加 `--hover`（6% foreground），适用于任何底色；文字从 muted 变为 foreground |
| 按下 | `--pressed`（10% foreground） |
| 当前 / 选中 | `--accent`（accent）底 + accent 文字，字重 600；陈列卡另加 `--ui-ring-selected` |
| 键盘焦点 | `outline: var(--ui-ring-focus)`，偏移 2px；不可移除，只可调整偏移 |
| 禁用 | 透明度 .45，`cursor: not-allowed`；进行中用 `cursor: wait` |
| 进行中 | 图标位置换为 Spinner，控件宽度不变；文案改为"正在…" |

悬停才出现的行内操作在触控设备上始终可见。

## 状态语义

| 语义 | Token | 典型文案 |
| --- | --- | --- |
| 运行中 / 活跃 | accent，圆点可呼吸 | 运行中、正在读取 |
| 成功 / 已启用 / 已同步 | success | 已完成、已启用、已同步、已就绪 |
| 需要处理 / 暂停 / 未保存 / 中断 | warning | 等你回答、已暂停、未保存、已中断 |
| 失败 / 阻塞 | danger | 失败、无法读取 |
| 中性 / 未知 / 已归档 / 停用 | muted | 空闲、状态未知、已归档、已停用 |

- 宿主状态只用 accent、success、warning、danger、muted 及其 `-pale`。旧调色 token（emerald、amber、rose、indigo、gold）保留给便笺，宿主不再使用。
- 状态在徽标和图标块上用 pale 底 + 同色文字。提示条和通知中状态色只用于图标，正文保持 foreground。
- 计数默认为中性徽标；未读或需处理的数量用 accent 实心计数。

## 组件模式

**表面标题（`PanelHeader`）。** 所有面板、对话框、底部弹层和编辑器使用同一结构：36px 图标块 · title 标题与计数徽标 · 一行 small 副标题 · 操作 · 关闭（32px 图标按钮）。弹出菜单不使用表面标题，只用一行 caption 分组标签；带子页的弹出面板（桌面菜单）用紧凑标题行：返回 · title 标题与计数 · 关闭，不带图标块。

**列表行（`ListRow` / `.ui-row`）。** 32px 图标块 · body 600 单行标题 · small muted 单行说明 · caption 元信息 · 尾部徽标、操作或箭头。内边距 10px 12px，圆角 md，悬停 `--hover`。行内操作（编辑、暂停、删除）是安静的 muted 文字或图标按钮，悬停才显示底色；删除只在悬停时变红。

**徽标（`StatusBadge` / `.ui-badge`，宿主与便笺共用）。** pill，20px 高，caption 600，pale 底 + 同色文字，可带 6px 前导圆点。中性徽标为 muted 底 + muted 文字。徽标只放短词，不放句子或按钮。

**图标块（`.ui-tile`）。** 默认 accent 底 + accent 图标；中性为 muted + muted；状态色按上表；便笺身份使用便笺配色（`--note-accent`）。

**空态（`EmptyState`；宿主 `PanelEmpty` 与旧名 `NoteGuidance` 都基于它）。** 44px 中性图标块 · lead 标题 · small 说明（不超过约 270px 宽）· 最多一个主要按钮和一个次要入口。区分"未配置""未连接""读取失败""成功但为空"，见 [交互组件](components.md#首次使用与确认空结果)。

**按钮。** 使用共享 `Button`：主要（primary 实心，每个表面最多一个）、次要（secondary / outline）、安静（ghost / link）、危险（destructive，仅确认不可逆操作）。保留可访问名称、可见焦点和 disabled 语义，不在局部手写另一套交互控件。

**字段。** 使用共享 `Label` + `Input` / `Textarea` / `Select`。正文表单与搜索复用相同组件；命令选择用 `Command`。背景与文字成对引用 tokens，焦点使用 ring。

**筛选与分段。** pill 标签横向排列；选中为 `--accent` 底 + accent 文字 600；计数为 caption，透明度 .65。分段控件只用于 2–4 个互斥视图。

**弹出菜单。** 浮层材质，圆角 lg，内边距 6px；菜单项圆角 md，内边距 8px 10px，body foreground，前导图标 16px muted，悬停 `--hover`；当前项显示 accent 勾选。

**提示与通知。** 短暂反馈用 `FeedbackNotice`，持续通知用 `NotificationToasts`；二者同一浮层材质与圆角，状态色只用于图标。

**遮罩与模态。** 一种遮罩 `--ui-scrim`；原生 `dialog::backdrop` 同样使用它。确认框为 400px 浮层对话框，标题区与表面标题一致。

## 动效

| Token | 值 | 用于 |
| --- | --- | --- |
| `--ui-duration-fast` | 120ms | 悬停、颜色、透明度 |
| `--ui-duration` | 180ms | 浮层、菜单、对话框进入 |
| `--ui-duration-slow` | 260ms | 底部弹层、展开与陈列切换 |
| `--ui-duration-conversation` | 520ms | 固定视口的消息揭示与光晕同步展开，hover 260ms |
| `--ui-duration-conversation-close` | 380ms | 固定视口的消息揭示与光晕同步收起 |
| `--ui-duration-composer-tint` | 280ms | tag 落定后，6% 对象配色（`--ui-composer-tint-strength`）从落点扩散至输入区 |
| `--ui-ease-composer-tint` | cubic-bezier(.4, 0, .2, 1) | 输入区圆形着色扩散，落定时加速、接近铺满时减速 |
| `--ui-ease-conversation` | cubic-bezier(.22, 1, .36, 1) | 保留的普通过渡曲线；消息开合由位置和速度连续的预采样弹簧驱动 |
| `--ui-ease-conversation-close` | cubic-bezier(.4, 0, .6, .8) | 保留的普通收起曲线；消息反向继承当前速度 |
| `--ui-ease-conversation-hover` | cubic-bezier(.45, 0, .55, 1) | 保留的普通 hover 曲线；消息预览使用独立弹簧目标 |
| `--ui-ease-out` | cubic-bezier(.2, .9, .3, 1) | 进入与位移 |
| `--ui-ease-spring` | cubic-bezier(.2, .9, .3, 1.1) | 从触发处弹出的浮层 |
| `--ui-ease-note-hover` | 分段 linear 弹性曲线 | 便笺悬停放大与上浮，短暂超调并回弹 |

浮层从触发处缩放淡入（`ui-pop`），底部弹层从底边升起（`ui-rise`），提示条上移淡入（`ui-toast`），遮罩淡入（`ui-fade`）。只为实际变化的属性声明过渡，不用 `transition: all`。`prefers-reduced-motion: reduce` 时取消进入动画与呼吸效果。

## 响应式

≤ 680px：面板变为底部弹层，留白改为 `--ui-gutter-compact`，控件与关闭按钮达到 44px，悬停操作常显。规则详见 [响应式](responsive.md)。

## 文案

- 中文界面不出现英文标签或全大写眉标；产品名、文件名、代码标识除外。
- 提示、错误和其他界面文案使用现有 `ui` / `t` 翻译入口，跟随当前界面语言。`check:design` 检查直接显示的文案；中文翻译键、用户内容与仅给模型的提示不是违规，不做全树字面量替换。
- 当前错误构造器的中文文案检查仅覆盖 `src/web/note-navigation.ts`、`preview-access.ts` 和 `native-shell.ts`；并非全仓错误路径检查。其他文件仍检查直接显示的 JSX 属性和通知等指定入口。
- 按钮以动词开头（新建、保存模型设置、放回桌面）；危险操作写明对象。
- 状态词使用上方状态语义表中的同一组说法；时间用相对时间，悬停或展开处给出绝对时间。
- 说明文字一句话说清下一步，不写安装文档。

## 新增或修改界面

1. 先确定表面层级和组件模式，复用 `PanelHeader`、`PanelEmpty`、`StatusBadge`、`FeedbackNotice`、共享 UI 组件和 `.ui-*` 基础类。
2. 只写布局 CSS；尺寸、圆角、颜色、阴影、动效引用 tokens。运行 `bun run check:design`，零违规再提交。
3. 在深浅主题、宽屏与 390px 窄屏、键盘操作下实际查看；检查长文本、空态、加载、失败。

**例外：** 用户明确要求的风格（便笺按 [便笺界面](../skills/workbench/references/note-ui.md) 覆盖 tokens 或写自己的 CSS）；图表数据序列色；Worka 品牌标记；画布连线和遮罩中只表示透明度的颜色。例外写在代码注释中说明原因。
