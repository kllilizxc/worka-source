/** Keep the recovery journal until both the backup index and failure state are durable. */
export async function finalizeAppRecovery(roundId:string, detail:string, operations:{
  record:(roundId:string)=>Promise<unknown>;
  markFailed:(detail:string)=>Promise<unknown>;
  complete:()=>Promise<unknown>;
  legacy?:()=>void;
}) {
  try { await operations.record(roundId); }
  catch(error) {
    // Older compatible Worka overlays lack this parent-only IPC. Maintenance
    // already wrote the backup receipt; a later capable host can index it.
    if (!(error instanceof Error) || error.message!=='不支持的桌面操作') throw error;
    operations.legacy?.();
  }
  await operations.markFailed(detail);
  await operations.complete();
}
