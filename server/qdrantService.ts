import crypto from 'crypto';
import { QdrantClient } from '@qdrant/js-client-rest';
import { EnrolledSubjectRecord } from '../src/shared/types.ts';
import { circuitBreakers } from './circuitBreaker.ts';
import { EXPECTED_ARCFACE_DIM, normalizeVector } from './biometricMatcher.ts';
import { getInfraConfig, getSecurityConfig } from './config.ts';
import { perfMetrics } from './perfMetrics.ts';

/**
 * Qdrant Vector Search Service (Optional Backend-Only Candidate Retrieval Engine)
 *
 * Security & Architectural Boundaries:
 * - Backend-only: never exposed to browser clients.
 * - Candidate retrieval ONLY: never replaces authoritative AES-256-GCM encrypted store,
 *   MongoDB Atlas source of truth, or the 0.40 cosine + centroid verification engine.
 * - Minimal metadata ONLY: stores { studentId, templateId, modelVersion, active }.
 *   Never stores student names, emails, raw photos, or personal attributes.
 * - Deterministic SHA-256 UUID point IDs prevent duplicate vectors on repeated syncs.
 */

export interface QdrantCandidateHit {
  studentId: string;
  templateId: string;
  score: number;
}

let qdrantClient: QdrantClient | null = null;
let collectionEnsured = false;
let lastErrorLoggedAt = 0;
let lastErrorMsg = '';
let qdrantReachable = false;

function logThrottledQdrantError(msg: string): void {
  lastErrorMsg = msg;
  const now = Date.now();
  if (now - lastErrorLoggedAt > 30_000) {
    lastErrorLoggedAt = now;
    console.warn(`[QdrantService] ${msg} (continuing with authoritative in-memory matching).`);
  }
}

function getClient(): QdrantClient | null {
  const cfg = getInfraConfig();
  if (!cfg.qdrantEnabled) return null;
  if (!qdrantClient) {
    const timeoutMs = Math.max(
      800,
      Number(process.env.QDRANT_TIMEOUT_MS) || (cfg.isCloudProduction ? 5000 : 800)
    );
    qdrantClient = new QdrantClient({
      url: cfg.qdrantUrl,
      apiKey: cfg.qdrantApiKey || undefined,
      timeout: timeoutMs,
      checkCompatibility: false,
    });
  }
  return qdrantClient;
}

export function resetQdrantClientForTest(): void {
  qdrantClient = null;
  collectionEnsured = false;
  qdrantReachable = false;
  lastErrorMsg = '';
}

/**
 * Generates a deterministic RFC-4122-style UUID from (studentId, modelVersion, templateId)
 * so repeated upserts overwrite the exact same point idempotently with zero duplicates.
 */
export function buildDeterministicPointId(
  studentId: string,
  modelVersion: string,
  templateId: string
): string {
  const hash = crypto
    .createHash('sha256')
    .update(`${studentId.trim()}::${modelVersion.trim()}::${templateId.trim()}`, 'utf8')
    .digest();

  const bytes = Buffer.from(hash.subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;

  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export async function ensureQdrantCollection(): Promise<boolean> {
  const cfg = getInfraConfig();
  if (!cfg.qdrantEnabled) return false;
  if (collectionEnsured && qdrantReachable) return true;

  const client = getClient();
  if (!client) return false;

  try {
    const existsRes = await client.collectionExists(cfg.qdrantCollection);
    if (!existsRes.exists) {
      await client.createCollection(cfg.qdrantCollection, {
        vectors: {
          size: EXPECTED_ARCFACE_DIM,
          distance: 'Cosine',
        },
        hnsw_config: {
          m: 16,
          ef_construct: 100,
        },
      });
      await Promise.all([
        client.createPayloadIndex(cfg.qdrantCollection, {
          field_name: 'studentId',
          field_schema: 'keyword',
          wait: true,
        }),
        client.createPayloadIndex(cfg.qdrantCollection, {
          field_name: 'templateId',
          field_schema: 'keyword',
          wait: true,
        }),
        client.createPayloadIndex(cfg.qdrantCollection, {
          field_name: 'modelVersion',
          field_schema: 'keyword',
          wait: true,
        }),
        client.createPayloadIndex(cfg.qdrantCollection, {
          field_name: 'active',
          field_schema: 'bool',
          wait: true,
        }),
      ]);
      console.log(`[QdrantService] Created collection "${cfg.qdrantCollection}" (512-D Cosine, HNSW).`);
    }
    collectionEnsured = true;
    qdrantReachable = true;
    lastErrorMsg = '';
    return true;
  } catch (err) {
    qdrantReachable = false;
    collectionEnsured = false;
    logThrottledQdrantError(err instanceof Error ? err.message : String(err));
    return false;
  }
}

export async function syncSubjectEmbeddingsToQdrant(
  record: EnrolledSubjectRecord,
  mode: 'append' | 'replace' = 'append'
): Promise<{ synced: boolean; pointsCount: number }> {
  const infraCfg = getInfraConfig();
  const secCfg = getSecurityConfig();
  if (!infraCfg.qdrantEnabled) {
    return { synced: false, pointsCount: 0 };
  }
  if (record.modelVersion !== secCfg.expectedModelVersion || record.embeddingDim !== EXPECTED_ARCFACE_DIM) {
    return { synced: false, pointsCount: 0 };
  }

  const ready = await ensureQdrantCollection();
  const client = getClient();
  if (!ready || !client) {
    return { synced: false, pointsCount: 0 };
  }

  try {
    if (mode === 'replace') {
      await client.delete(infraCfg.qdrantCollection, {
        wait: true,
        filter: {
          must: [{ key: 'studentId', match: { value: record.subjectId } }],
        },
      });
    }

    const points: Array<{
      id: string;
      vector: number[];
      payload: { studentId: string; templateId: string; modelVersion: string; active: boolean };
    }> = [];

    for (let i = 0; i < record.embeddings.length; i++) {
      const vec = record.embeddings[i];
      if (!Array.isArray(vec) || vec.length !== EXPECTED_ARCFACE_DIM) continue;
      const templateId = record.samples[i]?.sampleId || `sample_${i}`;
      points.push({
        id: buildDeterministicPointId(record.subjectId, record.modelVersion, templateId),
        vector: normalizeVector(vec),
        payload: {
          studentId: record.subjectId,
          templateId,
          modelVersion: record.modelVersion,
          active: true,
        },
      });
    }

    if (Array.isArray(record.centroidEmbedding) && record.centroidEmbedding.length === EXPECTED_ARCFACE_DIM) {
      points.push({
        id: buildDeterministicPointId(record.subjectId, record.modelVersion, 'centroid'),
        vector: normalizeVector(record.centroidEmbedding),
        payload: {
          studentId: record.subjectId,
          templateId: 'centroid',
          modelVersion: record.modelVersion,
          active: true,
        },
      });
    }

    if (points.length === 0) {
      return { synced: false, pointsCount: 0 };
    }

    await client.upsert(infraCfg.qdrantCollection, {
      wait: true,
      points,
    });
    qdrantReachable = true;
    perfMetrics.incrementCounter('qdrant_points_upserted', points.length);
    return { synced: true, pointsCount: points.length };
  } catch (err) {
    qdrantReachable = false;
    logThrottledQdrantError(err instanceof Error ? err.message : String(err));
    return { synced: false, pointsCount: 0 };
  }
}

export async function deleteSubjectFromQdrant(studentId: string): Promise<boolean> {
  const infraCfg = getInfraConfig();
  if (!infraCfg.qdrantEnabled) return false;
  const client = getClient();
  if (!client) return false;

  const ready = await ensureQdrantCollection();
  if (!ready) return false;

  try {
    await client.delete(infraCfg.qdrantCollection, {
      wait: true,
      filter: {
        must: [{ key: 'studentId', match: { value: studentId.trim() } }],
      },
    });
    perfMetrics.incrementCounter('qdrant_subject_deleted');
    return true;
  } catch (err) {
    qdrantReachable = false;
    logThrottledQdrantError(err instanceof Error ? err.message : String(err));
    return false;
  }
}

export async function searchQdrantCandidates(
  liveEmbedding: number[],
  modelVersion: string,
  candidateLimit?: number
): Promise<{
  ok: boolean;
  candidates: QdrantCandidateHit[];
  searchMs: number;
}> {
  const infraCfg = getInfraConfig();
  if (!infraCfg.qdrantEnabled) {
    return { ok: false, candidates: [], searchMs: 0 };
  }
  const client = getClient();
  if (!client) {
    return { ok: false, candidates: [], searchMs: 0 };
  }

  const limit = Math.max(5, candidateLimit ?? infraCfg.qdrantCandidateLimit);
  const t0 = performance.now();

  try {
    const unitVec = normalizeVector(liveEmbedding);
    const queryRes = await circuitBreakers.qdrant.execute(
      () =>
        client.query(infraCfg.qdrantCollection, {
          query: unitVec,
          limit: Math.min(150, limit * 3),
          with_payload: true,
          with_vector: false,
          filter: {
            must: [
              { key: 'active', match: { value: true } },
              { key: 'modelVersion', match: { value: modelVersion } },
            ],
          },
        }),
      Number(process.env.QDRANT_TIMEOUT_MS) || (infraCfg.isCloudProduction ? 5000 : 800)
    );
    const hits = queryRes.points || [];

    const searchMs = Number((performance.now() - t0).toFixed(3));
    perfMetrics.record('qdrantVectorSearch', searchMs);
    qdrantReachable = true;

    const bestPerStudent = new Map<string, QdrantCandidateHit>();
    for (const hit of hits) {
      const payload = (hit.payload || {}) as Record<string, unknown>;
      const studentId = typeof payload.studentId === 'string' ? payload.studentId : '';
      const templateId = typeof payload.templateId === 'string' ? payload.templateId : 'unknown';
      if (!studentId) continue;

      const existing = bestPerStudent.get(studentId);
      if (!existing || hit.score > existing.score) {
        bestPerStudent.set(studentId, {
          studentId,
          templateId,
          score: hit.score,
        });
      }
    }

    const candidates = Array.from(bestPerStudent.values())
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);

    return { ok: true, candidates, searchMs };
  } catch (err) {
    const searchMs = Number((performance.now() - t0).toFixed(3));
    qdrantReachable = false;
    perfMetrics.incrementCounter('qdrant_fallback');
    logThrottledQdrantError(err instanceof Error ? err.message : String(err));
    return { ok: false, candidates: [], searchMs };
  }
}

export interface QdrantReconciliationPreview {
  ok: boolean;
  collection: string;
  totalExistingPoints: number;
  totalExpectedPoints: number;
  toAdd: Array<{ studentId: string; pointCount: number; templateIds: string[] }>;
  toUpdate: Array<{ studentId: string; pointsToAdd: number; pointsToRemove: number }>;
  toRemove: Array<{ studentId: string; pointCount: number; pointIds: string[] }>;
  unchanged: Array<{ studentId: string; pointCount: number }>;
  skippedUnverified: Array<{ subjectId: string; reason: string }>;
}

/**
 * Generates a dry-run preview of additions, updates, removals, and skipped unverified
 * local templates before writing any points into Qdrant.
 */
export async function previewQdrantReconciliation(
  verifiedSubjects: EnrolledSubjectRecord[],
  skippedUnverified: Array<{ subjectId: string; reason: string }> = []
): Promise<QdrantReconciliationPreview> {
  const infraCfg = getInfraConfig();
  const secCfg = getSecurityConfig();

  const expectedByStudent = new Map<
    string,
    { pointIds: Set<string>; templateIds: string[] }
  >();
  let totalExpectedPoints = 0;

  for (const subj of verifiedSubjects) {
    if (
      subj.modelVersion !== secCfg.expectedModelVersion ||
      subj.embeddingDim !== EXPECTED_ARCFACE_DIM ||
      !subj.consentConfirmed
    ) {
      continue;
    }
    const pointIds = new Set<string>();
    const templateIds: string[] = [];
    for (let i = 0; i < subj.embeddings.length; i++) {
      const templateId = subj.samples[i]?.sampleId || `sample_${i}`;
      templateIds.push(templateId);
      pointIds.add(buildDeterministicPointId(subj.subjectId, subj.modelVersion, templateId));
    }
    if (
      Array.isArray(subj.centroidEmbedding) &&
      subj.centroidEmbedding.length === EXPECTED_ARCFACE_DIM
    ) {
      templateIds.push('centroid');
      pointIds.add(buildDeterministicPointId(subj.subjectId, subj.modelVersion, 'centroid'));
    }
    expectedByStudent.set(subj.subjectId, { pointIds, templateIds });
    totalExpectedPoints += pointIds.size;
  }

  if (!infraCfg.qdrantEnabled) {
    return {
      ok: false,
      collection: infraCfg.qdrantCollection,
      totalExistingPoints: 0,
      totalExpectedPoints,
      toAdd: [],
      toUpdate: [],
      toRemove: [],
      unchanged: [],
      skippedUnverified,
    };
  }

  const ready = await ensureQdrantCollection();
  const client = getClient();
  if (!ready || !client) {
    return {
      ok: false,
      collection: infraCfg.qdrantCollection,
      totalExistingPoints: 0,
      totalExpectedPoints,
      toAdd: [],
      toUpdate: [],
      toRemove: [],
      unchanged: [],
      skippedUnverified,
    };
  }

  const existingByStudent = new Map<string, Set<string>>();
  let totalExistingPoints = 0;
  try {
    let nextOffset: string | number | Record<string, unknown> | undefined = undefined;
    for (;;) {
      const page = await client.scroll(infraCfg.qdrantCollection, {
        limit: 100,
        offset: nextOffset,
        with_payload: true,
        with_vector: false,
      });
      for (const pt of page.points) {
        totalExistingPoints += 1;
        const payload = (pt.payload || {}) as Record<string, unknown>;
        const studentId =
          typeof payload.studentId === 'string' && payload.studentId
            ? payload.studentId
            : 'UNKNOWN_ORPHAN';
        if (!existingByStudent.has(studentId)) {
          existingByStudent.set(studentId, new Set());
        }
        existingByStudent.get(studentId)!.add(String(pt.id));
      }
      if (!page.next_page_offset) break;
      nextOffset = page.next_page_offset;
    }
  } catch (err) {
    logThrottledQdrantError(err instanceof Error ? err.message : String(err));
    return {
      ok: false,
      collection: infraCfg.qdrantCollection,
      totalExistingPoints: 0,
      totalExpectedPoints,
      toAdd: [],
      toUpdate: [],
      toRemove: [],
      unchanged: [],
      skippedUnverified,
    };
  }

  const toAdd: Array<{ studentId: string; pointCount: number; templateIds: string[] }> = [];
  const toUpdate: Array<{ studentId: string; pointsToAdd: number; pointsToRemove: number }> = [];
  const toRemove: Array<{ studentId: string; pointCount: number; pointIds: string[] }> = [];
  const unchanged: Array<{ studentId: string; pointCount: number }> = [];

  for (const [studentId, expected] of expectedByStudent.entries()) {
    const existingIds = existingByStudent.get(studentId);
    if (!existingIds || existingIds.size === 0) {
      toAdd.push({
        studentId,
        pointCount: expected.pointIds.size,
        templateIds: expected.templateIds,
      });
      continue;
    }
    let missingCount = 0;
    for (const pid of expected.pointIds) {
      if (!existingIds.has(pid)) missingCount += 1;
    }
    let staleCount = 0;
    for (const pid of existingIds) {
      if (!expected.pointIds.has(pid)) staleCount += 1;
    }
    if (missingCount === 0 && staleCount === 0) {
      unchanged.push({ studentId, pointCount: expected.pointIds.size });
    } else {
      toUpdate.push({ studentId, pointsToAdd: missingCount, pointsToRemove: staleCount });
    }
  }

  for (const [studentId, existingIds] of existingByStudent.entries()) {
    if (!expectedByStudent.has(studentId)) {
      toRemove.push({
        studentId,
        pointCount: existingIds.size,
        pointIds: Array.from(existingIds),
      });
    }
  }

  return {
    ok: true,
    collection: infraCfg.qdrantCollection,
    totalExistingPoints,
    totalExpectedPoints,
    toAdd,
    toUpdate,
    toRemove,
    unchanged,
    skippedUnverified,
  };
}

export async function reconcileQdrantWithAuthoritativeStore(
  authoritativeSubjects: EnrolledSubjectRecord[]
): Promise<{
  ok: boolean;
  subjectsSynced: number;
  pointsUpserted: number;
  orphansRemoved: number;
}> {
  const infraCfg = getInfraConfig();
  const secCfg = getSecurityConfig();
  if (!infraCfg.qdrantEnabled) {
    return { ok: false, subjectsSynced: 0, pointsUpserted: 0, orphansRemoved: 0 };
  }

  const ready = await ensureQdrantCollection();
  const client = getClient();
  if (!ready || !client) {
    return { ok: false, subjectsSynced: 0, pointsUpserted: 0, orphansRemoved: 0 };
  }

  const expectedPointIds = new Set<string>();
  let subjectsSynced = 0;
  let pointsUpserted = 0;

  for (const subj of authoritativeSubjects) {
    if (subj.modelVersion !== secCfg.expectedModelVersion || subj.embeddingDim !== EXPECTED_ARCFACE_DIM) {
      continue;
    }
    const res = await syncSubjectEmbeddingsToQdrant(subj, 'append');
    if (res.synced) {
      subjectsSynced += 1;
      pointsUpserted += res.pointsCount;
      for (let i = 0; i < subj.embeddings.length; i++) {
        const templateId = subj.samples[i]?.sampleId || `sample_${i}`;
        expectedPointIds.add(buildDeterministicPointId(subj.subjectId, subj.modelVersion, templateId));
      }
      if (Array.isArray(subj.centroidEmbedding) && subj.centroidEmbedding.length === EXPECTED_ARCFACE_DIM) {
        expectedPointIds.add(buildDeterministicPointId(subj.subjectId, subj.modelVersion, 'centroid'));
      }
    }
  }

  let orphansRemoved = 0;
  try {
    const orphanIds: string[] = [];
    let nextOffset: string | number | Record<string, unknown> | undefined = undefined;
    for (;;) {
      const page = await client.scroll(infraCfg.qdrantCollection, {
        limit: 100,
        offset: nextOffset,
        with_payload: false,
        with_vector: false,
      });
      for (const pt of page.points) {
        const idStr = String(pt.id);
        if (!expectedPointIds.has(idStr)) {
          orphanIds.push(idStr);
        }
      }
      if (!page.next_page_offset) break;
      nextOffset = page.next_page_offset;
    }

    if (orphanIds.length > 0) {
      await client.delete(infraCfg.qdrantCollection, {
        wait: true,
        points: orphanIds,
      });
      orphansRemoved = orphanIds.length;
    }
  } catch (err) {
    logThrottledQdrantError(err instanceof Error ? err.message : String(err));
  }

  return { ok: true, subjectsSynced, pointsUpserted, orphansRemoved };
}

export async function getQdrantStatus(): Promise<{
  status: 'CONNECTED' | 'DEGRADED' | 'DISCONNECTED' | 'DISABLED';
  enabled: boolean;
  connected: boolean;
  collection: string;
  collectionReady: boolean;
  vectorDimensions: number | null;
  distanceMetric: string | null;
  vectorCount: number | null;
  hybridMinSubjects: number;
  latencyMs: number | null;
  lastError: string | null;
}> {
  const cfg = getInfraConfig();
  if (!cfg.qdrantEnabled) {
    return {
      status: 'DISABLED',
      enabled: false,
      connected: false,
      collection: cfg.qdrantCollection,
      collectionReady: false,
      vectorDimensions: null,
      distanceMetric: null,
      vectorCount: null,
      hybridMinSubjects: cfg.qdrantHybridMinSubjects,
      latencyMs: null,
      lastError: cfg.qdrantConfigError || null,
    };
  }

  const client = getClient();
  if (!client) {
    return {
      status: 'DISCONNECTED',
      enabled: true,
      connected: false,
      collection: cfg.qdrantCollection,
      collectionReady: false,
      vectorDimensions: null,
      distanceMetric: null,
      vectorCount: null,
      hybridMinSubjects: cfg.qdrantHybridMinSubjects,
      latencyMs: null,
      lastError: lastErrorMsg || cfg.qdrantConfigError || 'Client uninitialized',
    };
  }

  const t0 = performance.now();
  try {
    const existsRes = await client.collectionExists(cfg.qdrantCollection);
    if (!existsRes.exists) {
      qdrantReachable = true;
      return {
        status: 'DEGRADED',
        enabled: true,
        connected: true,
        collection: cfg.qdrantCollection,
        collectionReady: false,
        vectorDimensions: null,
        distanceMetric: null,
        vectorCount: 0,
        hybridMinSubjects: cfg.qdrantHybridMinSubjects,
        latencyMs: Number((performance.now() - t0).toFixed(2)),
        lastError: `Collection "${cfg.qdrantCollection}" has not been created yet.`,
      };
    }
    const info = await client.getCollection(cfg.qdrantCollection);
    const latencyMs = Number((performance.now() - t0).toFixed(2));
    qdrantReachable = true;
    lastErrorMsg = '';
    const vecCfg = info.config?.params?.vectors as
      | { size?: number; distance?: string }
      | undefined;
    const vectorDimensions = typeof vecCfg?.size === 'number' ? vecCfg.size : null;
    const distanceMetric = typeof vecCfg?.distance === 'string' ? vecCfg.distance : null;
    const schemaMatches =
      vectorDimensions === EXPECTED_ARCFACE_DIM && distanceMetric === 'Cosine';

    return {
      status: schemaMatches ? 'CONNECTED' : 'DEGRADED',
      enabled: true,
      connected: true,
      collection: cfg.qdrantCollection,
      collectionReady: schemaMatches,
      vectorDimensions,
      distanceMetric,
      vectorCount: info.points_count ?? info.indexed_vectors_count ?? 0,
      hybridMinSubjects: cfg.qdrantHybridMinSubjects,
      latencyMs,
      lastError: schemaMatches
        ? null
        : `Collection schema mismatch (dim=${vectorDimensions}, distance=${distanceMetric}).`,
    };
  } catch (err) {
    qdrantReachable = false;
    lastErrorMsg = err instanceof Error ? err.message : String(err);
    return {
      status: 'DISCONNECTED',
      enabled: true,
      connected: false,
      collection: cfg.qdrantCollection,
      collectionReady: false,
      vectorDimensions: null,
      distanceMetric: null,
      vectorCount: null,
      hybridMinSubjects: cfg.qdrantHybridMinSubjects,
      latencyMs: Number((performance.now() - t0).toFixed(2)),
      lastError: lastErrorMsg,
    };
  }
}
