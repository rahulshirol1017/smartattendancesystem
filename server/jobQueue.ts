import crypto from 'crypto';
import { logger } from './logger.ts';
import { getRedisClient, isRedisReady } from './redisCache.ts';
import { withSpan } from './tracing.ts';

/**
 * Lightweight Background Job Queue with Retries & Dead-Letter Tracking
 *
 * - Offloads non-time-critical heavy work: emails, PDF/report exports, and video/batch tasks.
 * - Never used for synchronous security-critical attendance verification.
 * - Stores job metadata in Redis when connected (shared across instances), with in-memory fallback.
 * - Supports exponential backoff retries (`maxAttempts`, default 3).
 */

export type JobType = 'email' | 'pdf_export' | 'video_processing' | 'report_export';
export type JobStatus = 'queued' | 'processing' | 'completed' | 'failed';

export interface BackgroundJobRecord {
  id: string;
  type: JobType;
  status: JobStatus;
  attempts: number;
  maxAttempts: number;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
  ownerId?: string;
  lastError?: string;
  resultSummary?: Record<string, unknown>;
}

type JobHandler = (payload: any, job: BackgroundJobRecord) => Promise<Record<string, unknown> | void>;

interface QueueItem {
  job: BackgroundJobRecord;
  payload: unknown;
  nextRunAt: number;
}

const REDIS_JOB_KEY = (id: string) => `vtu:job:${id}`;
const MAX_LOCAL_JOBS = 250;
const JOB_TTL_SEC = 24 * 60 * 60;

class BackgroundJobQueue {
  private readonly handlers = new Map<JobType, JobHandler>();
  private readonly jobs = new Map<string, BackgroundJobRecord>();
  private readonly pending: QueueItem[] = [];
  private activeCount = 0;
  private readonly concurrency = 2;
  private timer: ReturnType<typeof setInterval> | null = null;

  public registerHandler(type: JobType, handler: JobHandler): void {
    this.handlers.set(type, handler);
  }

  public start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.drain();
    }, 100);
    if (typeof this.timer.unref === 'function') {
      this.timer.unref();
    }
  }

  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  public async enqueue(params: {
    type: JobType;
    payload: unknown;
    ownerId?: string;
    maxAttempts?: number;
  }): Promise<BackgroundJobRecord> {
    const nowIso = new Date().toISOString();
    const job: BackgroundJobRecord = {
      id: `job-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
      type: params.type,
      status: 'queued',
      attempts: 0,
      maxAttempts: Math.max(1, Math.min(5, params.maxAttempts ?? 3)),
      createdAt: nowIso,
      updatedAt: nowIso,
      ownerId: params.ownerId,
    };

    await this.saveJob(job);
    this.pending.push({ job, payload: params.payload, nextRunAt: Date.now() });
    this.start();
    // Kick immediately without blocking HTTP response
    setImmediate(() => this.drain());

    logger.info('job_enqueued', { jobId: job.id, type: job.type, maxAttempts: job.maxAttempts });
    return { ...job };
  }

  public async getJob(id: string): Promise<BackgroundJobRecord | null> {
    const local = this.jobs.get(id);
    if (local) return { ...local };
    const redis = getRedisClient();
    if (redis && isRedisReady()) {
      try {
        const raw = await redis.get(REDIS_JOB_KEY(id));
        if (raw) return JSON.parse(raw) as BackgroundJobRecord;
      } catch {
        // ignore
      }
    }
    return null;
  }

  public listJobs(limit = 50): {
    counts: { queued: number; processing: number; completed: number; failed: number };
    jobs: BackgroundJobRecord[];
  } {
    const all = Array.from(this.jobs.values()).sort((a, b) =>
      b.createdAt.localeCompare(a.createdAt)
    );
    const counts = { queued: 0, processing: 0, completed: 0, failed: 0 };
    for (const j of all) {
      counts[j.status] += 1;
    }
    return { counts, jobs: all.slice(0, Math.min(100, Math.max(1, limit))) };
  }

  private async saveJob(job: BackgroundJobRecord): Promise<void> {
    this.jobs.set(job.id, job);
    if (this.jobs.size > MAX_LOCAL_JOBS) {
      const oldestKey = this.jobs.keys().next().value;
      if (oldestKey) this.jobs.delete(oldestKey);
    }
    const redis = getRedisClient();
    if (redis && isRedisReady()) {
      await redis.set(REDIS_JOB_KEY(job.id), JSON.stringify(job), { EX: JOB_TTL_SEC }).catch(() => {});
    }
  }

  private drain(): void {
    const now = Date.now();
    while (this.activeCount < this.concurrency) {
      const readyIdx = this.pending.findIndex((item) => item.nextRunAt <= now);
      if (readyIdx === -1) break;
      const [item] = this.pending.splice(readyIdx, 1);
      this.activeCount += 1;
      void this.executeItem(item).finally(() => {
        this.activeCount -= 1;
        this.drain();
      });
    }
  }

  private async executeItem(item: QueueItem): Promise<void> {
    const { job, payload } = item;
    const handler = this.handlers.get(job.type);
    if (!handler) {
      job.status = 'failed';
      job.lastError = `No handler registered for job type "${job.type}".`;
      job.updatedAt = new Date().toISOString();
      await this.saveJob(job);
      return;
    }

    job.attempts += 1;
    job.status = 'processing';
    job.updatedAt = new Date().toISOString();
    await this.saveJob(job);

    try {
      const summary = await withSpan(
        `job.${job.type}`,
        { kind: 'INTERNAL', attributes: { 'job.id': job.id, 'job.attempt': job.attempts } },
        () => handler(payload, job)
      );
      job.status = 'completed';
      job.completedAt = new Date().toISOString();
      job.updatedAt = job.completedAt;
      job.lastError = undefined;
      if (summary) job.resultSummary = summary;
      await this.saveJob(job);
      logger.info('job_completed', { jobId: job.id, type: job.type, attempts: job.attempts });
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      job.lastError = errMsg;
      job.updatedAt = new Date().toISOString();
      if (job.attempts < job.maxAttempts) {
        const backoffMs = Math.min(10_000, 300 * Math.pow(2, job.attempts - 1));
        job.status = 'queued';
        await this.saveJob(job);
        this.pending.push({ job, payload, nextRunAt: Date.now() + backoffMs });
        logger.warn('job_retry_scheduled', {
          jobId: job.id,
          type: job.type,
          attempt: job.attempts,
          backoffMs,
          error: errMsg,
        });
      } else {
        job.status = 'failed';
        await this.saveJob(job);
        logger.error('job_failed', {
          jobId: job.id,
          type: job.type,
          attempts: job.attempts,
          error: errMsg,
        });
      }
    }
  }
}

export const jobQueue = new BackgroundJobQueue();
