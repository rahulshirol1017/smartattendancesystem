import { NextFunction, Request, Response } from 'express';
import { getRedisClient, isRedisReady } from './redisCache.ts';

/**
 * Distributed Sliding-Window Rate Limiter (Redis-backed across instances, in-memory fallback)
 *
 * Keys by bucket + client IP (and optionally authenticated user ID) so limits remain
 * consistent across horizontally scaled instances without penalizing shared campus Wi-Fi users.
 */

interface BucketEntry {
  timestamps: number[];
}

export function createRateLimiter(options: {
  windowMs: number;
  maxRequests: number;
  bucketName: string;
  keyByUser?: boolean;
}) {
  const store = new Map<string, BucketEntry>();
  const windowSec = Math.max(1, Math.ceil(options.windowMs / 1000));

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const now = Date.now();
    const cutoff = now - options.windowMs;
    const ip =
      req.ip ||
      (typeof req.headers['x-forwarded-for'] === 'string'
        ? req.headers['x-forwarded-for'].split(',')[0].trim()
        : '') ||
      req.socket.remoteAddress ||
      'unknown';
    const userId = options.keyByUser
      ? (req as { user?: { id?: string } }).user?.id || ''
      : '';
    const principal = userId ? `u:${userId}` : `ip:${ip}`;
    const key = `${options.bucketName}:${principal}`;

    // Try shared Redis fixed/sliding bucket first for horizontal scaling
    const redis = getRedisClient();
    if (redis && isRedisReady()) {
      try {
        const redisKey = `vtu:rl:${key}`;
        const count = await redis.incr(redisKey);
        if (count === 1) {
          await redis.expire(redisKey, windowSec);
        }
        res.setHeader('X-RateLimit-Limit', String(options.maxRequests));
        res.setHeader('X-RateLimit-Remaining', String(Math.max(0, options.maxRequests - count)));
        if (count > options.maxRequests) {
          const ttl = await redis.ttl(redisKey);
          const retryAfterSec = Math.max(1, ttl > 0 ? ttl : windowSec);
          res.setHeader('Retry-After', String(retryAfterSec));
          res.status(429).json({
            error: `Rate limit exceeded for ${options.bucketName}. Retry in ${retryAfterSec}s.`,
            code: 'RATE_LIMIT_EXCEEDED',
          });
          return;
        }
        next();
        return;
      } catch {
        // Fall through gracefully to in-memory bucket
      }
    }

    let entry = store.get(key);
    if (!entry) {
      entry = { timestamps: [] };
      store.set(key, entry);
    }

    entry.timestamps = entry.timestamps.filter((t) => t > cutoff);
    res.setHeader('X-RateLimit-Limit', String(options.maxRequests));
    res.setHeader('X-RateLimit-Remaining', String(Math.max(0, options.maxRequests - entry.timestamps.length - 1)));

    if (entry.timestamps.length >= options.maxRequests) {
      const oldest = entry.timestamps[0] || now;
      const retryAfterSec = Math.max(1, Math.ceil((oldest + options.windowMs - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      res.status(429).json({
        error: `Rate limit exceeded for ${options.bucketName}. Retry in ${retryAfterSec}s.`,
        code: 'RATE_LIMIT_EXCEEDED',
      });
      return;
    }

    entry.timestamps.push(now);

    if (store.size > 5000) {
      for (const [k, v] of store.entries()) {
        v.timestamps = v.timestamps.filter((t) => t > cutoff);
        if (v.timestamps.length === 0) store.delete(k);
      }
    }

    next();
  };
}
