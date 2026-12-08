# 模拟器原型验收

**尚未完成商业客户端验收。** 本文件保留早期 W0–W5-S 原型证据；[连续可用设计](../../docs/design/mobile-remote-experience.md)保留公网 HTTPS、真实 iPhone、切网与锁屏的发布验收要求。本轮依用户要求不执行真机验收，不以此阻塞共享启动、存储和恢复开发。本机通过不代表日常可用。

## 2026-10-25 恢复实现的新增验证

- 新增只读 `workbench.readable` 交接，验证文档 nonce、来源/桌面、前一代文档拒绝；只有可读确认才替换旧页。
- 加入原生无页面重试、前后台协调、内容进程终止后的有界重建、网络/超时/版本/授权错误分类。存活页面的资源恢复仍由共享 Web 层负责。
- `WorkbenchLifecycleTests` 与 `NativeDocumentTrustTests` 共 8 项通过。初次连同 `OwnerClientTests` 共运行 11 项，10 项通过，现有 Keychain 命名空间测试在本次受限环境报 `CredentialError(-50)`；未将其标为通过。
- Core 通过 iOS Simulator SDK Swift 6 模块编译，实际 App 源码通过同 SDK 的 Debug/Release 类型检查。修正 App 两处已有 catch 隐式 `error` 遮蔽状态属性造成的编译错误。
- 更新隔离 UI 夹具的可读交接和自动恢复断言；夹具构建通过。当前环境无法连接 CoreSimulatorService，未运行本轮模拟器 UI、WebKit 实际进程终止、真机或公网验收。类型检查不等于交互通过。
- 后续共享壳实施已接入随包 Web 资源、原生持久内容；完整编辑 checkpoint 仍未接入。内容进程恢复不能承诺保留未持久化输入，也不能标记“完整冷恢复”通过。

### 同日共享 PWA / iOS 壳实施

- iOS 构建复用 Web `buildWeb` 与 `pwa-assets.json`，按 SHA-256 核对共享资源后打包。独立打包测试验证只包含指定图、损坏更新不覆盖前一份完整壳，1 项通过。
- 原生 SQLite 仅承担来源隔离、读写、原子 CAS；工作集预算与淘汰仍由共享 TypeScript 实现。5 项直接测试通过，覆盖重开、并发冲突、跨来源拒绝、批次原子性及撤权保留草稿。
- 恢复上下文只保存非敏感来源/设备/桌面/路由信息，4 项直接测试通过，包含缓存桌面被删除后接受权威目录的有效替代桌面；新 App 源码通过 iOS Simulator SDK 的 Swift 6 Debug/Release 类型检查。
- 已实现冷启动先加载共享本地壳并并行 bootstrap、只读恢复桥、就绪交接和本地/在线页面进程退出恢复。没有执行本轮 WKWebView 交互或真机验收，类型检查与存储测试不能替代这些行为的实际验证。

### 同日离线聊天草稿交接补充

- 原生先等待候选页对应会话编辑器可恢复，此时本地页面继续可编辑；随后冻结本地输入、等待草稿写入完成，再让候选编辑器重新读取并确认应用，最后交接。Swift 只传参与项标识，不解释草稿内容，也不自动发送消息。
- 准备编辑器的等待上限为 20 秒；最终冻结、保存和应用阶段上限为 5 秒。取消、超时、前后台切换、本地主文档重新导航或候选失效都会退役旧交接并恢复本地编辑。即使 WebKit JavaScript Promise 永不结束，原生 await 仍可被取消；迟到回调不能再次完成交接。
- 直接相关 Web 回归 10 项通过，覆盖最终落盘顺序、挂载等待、同会话重叠注册、失败解冻、超时和迟到恢复拒绝；Swift `HandoffOperationTests` 与 `WorkbenchLifecycleTests` 共 8 项通过。共享辅助模块 TypeScript 检查及最新 App Debug/Release SDK 类型检查通过。
- 本轮日志在忽略目录 `.verification/ios-draft-handoff-20261025/`。没有执行 WebKit 真实输入、键盘、前后台或真机交互验收，不能将上述测试等同为这些体验已经验收通过。

以下为既有历史证据，不能替代新代码的真机回归。

共同源基线 `4a804d4`，依赖修复 `11f2ae5`、`a518704`。宿主使用 DSH 0.2.0-rc.2 / Cordis 4.0.4；iOS 最低 17，工具链 Xcode 26.3 / iOS Simulator 26.3。

## 已覆盖的范围

| 范围 | 实际验证 | 局限 |
| --- | --- | --- |
| 原生接入 | 真实 HTTP：owner 配对/批准、独立关联批准、版本、范围、Cookie/浏览器/分享凭据拒绝、限额、单次网页 bootstrap | 本机 owner gateway，没有实际公网隧道 |
| 撤权与收尾 | start 持久化与 owner 撤销串行；普通访问拒绝；固定七天授权、重启、冲突回执、紧急作废和到期拒绝 | 固定夹具，网络撤销不能原子取消已获准保存 |
| App 恢复 | 实际 DeviceSession 源码在两个独立进程运行：保存后 unknown、owner 撤销、Keychain/SQLite 重开、核对原对象、收尾成功，Fake 对象一 | 此行为 App 源码的 macOS 测试；模拟器执行链的终止窗口见下一行 |
| 模拟器进程终止 | 独立探针使用生产 Core 执行器/SQLite/MobileClient/Keychain/Fake：准备后 start 前、宿主 start 后、本机 claim 后 save 前、对象保存后、宿主 receipt 后，分别终止并重开；同 attempt，0/1 对象 | before-save 保守 unknown，不重做；探针覆盖执行持久化链，普通 App UI/配对状态的全部中断窗口仍须验收 |
| Keychain | macOS 实际命名空间/来源隔离；本地签名的模拟器探针写入、读取及清理凭据 | 完整原生配对按钮流程仍须验收；关闭签名会出现 -34018 |
| EventKit | 专用无个人账号模拟器：系统权限、合成列表/日历、真实保存与字段读回、来源标记、闹钟、原对象核对、编辑后 unknown、快照最小字段、后台拒绝 | 真机同步、对象迁移、闹钟实际通知仍属 W6 |
| EventKit 回执 | 模拟器真实 ReminderExecutor/MobileClient → 实际隔离 DSH HTTP → ledger succeeded；eventkit 模式、同一 attempt；合成对象已清理 | 人类来源为合成夹具，不能算模型语义证明 |
| 权限拒绝 | 模拟器撤销提醒权限后探针拒绝写入，无遗留合成日历 | 普通 App 权限页全部操作仍须检查 |
| 详情留存 | 三十天边界、宿主动作/授权/回执/outbox 清理、便笺投影失败重试、SQLite 重启去重；App 已确认终态及旧实例清理；真实 Swift HTTP 延迟回执经最小墓碑核对 | 受控时间夹具；unknown/执行中/未确认本机回执保留，系统对象及 DSH 对话/历史版本不删除 |
| 构建与生命周期 | Debug/Release 构建、类型检查、连接器归档；双归档安装、模板激活、重启、卸载、重装，便笺/身份/attempt 保留且 Fake 一对象；联合候选 `066d55a5`、`527b10c7` 的确切归档分别完成同一生命周期验证 | 后续源码/归档变化仍需针对性复验；本地包不是远程来源证明 |
| 原生 UI | 操作设置打开、扫码不可用提示、地址输入及本机连接 | 加载网页后自动点击受限，完整任务/权限/工具栏未通过 |
| WK 中文 | 专用模拟器：原生 UILabel / UTF-8 DOM / 系统字体与本地 CJK face 对照；修复后实际浅色工作台、知识库 iframe 正文及普通 App 深色工作台中文可读；工具栏完整双行显示 | 原生 DSH 会话、所有便笺字体及主题切换按钮尚未逐项验收；知识库等宽计数的中文标签已接入主题字体 |
| 原生桥 | 实际 App Coordinator + DeviceSession + 模拟器 WKWebView：三方法回复、设备范围动作读取、缺失动作、非法字段/方法、子 frame 拒绝、拒绝子加载后主桥可用、便笺主页面/异源导航拒绝、销毁移除 handler 与迟到回复，十一项通过 | 固定协议消息与隔离 Fake 数据；不是普通 App 设置/任务按钮操作，也不是模型语义验收 |
| 原生配对状态 | 实际 NativePairingSession + DeviceSession：申请/批准访问、pending 关联同 request 重试、终止后批准并重开、Keychain 恢复、真实 WK 网页 bootstrap/桥、撤权拒绝及清理，十一项通过，Fake 零对象 | 独立合成 owner carrier 使用生产协议边界与固定 Workbench 文档；不是整个已安装 DSH profile 的 owner 端到端或普通 App 按钮操作 |
| 原生会话载入 | 最新联合安装候选 `527b10c7` 的真实 WK：会话 iframe 可读、一个编辑器、无外层加载错误、共享 CJK face 已应用；生产桥十一项也复验通过，原动作/Fake 数据未改变 | 模拟器静态载入及协议探针；不是普通 App 会话按钮或模型请求验收 |
| 浏览器交互 | `527b10c7` 确切安装归档：实际按钮切换深色/浅色/跟随系统；浮动展开按钮指针命中；生活助理便笺内详情/返回；1280px/390px 的“打开本便笺对话”，标题和输入提示一致，宿主核对同一 noteId/desktopId、唯一会话及零自动消息；390px 紧凑/展开视图、中文与 Fake 结果，无整页横向溢出 | 普通原生 App、键盘/长标题/错误状态仍待验；隔离样例先通过公开布局接口分开重叠坐标，这一步不是 UI 操作验收 |

真实 EventKit 探针发现并修复 Swift 6 回调隔离崩溃：系统后台查询回调必须在 nonisolated 上下文构造，仅把标量证据交回 MainActor。Fake 不能替代这一验证。

真实 WK 桥探针发现并修复导航生命周期错误：主页面发起的子 frame 请求被拒绝时，不能因其 `sourceFrame` 是主 frame 而撤销主桥。旧实现回归失败，修复后十一项通过；主 frame 离开允许路径/来源、弹出新窗口及页面销毁的拒绝规则保留。

原生配对探针另发现首次 WK 导航从空页面发送 `Origin: null`，网页 bootstrap 被现有来源检查拒绝。Swift 请求现在明确携带已与 ConnectionPolicy 核对的 Origin；实际 WK 保留该值，POST 得到 303，随后工作台 200；撤权后 owner/mobile 请求 401。网关拒绝规则、ATS、Cookie 和单次 POST body ticket 均未放宽。

实际浏览器检查发现便笺内 SDK 会话入口丢失 noteId，以及浮动展开控件被同级 iframe 遮挡。共享宿主现在保留入口的便笺身份，并修正 compact 卡片层叠；同一便笺、iframe 与会话输入仍被沿用。以上修复已在最新确切安装包中通过实际指针操作复验。

原联合候选 `066d55a5`：Worka SHA-256 `d38ffb5ce5aba330b24d3fa09c1732235e5276dab5b8beb072041fa789c35cb5`。最新复验候选源为 `527b10c7de257d31c02e20d4898ebc9c60836c7d`，Worka SHA-256 `38a019348d990daaae5c8a032142b2eea85eec00ff3512ece13bd00fb3cefa2e`；两轮独立连接器均为 SHA-256 `e2563df09ea485ef08c7c5754908c348101da55097e88663eb607d1adeec571f`。新候选源纳入官方会话控制器、CJK、浮动控件、便笺会话上下文及 iOS 桥/bootstrap 修复；模拟器 App/探针源码与该候选的 iOS 源码一致，App 独立编译。复验使用独立安装 profile，旧基线证据保留。

## 尚未完成

- [ ] 完整普通 App 的 WKWebView 与工具栏交互。最新安装包在浏览器中的主题、浮动展开、便笺内详情/返回/会话上下文及 390px 紧凑/展开已实际操作；普通 App 自动坐标点击仍报 `noWindowsAvailable`，不能把浏览器或探针成功计为原生按钮通过。
- [ ] 隔离真实模型：明确请求、补齐歧义、否定、引用、日历文本注入、多个建议和后续同意；同一 noteId 的对话到自动执行结果。
- [ ] 普通 App 配对/设置中断、跨实例切换、断网/前后台、分页和取消按钮；执行链五个关键进程终止窗口与实际配对状态重开已在独立模拟器探针覆盖。
- [ ] 普通 App 中的便笺与主题一致性、长标题、空/错误/加载状态，以及主人批准/停用关联界面；浏览器 390px 的紧凑/展开与主题按钮已有上述部分证据。
- [ ] 生产远程仓库安装来源和最终联合发布候选收口。最新确切双归档的本机生命周期、浏览器相关入口及 WK 载入/桥已通过；发布来源与实际发布包的对应关系仍须核对。
- [ ] W6：公网域名与有效证书、物理扫码、Wi-Fi/蜂窝、锁屏、真实 EventKit/通知及签名条件。

## 重现入口

仅运行直接相关的测试，不运行全量套件。私有日志、凭据、数据库和运行状态保留在忽略的 `.verification`，不得进入提交或包。

```sh
bun run typecheck
bun test tests/memory-daydream.test.ts tests/remote-access/authority.test.ts
swift test --package-path apps/ios --filter 'BridgeTests|OwnerClientTests|ExecutorTests|LedgerTests|ReminderFetchDeadlineTests'
bun build tests/mobile-access/native-gateway.node.ts --target=node --outfile=.verification/native-gateway.mjs
WORKA_MOBILE_CONNECTOR=../worka-mobile node --test .verification/native-gateway.mjs
bun build tests/mobile-access/native-session.node.ts --target=node --outfile=.verification/native-session.mjs
WORKA_MOBILE_CONNECTOR=../worka-mobile node --test .verification/native-session.mjs
```

跨进程测试在忽略目录构造测试包，编译实际 App 源码并使用独立数据目录，没有另一份会话实现。EventKit 探针准备与实际 DSH 回执夹具见 README；只允许专用模拟器和 `dev-host.ts` 创建的隔离宿主。

普通按钮、模型场景及后续真机的具体前置条件与步骤见 [交互验收步骤](INTERACTIVE-ACCEPTANCE.md)。步骤准备完成不等于已经执行通过。
