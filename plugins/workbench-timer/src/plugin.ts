import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Context } from "@deepseek-ai/cordis";
import type { WorkbenchComponentsHost } from "@dsh-workbench/runtime/internal";
export const name = "worka-timer";
export const inject = ["worka"];
export async function apply(ctx: Context) {
  const host = (
    ctx as unknown as { worka: { components: WorkbenchComponentsHost } }
  ).worka;
  const dispose = await host.components.register({
    id: "example/timer",
    title: "专注计时",
    version: "1",
    sdkVersion: 1,
    view: {
      entry: "index.html",
      assetsRoot: resolve(dirname(fileURLToPath(import.meta.url)), "view"),
    },
    placement: { corner: "bottom-left", width: 220, height: 100 },
    activity: "while-visible",
    setup(component) {
      return {
        queries: { deadline: async () => (await component.state.read<number>("deadline")) ?? 0 },
        async invoke(method, input) {
          if (method === "start") {
            const minutes = Number(input.minutes);
            if (!Number.isFinite(minutes) || minutes < 1 || minutes > 180)
              throw new Error("计时应在 1 到 180 分钟之间");
            const deadline = Date.now() + minutes * 60000;
            await component.state.write("deadline", deadline);
            return deadline;
          }
          if (method === "stop") {
            await component.state.write("deadline", 0);
            return 0;
          }
          throw new Error("未知计时动作");
        },
        close() {},
      };
    },
  });
  ctx.effect(() => dispose);
}
