/** Serve local note documents from the other loopback alias so they can keep
 * their own storage and forms while the workbench retains its API credential. */
export function isolatedViewHostName(current: string): string | undefined {
  if (current === "localhost") return "127.0.0.1";
  if (current === "127.0.0.1" || current === "::1" || current === "[::1]") return "localhost";
  return undefined;
}
