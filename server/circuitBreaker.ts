import { logger } from './logger.ts';
import { getOutgoingTraceparent, withSpan } from './tracing.ts';

/**
 * Circuit Breaker & Timeout Utilities for External Services
 *
 * Prevents cascading failures when Qdrant, Redis, SMTP, or external APIs degrade or hang.
 * Transitions: CLOSED -> OPEN (after failureThreshold) -> HALF_OPEN (after cooldownMs) -> CLOSED.
 */

export type CircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

export class CircuitOpenError extends Error {
  public readonly serviceName: string;
  public readonly retryAfterMs: number;
  constructor(serviceName: string, retryAfterMs: number) {
    super(`External service "${serviceName}" is temporarily unavailable (circuit open).`);
    this.name = 'CircuitOpenError';
    this.serviceName = serviceName;
    this.retryAfterMs = retryAfterMs;
  }
}

export interface CircuitBreakerOptions {
  name: string;
  failureThreshold: number;
  cooldownMs: number;
  successThreshold?: number;
  timeoutMs?: number;
}

export class CircuitBreaker {
  public readonly name: string;
  private state: CircuitState = 'CLOSED';
  private consecutiveFailures = 0;
  private consecutiveSuccesses = 0;
  private openedAt = 0;
  private totalFailures = 0;
  private totalRejections = 0;
  private lastError: string | null = null;
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly successThreshold: number;
  private readonly timeoutMs: number;

  constructor(opts: CircuitBreakerOptions) {
    this.name = opts.name;
    this.failureThreshold = opts.failureThreshold;
    this.cooldownMs = opts.cooldownMs;
    this.successThreshold = opts.successThreshold ?? 1;
    this.timeoutMs = opts.timeoutMs ?? 5000;
  }

  public getStatus() {
    const remainingCooldownMs =
      this.state === 'OPEN'
        ? Math.max(0, this.cooldownMs - (Date.now() - this.openedAt))
        : 0;
    return {
      name: this.name,
      state: this.state,
      consecutiveFailures: this.consecutiveFailures,
      totalFailures: this.totalFailures,
      totalRejections: this.totalRejections,
      remainingCooldownMs,
      timeoutMs: this.timeoutMs,
      lastError: this.lastError,
    };
  }

  public async execute<T>(fn: () => Promise<T>, customTimeoutMs?: number): Promise<T> {
    if (this.state === 'OPEN') {
      const elapsed = Date.now() - this.openedAt;
      if (elapsed < this.cooldownMs) {
        this.totalRejections += 1;
        throw new CircuitOpenError(this.name, this.cooldownMs - elapsed);
      }
      this.state = 'HALF_OPEN';
      this.consecutiveSuccesses = 0;
      logger.info('circuit_half_open', { service: this.name });
    }

    const timeout = customTimeoutMs ?? this.timeoutMs;
    try {
      const res = await withSpan(
        `circuit.${this.name}`,
        { kind: 'CLIENT', attributes: { 'circuit.name': this.name, 'circuit.state': this.state } },
        () => withTimeout(fn(), timeout, `${this.name} timed out after ${timeout}ms`)
      );
      this.onSuccess();
      return res;
    } catch (err) {
      this.onFailure(err);
      throw err;
    }
  }

  private onSuccess(): void {
    this.lastError = null;
    if (this.state === 'HALF_OPEN') {
      this.consecutiveSuccesses += 1;
      if (this.consecutiveSuccesses >= this.successThreshold) {
        this.state = 'CLOSED';
        this.consecutiveFailures = 0;
        logger.info('circuit_closed', { service: this.name });
      }
    } else {
      this.consecutiveFailures = 0;
    }
  }

  private onFailure(err: unknown): void {
    this.consecutiveFailures += 1;
    this.totalFailures += 1;
    this.lastError = err instanceof Error ? err.message : String(err);

    if (this.state === 'HALF_OPEN' || this.consecutiveFailures >= this.failureThreshold) {
      this.state = 'OPEN';
      this.openedAt = Date.now();
      logger.warn('circuit_opened', {
        service: this.name,
        consecutiveFailures: this.consecutiveFailures,
        cooldownMs: this.cooldownMs,
        error: this.lastError,
      });
    }
  }

  public reset(): void {
    this.state = 'CLOSED';
    this.consecutiveFailures = 0;
    this.consecutiveSuccesses = 0;
    this.openedAt = 0;
    this.lastError = null;
  }
}

export async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  message: string
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function fetchWithTimeout(
  url: string,
  init: RequestInit = {},
  timeoutMs = 5000
): Promise<Response> {
  const headers = new Headers(init.headers || {});
  const traceparent = getOutgoingTraceparent();
  if (traceparent && !headers.has('traceparent')) {
    headers.set('traceparent', traceparent);
  }
  const signal = init.signal
    ? AbortSignal.any([init.signal, AbortSignal.timeout(timeoutMs)])
    : AbortSignal.timeout(timeoutMs);
  return fetch(url, { ...init, headers, signal });
}

export const circuitBreakers = {
  qdrant: new CircuitBreaker({
    name: 'qdrant',
    failureThreshold: 3,
    cooldownMs: 30_000,
    timeoutMs: 5_000,
  }),
  redis: new CircuitBreaker({
    name: 'redis',
    failureThreshold: 4,
    cooldownMs: 15_000,
    timeoutMs: 1_500,
  }),
  smtp: new CircuitBreaker({
    name: 'smtp',
    failureThreshold: 3,
    cooldownMs: 60_000,
    timeoutMs: 12_000,
  }),
  externalApi: new CircuitBreaker({
    name: 'external_api',
    failureThreshold: 3,
    cooldownMs: 30_000,
    timeoutMs: 8_000,
  }),
};

export function getAllCircuitBreakerStatuses() {
  return {
    qdrant: circuitBreakers.qdrant.getStatus(),
    redis: circuitBreakers.redis.getStatus(),
    smtp: circuitBreakers.smtp.getStatus(),
    externalApi: circuitBreakers.externalApi.getStatus(),
  };
}
