import { AsyncLocalStorage } from 'async_hooks';
import crypto from 'crypto';
import { NextFunction, Request, Response } from 'express';
import { redactSensitiveData } from './security.ts';

/**
 * Structured JSON Logger + Request Context + Per-Endpoint p95 Latency Monitor
 *
 * - Emits single-line structured JSON logs with requestId, traceId, and spanId.
 * - Redacts passwords, tokens, API keys, DB credentials, and biometric data automatically.
 * - Tracks per-route normalized p50/p95/avg/max latencies and HTTP error counts.
 */

export interface LogContext {
  requestId: string;
  traceId: string;
  spanId: string;
  userId?: string;
  role?: string;
}

export const requestContextStorage = new AsyncLocalStorage<LogContext>();

export function getLogContext(): LogContext | undefined {
  return requestContextStorage.getStore();
}

type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const SERVICE_NAME = process.env.SERVICE_NAME?.trim() || 'vtu-smart-attendance';
const LOG_LEVEL_WEIGHT: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};
const MIN_LEVEL: LogLevel =
  (process.env.LOG_LEVEL?.trim().toLowerCase() as LogLevel) in LOG_LEVEL_WEIGHT
    ? (process.env.LOG_LEVEL!.trim().toLowerCase() as LogLevel)
    : 'info';

function emit(level: LogLevel, msg: string, fields?: Record<string, unknown>): void {
  if (LOG_LEVEL_WEIGHT[level] < LOG_LEVEL_WEIGHT[MIN_LEVEL]) return;
  const ctx = requestContextStorage.getStore();
  const payload: Record<string, unknown> = {
    ts: new Date().toISOString(),
    level,
    service: SERVICE_NAME,
    ...(ctx?.requestId ? { requestId: ctx.requestId } : {}),
    ...(ctx?.traceId ? { traceId: ctx.traceId } : {}),
    ...(ctx?.spanId ? { spanId: ctx.spanId } : {}),
    ...(ctx?.userId ? { userId: ctx.userId } : {}),
    msg,
    ...(fields ? (redactSensitiveData(fields) as Record<string, unknown>) : {}),
  };

  const line = JSON.stringify(payload);
  if (level === 'error') {
    console.error(line);
  } else if (level === 'warn') {
    console.warn(line);
  } else {
    console.log(line);
  }
}

export const logger = {
  debug: (msg: string, fields?: Record<string, unknown>) => emit('debug', msg, fields),
  info: (msg: string, fields?: Record<string, unknown>) => emit('info', msg, fields),
  warn: (msg: string, fields?: Record<string, unknown>) => emit('warn', msg, fields),
  error: (msg: string, fields?: Record<string, unknown>) => emit('error', msg, fields),
};

// ============================================================================
// Per-Endpoint p95 API Latency Monitoring
// ============================================================================

interface EndpointBucket {
  count: number;
  errorCount: number;
  totalMs: number;
  minMs: number;
  maxMs: number;
  lastMs: number;
  samples: number[];
}

const MAX_ENDPOINT_SAMPLES = 300;
const endpointBuckets = new Map<string, EndpointBucket>();

const ENDPOINT_TARGETS_MS: Array<{ match: RegExp; targetP95Ms: number }> = [
  { match: /^(GET|POST) \/api\/health/, targetP95Ms: 150 },
  { match: /^POST \/api\/auth\/login/, targetP95Ms: 450 },
  { match: /^GET \/api\/bootstrap/, targetP95Ms: 600 },
  { match: /^GET \/api\/(students|attendance-history|audit-logs)/, targetP95Ms: 250 },
  { match: /^POST \/api\/qr-attendance\/finalize-face-attendance/, targetP95Ms: 1500 },
  { match: /^POST \/api\/verification\//, targetP95Ms: 1200 },
  { match: /^GET \/api\//, targetP95Ms: 300 },
  { match: /^(POST|PUT|PATCH|DELETE) \/api\//, targetP95Ms: 500 },
];

function getTargetP95(routeKey: string): number {
  for (const rule of ENDPOINT_TARGETS_MS) {
    if (rule.match.test(routeKey)) return rule.targetP95Ms;
  }
  return 500;
}

export function normalizeRouteKey(method: string, rawPath: string): string {
  const pathOnly = rawPath.split('?')[0];
  const normalized = pathOnly
    .replace(/\/[0-9a-f]{24}(?=\/|$)/gi, '/:id')
    .replace(/\/(?:qr-sess|cls|rec|stu|fac|sub|sec|att-atm|cor|job)-[A-Za-z0-9_-]+/g, '/:id')
    .replace(/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?=\/|$)/gi, '/:uuid')
    .replace(/\/[0-9A-Z]{10}(?=\/|$)/g, '/:code')
    .replace(/\/\d+(?=\/|$)/g, '/:num');
  return `${method.toUpperCase()} ${normalized}`;
}

export function recordEndpointLatency(routeKey: string, durationMs: number, statusCode: number): void {
  const cleanMs = Math.max(0, Number(durationMs.toFixed(2)));
  let bucket = endpointBuckets.get(routeKey);
  if (!bucket) {
    bucket = {
      count: 0,
      errorCount: 0,
      totalMs: 0,
      minMs: Infinity,
      maxMs: 0,
      lastMs: 0,
      samples: [],
    };
    endpointBuckets.set(routeKey, bucket);
  }
  bucket.count += 1;
  if (statusCode >= 400) bucket.errorCount += 1;
  bucket.totalMs += cleanMs;
  if (cleanMs < bucket.minMs) bucket.minMs = cleanMs;
  if (cleanMs > bucket.maxMs) bucket.maxMs = cleanMs;
  bucket.lastMs = cleanMs;
  bucket.samples.push(cleanMs);
  if (bucket.samples.length > MAX_ENDPOINT_SAMPLES) {
    bucket.samples.shift();
  }
}

export function getEndpointLatencyReport() {
  const endpoints = Array.from(endpointBuckets.entries()).map(([route, b]) => {
    const sorted = [...b.samples].sort((a, bVal) => a - bVal);
    const p50 = sorted.length > 0 ? sorted[Math.floor(sorted.length * 0.5)] : 0;
    const p95 = sorted.length > 0 ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] : 0;
    const targetP95Ms = getTargetP95(route);
    return {
      route,
      count: b.count,
      errorCount: b.errorCount,
      avgMs: b.count > 0 ? Number((b.totalMs / b.count).toFixed(2)) : 0,
      p50Ms: p50,
      p95Ms: p95,
      minMs: b.minMs === Infinity ? 0 : b.minMs,
      maxMs: b.maxMs,
      lastMs: b.lastMs,
      targetP95Ms,
      withinTarget: p95 <= targetP95Ms,
    };
  });

  endpoints.sort((a, b) => b.p95Ms - a.p95Ms);
  const slowEndpoints = endpoints.filter((e) => !e.withinTarget);

  return {
    generatedAt: new Date().toISOString(),
    totalTrackedRoutes: endpoints.length,
    slowEndpointsCount: slowEndpoints.length,
    slowEndpoints,
    endpoints,
  };
}

export function resetEndpointLatencyMetrics(): void {
  endpointBuckets.clear();
}

function parseTraceparentHeader(headerVal?: string): { traceId: string; parentSpanId?: string } {
  if (headerVal) {
    const parts = headerVal.trim().split('-');
    if (parts.length === 4 && /^[0-9a-f]{32}$/i.test(parts[1]) && /^[0-9a-f]{16}$/i.test(parts[2])) {
      return { traceId: parts[1].toLowerCase(), parentSpanId: parts[2].toLowerCase() };
    }
  }
  return { traceId: crypto.randomBytes(16).toString('hex') };
}

export function requestContextMiddleware(req: Request, res: Response, next: NextFunction): void {
  const incomingReqId = typeof req.headers['x-request-id'] === 'string' ? req.headers['x-request-id'].trim() : '';
  const requestId =
    incomingReqId && /^[A-Za-z0-9._-]{8,64}$/.test(incomingReqId)
      ? incomingReqId
      : crypto.randomUUID();
  const { traceId } = parseTraceparentHeader(
    typeof req.headers.traceparent === 'string' ? req.headers.traceparent : undefined
  );
  const spanId = crypto.randomBytes(8).toString('hex');

  res.setHeader('X-Request-Id', requestId);
  res.setHeader('traceparent', `00-${traceId}-${spanId}-01`);

  const t0 = performance.now();
  const ctx: LogContext = { requestId, traceId, spanId };

  requestContextStorage.run(ctx, () => {
    res.on('finish', () => {
      const durationMs = Number((performance.now() - t0).toFixed(2));
      const isApi = req.path.startsWith('/api/') || req.path === '/health';
      if (isApi) {
        const routeKey = normalizeRouteKey(req.method, req.originalUrl || req.path);
        recordEndpointLatency(routeKey, durationMs, res.statusCode);
        const level: LogLevel =
          res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info';
        emit(level, 'http_request', {
          method: req.method,
          path: req.path,
          route: routeKey,
          status: res.statusCode,
          durationMs,
          userAgent: String(req.headers['user-agent'] || '').slice(0, 120),
        });
      }
    });
    next();
  });
}
