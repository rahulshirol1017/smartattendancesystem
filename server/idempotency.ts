import crypto from 'crypto';
import { NextFunction, Request, Response } from 'express';
import { logger } from './logger.ts';
import { getRedisClient, isRedisReady } from './redisCache.ts';

/**
 * Idempotency-Key Middleware (Shared via Redis across instances, in-memory fallback)
 *
 * - Reads `Idempotency-Key` header (alphanumeric/dash/underscore, 8–128 chars).
 * - Uses atomic `SET NX EX` so concurrent identical requests cannot double-execute.
 * - Replays the cached HTTP status + JSON body with `X-Idempotent-Replay: true`.
 * - Never blocks legitimate requests that omit the header (DB unique indexes still guard duplicates).
 */

interface CachedIdempotentResponse {
  status: 'in_flight' | 'completed';
  statusCode?: number;
  body?: unknown;
  createdAt: number;
  expiresAt: number;
}

const DEFAULT_TTL_SEC = 24 * 60 * 60; // 24 hours
const IN_FLIGHT_TTL_SEC = 60;
const memoryStore = new Map<string, CachedIdempotentResponse>();

function pruneMemory(): void {
  if (memoryStore.size < 2000) return;
  const now = Date.now();
  for (const [k, v] of memoryStore.entries()) {
    if (v.expiresAt <= now) memoryStore.delete(k);
  }
}

export function idempotencyMiddleware(options?: {
  scope?: string;
  ttlSeconds?: number;
}) {
  const scope = options?.scope || 'mutation';
  const ttlSec = options?.ttlSeconds ?? DEFAULT_TTL_SEC;

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const rawKey = typeof req.headers['idempotency-key'] === 'string'
      ? req.headers['idempotency-key'].trim()
      : '';
    if (!rawKey) {
      next();
      return;
    }

    if (!/^[A-Za-z0-9._:-]{8,128}$/.test(rawKey)) {
      res.status(400).json({
        error: 'Invalid Idempotency-Key header format (8–128 alphanumeric/._:- characters).',
      });
      return;
    }

    const userId = (req as { user?: { id?: string } }).user?.id || 'anon';
    const keyHash = crypto
      .createHash('sha256')
      .update(`${scope}:${req.method}:${req.path}:${userId}:${rawKey}`)
      .digest('hex')
      .slice(0, 32);
    const redisKey = `vtu:idem:${keyHash}`;

    try {
      const redis = getRedisClient();
      if (redis && isRedisReady()) {
        const placeholder: CachedIdempotentResponse = {
          status: 'in_flight',
          createdAt: Date.now(),
          expiresAt: Date.now() + IN_FLIGHT_TTL_SEC * 1000,
        };
        const acquired = await redis.set(redisKey, JSON.stringify(placeholder), {
          NX: true,
          EX: IN_FLIGHT_TTL_SEC,
        });

        if (acquired !== 'OK') {
          const existingRaw = await redis.get(redisKey);
          if (existingRaw) {
            const parsed = JSON.parse(existingRaw) as CachedIdempotentResponse;
            if (parsed.status === 'completed') {
              res.setHeader('X-Idempotent-Replay', 'true');
              res.status(parsed.statusCode || 200).json(parsed.body);
              return;
            }
          }
          res.status(409).json({
            error: 'An identical request with this Idempotency-Key is currently being processed.',
            code: 'IDEMPOTENCY_CONFLICT',
          });
          return;
        }

        attachResponseCapture(res, async (statusCode, body) => {
          if (statusCode >= 500) {
            await redis.del(redisKey).catch(() => {});
            return;
          }
          const completed: CachedIdempotentResponse = {
            status: 'completed',
            statusCode,
            body,
            createdAt: Date.now(),
            expiresAt: Date.now() + ttlSec * 1000,
          };
          await redis.set(redisKey, JSON.stringify(completed), { EX: ttlSec }).catch(() => {});
        });
        next();
        return;
      }
    } catch (err) {
      logger.warn('idempotency_redis_fallback', {
        error: err instanceof Error ? err.message : String(err),
      });
    }

    // In-memory fallback (single-instance dev when Redis is down)
    pruneMemory();
    const now = Date.now();
    const existing = memoryStore.get(redisKey);
    if (existing && existing.expiresAt > now) {
      if (existing.status === 'completed') {
        res.setHeader('X-Idempotent-Replay', 'true');
        res.status(existing.statusCode || 200).json(existing.body);
        return;
      }
      res.status(409).json({
        error: 'An identical request with this Idempotency-Key is currently being processed.',
        code: 'IDEMPOTENCY_CONFLICT',
      });
      return;
    }

    memoryStore.set(redisKey, {
      status: 'in_flight',
      createdAt: now,
      expiresAt: now + IN_FLIGHT_TTL_SEC * 1000,
    });

    attachResponseCapture(res, async (statusCode, body) => {
      if (statusCode >= 500) {
        memoryStore.delete(redisKey);
        return;
      }
      memoryStore.set(redisKey, {
        status: 'completed',
        statusCode,
        body,
        createdAt: Date.now(),
        expiresAt: Date.now() + ttlSec * 1000,
      });
    });

    next();
  };
}

function attachResponseCapture(
  res: Response,
  onComplete: (statusCode: number, body: unknown) => Promise<void>
): void {
  const originalJson = res.json.bind(res);
  res.json = function patchedJson(body: unknown): Response {
    void onComplete(res.statusCode, body);
    return originalJson(body);
  } as Response['json'];
}
