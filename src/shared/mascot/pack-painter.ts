import type { MascotRemotePainter } from './renderer';

/** A pack gets longer to answer while its module is first loading. */
const WATCHDOG_MS = 1500, FIRST_ANSWER_MS = 6000;
type Frame = Parameters<MascotRemotePainter['draw']>[1];

/**
 * One module worker per pack and browsing context. Native reply skins and host
 * mascot views use this same ownership and watchdog implementation. Workers get
 * only canvases and plain draw state, never message content or user data.
 */
export class PackPainter implements MascotRemotePainter {
  private worker?: Worker;
  private ready = false;
  private seq = 0;
  private answered = 0;
  private views = 0;
  private watchdog?: ReturnType<typeof setTimeout>;
  failed = false;
  constructor(private readonly url: string, private readonly onFail: () => void,
    private readonly create: (url: string) => Worker = url => new Worker(url, { type: 'module', name: 'mascot-pack' }),
    private readonly limits = { answer: WATCHDOG_MS, firstAnswer: FIRST_ANSWER_MS }) {}

  private start(): Worker | undefined {
    if (this.worker || this.failed) return this.worker;
    try {
      const worker = this.create(this.url);
      worker.onmessage = event => {
        const message = event.data as { type?: unknown; seq?: unknown };
        if (message?.type === 'ready') this.ready = true;
        if (message?.type === 'drawn' && typeof message.seq === 'number') this.answered = Math.max(this.answered, message.seq);
      };
      worker.onerror = () => this.fail();
      worker.onmessageerror = () => this.fail();
      this.worker = worker;
    } catch { this.fail(); }
    return this.worker;
  }

  attach(canvas: HTMLCanvasElement): string {
    const key = `view-${++this.views}`;
    const worker = this.start();
    if (!worker) return key;
    try {
      const offscreen = canvas.transferControlToOffscreen();
      worker.postMessage({ type: 'attach', key, canvas: offscreen }, [offscreen]);
    } catch { this.fail(); }
    return key;
  }

  detach(key: string): void { this.worker?.postMessage({ type: 'detach', key }); }

  draw(key: string, frame: Frame): void {
    const worker = this.start();
    if (!worker) return;
    const seq = ++this.seq;
    try { worker.postMessage({ type: 'draw', key, seq, ...frame, state: { ...frame.state, tone: { ...frame.state.tone } } }); }
    catch { this.fail(); return; }
    this.arm();
  }

  private arm(): void {
    if (this.watchdog) return;
    const expected = this.seq;
    this.watchdog = setTimeout(() => {
      this.watchdog = undefined;
      if (this.answered < expected) this.fail();
      else if (this.answered < this.seq) this.arm();
    }, this.ready ? this.limits.answer : this.limits.firstAnswer);
  }

  fail(): void {
    if (this.failed) return;
    this.failed = true;
    this.dispose();
    this.onFail();
  }

  dispose(): void {
    clearTimeout(this.watchdog);
    this.watchdog = undefined;
    this.worker?.terminate();
    this.worker = undefined;
  }
}
