import { resolve } from "node:path";
import { rm } from "node:fs/promises";
/** Build the standalone SDK example. */
export async function buildComponent(name: string) {
  if (!["workbench-timer"].includes(name))
    throw new Error("Unknown example component");
  const root = resolve(import.meta.dir, "../plugins", name),
    outdir = resolve(root, "dist");
  await rm(outdir, { recursive: true, force: true });
  const backend = await Bun.build({
    entrypoints: [resolve(root, "src/plugin.ts")],
    outdir,
    target: "node",
    packages: "external",
  });
  if (!backend.success)
    throw new AggregateError(backend.logs, "Component backend build failed");
  const view = await Bun.build({
    entrypoints: [resolve(root, "src/index.html")],
    outdir: resolve(outdir, "view"),
    target: "browser",
    minify: true,
  });
  if (!view.success)
    throw new AggregateError(view.logs, "Component view build failed");

}
if (import.meta.main) await buildComponent(process.argv[2]!);
