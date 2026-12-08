# Connected desktops

Prepared note documents also resolve the compiler's dynamically appended
`modulepreload` links to their prepared import-map identities. Only URLs already
in that graph are remapped; deferred modules retain their ticket URLs and normal
loading. The hook belongs to that isolated document's head, not the owner page.

Note and component screenshot support loads on the first authenticated capture
request instead of delaying every iframe's load event. The small bootstrap checks
the ancestor, origin and bridge token, then hands the original request to the
renderer, which retains the full selection/deadline validation. Concurrent first
captures receive a busy reply; failed script loading permits a subsequent retry.

Canvas components follow the same 768px single-column breakpoint as notes.
They use a separate temporary screen position there, retaining the existing
iframe, resource subscriptions and saved canvas placement across resizing.
A component bridge belongs to its document source: the later iframe load event
can follow early resource subscriptions and must not discard them. Similarly,
expanding/collapsing an admitted note never reacquires its remote view ticket;
a brief disconnect must not turn that presentation change into a fatal load.

Worka shows desktops in one flat list. Each entry has a connection-scoped identity
and a small local/cloud source label. Display selection is a client preference,
not a permission grant, data copy, or synchronization policy. Reads and writes go
to the backend that owns the desktop.

## Client boundary

`ConnectionGateway` in `src/web/connection-directory.ts` is an optional composition
port installed as `window.workaConnections` before the web entry loads. A native
shell, independent remote service, or cloud adapter can supply it. Local connection
authorization does not depend on a cloud account. The port exposes only directory
metadata, authorized transports and explicit connect/reconnect/authorize actions.

- IDs are stable opaque strings matching `[A-Za-z0-9._-]{1,128}`. They are not
  endpoint URLs. `local` preserves the ordinary existing host's storage namespace.
- `hasCurrentBackend: false` selects the genuinely unconnected welcome flow.
  Omit it on an existing Worka host; it opens its current desktop directly.
- `list()` returns connection identity, display name, kind and live status. It must
  not include bearer tokens, cookies, pairing secrets or private authorization data.
- `transport(id)` returns a fixed `WorkbenchTransport` for that exact identity.
  It supplies authenticated relative Worka HTTP, asset URLs, resource events and
  a native conversation page. Reauthorization returns a fresh carrier instead of
  changing the destination of a carrier already in use.
- `connect(kind, signal)` completes the actual platform authorization and returns
  its connection ID. Cancellation must be honored. The client then reads the
  backend's desktop directory and asks which desktops to display.
- `subscribe()` reports small directory/status changes. Inactive backends do not
  retain desktop-content resource subscriptions.

Without a gateway the existing same-origin installation remains functional. The
secondary connection screen explains when its shell has no connection provider;
it does not fabricate an authorized remote or a successful cloud login.

## Owner-origin native navigation

For the first native integration, prefer `mode: 'owner-navigation'` and
`ownerNavigationGateway` rather than transporting remote content through this
page. The native shell supplies directory reads, explicit desktop creation and
`openDesktop`; the existing owner WebView bootstrap changes origin after draft
admission. No background full workspace is mounted. See the exact bridge,
endpoint and handoff contract in [owner navigation integration](owner-navigation-integration.md).

The in-place carrier below remains available for shells which already provide a
complete authenticated same-origin namespace.

## Native and asset transport

A transport's `nativeUrl` must resolve to the frontend's own origin. Remote
connections include `workaConnection=<connectionId>` in the native page URL.
The adapter must route that page's DSH RPC, stream, upload, and bundle requests to
its own backend. A remote iframe URL alone is not a transport. Never depend on
third-party cookies, disable origin checks, or forward upstream cookies into a
shared browser cookie namespace.

DSH rc2 supports `ClientTransportHooks` through its connection plugin. An adapter
can use that formal carrier or a correctly mounted same-origin native path whose
relative document base covers all of those channels. Worka does not create an
arbitrary-address proxy, pairing authority, or new credential store.

`fetch(path, init)` and `url(path)` use Worka-relative paths (for example `api`,
`events?channel=...`, `notes/<id>/view/index.html`, and `reference-images/<id>`).
Errors preserve HTTP 401 for authorization-required presentation. Each carrier
owns a resource channel, RPC commit fences and caches; identical desktop, note,
session or resource IDs from two carriers remain distinct.

## Navigation and drafts

Only one full workspace is mounted. Before a backend switch, existing note save
and navigation guards run and every retained native composer checkpoints its
connection-scoped text and attachments. Checkpointing freezes input across the
acknowledgment-to-unmount gap. IME, unresolved sends/uploads, conflicts or storage
failure keep the old workspace available with a concrete next step. A cancelled
switch resumes input. Removing browser subscriptions does not stop backend tasks.

Native draft keys include connection identity before any native store loads.
Legacy local keys remain readable. Reference drafts, recovery receipts, desktop
selection, camera checkpoints and model catalogs use the same connection boundary.
Deferred operations close over their original client; multi-step creation also
captures the desktop before its first asynchronous operation.

## Display projection policy

Web and App retain only the existing in-memory resource cache. An IndexedDB
projection cache was withdrawn after the real CardGame comparison: it added
storage and rendering work without a repeatable improvement in usable iframe
content. Remote/cloud admission and fresh reads remain authoritative. No offline
mutation queue, background polling or prewarmed runtime is introduced.

## Verification

Focused tests include equal IDs across two isolated carriers, delayed sends,
resource/cache/event separation, correct activity mutations, reconnection carrier
replacement, visibility choices and first-entry selection. Native tests cover
text/attachment namespaces, IME and strict checkpoint/resume failure paths.
A real adapter still needs end-to-end verification against two authorized hosts,
including native upload/stream paths, reauthorization and 390px interaction. The
in-process tests are not a substitute for that deployment check.

### 移动浏览器恢复与文档寿命

浏览器的显式重连先核对同一载体可达，再恢复共享资源流，并返回 `retained`；连接外壳据此保留当前 App、便笺 iframe 和本地编辑状态。载体没有替换时，不清空连接缓存、不重新挂载桌面，也不通过整页刷新恢复。重新授权仍走原来的身份更新流程，未知结果的写入不能重放。

移动端恢复验收需区分网络断线、页面冻结、往返缓存和系统丢弃文档。自动化生命周期模拟不能代替真实 iPhone 主屏幕 WebApp 的前台浏览、锁屏和无线网络切换验收。诊断最多发送 16 条页面事实，并在 sessionStorage 保留上一文档的随机标识与最后生命周期阶段；新文档可以关联上一页，但不记录地址、正文、错误文本或凭据。不支持 `wasDiscarded` 的浏览器省略该字段，不能将字段缺失解释为没有系统回收。

保留文档不等于保持显示工作运行。移动端离屏便笺同样发送 `ui.displayActive=false`，由现有 SDK Activity 暂停显示效果与查询，保留 DOM、缓存及保存回执；返回视口后恢复。该调整不限制已加载文档的常驻内存，也不能单独证明 Safari 进程终止问题已经解决。Safari 自身的反复出错页面需结合实际设备报告定位，连接恢复测试不能代替浏览器崩溃验证。

窄屏（不超过 768px）或粗指针设备的 compact 首次准入只覆盖当前视口，`nearMarginPx=0`；宽屏细指针仍预备视口外 360px。已准入文档继续保留，离屏暂停显示工作，不因滚动销毁草稿。该策略减少未访问内容的提前初始化，不构成常驻内存总量上限。移动端初始负载验收必须在导航前设置窄屏，不能先宽屏加载再缩窄后宣称手机首次负载通过。
