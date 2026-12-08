import { createWorkbenchComponentClient } from "@dsh-workbench/runtime/internal";
const client = createWorkbenchComponentClient();
let deadline = 0;
const output = document.querySelector<HTMLOutputElement>("#time")!;
let resourceError: string | undefined;
void client.resources.subscribe<number>({ name: "deadline", input: {} }, snapshot => {
  if (snapshot.data !== undefined) deadline = snapshot.data;
  resourceError = snapshot.error;
}).catch(error => { resourceError = String(error); });
document.querySelector("#start")!.addEventListener("click", async () => {
  deadline = await client.request("start", {
    minutes: Number(
      document.querySelector<HTMLInputElement>("#minutes")!.value,
    ),
  });
});
document.querySelector("#stop")!.addEventListener("click", async () => {
  deadline = await client.request("stop");
});
setInterval(() => {
  if (resourceError) { output.textContent = resourceError; return; }
  const remaining = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
  output.textContent = deadline
    ? remaining
      ? `${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, "0")}`
      : "时间到了"
    : "未开始";
}, 250);
