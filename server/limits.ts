/**
 * Fixed-window counter per key (an IP address, usually).
 * `hit` records one event and returns 0 when it is allowed, otherwise the
 * number of seconds until the window resets.
 */
export function createRateLimiter(limit: number, windowMs: number, now: () => number = Date.now) {
  const windows = new Map<string, { count: number; resetAt: number }>();

  function live(key: string): { count: number; resetAt: number } {
    const t = now();
    const current = windows.get(key);
    if (current && current.resetAt > t) return current;
    if (windows.size > 5000) {
      for (const [k, w] of windows) if (w.resetAt <= t) windows.delete(k);
    }
    const fresh = { count: 0, resetAt: t + windowMs };
    windows.set(key, fresh);
    return fresh;
  }
  const waitFor = (w: { resetAt: number }) => Math.max(1, Math.ceil((w.resetAt - now()) / 1000));

  return {
    hit(key: string): number {
      const w = live(key);
      if (w.count >= limit) return waitFor(w);
      w.count += 1;
      return 0;
    },
    /** Seconds left on an active block, without recording a new event. */
    blockedFor(key: string): number {
      const w = windows.get(key);
      return w && w.resetAt > now() && w.count >= limit ? waitFor(w) : 0;
    },
    clear(key: string): void {
      windows.delete(key);
    },
  };
}

export type RateLimiter = ReturnType<typeof createRateLimiter>;

/** Runs at most `max` tasks at once; the rest wait their turn in order. */
export function createSemaphore(max: number) {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async function run<T>(task: () => Promise<T>): Promise<T> {
    // A finishing task hands its slot straight to the next waiter.
    if (active >= max) await new Promise<void>((resolve) => waiting.push(resolve));
    else active += 1;
    try {
      return await task();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active -= 1;
    }
  };
}
