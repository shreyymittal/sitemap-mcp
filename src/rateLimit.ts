// A fixed-window rate limit per visitor address, kept in memory.
//
// On Cloudflare Workers memory is per isolate, so this limits each isolate, not the whole deployment. That
// is enough to stop one browser hammering the server. For a hard global limit, put Cloudflare's rate limiting
// rule (or its Rate Limiting binding) in front of the route; the README shows how.

export interface RateLimit {
  take(key: string, now?: number): { ok: true } | { ok: false; retryAfterSeconds: number };
}

export function createRateLimit({ limit, windowMs, maxKeys = 10_000 }: { limit: number; windowMs: number; maxKeys?: number }): RateLimit {
  const windows = new Map<string, { start: number; count: number }>();
  return {
    take(key, now = Date.now()) {
      let entry = windows.get(key);
      if (!entry || now - entry.start >= windowMs) {
        if (windows.size >= maxKeys) {
          // Drop expired windows first, then the oldest one, so memory stays bounded.
          for (const [k, w] of windows) if (now - w.start >= windowMs) windows.delete(k);
          if (windows.size >= maxKeys) windows.delete(windows.keys().next().value!);
        }
        entry = { start: now, count: 0 };
        windows.set(key, entry);
      }
      entry.count += 1;
      if (entry.count > limit) {
        return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((entry.start + windowMs - now) / 1000)) };
      }
      return { ok: true };
    },
  };
}
