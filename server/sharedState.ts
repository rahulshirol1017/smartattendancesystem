import { UserProfile } from '../src/shared/types.ts';
import { getRedisClient, isRedisReady } from './redisCache.ts';

/**
 * Horizontal-Scaling Shared State Store (Redis-backed with in-memory fallback)
 *
 * Replaces process-local Maps (like pendingAttendanceScans) so multiple backend
 * instances share QR verification scan context consistently across load-balanced nodes.
 */

export interface PendingAttendanceScan {
  sessionId: string;
  qrToken: string;
  student: UserProfile | null;
  latitude: number;
  longitude: number;
  accuracy: number;
  deviceFingerprint: string;
  devicePlatform: string;
  browserName: string;
  distanceMeters: number;
  issuedAt: number;
}

const PENDING_SCAN_TTL_SEC = 5 * 60;
const PENDING_SCAN_PREFIX = 'vtu:pending-scan:';
const memoryPendingScans = new Map<string, PendingAttendanceScan>();

function pruneMemoryScans(): void {
  const cutoff = Date.now() - PENDING_SCAN_TTL_SEC * 1000;
  for (const [k, v] of memoryPendingScans.entries()) {
    if (v.issuedAt < cutoff) memoryPendingScans.delete(k);
  }
}

export async function setPendingAttendanceScan(
  verificationSessionId: string,
  scan: PendingAttendanceScan
): Promise<void> {
  memoryPendingScans.set(verificationSessionId, scan);
  const redis = getRedisClient();
  if (redis && isRedisReady()) {
    await redis
      .set(PENDING_SCAN_PREFIX + verificationSessionId, JSON.stringify(scan), {
        EX: PENDING_SCAN_TTL_SEC,
      })
      .catch(() => {});
  }
  if (memoryPendingScans.size > 500) pruneMemoryScans();
}

export async function getPendingAttendanceScan(
  verificationSessionId: string
): Promise<PendingAttendanceScan | null> {
  const redis = getRedisClient();
  if (redis && isRedisReady()) {
    try {
      const raw = await redis.get(PENDING_SCAN_PREFIX + verificationSessionId);
      if (raw) {
        return JSON.parse(raw) as PendingAttendanceScan;
      }
    } catch {
      // fall through to memory
    }
  }
  const mem = memoryPendingScans.get(verificationSessionId);
  if (!mem) return null;
  if (Date.now() - mem.issuedAt > PENDING_SCAN_TTL_SEC * 1000) {
    memoryPendingScans.delete(verificationSessionId);
    return null;
  }
  return mem;
}

export async function deletePendingAttendanceScan(verificationSessionId: string): Promise<void> {
  memoryPendingScans.delete(verificationSessionId);
  const redis = getRedisClient();
  if (redis && isRedisReady()) {
    await redis.del(PENDING_SCAN_PREFIX + verificationSessionId).catch(() => {});
  }
}

/**
 * Shared single-use verification session consumption lock across instances (Redis `SET NX EX`).
 */
export async function acquireDistributedSessionConsumeLock(
  verificationSessionId: string,
  ttlSec = 86400
): Promise<'acquired' | 'already_consumed' | 'unavailable'> {
  const redis = getRedisClient();
  if (!redis || !isRedisReady()) return 'unavailable';
  try {
    const res = await redis.set(`vtu:vsession:consumed:${verificationSessionId}`, '1', {
      NX: true,
      EX: ttlSec,
    });
    return res === 'OK' ? 'acquired' : 'already_consumed';
  } catch {
    return 'unavailable';
  }
}
