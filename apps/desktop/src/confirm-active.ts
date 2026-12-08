/** Keep a pending confirmation responsive while the observed work may finish. */
export async function confirmActiveWork(
  isActive: () => Promise<boolean>,
  ask: (signal: AbortSignal) => Promise<boolean>,
  intervalMs = 1000,
): Promise<boolean> {
  if (!await isActive()) return true;
  const controller = new AbortController();
  let finished = false, timer: ReturnType<typeof setTimeout> | undefined;
  const idle = new Promise<{ idle: true }>(resolve => {
    const poll = async () => {
      try {
        if (!await isActive() && !finished) { resolve({ idle: true }); return; }
      } catch { /* An unreadable activity state is not evidence that work finished. */ }
      if (!finished) timer = setTimeout(poll, intervalMs);
    };
    timer = setTimeout(poll, intervalMs);
  });
  try {
    const result = await Promise.race([idle, ask(controller.signal).then(confirmed => ({ confirmed }))]);
    return 'idle' in result || result.confirmed;
  } finally {
    finished = true;
    clearTimeout(timer);
    controller.abort();
  }
}
