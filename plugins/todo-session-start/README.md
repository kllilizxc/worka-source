# Todo session activity provider

This optional provider reports native conversation activity to the owning note and forwards observed turn starts to its `sessionStarted` mutation. The mutation owns task changes and revision checks; a conversation ending does not complete a task.

It observes DSH Agent status and session events; it neither reads nor injects the session controller. Its DSH peers declare the tested host contracts, independently of Worka's own controller integration. The general session-activity provider also reads replies through the controller and retains that separate dependency.

Build with `bun run build`, then freeze the compiled package using Worka's provider publication tools with capability `todo-session-start`. Notes declare the resulting pinned provider source in their protocol 2 publication manifest. This provider is installed through the managed extension path.

`extension.todo-session-start.activity` accepts at most 100 session IDs per read and checks the caller's desktop. A note should use one query for its currently loaded cards, deduplicate session IDs and read provider chunks sequentially. Rendering one retained query per card can exhaust display capacity.
