# 工作台组件与 SDK v1

组件注册接口已实现；响应式资源与命令升级正在验收，安装切换尚未完成。桌宠维护于独立仓库。SDK 源码在 `sdk/runtime/src/components.ts`；计时器示例在 `plugins/workbench-timer`；桌宠独立维护于 `dsh-worka-companion` 仓库。

## 归属与边界

工作台是一个 Worka 数据实例。组件 ID 为稳定的 `plugin/type`，首版每类型一个实例。状态、会话和模型偏好属于实例；当前桌面是每个窗口的环境信息，不能用作组件身份或状态 key。切桌面不重建浮层或后台。

普通便笺仍使用原 noteId 契约。组件拥有 `{kind:'workbench-component',componentId}`，不伪造 noteId，也不借用便笺运行时。普通便笺的多桌面投影不在本次范围内。

## 安装与注册

沿用 DSH 插件加载器和 `inject: ['worka']`。宿主升级一次后，新增此类组件仅安装插件，无须修改 Worka 核心。

```ts
const dispose = await host.components.register({
  id: 'my-plugin/helper', title: '助手', version: '1', sdkVersion: 1,
  view: { entry: 'index.html', assetsRoot: absoluteViewDirectory },
  placement: { corner: 'bottom-right', width: 180, height: 180 },
  activity: 'while-visible',
  setup(ctx) {
    return {
      async invoke(method, input) {
        if (method === 'read') return ctx.state.read('value');
        throw new Error('Unknown action');
      },
      close() {},
    };
  },
});
// Register dispose with the DSH plugin's ctx.effect.
```

不支持的 SDK 版本、重复 ID、越出资源目录的路径和符号链接会被拒绝。插件为用户安装的可信后端代码；iframe 是不可信边界，前端消息不能指定别的组件身份。

## 公共能力

| 接口 | 实际行为 |
| --- | --- |
| `state.read/write/update` | 自动绑定实例命名空间，update 使用 CoreStore 乐观更新；`$` 前缀为宿主保留 |
| `activity.report/current` | 汇总窗口在线情况，选取最近交互的可见窗口；90 秒租约、10 分钟无交互过期 |
| `events.subscribe` | 订阅 notes、states、executions、notifications 变化；宿主自动回收订阅 |
| `notes.lookup/exists` | 查询便笺引用，明确 desktopId 时限定桌面 |
| `agent.ensureSession` | 并发创建合并，持久化实例自己的会话；原生创建中断后可恢复 |
| `agent.models/selectModel/send/result/stop` | 复用宿主执行路径；会话/任务校验归属，单独模型不写全局默认，选择持久化后在后续实例发送前恢复 |
| `memory.document/capture` | 取得宿主提供的组件文档路径，或写入共享 Worka inbox；不猜工作台内部路径 |
| `layout.latest/preview/apply/undo` | 操作明确的 desktopId，沿用版本检查、预览与撤销 |

持久任务放在后台，不从 React effect 启动。组件负责 `invoke` 参数与用户确认校验；桌宠的布局 apply/undo 只接受用户调用。SDK 不自动重试写动作；业务需要可重试副作用时，应使用持久业务 ID 去重。宿主调用不是事务，外部副作用不能随卸载回滚。

## 前端与展示

`createWorkbenchComponentClient()` 提供 request、context、resize、moveBy、flush、refresh、openNote、openSession。React 的 `useWorkbenchContext` 订阅宿主页环境事件，不请求后端。组件列表与后台 `queries` 通过共享资源 SSE 更新；多视图共享计算，不自行轮询。

宿主绑定 frame source 与桥接 token，iframe 不持有 Worka API token。视图使用脚本沙箱和主题同步，以有边界的浮层呈现；气泡/输入框打开时请求扩大尺寸，不铺透明全屏。位置由宿主保存。组件查询通过 `client.resources.read/subscribe`，显式刷新通过 `revalidate`。修改通过 `client.commands.invoke`，返回执行引用；`client.request` 是等待执行资源终态的便捷接口。组件拥有独立串行范围及持久幂等回执，关闭视图不会取消已提交任务；取消使用 `commands.cancel`，后端 invoke 的第四参数提供 signal/progress。

视图通过 `client.activity.update({busy,data})` 提交瞬时展示信息。宿主页维护在线租约与心跳，隐藏或关闭时释放；后端可用 `onPresence` 接收这些信息。心跳返回确认，不读取整份业务状态。

## 生命周期

注册时同步占用 ID。已归档组件只恢复展示元数据，不执行 setup；首次启用或从归档恢复时各执行一次 setup。卸载先拒绝新调用、撤销租约并触发 AbortSignal；等待 setup 收尾、取消订阅、调用 backend.close、等待已接受动作完成后释放注册。各组件关闭均会等待，即使其中一个失败。组件 close 必须结束自有定时器/任务，不应无限等待。

归档由宿主统一管理，沿用 `component.settings({enabled:false})` 的持久状态：移除全部窗口的视图、拒绝新调用、释放租约与查询订阅，排空查询后关闭后台并等待已接受动作结束；外部副作用不会回滚。状态、会话、记忆、模型和位置不删除。恢复重新 setup，同一组件的归档、移动与恢复串行处理，重启保持归档且不启动后台。普通便笺和组件均在技能库中提供“收起”，并从“已收起”放回；组件仍使用 componentId，不伪造 noteId。`client.archive()` 只请求宿主打开共享确认，`context.hostArchive` 声明支持；插件不得另设私有归档开关或在画布留下唤回占位。

无人在线时 `activity.current()` 返回空，主动组件据此暂停评估。多窗口共享后台和状态，各自保留 UI；桌宠只在 presenter 窗口显示主动气泡。v1 不提供关闭 DSH 后的系统常驻服务。

## 兼容与验证

Worka 不再携带或编译桌宠；桌宠由独立 DSH 插件注册。旧 companion 查询/action 转发别名已移除；工具查询使用 `component.query`，命令使用 `commands.invoke`；状态、会话、soul 与相处文档通过可重入迁移接入 `worka/companion`，原数据不删除。桌面整理仍读取原计划键，保留已有撤销记录。

定向测试覆盖实例隔离、并发会话创建、卸载/加载失败、资源越界、租约、迁移、跨桌面问答、模型隔离和整理冲突；隔离 DSH 加载了独立计时器，真实浏览器验证切桌面不重建两个视图，计时与最近问答保留。没有运行全量测试。

### 动画绘制边距

画布组件的逻辑位置与点击区域不必等于 iframe 绘制边界。`context().surfaceInsets` 为 true 时，可调用 `resize(width, height, {right, bottom})`，让 iframe 从逻辑右下角向右、向下扩展指定 CSS 像素；组件内的逻辑主体使用相同 right/bottom 定位，以保持世界坐标不变。左侧与上侧空间由 width/height 自动提供。未传边距时仍使用原有右下角锚定方式，屏幕组件不启用此能力。

例如 180×180 的主体绘制 400×225 的动作时，可请求 420×245 的表面，并使用 right=120、bottom=30 留出透明边距及阴影空间。浏览器 iframe 自身不能通过 overflow:visible 绘制到边界之外，必须实际扩展表面。
