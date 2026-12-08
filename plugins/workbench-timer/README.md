# Workbench timer example

This ordinary DSH plugin uses only public `host.components.register` and `@dsh-workbench/runtime`. It has no Worka internal imports, companion fields or server. The timer is represented by a durable deadline, so switching desktops, refreshing and closing a window do not restart it. The page only displays remaining time; it does not run a background countdown task.

At the repository root run `bun scripts/build-component.ts workbench-timer`. Add the absolute path of the plugin's `dist/plugin.js` to DSH patch `insert`. It declares `inject: ['worka']` and registers after Worka is ready. Alternatively run `bun pm pack` in this directory and install the resulting package; its `cordis.patch.yml` supplies a DSH bundle entry. The timer is enabled only in isolated acceptance configuration, not as a default Worka component.

Copy `src/plugin.ts`, `src/view.ts` and `src/index.html` to develop your own component. During development install Worka's bundled `sdk/runtime` as an `@dsh-workbench/runtime` file dependency and bundle the browser entry with Bun/Vite. Backend SDK imports are types only; the built backend does not need a runtime Worka import. Place `view/index.html` and assets next to backend output and publish the whole dist.

Change the component ID to your own stable `plugin/type`. `setup` runs once per Workbench and its returned `close` must clean up owned resources. The backend validates writes; the frontend needs no Worka API token. The example has no due notification or model calls; it verifies state ownership and loading contracts.

The page reads the deadline once, then receives component-state changes and page-recovery notifications via `client.onChange` and rereads the latest value, without two-second polling. Countdown display is computed locally; windows synchronize through the host's shared SSE stream.
