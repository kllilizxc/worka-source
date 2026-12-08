/** An update candidate must reach its health barrier before optional downloads. */
export async function startRuntimeHost(input: {
  candidate: boolean; updateAgents: () => Promise<void>; start: () => Promise<void>;
  preparePlugins: () => Promise<void>;
  commit: () => Promise<void>; report: (error: unknown) => void;
}) {
  await input.preparePlugins();
  if (!input.candidate) await input.updateAgents();
  await input.start();
  if (input.candidate) {
    await input.commit();
    // The running host keeps its existing agent binary; a later restart selects
    // the newly installed version. Downloads never hold the App health barrier.
    void input.updateAgents().catch(input.report);
  }
}
