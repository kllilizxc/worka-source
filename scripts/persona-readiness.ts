/** Require the authenticated business API, not merely the static Web page. */
export async function personaReady(info: { url: string; token: string; protocolVersion: number; runtimeRoot: string }, port: number, root: string, request: typeof fetch = fetch): Promise<boolean> {
  const url = new URL(info.url);
  if (info.runtimeRoot !== root || url.origin !== `http://127.0.0.1:${port}` || url.pathname !== '/workbench/api' || typeof info.token !== 'string' || !info.token) return false;
  const response = await request(`http://127.0.0.1:${port}/workbench/`, { signal: AbortSignal.timeout(2000) });
  if (!response.ok) return false;
  const ready = await request(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-workbench-token': info.token },
    body: JSON.stringify({ protocolVersion: info.protocolVersion, method: 'desktop.list', input: {} }), signal: AbortSignal.timeout(2000) });
  const body = await ready.json() as { ok?: boolean };
  return ready.ok && body.ok === true;
}

/** The launcher can exit before its child has released the listener. Never kill an unknown holder. */
export async function waitForPersonaPortRelease(port: number, listening: (port: number) => boolean, sleep: (ms: number) => Promise<unknown>, attempts = 40): Promise<void> {
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (!listening(port)) return;
    await sleep(250);
  }
  if (listening(port)) throw new Error(`Port ${port} remained in use after stopping the persona instance`);
}

/** A build may outlast startup; wait for readiness, process exit, or explicit cancellation. */
export async function waitForPersonaHost(running: () => boolean, ready: () => Promise<boolean>, sleep: (ms: number) => Promise<unknown>, signal: AbortSignal): Promise<void> {
  for (;;) {
    if (signal.aborted) throw new Error('Host startup cancelled');
    if (!running()) throw new Error('Host exited');
    const isReady = await ready();
    if (signal.aborted) throw new Error('Host startup cancelled');
    if (isReady) return;
    await sleep(250);
  }
}
