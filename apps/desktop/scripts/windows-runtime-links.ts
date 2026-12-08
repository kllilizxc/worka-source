import { auditRuntimeLinks as auditLinks, copyRuntimePayload } from './runtime-payload.mjs';

/** npm's build-time junctions must stay inside the prepared runtime. */
export async function auditRuntimeLinks(runtime: string) {
  await auditLinks(runtime, { allowAbsoluteLinks: true });
}

/** Materialize only the packaged copy, after all edition and manifest changes.
 * The frozen preparation tree retains its exact inputs for subsequent builds. */
export async function copyWindowsRuntime(runtime: string, destination: string) {
  // The shared copier audits containment and cycles before dereferencing.
  return copyRuntimePayload(runtime, destination, { dereference: true });
}
