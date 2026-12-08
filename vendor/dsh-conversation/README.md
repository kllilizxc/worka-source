# Native conversation extension

Pinned upstream: DeepSeek Harness `639ed015397290b3745d163aafe02ffee4aa3f84`, package `@deepseek-ai/dsh-client-ui-conversation` 0.2.0-rc.2. The MIT license is retained. `upstream-sha256.json` records the original source bytes before local edits.

This copy provides a maintained submit-admission extension while retaining the native editor, message rendering, uploads, queue/steer policy and interaction takeovers. `ComposerAdmissionRegistry.capture` synchronously selects one owner at the original composer submit gesture, before asynchronous reference serialization and attachment preparation. The shell carries that capture with the native attempt; even an absent owner stays absent for that attempt. The selected callback receives the native request ID, session, text, serialized content, mode and cancellation signal. No matching owner uses the original prompt path. Multiple owners fail before admission. Rejection or exception abandons the local optimistic echo; the original composer remains responsible for draft restoration.

Local changes include the admission contract, its invocation in `ConversationController.sendSession`, exports, and nullable React ref annotations for Worka's React types. The public `conversation.content` factory also accepts `composerPlacement: 'fixed'`, which keeps the same composer and elected takeover outside the message scroller across embedded/window presentation changes. Wheel forwarding and viewport measurements follow that sibling scroller. Cordis 4.0.4 and Schemastery 3.18.4 match the upstream published package requirements.

Locale and view-registration refreshes retain the live `SessionBinding` identity. A withdrawn generation is removed before asynchronous scope cleanup finishes, so refresh cannot reopen a released session or act on a replacement session through an old binding. Disposing the client also clears this refresh set synchronously.

Draft checkpoints and failed-send recovery materialize the resident input and await its initial attachment-restoration barrier before taking a snapshot. The barrier exists even before the deferred attachment binding registers with the controller. Scope and input identities are checked again after restoration; a retired scope cannot save an empty or replacement rail. IndexedDB read and revision guards still reject unread drafts and preserve conflicting bytes.

The optional input-state `draftTransferPending` flag exposes in-flight detached text and attachment-only sends without changing the editor's optimistic plain phase. Draft continuation waits for that flag to clear as well as the ordinary phase guard, so a committed host switch cannot strand navigation while its initiating prompt is still awaiting a queue receipt. The optional `draftSuspended` flag exposes when `suspendDraft()` has frozen a plain draft with no occurrences for a transport/workbench checkpoint while keeping `phase: 'adjudicating'` for edit/submit guards.

The embedded composer's resident More toolbar settles its intrinsic layout once per toggle. Row translations and a local clip preserve the opening/closing movement and rapid reversals without streaming intermediate heights to the host's material, reveal or message viewport. The native binding reports the target dimensions and options visibility together; the host animates its matching material locally. Collapsed options remain inert, and reduced motion switches directly. Choosing one of the host's options closes the toolbar in the same gesture; the host waits for that collapse before moving the composer for a new conversation.

The embedded main row exposes `data-composer-actions` on the complete trailing control group. Worka widens the actual composer seat with its decorative input surface, so the editor's wrapping and hit area grow while annotation, options, activity, stop and send retain their spacing when a primary control or session binding changes.

Conversation actions and their consuming slots share the plugin's fiber. The controller is constructed before the source roster and composer registrations, and slot factories retain that controller directly. A separately scheduled child plugin must not leave a published composer waiting for its service during initial load or plugin restart.

Build with `bun scripts/build-conversation-extension.ts`; typecheck with `bun x tsc --noEmit -p tsconfig.conversation-extension.json`. The build emits `dist/native-conversation` with the original module-table identity, host half, browser factory, manifest, license and source fingerprint inventory. Shared browser platform modules remain external; the build rejects undeclared DSH runtime imports.

The existing event registry also accepts pure display projections. Location data is projected before View builders, turn-tail and copy consumers read it; final View nodes pass through the same boundary for hidden host context rows. Original events, Definition state and model input remain unchanged. Session-owned assembler contexts carry their immutable Session identity, and projection subscriptions rebuild materialized display data when authoritative Host facts arrive. This permits bounded history to wait for per-turn origin metadata rather than briefly exposing private Home notebook text or guessing from the currently selected Home.

The regular Worka build creates this artifact. The Worka bundle disables the stock ui-conversation entry and loads the packaged copy through the host's public Include subtree (`@realiz3r/worka/native-conversation`); its relative leaf resolves against the bundled canonical package manifest. The registry also exposes observable supplemental-content eligibility to the existing input shell and send button; no synthetic draft text is inserted. Empty-text submissions reuse the native attachment-only admission lane. Worka now registers an admission provider and parent save guard, with same-tab request journaling and receipt-only recovery. Child admission uses the native subagent endpoint and server-owned parent relationship, including image delivery and queue/steer. Ordinary files retain the upstream rejection rule and are refused before request journaling. Installed-host/browser acceptance remains outstanding. Isolated Node loader activation and module identity are covered by the integration regression. Two active sources for the same package are invalid in DSH. A successful build alone does not prove installed-host or browser behavior.

## Additive 0.2.1 text providers

The `userText` registry, document evaluator, default rules and
`conversation.user.text` factory are ported from official commit
`d1b9c0406783051f53587719372489aa0a9d76ac`. They restore the public registration
contract used by Skill, Secret Mask and Goal, retaining the maintained composer
and queue behavior. Copied-file hashes and adapted-file names are recorded in
`upstream-additions.json`; the original baseline remains in `upstream-sha256.json`.

The event registry, assembler, location index and event-definition contract now
also use the same official 0.2.1 commit. Registration accepts both callable
matchers and event-type tables, normalizes their receiver binding and preserves
exclusive target claims. These files matched the pristine earlier baseline
before replacement; Worka's composer and draft extensions remain separate.
