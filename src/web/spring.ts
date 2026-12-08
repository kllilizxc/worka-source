/** Damped spring used for interruptible surface motion; retargeting keeps the live position. */
export class Spring {
  x: number; v = 0; t: number;
  private k = 0; private c = 0;
  constructor(x = 0, options: { response?: number; damping?: number } = {}) { this.x = x; this.t = x; this.tune(options); }
  tune({ response = 0.5, damping = 0.86 }: { response?: number; damping?: number } = {}) {
    const w = (2 * Math.PI) / response; this.k = w * w; this.c = 2 * damping * w; return this;
  }
  step(dt: number) {
    const n = Math.max(1, Math.ceil(dt * 240)), h = dt / n;
    for (let i = 0; i < n; i++) { this.v += (-this.k * (this.x - this.t) - this.c * this.v) * h; this.x += this.v * h; }
  }
  settled(epsilon = 0.001) { return Math.abs(this.x - this.t) < epsilon && Math.abs(this.v) < epsilon * 12; }
  snap() { this.x = this.t; this.v = 0; }
}
