/**
 * In-process sliding-window limiter. Used per API token and per client IP for
 * unauthenticated pairing claims. Best effort on a single process; documented.
 */
export class RateLimiter {
  private readonly windows = new Map<string, number[]>();

  constructor(
    private readonly limitPerMinute: number,
    private readonly now: () => number = Date.now,
  ) {}

  check(key: string): { allowed: boolean; retryAfterSeconds: number } {
    const now = this.now();
    const cutoff = now - 60_000;
    const existing = this.windows.get(key) ?? [];
    const recent = existing.filter((time) => time > cutoff);
    if (recent.length >= this.limitPerMinute) {
      const oldest = recent[0] ?? now;
      this.windows.set(key, recent);
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((oldest + 60_000 - now) / 1000)),
      };
    }
    recent.push(now);
    this.windows.set(key, recent);
    if (this.windows.size > 10_000) this.prune(cutoff);
    return { allowed: true, retryAfterSeconds: 0 };
  }

  private prune(cutoff: number): void {
    for (const [key, times] of this.windows) {
      const recent = times.filter((time) => time > cutoff);
      if (recent.length === 0) this.windows.delete(key);
      else this.windows.set(key, recent);
    }
  }
}
