/**
 * Lightweight Performance Timing Collector (Privacy-Safe)
 *
 * Tracks operational latencies across cache, database, ONNX inference,
 * vector candidate search, cosine matching, liveness, and persistence.
 * Never stores PII, raw facial images, or 512-D embeddings.
 */

export type PerfMetricName =
  | 'redisCacheRetrieve'
  | 'mongoDbRetrieve'
  | 'scrfdInference'
  | 'arcfaceExtraction'
  | 'qdrantVectorSearch'
  | 'cosineMatching'
  | 'livenessVerification'
  | 'attendancePersistence'
  | 'bootstrapTotal';

interface MetricBucket {
  count: number;
  totalMs: number;
  minMs: number;
  maxMs: number;
  lastMs: number;
  samples: number[];
}

const MAX_RECENT_SAMPLES = 200;

class PerformanceMetricsCollector {
  private readonly buckets = new Map<PerfMetricName, MetricBucket>();
  private readonly counters = new Map<string, number>();

  public record(metric: PerfMetricName, durationMs: number): void {
    const cleanMs = Math.max(0, Number(durationMs.toFixed(3)));
    let bucket = this.buckets.get(metric);
    if (!bucket) {
      bucket = {
        count: 0,
        totalMs: 0,
        minMs: Infinity,
        maxMs: 0,
        lastMs: 0,
        samples: [],
      };
      this.buckets.set(metric, bucket);
    }
    bucket.count += 1;
    bucket.totalMs += cleanMs;
    if (cleanMs < bucket.minMs) bucket.minMs = cleanMs;
    if (cleanMs > bucket.maxMs) bucket.maxMs = cleanMs;
    bucket.lastMs = cleanMs;
    bucket.samples.push(cleanMs);
    if (bucket.samples.length > MAX_RECENT_SAMPLES) {
      bucket.samples.shift();
    }
  }

  public incrementCounter(name: string, delta = 1): void {
    this.counters.set(name, (this.counters.get(name) || 0) + delta);
  }

  public getSnapshot(): {
    timings: Record<
      string,
      { count: number; avgMs: number; p95Ms: number; minMs: number; maxMs: number; lastMs: number }
    >;
    counters: Record<string, number>;
  } {
    const timings: Record<
      string,
      { count: number; avgMs: number; p95Ms: number; minMs: number; maxMs: number; lastMs: number }
    > = {};

    for (const [key, b] of this.buckets.entries()) {
      const sorted = [...b.samples].sort((a, bVal) => a - bVal);
      const p95Idx =
        sorted.length > 0 ? Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95)) : 0;
      timings[key] = {
        count: b.count,
        avgMs: b.count > 0 ? Number((b.totalMs / b.count).toFixed(3)) : 0,
        p95Ms: sorted.length > 0 ? sorted[p95Idx] : 0,
        minMs: b.minMs === Infinity ? 0 : b.minMs,
        maxMs: b.maxMs,
        lastMs: b.lastMs,
      };
    }

    const counters: Record<string, number> = {};
    for (const [k, v] of this.counters.entries()) {
      counters[k] = v;
    }

    return { timings, counters };
  }
}

export const perfMetrics = new PerformanceMetricsCollector();
