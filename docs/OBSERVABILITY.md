# VTU Smart Attendance — Observability, Scaling & Recovery Guide

This document describes the local observability, distributed tracing, horizontal scaling, backup/restore, and rollback architecture added in the localhost upgrade.

## 1. Structured JSON Logging (`server/logger.ts`)
- Every API request emits a single-line JSON log with:
  - `ts`, `level`, `service`, `requestId`, `traceId`, `spanId`, `userId`, `method`, `path`, `route`, `status`, `durationMs`.
- `X-Request-Id` and W3C `traceparent` headers are echoed on responses so failed requests can be traced end-to-end.
- Automatic secret & biometric redaction strips passwords, hashes, JWTs, API keys, DB URIs, OTPs, raw camera frames, and 512-D embeddings.

## 2. OpenTelemetry-Compatible Distributed Tracing (`server/tracing.ts`)
- Uses W3C Trace Context (`traceparent`) with a lightweight, zero-bloat ring buffer for local inspection.
- **Recommended Backend:** OpenTelemetry Collector → **Grafana Tempo** or **Jaeger** (self-hosted or managed).
- **Enabling OTLP/HTTP export:** Set `OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318` (or your collector URL). No code changes required.
- **Local inspection:** `GET /api/admin/infra/tracing` (admin-only) returns recent spans and circuit breaker states.

## 3. p95 API Latency Targets (`GET /api/admin/metrics/latency`)
| Endpoint Group | Target p95 |
| :--- | :---: |
| `/health`, `/api/health/*` | `≤ 150 ms` |
| `GET /api/students`, `/api/attendance-history`, `/api/audit-logs` | `≤ 250 ms` |
| `POST /api/auth/login` | `≤ 450 ms` |
| `GET /api/bootstrap` (Redis warm) | `≤ 600 ms` |
| `POST /api/verification/*` | `≤ 1200 ms` |
| `POST /api/qr-attendance/finalize-face-attendance` | `≤ 1500 ms` |

## 4. Horizontal Scaling & Load Balancing
- Multiple backend instances can run simultaneously when sharing **Redis** and **MongoDB**:
  - `qrSigningSecret` is deterministically derived from `QR_SIGNING_SECRET` / `VERIFICATION_SESSION_SECRET`.
  - `pendingAttendanceScans`, rate-limit buckets, idempotency keys, background job metadata, and verification session consume locks are shared through Redis.
  - **Probes:**
    - Liveness: `GET /api/health/live` (always `200` while process is responsive).
    - Readiness: `GET /api/health/ready` (`503` when authoritative MongoDB is unavailable so load balancers drain traffic).

## 5. Automated Backups & Restore Testing (`scripts/backup_and_restore_test.mjs`)
- Run a local backup + isolated restore integrity verification:
  ```bash
  node scripts/backup_and_restore_test.mjs --source .local_db/vtu_attendance_store.json --restore-test
  ```
- Backups are stored separately under `.backup/automated/` with SHA-256 checksums and 14-snapshot retention.
- Never overwrites production MongoDB Atlas data.

## 6. Local Rollback Support (`scripts/rollback.sh`)
- Save snapshot of a known-good build:
  ```bash
  bash scripts/rollback.sh snapshot local-approved
  ```
- List snapshots:
  ```bash
  bash scripts/rollback.sh list
  ```
- Roll back local `dist/` safely:
  ```bash
  bash scripts/rollback.sh restore <snapshot-name>
  ```
- Does **not** trigger automatic production deployments or rollbacks.
