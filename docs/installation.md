# Install Worka

## Worka Desktop

No public Desktop release is currently accessible. Until one is published, [build the app from source](../apps/desktop/README.md). Builds target **macOS Apple Silicon** and **Windows x64 preview**. Install and open the app, choose a blank or official desktop, and connect a model when needed. Node, Bun and DSH are included; no separate installation of them is required.

macOS preview builds may be unsigned and not notarized; macOS may require you to allow the app in Privacy & Security. Windows builds are previews: whole-app automatic updates are not supported. See the [Desktop guide](../apps/desktop/README.md) for platform and build details.

Desktop maintains its own profile and data. It does not automatically import an existing DSH Web profile. Closing the window leaves the app running; quit Worka to stop its host. Background work also stops while the computer sleeps.

### Models and extensions

Use the model connection dialog, or **Personal and settings → Models**, to configure an official DSH provider or connect an existing official Codex or Claude client login. DSH owns the provider configuration and credentials. Available authentication methods depend on the installed DSH version. Existing conversations keep their original backend and model selection.

To install an independent note, ask an agent to install it from its repository URL. The agent must check the repository's prerequisites, plugin installation instructions and `worka.json`, then activate and verify the note. Private repositories, external services and extension-specific tools require the user's own access and setup. A package being installed does not by itself establish that its integration works. Start with a note that does not require an account.

### Updates

Use the Updates panel for supported updates. Desktop whole-app updates require an embedded signed update source; a preview or app without that source needs a manual installation of an official updater-enabled app. Quit Worka before replacing an app. See [updates](updates.md) for backup, recovery and update behavior.

## Advanced: add Worka to an existing DSH host

Use a working DSH Web profile with Node.js 24+, Bun 1.4.4+ and DSH **0.2.1-rc.5**, the supported baseline. Install and launch with the same user, DSH home and profile. The examples use `web`; replace it with your profile name. Configure a supported model provider in that profile using DSH's own setup flow.

```sh
dsh plugin --profile web add @realiz3r/worka@latest --save-exact
dsh --profile web
```

Worka ships the pinned DSH SQLite backend through its own `@realiz3r/worka/storage-sqlite` export. The running DSH host provides the storage service. See [first install and first delivery](verification/newcomer.md) for the repeatable acceptance commands.

Open `/workbench/` on the same authenticated DSH address, or use the Worka entry in its header. A new profile may need the Web services described by the [DSH documentation](https://github.com/deepseek-ai/deepseek-harness). Worka does not listen on a separate port.

To install a source build, run `bun install --frozen-lockfile` and `bun run pack`, then install the resulting archive into the same profile. Include its SHA-256 in the archive filename and retain the archive while the profile references it. See [Contributing](../CONTRIBUTING.md) for package and disposable-profile verification.

### Optional conversation backends

For Codex, install [relay-dsh-plugin-codex](https://github.com/yangbobo2021/relay-dsh-plugin-codex) while DSH is stopped, and sign in with the official Codex client on the same machine. The `main` source tracks its current revision; review it before installing.

```sh
dsh plugin --profile web add github:yangbobo2021/relay-dsh-plugin-codex#main
```

For Claude Code, install [relay-dsh-plugin-claude](https://github.com/yangbobo2021/relay-dsh-plugin-claude) and sign in with the official Claude client on the host. Consult the plugin's requirements and compatibility guidance before installation.

```sh
dsh plugin --profile web add relay-dsh-plugin-claude@latest --save-exact
```

Restart DSH and select the provider for a new session. Existing sessions retain their backend. Follow the provider's own setup and verification instructions; do not paste credentials into a conversation.

### Maintain an existing Web installation

Let active work finish, stop DSH and back up the actual data root, SQLite database and profile. Update the installed plugins as needed in the same DSH home and profile, restart, then verify conversations, tools, notes and persistent data:

```sh
dsh plugin --profile web update @realiz3r/worka
```

Do not upgrade DSH at the same time without checking compatibility. Note source updates are separate from host updates and should preserve business state and local edits. `--save-exact` records the resolved version on installation; `latest` is resolved only when installing or updating.

If an older profile still uses `@dsh-workbench/plugin`, stop and back it up first. Upgrade dependent extensions to versions compatible with `@realiz3r/worka`, then remove the old package and add the new one in the same profile. Preserve the `workbench` and `workbench-sqlite` IDs, data root, SQLite path and workspace root. Do not run two hosts against the same database. Verify the desktop, notes, links and history; restore the matching profile and data backup if a rollback is required.

### Owner remote access

For browser access from another device, use Worka's owner pairing and relay. See [remote access](remote-access-and-live-sharing.md) for its current security and sharing contract.
