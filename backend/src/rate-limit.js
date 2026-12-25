/*
 * In-memory fixed-window rate limiter keyed by client IP.
 * Used by the public RPC proxy and state-changing API routes.
 */

export class RateLimiter {
  constructor({
    windowMs = 60_000,
    max = 120,
    now = () => Date.now(),
    maxBuckets = 10_000,
  } = {}) {
    this.windowMs = Math.max(1, Number(windowMs) || 1);
    this.max = Math.max(1, Math.floor(Number(max) || 1));
    this.now = typeof now === "function" ? now : () => Date.now();
    this.maxBuckets = maxBuckets;
    this.buckets = new Map();
  }

  consume(key = "unknown", cost = 1) {
    const weight = Math.max(1, Math.floor(Number(cost) || 1));
    const now = this.now();
    if (this.buckets.size > this.maxBuckets) this.sweep(now);
    let bucket = this.buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + this.windowMs };
      this.buckets.set(key, bucket);
    }
    const allowed = bucket.count + weight <= this.max;
    if (allowed) bucket.count += weight;
    const remaining = Math.max(0, this.max - bucket.count);
    const retryAfterSeconds =
      allowed ? 0 : Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
    return {
      allowed,
      remaining,
      count: bucket.count,
      resetAt: bucket.resetAt,
      retryAfterSeconds,
    };
  }

  sweep(now = this.now()) {
    for (const [key, bucket] of this.buckets) {
      if (bucket.resetAt <= now) this.buckets.delete(key);
    }
    if (this.buckets.size > this.maxBuckets) {
      // Hard cap memory: drop oldest entries (Map preserves insertion order).
      const excess = this.buckets.size - this.maxBuckets;
      let removed = 0;
      for (const key of this.buckets.keys()) {
        this.buckets.delete(key);
        removed += 1;
        if (removed >= excess) break;
      }
    }
  }

  reset() {
    this.buckets.clear();
  }
}

export function clientIp(req) {
  return (
    req.ip ||
    req.socket?.remoteAddress ||
    req.connection?.remoteAddress ||
    "unknown"
  );
}

export function createRateLimit({
  windowMs,
  max,
  now,
  keyGenerator = clientIp,
} = {}) {
  const limiter = new RateLimiter({ windowMs, max, now });
  const middleware = (req, res, next) => {
    const result = limiter.consume(keyGenerator(req));
    res.set("X-RateLimit-Limit", String(limiter.max));
    res.set("X-RateLimit-Remaining", String(result.remaining));
    if (!result.allowed) {
      res.set("Retry-After", String(result.retryAfterSeconds));
      const err = new Error("rate limit exceeded");
      err.status = 429;
      return next(err);
    }
    return next();
  };
  middleware.limiter = limiter;
  return middleware;
}

