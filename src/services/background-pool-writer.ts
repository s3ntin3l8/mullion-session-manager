import type { BackgroundPoolLimits } from "./scope/types.js";

// One change of the background pool's limits at a time, and only the newest: a
// value that arrives while one is being applied replaces the waiting one.

interface Waiting {
  limits: BackgroundPoolLimits;
  done: Array<{ resolve: () => void; reject: (err: unknown) => void }>;
}

const sameLimits = (a: BackgroundPoolLimits | null, b: BackgroundPoolLimits): boolean =>
  a !== null && a.cpuQuotaPercent === b.cpuQuotaPercent && a.memoryHighBytes === b.memoryHighBytes;

export class BackgroundPoolWriter {
  /** What the pool is known to have; null before the first change and after a failed one. */
  private applied: BackgroundPoolLimits | null = null;
  private waiting: Waiting | null = null;
  private running = false;

  constructor(private readonly apply: (limits: BackgroundPoolLimits) => Promise<void>) {}

  /**
   * Resolves once the pool has these limits, or newer ones; rejects when they
   * could not be applied. Unchanged limits are not applied again. With nothing
   * under way, `apply` is called before this returns.
   */
  write(limits: BackgroundPoolLimits): Promise<void> {
    if (!this.running && sameLimits(this.applied, limits)) return Promise.resolve();
    const waiting = (this.waiting ??= { limits, done: [] });
    waiting.limits = limits;
    const outcome = new Promise<void>((resolve, reject) => waiting.done.push({ resolve, reject }));
    if (!this.running) void this.drain();
    return outcome;
  }

  private async drain(): Promise<void> {
    this.running = true;
    while (this.waiting) {
      const { limits, done } = this.waiting;
      this.waiting = null;
      try {
        if (!sameLimits(this.applied, limits)) {
          this.applied = null;
          await this.apply(limits);
          this.applied = limits;
        }
        for (const waiter of done) waiter.resolve();
      } catch (err) {
        for (const waiter of done) waiter.reject(err);
      }
    }
    this.running = false;
  }
}
