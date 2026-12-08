# Desktop verification history

This record was moved from the verification limits section of [Desktops and templates](../desktops.md). It describes historical behavior and does not establish current surface limits.

Focused tests covered migration reentry, ownership isolation, in-flight work during archive, restore skipping missed schedules, template-reference validation, failed-import cleanup, independent instances, export boundaries and real Git branch/directory and externally pinned-version resolution.

A browser checked five desktops × 20 notes on an isolated data copy. After 50 consecutive switches, sampling after garbage collection every ten: 20 current cards, eight current-viewport iframes, 582 host DOM nodes and 369 listeners did not accumulate with switches. These figures are for that fixed test viewport, not memory or latency guarantees for all note types. A separate check found at most three of four requested retained details and stable iframe startup identities across desktop switches under the then-current policy.
