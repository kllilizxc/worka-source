# DSH 0.2.1-rc.5 compatibility

The maintained source baseline and previous additive ports remain recorded in
`upstream-sha256.json` and `upstream-additions.json`. This compatibility change
does not claim a complete source rebase.

The native Workspace and entry-customization plugins call the public
`conversation.input.requestDraftInitialization` contract. Its binding validation,
keep/replace/append policies and append-paragraph editor behavior are adapted
from the official [0.2.1-rc.5 source](https://github.com/deepseek-ai/deepseek-harness/tree/31cfe2aafead959a4dbd9d8cfaae258eb28a19fd/packages/client/ui-conversation).
Worka retains its own text persistence, attachment owners, submit admission and
suspension. Suspended, composing, disposed and in-flight drafts reject changes.
Appending preserves reference chips; replacing removes them even when the plain
text is unchanged. Neither operation discards attachments.

The resident input imports saved text through Worka's existing persistence owner
before the first lookup returns. A later React mount mirrors that current input
rather than reapplying old saved text, preserving explicit pre-mount clears and
new-task prompts. Focused regressions cover the real Lexical editor and retained
binding path without a model request; browser acceptance remains separate.

Message-submission snapshots also carry the new native `is_new_session` analytics
field and optional built-in preset category. Facts are captured at submission,
not reread after asynchronous admission. Custom preset names map to `other` and
are not sent as identifiers. The analytics sink and its existing opt-in policy
are unchanged.

Draft continuation (`continueDraft`) awaits `input.attachmentsReady` before reading
or suspending a lazily materialized predecessor shell, settles empty predecessor
drafts directly to a continuation receipt without touching destination input, and
preserves newer drafts already present on closed intermediate lineage hops while
keeping strict conflict detection for the active destination session. Cold
continuation inspection (`hasContinuationDraftCandidate`) checks local text and
attachment draft storage before opening uncatalogued predecessor sessions over
remote connections.
