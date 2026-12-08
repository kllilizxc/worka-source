# Worka 设计入口

创建或修改宿主 UI 或主题前，先读本索引。便笺内部界面的做法见 Worka 包内的 [便笺界面](../skills/workbench/references/note-ui.md)（系统提示给出它的绝对路径）。用户明确的设计要求优先；规范提供默认语言，不规定页面字段或固定构图。

**统一语言：** 宿主的所有界面（工具栏、面板、对话框、菜单、提示、画布对象、展开便笺与管理页）遵循 [Worka 设计语言](language.md) 的文字角色、尺度、表面层级、状态语义和组件模式；`bun run check:design` 检查宿主样式只引用 tokens。

**编辑原则：** 复杂编辑优先通过便笺原生 AI 对话完成；遇到复杂表单或多步配置，先评估对话能否承接。界面保留内容展示与高频轻量操作，详见 [AI 原生编辑](foundations.md#ai-原生编辑)。

**尺寸前提：** compact 默认固定 300×210 CSS px，已有便笺先读实际尺寸；内容不会撑高宿主。修改 height 必须用 note.updateLayout，布局与验收详见 responsive.md。

| 任务 | 读取 |
| --- | --- |
| 宿主界面（面板、对话框、菜单、提示、管理页） | [设计语言](language.md)、[交互组件与滚动](components.md) |
| 任何 UI 设计 | [基础设计](foundations.md)、[交互组件与滚动](components.md) |
| 布局、表格、操作入口、expanded | [响应式](responsive.md) |
| 主题、新配色、材质、图片和图表 | 相应主题的 guide.md 和 theme.json |

主题位于 `themes/<id>/`。运行时此目录在 Worka 的 `dataRoot/design`；修改这里的文件才会影响运行中的界面。仓库 `design` 是首次初始化来源。启动时为 ID 与明暗模式均匹配的内置主题补齐缺失的 `palette-*` tokens，已有值、其他主题配置和自定义主题保持原样。

- `theme.json` 是唯一 tokens 值源，CSS 是派生产物。不要将数值复制进便笺。
- 共享变量使用 shadcn 语义名称：`--background`、`--foreground`、`--primary`、`--muted-foreground`、`--chart-1…5` 等。便笺根节点可以局部覆盖；覆盖值不再承诺随全局主题改变。
- 用户可以要求拟物、插画或其他风格，无需申请例外。保留可读性、键盘及触控可操作性。
- 文档改变引导下一次 Agent 修改；不会自动重写现有页面结构。

## 添加或修改主题

复制一个主题目录并修改 id（与目录名相同）、name、colorScheme 和 tokens。目录准备完整后移入 themes，避免中途发布不完整内容。`system` 保留为跟随系统策略。主题 ID 开放；colorScheme 只决定浏览器原生控件的浅色或深色表现。

文件保存后框架重新读取完整目录并统一推送；无效编辑显示错误并继续使用最近的有效值。重启需要磁盘上至少有一套完整有效配置。新增主题应提供 guide.md；色值只写 JSON，指导文档引用语义名称。

JSON 改变可即时更新所有引用者；不对便笺局部硬编码值反向同步。不要维护另一份生成 CSS，也不要覆盖安装包期待它成为运行时值源。多个编辑者同时写同一文件仍需普通文件协作，框架不自动合并编辑冲突。

“个人与设置”中的“外观”磁贴打开统一外观对话框，按主题、对话背景、吉祥物分组。“主题”列出跟随系统和全部主题，使用可见名称与单选状态；跟随系统、浅色、深色使用显示器、太阳、月亮线性图标，自定义主题使用 background token 的色点表示自身颜色，支持方向键选择。主题仍在启动时立即应用，不依赖打开对话框。 主题、本人消息颜色、对话背景和吉祥物按桌面保存；单项修改不覆盖其他窗口已保存的选项。便笺变量使用共享主题默认值，作者在 :root 或局部容器声明的同名变量优先。

新建便笺与 chat 由框架从同一组八种高辨识度 palette 中按当前桌面最少使用优先分配并持久保存配色身份（主题继续保留全部十二组 `palette-*` tokens 兼容既有对象），刷新、重试和主题切换不重新抽色；已有对象保留原配色。用户明确要求便笺配色时可通过 `note.update.paletteId` 指定，宿主不提供手动切换入口。配色不改变全局主题；实际颜色从当前主题的 `palette-<id>-primary`、`palette-<id>-accent` 和 `palette-<id>-primary-foreground` 解析。自定义主题缺少这些可选 tokens 时回落到自身 primary。SDK 在便笺根映射 primary、primary-foreground、ring 与 chart-1，状态色、背景和作者自定义设计保持各自语义；主题变更沿用现有动态消息，不重载便笺 iframe。

## 内置主题参考

- 浅色：[设计说明](themes/light/guide.md) · [主题 tokens](themes/light/theme.json)
- 深色：[设计说明](themes/dark/guide.md) · [主题 tokens](themes/dark/theme.json)
