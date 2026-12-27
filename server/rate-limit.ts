/**
 * In-memory rate limiting.
 *
 * A single Map keyed by bucket, with a rolling reset. This is per-process, so
 * it protects a single instance (which is what a small VPS store runs) but is
 * not shared across replicas — move this to Redis if you ever scale out.
 *
 * The important semantic: callers should only record a *failure*. Counting
 * successes punishes legitimate traffic, which is how a real owner ended up
 * locked out of password recovery on the first version of this.
 */

const buckets = new Map<string, { count: number; resetAt: number }>();

/** Records a failed attempt and reports whether the bucket is now over. */
export const recordFailure = (bucket: string, limit: number, windowMs: number): boolean => {
  const now = Date.now();
  const entry = buckets.get(bucket);
  if (!entry || entry.resetAt < now) {
    buckets.set(bucket, { count: 1, resetAt: now + windowMs });
    return false;
  }
  entry.count += 1;
  return entry.count > limit;
};

/** Reports whether a bucket is already over its limit, without counting. */
export const isLimited = (bucket: string, limit: number): boolean => {
  const entry = buckets.get(bucket);
  if (!entry) return false;
  return Date.now() < entry.resetAt && entry.count > limit;
};

/** Clears a bucket after a legitimate success. */
export const clear = (bucket: string): void => {
  buckets.delete(bucket);
};

/** Remaining milliseconds before the bucket resets, or 0 when it is not limited. */
export const retryAfterMs = (bucket: string, limit: number): number => {
  const entry = buckets.get(bucket);
  if (!entry || Date.now() >= entry.resetAt || entry.count <= limit) return 0;
  return Math.max(0, entry.resetAt - Date.now());
};

/**
 * Guard for a mutating endpoint. Checks first (free) and only consumes a slot
 * when `onSuccess` reports a failure, so correct traffic is never throttled.
 */
export const guard = (
  req: { ip?: string },
  opts: { key: string; limit: number; windowMs: number; userId?: string }
): { limited: boolean; retryAfterSeconds: number } => {
  const bucket = `${opts.key}:${opts.userId ? `u:${opts.userId}` : `ip:${req.ip || 'unknown'}`}`;
  if (isLimited(bucket, opts.limit)) {
    return { limited: true, retryAfterSeconds: Math.ceil(retryAfterMs(bucket, opts.limit) / 1000) };
  }
  return { limited: false, retryAfterSeconds: 0 };
};

/** Same as `guard`, but reports a failure too — for routes that can be abused by
 *  simply repeating a successful call. */
export const guardEveryCall = (
  req: { ip?: string },
  opts: { key: string; limit: number; windowMs: number; userId?: string }
): { limited: boolean; retryAfterSeconds: number } => {
  const bucket = `${opts.key}:${opts.userId ? `u:${opts.userId}` : `ip:${req.ip || 'unknown'}`}`;
  if (recordFailure(bucket, opts.limit, opts.windowMs)) {
    return { limited: true, retryAfterSeconds: Math.ceil(retryAfterMs(bucket, opts.limit) / 1000) };
  }
  return { limited: false, retryAfterSeconds: 0 };
};

// Housekeeping so the Map cannot grow without bound.
setInterval(() => {
  const now = Date.now();
  for (const [key, value] of buckets) if (value.resetAt < now) buckets.delete(key);
}, 60_000).unref();
