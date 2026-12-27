import crypto from 'crypto';
import { getLogContext } from './logger.ts';
import { redactSensitiveData } from './security.ts';

/**
 * Lightweight OpenTelemetry-Compatible Distributed Tracing (W3C Trace Context + OTLP/HTTP JSON)
 *
 * - Zero heavy SDK dependency bloat for localhost development.
 * - Propagates W3C `traceparent` headers across incoming and outgoing requests.
 * - Buffers recent spans in a bounded ring buffer for local inspection via
 *   `GET /api/admin/infra/tracing`.
 * - Automatically exports OTLP/HTTP JSON spans when `OTEL_EXPORTER_OTLP_ENDPOINT` is configured
 *   (compatible with Jaeger, Grafana Tempo, Honeycomb, SigNoz, OpenTelemetry Collector).
 */

export interface TraceSpanRecord {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: 'SERVER' | 'CLIENT' | 'INTERNAL';
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  durationMs: number;
  status: 'OK' | 'ERROR';
  attributes: Record<string, string | number | boolean>;
  errorMessage?: string;
}

const MAX_RECENT_SPANS = 250;
const recentSpans: TraceSpanRecord[] = [];
const SERVICE_NAME = process.env.OTEL_SERVICE_NAME?.trim() || 'vtu-smart-attendance';

function nowUnixNano(): string {
  return (BigInt(Date.now()) * 1_000_000n).toString();
}

function toOtlpAttributes(attrs: Record<string, string | number | boolean>) {
  return Object.entries(attrs).map(([key, val]) => {
    if (typeof val === 'boolean') return { key, value: { boolValue: val } };
    if (typeof val === 'number') {
      return Number.isInteger(val)
        ? { key, value: { intValue: String(val) } }
        : { key, value: { doubleValue: val } };
    }
    return { key, value: { stringValue: String(val) } };
  });
}

function exportSpanToOtlpIfConfigured(span: TraceSpanRecord): void {
  const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim();
  if (!endpoint) return;

  const url = endpoint.endsWith('/v1/traces')
    ? endpoint
    : `${endpoint.replace(/\/+$/, '')}/v1/traces`;

  const body = {
    resourceSpans: [
      {
        resource: {
          attributes: [
            { key: 'service.name', value: { stringValue: SERVICE_NAME } },
            {
              key: 'deployment.environment',
              value: { stringValue: process.env.NODE_ENV || 'development' },
            },
          ],
        },
        scopeSpans: [
          {
            scope: { name: 'vtu-otel-lite', version: '1.0.0' },
            spans: [
              {
                traceId: span.traceId,
                spanId: span.spanId,
                parentSpanId: span.parentSpanId || '',
                name: span.name,
                kind: span.kind === 'SERVER' ? 2 : span.kind === 'CLIENT' ? 3 : 1,
                startTimeUnixNano: span.startTimeUnixNano,
                endTimeUnixNano: span.endTimeUnixNano,
                attributes: toOtlpAttributes(span.attributes),
                status: {
                  code: span.status === 'ERROR' ? 2 : 1,
                  ...(span.errorMessage ? { message: span.errorMessage } : {}),
                },
              },
            ],
          },
        ],
      },
    ],
  };

  fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(2000),
  }).catch(() => {
    // Never let tracing export failures interrupt request execution
  });
}

export async function withSpan<T>(
  name: string,
  options: {
    kind?: 'SERVER' | 'CLIENT' | 'INTERNAL';
    attributes?: Record<string, string | number | boolean>;
  },
  fn: () => Promise<T>
): Promise<T> {
  const ctx = getLogContext();
  const traceId = ctx?.traceId || crypto.randomBytes(16).toString('hex');
  const parentSpanId = ctx?.spanId;
  const spanId = crypto.randomBytes(8).toString('hex');
  const startNano = nowUnixNano();
  const t0 = performance.now();

  const rawAttrs = (redactSensitiveData(options.attributes || {}) || {}) as Record<
    string,
    string | number | boolean
  >;

  try {
    const result = await fn();
    const durationMs = Number((performance.now() - t0).toFixed(2));
    const span: TraceSpanRecord = {
      traceId,
      spanId,
      parentSpanId,
      name,
      kind: options.kind || 'INTERNAL',
      startTimeUnixNano: startNano,
      endTimeUnixNano: nowUnixNano(),
      durationMs,
      status: 'OK',
      attributes: rawAttrs,
    };
    recentSpans.push(span);
    if (recentSpans.length > MAX_RECENT_SPANS) recentSpans.shift();
    exportSpanToOtlpIfConfigured(span);
    return result;
  } catch (err) {
    const durationMs = Number((performance.now() - t0).toFixed(2));
    const errorMessage = err instanceof Error ? err.message : String(err);
    const span: TraceSpanRecord = {
      traceId,
      spanId,
      parentSpanId,
      name,
      kind: options.kind || 'INTERNAL',
      startTimeUnixNano: startNano,
      endTimeUnixNano: nowUnixNano(),
      durationMs,
      status: 'ERROR',
      attributes: rawAttrs,
      errorMessage,
    };
    recentSpans.push(span);
    if (recentSpans.length > MAX_RECENT_SPANS) recentSpans.shift();
    exportSpanToOtlpIfConfigured(span);
    throw err;
  }
}

export function getOutgoingTraceparent(): string | undefined {
  const ctx = getLogContext();
  if (!ctx) return undefined;
  return `00-${ctx.traceId}-${ctx.spanId}-01`;
}

export function getTracingSnapshot(limit = 50) {
  const safeLimit = Math.max(1, Math.min(200, limit));
  return {
    serviceName: SERVICE_NAME,
    otlpExportConfigured: Boolean(process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim()),
    otlpBackend: process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim() || 'local_ring_buffer',
    totalBufferedSpans: recentSpans.length,
    spans: recentSpans.slice(-safeLimit).reverse(),
  };
}
