import { createClient } from 'redis';
import { circuitBreakers } from './circuitBreaker.ts';
import { getInfraConfig, isLoopbackUrl, isRailwayPrivateHost } from './config.ts';
import { perfMetrics } from './perfMetrics.ts';
import { withSpan } from './tracing.ts';

/**
 * Redis Cache-Aside Layer (Non-Authoritative Performance Accelerator)
 *
 * - Strictly backend-only (never exposed to browser clients).
 * - Stores ONLY non-authoritative metadata & short-lived computed summaries.
 * - Never stores AES-256-GCM biometric templates, raw embeddings, or authoritative
 *   permanent attendance records as source of truth.
 * - Fails open gracefully to MongoDB / local store if Redis is unreachable or disabled.
 */

export const CACHE_TTLS = {
  SECTIONS: 600,
  SUBJECTS: 600,
  ASSIGNMENTS: 300,
  TIMETABLE: 600,
  POLICY: 300,
  USERS_PUBLIC: 180,
  SECTION_ROSTER: 120,
  SESSIONS_ALL: 30,
  QR_SESSION_ACTIVE: 20,
  DASHBOARD_SUMMARY: 30,
  TODAY_SEED_MARKER: 120,
} as const;

export const RedisKeys = {
  sections: 'vtu:cache:sections',
  subjects: 'vtu:cache:subjects',
  assignments: 'vtu:cache:assignments',
  timetable: 'vtu:cache:timetable',
  policy: 'vtu:cache:policy',
  usersPublic: 'vtu:cache:users:public',
  sectionRoster: (sectionId: string) => `vtu:cache:roster:${sectionId}`,
  sessionsAll: 'vtu:cache:sessions:all',
  qrSession: (id: string) => `vtu:cache:qr:session:${id}`,
  qrSessionsAll: 'vtu:cache:qr:sessions:all',
  dashboardBootstrap: (role: string, userId: string) => `vtu:cache:dashboard:${role}:${userId}`,
  todaySeeded: (dateStr: string) => `vtu:cache:today-seeded:${dateStr}`,
} as const;

function makeRedisClient(url: string, isCloudProduction: boolean) {
  return createClient({
    url,
    disableOfflineQueue: true,
    socket: {
      connectTimeout: isCloudProduction ? 3000 : 800,
      reconnectStrategy: (retries) => {
        // Retry calmly in background when Redis comes up later without flooding logs or CPU
        if (retries >= 2) return 30_000;
        return 2_000;
      },
    },
  });
}

type RedisClientInstance = ReturnType<typeof makeRedisClient>;

let client: RedisClientInstance | null = null;
let initPromise: Promise<void> | null = null;
let lastErrorLoggedAt = 0;
let lastErrorMsg = '';
let connectionState: 'disabled' | 'connecting' | 'ready' | 'unavailable' = 'disabled';

function logThrottledError(msg: string): void {
  lastErrorMsg = msg;
  const now = Date.now();
  if (now - lastErrorLoggedAt > 30_000) {
    lastErrorLoggedAt = now;
    console.warn(`[RedisCache] ${msg} (falling back transparently to primary store).`);
  }
}

export async function initRedisCache(): Promise<void> {
  const cfg = getInfraConfig();
  if (!cfg.redisEnabled) {
    connectionState = 'disabled';
    return;
  }
  if (initPromise) return initPromise;

  initPromise = (async () => {
    connectionState = 'connecting';
    const nextClient = makeRedisClient(cfg.redisUrl, cfg.isCloudProduction);

    nextClient.on('ready', () => {
      connectionState = 'ready';
      lastErrorMsg = '';
      console.log('[RedisCache] Connected to Redis cache-aside layer.');
    });

    nextClient.on('end', () => {
      if (connectionState !== 'disabled') {
        connectionState = 'unavailable';
      }
    });

    nextClient.on('error', (err) => {
      connectionState = 'unavailable';
      logThrottledError(err instanceof Error ? err.message : String(err));
    });

    client = nextClient;

    const connectAttempt = nextClient.connect().catch((err) => {
      connectionState = 'unavailable';
      logThrottledError(err instanceof Error ? err.message : String(err));
    });

    await Promise.race([
      connectAttempt,
      new Promise<void>((resolve) => setTimeout(resolve, cfg.isCloudProduction ? 2000 : 900)),
    ]);
  })();

  return initPromise;
}

export async function closeRedisCache(): Promise<void> {
  if (!client) return;
  try {
    if (client.isOpen) {
      await client.quit();
    }
  } catch {
    try {
      client.disconnect();
    } catch {
      // ignore
    }
  } finally {
    client = null;
    initPromise = null;
    connectionState = 'disabled';
  }
}

export function isRedisReady(): boolean {
  return Boolean(client && client.isReady);
}

export function getRedisClient(): RedisClientInstance | null {
  return client;
}

export function getRedisStatus(): {
  status: 'CONNECTED' | 'DISCONNECTED' | 'DISABLED';
  enabled: boolean;
  connected: boolean;
  state: string;
  networkMode: 'railway_private' | 'tls' | 'localhost' | 'unconfigured' | 'plain_remote';
  lastError: string | null;
} {
  const cfg = getInfraConfig();
  const networkMode = !cfg.redisUrl
    ? 'unconfigured'
    : isRailwayPrivateHost(cfg.redisUrl)
    ? 'railway_private'
    : cfg.redisUrl.startsWith('rediss://')
    ? 'tls'
    : isLoopbackUrl(cfg.redisUrl)
    ? 'localhost'
    : 'plain_remote';

  if (!cfg.redisEnabled) {
    return {
      status: 'DISABLED',
      enabled: false,
      connected: false,
      state: 'disabled',
      networkMode,
      lastError: cfg.redisConfigError || null,
    };
  }
  const connected = isRedisReady();
  return {
    status: connected ? 'CONNECTED' : 'DISCONNECTED',
    enabled: true,
    connected,
    state: connected ? 'ready' : connectionState,
    networkMode,
    lastError: lastErrorMsg || cfg.redisConfigError || null,
  };
}

/**
 * Performs an actual live PING against Redis (not just client readiness)
 * to verify active network connectivity and authentication.
 */
export async function pingRedisLive(): Promise<{
  status: 'CONNECTED' | 'DISCONNECTED' | 'DISABLED';
  enabled: boolean;
  connected: boolean;
  latencyMs: number | null;
  networkMode: string;
  lastError: string | null;
}> {
  const base = getRedisStatus();
  if (!base.enabled) {
    return { ...base, latencyMs: null };
  }
  if (!client || !client.isOpen) {
    return {
      status: 'DISCONNECTED',
      enabled: true,
      connected: false,
      latencyMs: null,
      networkMode: base.networkMode,
      lastError: base.lastError || 'Redis client socket is not open.',
    };
  }

  const t0 = performance.now();
  try {
    const pong = await Promise.race([
      client.ping(),
      new Promise<string>((_, reject) =>
        setTimeout(() => reject(new Error('Redis PING timed out')), 1000)
      ),
    ]);
    const latencyMs = Number((performance.now() - t0).toFixed(2));
    if (pong === 'PONG') {
      connectionState = 'ready';
      lastErrorMsg = '';
      return {
        status: 'CONNECTED',
        enabled: true,
        connected: true,
        latencyMs,
        networkMode: base.networkMode,
        lastError: null,
      };
    }
    return {
      status: 'DISCONNECTED',
      enabled: true,
      connected: false,
      latencyMs,
      networkMode: base.networkMode,
      lastError: `Unexpected PING response: ${String(pong)}`,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    lastErrorMsg = msg;
    return {
      status: 'DISCONNECTED',
      enabled: true,
      connected: false,
      latencyMs: Number((performance.now() - t0).toFixed(2)),
      networkMode: base.networkMode,
      lastError: msg,
    };
  }
}

export async function cacheGet<T>(key: string): Promise<T | null> {
  if (!isRedisReady() || !client) {
    return null;
  }
  const t0 = performance.now();
  try {
    const raw = await circuitBreakers.redis.execute(() => client!.get(key), 1500);
    const dt = performance.now() - t0;
    perfMetrics.record('redisCacheRetrieve', dt);
    if (raw == null) {
      perfMetrics.incrementCounter('redis_miss');
      return null;
    }
    perfMetrics.incrementCounter('redis_hit');
    return JSON.parse(raw) as T;
  } catch (err) {
    perfMetrics.incrementCounter('redis_error_fallback');
    logThrottledError(err instanceof Error ? err.message : String(err));
    return null;
  }
}

export async function cacheSet(key: string, value: unknown, ttlSeconds: number): Promise<void> {
  if (!isRedisReady() || !client) return;
  try {
    const payload = JSON.stringify(value);
    await client.set(key, payload, { EX: Math.max(1, Math.round(ttlSeconds)) });
    perfMetrics.incrementCounter('redis_write');
  } catch (err) {
    perfMetrics.incrementCounter('redis_error_fallback');
    logThrottledError(err instanceof Error ? err.message : String(err));
  }
}

export async function cacheDelete(...keys: string[]): Promise<void> {
  if (!isRedisReady() || !client || keys.length === 0) return;
  try {
    await client.del(keys);
    perfMetrics.incrementCounter('redis_invalidation', keys.length);
  } catch (err) {
    logThrottledError(err instanceof Error ? err.message : String(err));
  }
}

export async function cacheDeleteByPrefix(prefix: string): Promise<void> {
  if (!isRedisReady() || !client) return;
  try {
    const keysToDelete: string[] = [];
    for await (const key of client.scanIterator({ MATCH: `${prefix}*`, COUNT: 100 })) {
      if (Array.isArray(key)) {
        keysToDelete.push(...key);
      } else if (typeof key === 'string') {
        keysToDelete.push(key);
      }
    }
    if (keysToDelete.length > 0) {
      await client.del(keysToDelete);
      perfMetrics.incrementCounter('redis_invalidation', keysToDelete.length);
    }
  } catch (err) {
    logThrottledError(err instanceof Error ? err.message : String(err));
  }
}

export async function getOrSetCache<T>(
  key: string,
  ttlSeconds: number,
  loader: () => Promise<T>
): Promise<{ value: T; source: 'redis' | 'db'; durationMs: number }> {
  const cached = await cacheGet<T>(key);
  if (cached !== null) {
    return {
      value: cached,
      source: 'redis',
      durationMs: perfMetrics.getSnapshot().timings.redisCacheRetrieve?.lastMs ?? 0,
    };
  }

  const dbStart = performance.now();
  const value = await withSpan(
    'db.cache_loader',
    { kind: 'CLIENT', attributes: { 'cache.key': key } },
    loader
  );
  const dbDurationMs = performance.now() - dbStart;
  perfMetrics.record('mongoDbRetrieve', dbDurationMs);

  // Store asynchronously without failing primary response
  cacheSet(key, value, ttlSeconds).catch(() => {});

  return {
    value,
    source: 'db',
    durationMs: dbDurationMs,
  };
}

export async function invalidateRosterCaches(sectionId?: string): Promise<void> {
  await Promise.all([
    cacheDelete(RedisKeys.usersPublic),
    sectionId ? cacheDelete(RedisKeys.sectionRoster(sectionId)) : cacheDeleteByPrefix('vtu:cache:roster:'),
    cacheDeleteByPrefix('vtu:cache:dashboard:'),
  ]);
}

export async function invalidateAcademicCatalogCaches(): Promise<void> {
  await Promise.all([
    cacheDelete(
      RedisKeys.sections,
      RedisKeys.subjects,
      RedisKeys.assignments,
      RedisKeys.timetable,
      RedisKeys.policy
    ),
    cacheDeleteByPrefix('vtu:cache:today-seeded:'),
    cacheDeleteByPrefix('vtu:cache:dashboard:'),
  ]);
}

export async function invalidateSessionAndDashboardCaches(qrSessionId?: string): Promise<void> {
  await Promise.all([
    cacheDelete(RedisKeys.sessionsAll, RedisKeys.qrSessionsAll),
    qrSessionId ? cacheDelete(RedisKeys.qrSession(qrSessionId)) : cacheDeleteByPrefix('vtu:cache:qr:session:'),
    cacheDeleteByPrefix('vtu:cache:dashboard:'),
  ]);
}
