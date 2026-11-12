// Simple in-memory token bucket (per process). Good enough for one server; use Redis if you scale out.
export class RateLimiter {
  private buckets = new Map<string, { tokens: number; at: number }>();

  /** Returns true if allowed. `perMinute` = sustained rate, also the burst size. */
  take(key: string, perMinute: number, now = Date.now()): boolean {
    const b = this.buckets.get(key) ?? { tokens: perMinute, at: now };
    b.tokens = Math.min(perMinute, b.tokens + ((now - b.at) / 60_000) * perMinute);
    b.at = now;
    if (b.tokens < 1) {
      this.buckets.set(key, b);
      return false;
    }
    b.tokens -= 1;
    this.buckets.set(key, b);
    if (this.buckets.size > 50_000) this.sweep(now);
    return true;
  }

  private sweep(now: number) {
    for (const [k, b] of this.buckets) if (now - b.at > 10 * 60_000) this.buckets.delete(k);
  }
}
