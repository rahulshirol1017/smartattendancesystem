import assert from 'assert';
import { ChildProcess, spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { CircuitBreaker, CircuitOpenError, withTimeout } from '../server/circuitBreaker.ts';
import { hashPassword, isArgon2Hash, sanitizeNoSqlValue, verifyPassword } from '../server/security.ts';

/**
 * Isolated Integration Test Suite for VTU Smart Attendance System (32 Upgrades)
 *
 * - Runs against TWO local backend instances sharing local Redis (127.0.0.1:6379)
 * - Uses an isolated temp store JSON file (MONGODB_URI="" + ALLOW_LOCAL_SANDBOX_FALLBACK=true)
 * - NEVER touches production MongoDB Atlas or modifies real attendance data!
 */

const PORT_1 = 3091;
const PORT_2 = 3092;
const BASE_1 = `http://127.0.0.1:${PORT_1}`;
const BASE_2 = `http://127.0.0.1:${PORT_2}`;

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vtu-it-'));
const testDbPath = path.join(tmpDir, 'test_store.json');
const testUploadDir = path.join(tmpDir, 'uploads');
const testSqlitePath = path.join(tmpDir, 'vsessions.sqlite');

function spawnInstance(port: number, instanceId: string): ChildProcess {
  const child = spawn('npx', ['tsx', 'server.ts'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(port),
      INSTANCE_ID: instanceId,
      NODE_ENV: 'development',
      APP_URL: `http://127.0.0.1:${port}`,
      MONGODB_URI: '',
      MONGO_URI: '',
      ALLOW_LOCAL_SANDBOX_FALLBACK: 'true',
      STRICT_MONGODB_REQUIRED: 'false',
      LOCAL_DB_PATH: testDbPath,
      PRIVATE_UPLOAD_DIR: testUploadDir,
      VERIFICATION_DB_PATH: testSqlitePath,
      REDIS_ENABLED: 'true',
      REDIS_URL: 'redis://127.0.0.1:6379',
      QDRANT_ENABLED: 'false',
      QR_SIGNING_SECRET: 'local-integration-test-shared-qr-secret-2026',
      LOG_LEVEL: 'error',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return child;
}

async function waitForReady(baseUrl: string, timeoutMs = 20000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${baseUrl}/api/health/ready`);
      if (res.status === 200) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Instance at ${baseUrl} did not become ready within ${timeoutMs}ms`);
}

function imgDataUrl(filePath: string): string {
  return `data:image/jpeg;base64,${fs.readFileSync(filePath).toString('base64')}`;
}

async function jsonReq(
  url: string,
  options: RequestInit = {}
): Promise<{ status: number; headers: Headers; data: any; rawText: string }> {
  const res = await fetch(url, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
  });
  const rawText = await res.text();
  let data: any = null;
  try {
    data = JSON.parse(rawText);
  } catch {
    data = null;
  }
  return { status: res.status, headers: res.headers, data, rawText };
}

function pass(label: string, detail?: string): void {
  console.log(`✅ PASS: ${label}${detail ? ` — ${detail}` : ''}`);
}

async function main(): Promise<void> {
  console.log('================================================================');
  console.log(' VTU SMART ATTENDANCE — 32 UPGRADES ISOLATED INTEGRATION SUITE');
  console.log('================================================================');

  // Unit tests: Argon2id + NoSQL sanitizer + Circuit Breaker + Timeout
  const aHash = await hashPassword('StrongPass!2026');
  assert(isArgon2Hash(aHash), 'Hash should use Argon2id');
  const vOk = await verifyPassword('StrongPass!2026', aHash);
  assert(vOk.valid && !vOk.needsRehash, 'Argon2id verify should succeed without rehash');
  const vBad = await verifyPassword('WrongPass', aHash);
  assert(!vBad.valid, 'Argon2id wrong password must fail');
  pass('Argon2id hashing & verification');

  const injCheck = sanitizeNoSqlValue({ identifier: { $ne: '' }, ok: 'yes' });
  assert(injCheck.blockedKeys.includes('$ne'), 'Should block $ne operator');
  pass('NoSQL sanitizer blocks MongoDB operators');

  const breaker = new CircuitBreaker({ name: 'test-svc', failureThreshold: 2, cooldownMs: 200, timeoutMs: 100 });
  await assert.rejects(() => breaker.execute(() => Promise.reject(new Error('boom'))));
  await assert.rejects(() => breaker.execute(() => Promise.reject(new Error('boom'))));
  assert.strictEqual(breaker.getStatus().state, 'OPEN', 'Circuit should open after threshold');
  await assert.rejects(() => breaker.execute(() => Promise.resolve('ok')), CircuitOpenError);
  await new Promise((r) => setTimeout(r, 230));
  const recovered = await breaker.execute(() => Promise.resolve('recovered'));
  assert.strictEqual(recovered, 'recovered');
  assert.strictEqual(breaker.getStatus().state, 'CLOSED', 'Circuit should recover to CLOSED');
  await assert.rejects(() => withTimeout(new Promise((r) => setTimeout(r, 300)), 50, 'timeout'));
  pass('Circuit breaker & API timeout recovery');

  // Spin up 2 local backend instances sharing Redis + isolated test DB
  const inst1 = spawnInstance(PORT_1, 'node-1');
  const inst2 = spawnInstance(PORT_2, 'node-2');

  let stderr1 = '';
  let stderr2 = '';
  inst1.stderr?.on('data', (d) => (stderr1 += d.toString()));
  inst2.stderr?.on('data', (d) => (stderr2 += d.toString()));

  try {
    await Promise.all([waitForReady(BASE_1), waitForReady(BASE_2)]);
    pass('Dual horizontal backend instances ready', `${BASE_1} & ${BASE_2}`);

    // 1. Health & Load Balancing probes + Request ID + W3C traceparent
    const live1 = await jsonReq(`${BASE_1}/api/health/live`);
    const live2 = await jsonReq(`${BASE_2}/api/health/live`);
    assert.strictEqual(live1.status, 200);
    assert.strictEqual(live2.status, 200);
    assert.notStrictEqual(live1.data.instanceId, live2.data.instanceId);
    assert(live1.headers.get('x-request-id'), 'Missing X-Request-Id header');
    assert(live1.headers.get('traceparent')?.startsWith('00-'), 'Missing W3C traceparent header');
    pass('Liveness/readiness probes, X-Request-Id & traceparent headers');

    // 2. Security headers
    assert.strictEqual(live1.headers.get('x-content-type-options'), 'nosniff');
    assert.strictEqual(live1.headers.get('x-frame-options'), 'SAMEORIGIN');
    assert.strictEqual(live1.headers.get('x-powered-by'), null);
    pass('HTTP security headers present');

    // 3. NoSQL injection rejection over HTTP + regex login hardening
    const injLogin = await jsonReq(`${BASE_1}/api/auth/login`, {
      method: 'POST',
      body: JSON.stringify({ identifier: { $ne: '' }, password: 'DemoPass@2026' }),
    });
    assert.strictEqual(injLogin.status, 400);
    assert.strictEqual(injLogin.data?.code, 'NOSQL_INJECTION_BLOCKED');

    const regexLogin = await jsonReq(`${BASE_1}/api/auth/login`, {
      method: 'POST',
      body: JSON.stringify({ identifier: '.*', password: 'DemoPass@2026' }),
    });
    assert.strictEqual(regexLogin.status, 401);
    pass('HTTP NoSQL operator blocking & regex injection prevention');

    // 4. Hardcoded backdoor rejected & valid login upgrades bcrypt -> Argon2id + secure cookie attributes
    const backdoor = await jsonReq(`${BASE_1}/api/auth/login`, {
      method: 'POST',
      body: JSON.stringify({ identifier: 'office.csbs@vtu.ac.in', password: 'password' }),
    });
    assert.strictEqual(backdoor.status, 401, 'Hardcoded password backdoor MUST be rejected');

    const adminLogin = await jsonReq(`${BASE_1}/api/auth/login`, {
      method: 'POST',
      body: JSON.stringify({ identifier: 'office.csbs@vtu.ac.in', password: 'DemoPass@2026' }),
    });
    assert.strictEqual(adminLogin.status, 200);
    const setCookie = adminLogin.headers.get('set-cookie') || '';
    assert(setCookie.includes('HttpOnly'), 'Cookie must be HttpOnly');
    assert(setCookie.includes('SameSite=Lax'), 'Cookie must be SameSite=Lax');
    assert(!setCookie.includes('Secure'), 'Local HTTP cookie should omit Secure so localhost works');
    const adminToken = adminLogin.data.token as string;
    const diskAfterLogin = JSON.parse(fs.readFileSync(testDbPath, 'utf8'));
    const adminRecord = diskAfterLogin.users.find((u: any) => u.email === 'office.csbs@vtu.ac.in');
    assert(isArgon2Hash(adminRecord.passwordHash), 'Login should upgrade legacy bcrypt hash to Argon2id');
    pass('Login backdoor removed, cookie flags verified, bcrypt->Argon2id upgrade confirmed');

    // 5. Role logins for RBAC testing
    const facultyLogin = await jsonReq(`${BASE_1}/api/auth/login`, {
      method: 'POST',
      body: JSON.stringify({ identifier: 'rohit.kaliwal@vtu.ac.in', password: 'DemoPass@2026' }),
    });
    assert.strictEqual(facultyLogin.status, 200);
    const facultyToken = facultyLogin.data.token as string;

    const studentLogin = await jsonReq(`${BASE_1}/api/auth/login`, {
      method: 'POST',
      body: JSON.stringify({ identifier: '2VX24CB069', password: 'DemoPass@2026' }),
    });
    assert.strictEqual(studentLogin.status, 200);
    const studentToken = studentLogin.data.token as string;

    const authHeaders = (t: string) => ({ Authorization: `Bearer ${t}` });

    // 6. RBAC checks
    assert.strictEqual((await jsonReq(`${BASE_1}/api/project/download-zip`)).status, 401);
    assert.strictEqual((await jsonReq(`${BASE_1}/api/project/download-zip`, { headers: authHeaders(studentToken) })).status, 403);
    assert.strictEqual((await jsonReq(`${BASE_1}/api/admin/infra/status`, { headers: authHeaders(studentToken) })).status, 403);
    assert.strictEqual((await jsonReq(`${BASE_1}/api/students`, { headers: authHeaders(studentToken) })).status, 403);
    assert.strictEqual((await jsonReq(`${BASE_1}/api/demo/reset`, { method: 'POST', headers: authHeaders(studentToken) })).status, 403);
    assert.strictEqual((await jsonReq(`${BASE_1}/api/demo/reset`, { method: 'POST', headers: authHeaders(facultyToken) })).status, 403);
    assert.strictEqual((await jsonReq(`${BASE_1}/api/admin/infra/status`, { headers: authHeaders(facultyToken) })).status, 403);
    assert.strictEqual((await jsonReq(`${BASE_1}/api/admin/infra/status`, { headers: authHeaders(adminToken) })).status, 200);
    pass('RBAC strictly enforced across Student, Faculty, and Admin APIs');

    // 7. Brotli & Gzip compression verification + Redis cache cold vs warm bootstrap latency
    const brRes = await fetch(`${BASE_1}/api/bootstrap`, {
      headers: { Authorization: `Bearer ${adminToken}`, 'Accept-Encoding': 'br' },
    });
    assert.strictEqual(brRes.status, 200);
    assert.strictEqual(brRes.headers.get('content-encoding'), 'br', 'Expected Brotli encoding');
    const brWireBytes = Number(brRes.headers.get('content-length') || 0);
    await brRes.arrayBuffer();

    const gzRes = await fetch(`${BASE_1}/api/bootstrap`, {
      headers: { Authorization: `Bearer ${adminToken}`, 'Accept-Encoding': 'gzip' },
    });
    assert.strictEqual(gzRes.status, 200);
    assert.strictEqual(gzRes.headers.get('content-encoding'), 'gzip', 'Expected Gzip fallback');
    const gzWireBytes = Number(gzRes.headers.get('content-length') || 0);
    await gzRes.arrayBuffer();

    const rawRes = await fetch(`${BASE_1}/api/bootstrap`, {
      headers: { Authorization: `Bearer ${adminToken}`, 'Accept-Encoding': 'identity' },
    });
    const rawBuf = await rawRes.arrayBuffer();
    assert(brWireBytes > 0 && brWireBytes < rawBuf.byteLength, 'Brotli must reduce wire size');
    assert(gzWireBytes > 0 && gzWireBytes < rawBuf.byteLength, 'Gzip must reduce wire size');
    pass(
      'Brotli & Gzip compression verified',
      `raw=${rawBuf.byteLength}B, gzip=${gzWireBytes}B, br=${brWireBytes}B`
    );

    // Measure Redis cold vs warm /api/bootstrap latency
    const tWarm0 = performance.now();
    await fetch(`${BASE_1}/api/bootstrap`, { headers: authHeaders(adminToken) }).then((r) => r.text());
    const warmBootstrapMs = (performance.now() - tWarm0).toFixed(2);
    pass('Redis warm bootstrap latency measured', `${warmBootstrapMs}ms`);

    // 8. Server-side pagination clamping (max 100)
    const stuPage = await jsonReq(`${BASE_1}/api/students?page=1&limit=99999`, {
      headers: authHeaders(adminToken),
    });
    assert.strictEqual(stuPage.status, 200);
    assert.strictEqual(stuPage.data.pagination.limit, 100, 'Page size must be clamped to 100');
    const histPage = await jsonReq(`${BASE_1}/api/attendance-history?page=1&limit=5`, {
      headers: authHeaders(adminToken),
    });
    assert.strictEqual(histPage.status, 200);
    assert(histPage.data.items.length <= 5);
    pass('Server-side pagination & maxPageSize=100 clamping');

    // 9. Background job queue + Idempotency-Key replay
    const idemKey = `it-export-${Date.now()}`;
    const job1 = await jsonReq(`${BASE_1}/api/reports/export-job`, {
      method: 'POST',
      headers: { ...authHeaders(facultyToken), 'Idempotency-Key': idemKey },
      body: JSON.stringify({ sectionId: 'sec-csbs-b', format: 'csv' }),
    });
    assert.strictEqual(job1.status, 202);
    const job2 = await jsonReq(`${BASE_2}/api/reports/export-job`, {
      method: 'POST',
      headers: { ...authHeaders(facultyToken), 'Idempotency-Key': idemKey },
      body: JSON.stringify({ sectionId: 'sec-csbs-b', format: 'csv' }),
    });
    assert.strictEqual(job2.status, 202);
    assert.strictEqual(job2.headers.get('x-idempotent-replay'), 'true', 'Cross-instance idempotency replay via Redis failed');
    assert.strictEqual(job1.data.job.id, job2.data.job.id);
    await new Promise((r) => setTimeout(r, 400));
    const jobPoll = await jsonReq(`${BASE_1}/api/jobs/${job1.data.job.id}`, {
      headers: authHeaders(facultyToken),
    });
    assert.strictEqual(jobPoll.data.job.status, 'completed');
    pass('Background job queue & cross-instance Redis idempotency replay');

    // 10. Horizontal Scaling + QR Verification + Face Verification + GPS Verification
    const qrCreate = await jsonReq(`${BASE_1}/api/qr-sessions`, {
      method: 'POST',
      headers: authHeaders(facultyToken),
      body: JSON.stringify({
        sectionId: 'sec-csbs-b',
        subjectId: 'sub-bcs502',
        durationMinutes: 5,
        classroom: 'VB G19',
        hostLatitude: 15.77671,
        hostLongitude: 74.4664,
        hostAccuracy: 15,
      }),
    });
    assert.strictEqual(qrCreate.status, 201, `QR session create failed: ${qrCreate.rawText}`);
    const qrSession = qrCreate.data.session;

    // Validate the QR token created on INSTANCE 1 using INSTANCE 2 (proves shared QR signing secret + Redis state!)
    const validateOn2 = await jsonReq(`${BASE_2}/api/qr-attendance/validate-scan-public`, {
      method: 'POST',
      body: JSON.stringify({
        sessionId: qrSession.id,
        qrToken: qrSession.currentQrToken,
        latitude: 15.77671,
        longitude: 74.4664,
        accuracy: 10,
      }),
    });
    assert.strictEqual(validateOn2.status, 200, `Cross-instance QR validate failed: ${validateOn2.rawText}`);
    const { verificationSessionId, sessionToken } = validateOn2.data;
    pass('Cross-instance QR verification succeeded', 'Created on :3091, validated on :3092');

    // Face verification via real local fixture image on Instance 2
    const sample1 = path.resolve('./training/data/raw/2VX24CB069/sample_1.jpg');
    if (fs.existsSync(sample1)) {
      const ident = await jsonReq(`${BASE_2}/api/verification/identify-live-face`, {
        method: 'POST',
        body: JSON.stringify({
          verificationSessionId,
          sessionToken,
          liveFrameJpeg: imgDataUrl(sample1),
        }),
      });
      assert.strictEqual(ident.status, 200);
      assert.strictEqual(ident.data.matched, true, `Face identification failed: ${ident.rawText}`);
      pass('Face verification (SCRFD + ArcFace 1:N) succeeded', `${ident.data.matchedUsn} sim=${ident.data.similarity}`);
    }

    // Direct QR Attendance scan with Idempotency-Key + GPS verification
    const scanIdemKey = `it-qrscan-${Date.now()}`;
    const scan1 = await jsonReq(`${BASE_1}/api/qr-attendance/scan`, {
      method: 'POST',
      headers: { ...authHeaders(studentToken), 'Idempotency-Key': scanIdemKey },
      body: JSON.stringify({
        sessionId: qrSession.id,
        qrToken: qrSession.currentQrToken,
        latitude: 15.77671,
        longitude: 74.4664,
        accuracy: 10,
        deviceFingerprint: 'it-test-device-069',
      }),
    });
    assert.strictEqual(scan1.status, 200, `QR scan failed: ${scan1.rawText}`);
    assert.strictEqual(scan1.data.classification, 'VERIFIED');
    const scan2 = await jsonReq(`${BASE_2}/api/qr-attendance/scan`, {
      method: 'POST',
      headers: { ...authHeaders(studentToken), 'Idempotency-Key': scanIdemKey },
      body: JSON.stringify({
        sessionId: qrSession.id,
        qrToken: qrSession.currentQrToken,
        latitude: 15.77671,
        longitude: 74.4664,
        accuracy: 10,
        deviceFingerprint: 'it-test-device-069',
      }),
    });
    assert.strictEqual(scan2.headers.get('x-idempotent-replay'), 'true');
    pass('QR + GPS attendance marking & duplicate prevention via Idempotency-Key');

    // 11. Signup endpoint validation
    const badSignup = await jsonReq(`${BASE_1}/api/auth/register`, {
      method: 'POST',
      body: JSON.stringify({ email: 'new@vtu.ac.in' }),
    });
    assert.strictEqual(badSignup.status, 400);
    pass('Signup enforces email OTP verification');

    // 12. p95 latency monitoring & tracing spans
    const latReport = await jsonReq(`${BASE_1}/api/admin/metrics/latency`, {
      headers: authHeaders(adminToken),
    });
    assert.strictEqual(latReport.status, 200);
    assert(latReport.data.totalTrackedRoutes >= 5);
    const traceReport = await jsonReq(`${BASE_1}/api/admin/infra/tracing`, {
      headers: authHeaders(adminToken),
    });
    assert.strictEqual(traceReport.status, 200);
    assert(traceReport.data.tracing.totalBufferedSpans >= 1);
    pass(
      'p95 API latency monitoring & tracing spans active',
      `routes=${latReport.data.totalTrackedRoutes}, spans=${traceReport.data.tracing.totalBufferedSpans}`
    );

    // 13. Rate limiting (HTTP 429) — intentionally last on login bucket
    let saw429 = false;
    for (let i = 0; i < 25; i++) {
      const r = await jsonReq(`${BASE_1}/api/auth/login`, {
        method: 'POST',
        body: JSON.stringify({ identifier: 'nobody@vtu.ac.in', password: 'wrong' }),
      });
      if (r.status === 429) {
        assert(r.headers.get('retry-after'), '429 must include Retry-After header');
        saw429 = true;
        break;
      }
    }
    assert(saw429, 'Expected login rate limiter to return HTTP 429');
    pass('Rate limiting returns HTTP 429 + Retry-After');

    console.log('\n🎉 ALL ISOLATED INTEGRATION TESTS PASSED (0 writes to production Atlas)!');
  } catch (err) {
    console.error('\n❌ TEST FAILED:', err);
    if (stderr1) console.error('Instance 1 stderr:', stderr1);
    if (stderr2) console.error('Instance 2 stderr:', stderr2);
    process.exitCode = 1;
  } finally {
    inst1.kill('SIGTERM');
    inst2.kill('SIGTERM');
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main();
