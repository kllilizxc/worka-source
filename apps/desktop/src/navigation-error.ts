/** A superseded or explicitly stopped Electron navigation is not a load failure. */
export function isAbortedDesktopNavigation(error:unknown) {
  if (!(error instanceof Error)) return false;
  const details=error as Error & {code?:unknown;errno?:unknown};
  return details.code==='ERR_ABORTED' || details.errno===-3 || /^ERR_ABORTED \(-3\) loading /.test(error.message);
}
