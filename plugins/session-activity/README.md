# Session activity

A read-only Worka adapter for notes that link existing native sessions. It projects only requested IDs and their running, waiting-for-input or idle state from the existing `desktop.sessions` resource. Upstream dependency invalidation supplies live updates; there is no timer, background model or copied state. Idle is never task completion. Missing or inaccessible sessions are unavailable, and upstream failures remain read errors.

`extension.session-activity.page` requires an owning note and accepts `{sessionIds: string[]}` (at most 100). It returns `{id, status}` entries and no message content. It can be installed through Worka's supported local backend installation and persists through the normal plugin runtime registry.

`extension.session-activity.live` provides a local query projection for the owning desktop. It reports whether each linked session is currently running and reacts to native status changes, without opening sessions or reading message content.

Build with `bun run build`. No dependency installation is needed; Worka and Cordis are host peers.

`extension.session-activity.replies` separately returns the latest committed visible assistant reply as a plain-text excerpt of at most 240 characters plus an ellipsis. It accepts at most 24 visible session IDs, checks membership in the owning desktop, and uses the native Session Controller's bounded backwards history pages. Only text blocks are included; reasoning, tools and attachments are excluded. Empty history, inaccessible sessions and read failures remain distinct. Reads never open an Agent or advance a read cursor. A committed assistant message invalidates the view; no polling or model summarization is involved. Worka's native controller runs with `historyActivation: observe`.
